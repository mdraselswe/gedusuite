import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { runSerializable } from "@/lib/tx";
import { POST } from "@/app/api/mutations/route";
import { createOrder } from "@/server/actions/orders";
import { createPurchase } from "@/server/actions/purchases";
import * as batches from "@/server/actions/investment-lots";
import * as debts from "@/server/actions/debts";
import * as investors from "@/server/actions/investors";
import * as pools from "@/server/actions/investment-pools";
import * as settlements from "@/server/actions/settlements";
import { loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { askBeforeSpending, assertSpendable } from "@/lib/investors/pool-guards";
import { actAs, fd, resetDatabase } from "./harness";
import { READY, Shop, key, must, onDay } from "./investors-kit";

/** What the third outside review found, each as somebody would run into it. */
let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  shop = new Shop("review3");
  await shop.open("2027-01-01", 100000, 200);
});
afterAll(async () => {
  await actAs(null);
  vi.useRealTimers();
});

const today = () => new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);
const signed = () => fd({ signedDay: today(), signedPlace: "ঢাকা", witnesses: "ক, খ" });
const switchOn = async (which: "batchEnabled" | "debtsEnabled") => must(await investors.setInvestorSwitch(shop.slug, which, true));
const advance = (id: string, amount: number, over: object = {}) =>
  pools.payAdvance(shop.slug, id, fd({ amount, date: today(), requestKey: key(), ...over }));
/** Taken, but nobody has confirmed it. */
const pending = async (profit: number) =>
  must(await createOrder(shop.slug, fd({
    customerId: shop.customer, date: today(), status: "PENDING", deliveryType: "SELF", deliveryCharge: 0, paymentMethod: "CASH", paymentStatus: "UNPAID",
    packagingCost: 0, discount: 0, items: [{ productVariantId: shop.variant, quantity: 1, unitPrice: 100 + profit, discount: 0 }],
  })) as never);

describe("the same form sent again with another amount", () => {
  const refused = { ok: false, error: expect.stringContaining("আগেই") };

  it("is told what was already written, whatever the form", async () => {
    const c = await shop.contract("ক", 200000);
    await shop.sign(c.id);
    let k = key();
    const take = (amount: number) => investors.receiveMoney(shop.slug, c.id, fd({ amount, date: today(), requestKey: k }));
    must(await take(100000));
    expect(await take(150000)).toMatchObject(refused);
    must(await take(100000));
    k = key();
    const back = (amount: number) => investors.returnHeldMoney(shop.slug, c.id, fd({ amount, date: today(), requestKey: k }));
    must(await back(1000));
    expect(await back(2000)).toMatchObject(refused);
    k = key();
    must(await take(101000));
    must(await shop.work(c.id));
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 20000);
    k = key();
    must(await advance(c.id, 1000, { requestKey: k }));
    expect(await advance(c.id, 2000, { requestKey: k })).toMatchObject(refused);
    must(await advance(c.id, 1000, { requestKey: k }));
    onDay("2027-04-02");
    const s = await shop.close(c.id);
    k = key();
    const pay = (amount: number) => settlements.payProfit(shop.slug, s.id, fd({ amount, date: today(), requestKey: k }));
    must(await pay(500));
    expect(await pay(600)).toMatchObject(refused);
    k = key();
    const reinvest = async (amount: number, ownersAmount = 0) =>
      pools.reinvestProfit(shop.slug, c.id, await shop.checks({ amount, ownersAmount, consent: "দুজনে রাজি", requestKey: k }));
    must(await reinvest(300, 50));
    expect(await reinvest(400, 50)).toMatchObject(refused);
    expect(await reinvest(300, 60)).toMatchObject(refused);
    must(await reinvest(300, 50));
    k = key();
    const owners = async (amount: number) =>
      pools.changeOwnersCapital(shop.slug, await shop.checks({ kind: "IN", amount, partnerId: shop.partner, consent: "দুজনে রাজি", requestKey: k }));
    must(await owners(5000));
    expect(await owners(6000)).toMatchObject(refused);
    expect(await prisma.investorTxn.count({ where: { type: "PROFIT_ADVANCE" } })).toBe(1);
  });

  it("goods and costs of a batch too", async () => {
    await switchOn("batchEnabled");
    const c = await shop.contract("ক", 30000, { kind: "BATCH_MUDARABA", ratePercent: 50 });
    await shop.sign(c.id);
    await shop.deposit(c.id, 30000);
    must(await batches.startBatch(shop.slug, c.id));
    const k = key();
    const buy = (quantity: number) => batches.buyForBatch(shop.slug, c.id, fd({ productVariantId: shop.variant, quantity, unitCost: 100, date: today(), requestKey: k }));
    must(await buy(10));
    expect(await buy(20)).toMatchObject(refused);
    must(await buy(10));
    must(await shop.spend(today(), 500));
    const e = await prisma.treasuryEntry.findFirstOrThrow({ where: { source: "খরচ" } });
    const k2 = key();
    const cost = (amount: number) => batches.addBatchCost(shop.slug, c.id, fd({ source: `TREASURY:${e.id}`, amount, note: "শর্ত ১", requestKey: k2 }));
    must(await cost(100));
    expect(await cost(200)).toMatchObject(refused);
    const k3 = key();
    const cover = (amount: number) => batches.coverNegligence(shop.slug, c.id, fd({ amount, note: "অবহেলায় লস", requestKey: k3 }));
    must(await cover(50));
    expect(await cover(60)).toMatchObject(refused);
  });

  it("and what is paid off a debt", async () => {
    await switchOn("debtsEnabled");
    const who = must(await investors.saveInvestor(shop.slug, null, fd({ name: "ধারদাতা", fatherName: "ক", address: "ঢাকা", nationalId: "123", phone: "01700000001" }))).id!;
    const id = must(await debts.saveDebt(shop.slug, null, fd({ investorId: who, kind: "QARD", amount: 1000, count: 1, everyDays: 30, firstDue: "2027-02-10" }))).id!;
    must(await debts.makeDebtReady(shop.slug, id, fd(READY)));
    must(await debts.signDebt(shop.slug, id, signed()));
    must(await debts.receiveLoan(shop.slug, id, fd({ date: today(), requestKey: key() })));
    const k = key();
    const pay = (amount: number) => debts.payDebt(shop.slug, id, fd({ amount, date: today(), requestKey: k }));
    must(await pay(100));
    expect(await pay(200)).toMatchObject(refused);
    must(await pay(100));
    expect(await prisma.debtTxn.count({ where: { type: "REPAID" } })).toBe(1);
  });
});

describe("a courier that paid less than the parcels came to", () => {
  const short = async (amount: number) => {
    const courier = await prisma.courier.create({ data: { workspaceId: shop.ws, name: "কুরিয়ার" } });
    const p = await prisma.courierPayout.create({
      data: { workspaceId: shop.ws, courierId: courier.id, externalId: `P-${amount}`, amount: 1000, deliveryBills: 0, charges: 0, total: 1000, ordersTotal: 1000, consignmentIds: [] },
    });
    await prisma.treasuryEntry.create({
      data: { workspaceId: shop.ws, type: amount < 0 ? "OUT" : "IN", amount: Math.abs(amount), source: "payout difference", date: new Date(), courierPayoutId: p.id },
    });
  };
  for (const [gap, owners, bps] of [[-5000, 95000, 3390], [5000, 105000, 3279]] as const) {
    it(`the next one in gets a share of what is really there: ${gap}`, async () => {
      const a = await shop.join("ক", 100000);
      onDay("2027-01-05");
      await short(gap);
      const b = await shop.join("খ", 100000);
      expect((await prisma.investmentContract.findUniqueOrThrow({ where: { id: b.id } })).signedShareBps).toBe(bps);
      const last = () => prisma.poolPeriod.findFirstOrThrow({ where: { workspaceId: shop.ws }, orderBy: { seq: "desc" } });
      expect(Number((await last()).ownersCapital)).toBe(owners);
      // Counted once, however many come after, and nobody's own figures move.
      await shop.join("গ", 100000);
      expect(Number((await last()).ownersCapital)).toBe(owners);
      expect((await shop.at(a.id)).value).toBe(100000);
      expect(await shop.ownersNow()).toMatchObject({ capital: 100000 });
      expect(reconcileNow((await loadPool(shop.ws))!).matches).toBe(true);
    });
  }
});

describe("money ahead of a closed cycle", () => {
  it("isn't given on an order nobody has confirmed", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await pending(9000);
    expect(await advance(a.id, 100)).toMatchObject({ ok: false, field: "amount" });
    // One that is on its way still counts, as the contract allows.
    await shop.sell("2027-01-10", 9000, false);
    must(await advance(a.id, 100));
  });

  it("nor on one of a batch's", async () => {
    await switchOn("batchEnabled");
    const c = await shop.contract("ক", 30000, { kind: "BATCH_MUDARABA", ratePercent: 50 });
    await shop.sign(c.id);
    await shop.deposit(c.id, 30000);
    must(await batches.startBatch(shop.slug, c.id));
    // The shop's own go first, so all that is left is the batch's.
    await shop.sell(today(), 100, true, 200);
    must(await batches.buyForBatch(shop.slug, c.id, fd({ productVariantId: shop.variant, quantity: 300, unitCost: 100, date: today(), requestKey: key() })));
    await pending(9000);
    expect(await advance(c.id, 100)).toMatchObject({ ok: false, field: "amount" });
    await shop.sell(today(), 9000, false);
    must(await advance(c.id, 100));
  });

  for (const [payoutMode, over] of [["REINVEST", {}], ["ACCUMULATE", { payoutEveryDays: 360 }]] as const) {
    it(`takes the investor's own word where the contract keeps profit back: ${payoutMode}`, async () => {
      const a = await shop.join("ক", 200000, { payoutMode, ...over });
      onDay("2027-01-10");
      await shop.sell("2027-01-10", 20000);
      expect(await advance(a.id, 100)).toMatchObject({ ok: false, field: "consent" });
      must(await advance(a.id, 100, { consent: "ফোনে নগদ চেয়েছেন" }));
      expect((await prisma.investorTxn.findFirstOrThrow({ where: { type: "PROFIT_ADVANCE" } })).note).toBe("ফোনে নগদ চেয়েছেন");
    });
  }
});

describe("a yes to spending investors' money", () => {
  /** The till holds just what the investor has earned, and a little more. */
  const nearly = async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 100000);
    const { undrawn } = await shop.at(a.id);
    const till = Number((await shop.checks()).get("treasuryCounted"));
    return { a, undrawn, room: Math.floor(till - undrawn) };
  };
  /** Owed more than a moment ago, without the till moving. */
  const more = async () => {
    const e = await prisma.treasuryEntry.findFirstOrThrow({ where: { orderId: { not: null } } });
    const o = await prisma.orderItem.findFirstOrThrow({ where: { orderId: e.orderId! } });
    await prisma.orderItem.update({ where: { id: o.id }, data: { unitCost: 0 } });
  };

  it("is for the figure they were shown, not for whatever comes to be owed after", async () => {
    const { room } = await nearly();
    const goods = { productVariantId: shop.variant, date: today(), unitCost: room + 10, salePrice: 999999, quantity: 1, fundingSource: "TREASURY" };
    const asked = (await createPurchase(shop.slug, fd(goods))) as { confirm?: true; earmark?: number };
    expect(asked).toMatchObject({ ok: false, confirm: true, earmark: expect.any(Number) });
    await more();
    expect(await createPurchase(shop.slug, fd({ ...goods, confirmEarmark: String(asked.earmark) }))).toMatchObject({ ok: false, confirm: true });
    const again = (await createPurchase(shop.slug, fd({ ...goods, confirmEarmark: String(asked.earmark) }))) as { earmark?: number };
    must(await createPurchase(shop.slug, fd({ ...goods, confirmEarmark: String(again.earmark) })) as never);
  });

  it("is still asked for when the debt appears between the question and the write", async () => {
    const { room } = await nearly();
    const spend = room - 10;
    const look = await askBeforeSpending(shop.ws, fd({}), spend);
    expect(look.ask).toBeNull();
    // Nothing has moved: it goes through.
    await runSerializable((tx) => assertSpendable(tx, shop.ws, spend, 0, look));
    await more();
    await expect(runSerializable((tx) => assertSpendable(tx, shop.ws, spend, 0, look))).rejects.toMatchObject({ ask: { ok: false, confirm: true } });
  });

  it("offline, is asked for again and the entry is still there", async () => {
    const { room } = await nearly();
    const payload = { productVariantId: shop.variant, date: today(), unitCost: room + 10, salePrice: 999999, quantity: 1, fundingSource: "TREASURY" };
    const send = async (over: object = {}) =>
      (await POST(new Request("http://x/api/mutations", { method: "POST", body: JSON.stringify({ actionType: "purchase.create", slug: shop.slug, requestId: "off-3", payload: { ...payload, ...over } }) }) as never)).json();
    const first = await send();
    expect(first).toMatchObject({ confirm: true, earmark: expect.any(Number) });
    await more();
    const second = await send({ confirmEarmark: String(first.earmark) });
    expect(second).toMatchObject({ ok: false, confirm: true });
    expect(await send({ confirmEarmark: String(second.earmark) })).toMatchObject({ ok: true });
  });
});

describe("a contract's figures", () => {
  it("are put on paper only once goods and money have been counted", async () => {
    const { id } = await shop.contract("ক", 200000);
    const ready = async (over: object) => investors.makeReady(shop.slug, id, fd({ ...READY, plannedDay: today(), ...over }));
    const count = Object.fromEntries((await shop.checks()).entries());
    expect(await ready({})).toMatchObject({ ok: false, error: expect.stringContaining("গুনে") });
    expect(await ready({ ...count, treasuryCounted: 5 })).toMatchObject({ ok: false, error: expect.stringContaining("ট্রেজারি") });
    expect(await ready({ ...count, [`count:${shop.variant}`]: 199 })).toMatchObject({ ok: false, error: expect.stringContaining("স্টক") });
    must(await ready(count));
  });

  it("of a batch come from its own goods, so nothing has to be counted", async () => {
    await switchOn("batchEnabled");
    const { id } = await shop.contract("ক", 30000, { kind: "BATCH_MUDARABA", ratePercent: 50 });
    must(await investors.makeReady(shop.slug, id, fd({ ...READY, plannedDay: today() })));
  });
});
