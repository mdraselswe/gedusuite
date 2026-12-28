import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { buildSnapshot, restoreSnapshot, type Snapshot } from "@/lib/backup";
import { businessCapitalSummary, partnerBalances, totalBusinessProfit, treasuryBalance } from "@/lib/finance";
import { spendingForRange } from "@/lib/spending";
import { variantStockMap } from "@/lib/inventory";
import { createOrder, createReturn, updateOrderStatus, writeOffReturnedGoods } from "@/server/actions/orders";
import { deletePurchase, updatePurchase } from "@/server/actions/purchases";
import { createStockAdjustment } from "@/server/actions/stock-adjustments";
import { deleteTreasuryEntry } from "@/server/actions/treasury";
import * as batches from "@/server/actions/investment-lots";
import * as investors from "@/server/actions/investors";
import * as pools from "@/server/actions/investment-pools";
import * as settlements from "@/server/actions/settlements";
import { batchAt, batchClaims, batchShare, goodsAt, loadBatches } from "@/lib/investors/batch-data";
import { batchScreen } from "@/lib/investors/batch-cycle";
import { openPaper } from "@/lib/investors/documents";
import { extraHoldings } from "@/lib/investors/extra-holdings";
import { heldIn } from "@/lib/investors/gate";
import { investorsOverview } from "@/lib/investors/load";
import { balancesWithInvestors, investorEarmark, ownersCapital, ownersDistributable } from "@/lib/investors/owner-view";
import { fromPaisa } from "@/lib/investors/paisa";
import { loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { fd, resetDatabase } from "./harness";
import { Shop, key, must, onDay } from "./investors-kit";

/** Phase 12: money on one batch of goods, from the first taka in to the last one out. */
let shop: Shop;
let run = 0;
const today = () => new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);

const start = async (cash = 300000, stock = 0) => {
  shop = new Shop(`bat${++run}`);
  await shop.open("2027-01-01", cash, stock);
  must(await investors.setInvestorSwitch(shop.slug, "batchEnabled", true));
};
const join = async (name: string, capital: number, ratePercent = 40, over: object = {}) => {
  const c = await shop.contract(name, capital, { kind: "BATCH_MUDARABA", ratePercent, ...over });
  await shop.sign(c.id);
  await shop.deposit(c.id, capital);
  must(await batches.startBatch(shop.slug, c.id));
  return c;
};
const buy = (id: string, quantity: number, over: object = {}) =>
  batches.buyForBatch(shop.slug, id, fd({ productVariantId: shop.variant, quantity, unitCost: 100, date: today(), requestKey: key(), ...over }));
const cost = async (id: string, amount: number, whole = amount) => {
  must(await shop.spend(today(), whole));
  const e = await prisma.treasuryEntry.findFirstOrThrow({ where: { workspaceId: shop.ws, type: "OUT", amount: whole, source: "খরচ" }, orderBy: { createdAt: "desc" } });
  return batches.addBatchCost(shop.slug, id, fd({ source: `TREASURY:${e.id}`, amount, note: "বাড়তি শর্ত ১", requestKey: key() }));
};
const end = (id: string, over: object = {}) => batches.endBatch(shop.slug, id, fd({ consent: "দুই পক্ষ সামনাসামনি রাজি", requestKey: key(), ...over }));
const at = async (id: string) => {
  const v = batchAt((await loadBatches(shop.ws))!, id);
  return { profit: fromPaisa(v.profit), total: fromPaisa(v.total), accrued: fromPaisa(v.accrued), left: fromPaisa(v.left), undrawn: fromPaisa(v.undrawn), value: fromPaisa(v.value), running: v.running.size };
};
const lot = async (id: string, i = 0) => {
  const b = (await loadBatches(shop.ws))!;
  return goodsAt(b, b.today).lots.get(b.lots.filter((l) => l.contractId === id)[i].purchaseId)!;
};
/** Paid out in full, released, closed. Returns everything they were ever handed. */
const finish = async (id: string) => {
  const exit = await prisma.investorExit.findFirstOrThrow({ where: { contractId: id } });
  const value = Number(exit.value);
  if (value > 0) must(await pools.payExit(shop.slug, exit.id, fd({ amount: value, date: today(), requestKey: key() })));
  must(await pools.finaliseExit(shop.slug, exit.id));
  must(await pools.closeExit(shop.slug, exit.id, fd({ releaseDay: today() })));
  const got = await prisma.investorTxn.aggregate({ where: { contractId: id, type: { in: ["PROFIT_PAID", "PROFIT_ADVANCE", "EXIT_PAID", "CAPITAL_RETURN"] } }, _sum: { amount: true } });
  expect(await prisma.$transaction((tx) => heldIn(tx, shop.ws, id))).toBe(0);
  expect((await prisma.investmentContract.findUniqueOrThrow({ where: { id } })).status).toBe("CLOSED");
  return Number(got._sum.amount);
};
const profit = async () => (await totalBusinessProfit(shop.ws)).netProfit;

beforeEach(resetDatabase);
afterAll(() => vi.useRealTimers());

describe("a batch from start to finish", () => {
  it("1,00,000 in, sold for 1,50,000, 20,000 of costs: 1,12,000 back; the partners' own money never moves", async () => {
    await start();
    const seen = async () => {
      const [c, p] = [await ownersCapital(shop.ws), (await balancesWithInvestors(shop.ws, true)).partners];
      return { remaining: c.totalRemaining, invested: c.totalInvested, spend: c.capitalSpend, partners: p };
    };
    const before = await seen();
    const c = await join("রফিক", 100000);
    expect(await seen()).toEqual(before);
    must(await buy(c.id, 1000));
    expect(await seen()).toEqual(before);
    expect(await ownersCapital(shop.ws)).toMatchObject({ investorInvested: 100000, investorSpend: 100000 });
    expect(await treasuryBalance(shop.ws)).toBe(300000);
    expect(await buy(c.id, 1)).toMatchObject({ ok: false });
    onDay("2027-01-20");
    await shop.sell("2027-01-20", 50000, true, 1000);
    must(await cost(c.id, 20000));
    expect(await at(c.id)).toMatchObject({ profit: 30000, total: 12000, value: 112000 });
    // The whole shop made what it made; only the owners' part of it is smaller.
    expect(await ownersDistributable(shop.ws)).toMatchObject({ investorShare: 12000, distributable: (await profit()) - 12000 });
    expect((await investorEarmark(shop.ws)).batch).toBe(112000);
    must(await end(c.id));
    expect(await investorEarmark(shop.ws)).toMatchObject({ batch: 0, exitDue: 112000 });
    expect(await finish(c.id)).toBe(112000);
    expect(await ownersDistributable(shop.ws)).toMatchObject({ investorShare: 12000 });
    expect((await investorEarmark(shop.ws)).total).toBe(0);
    const [who] = await investorsOverview(shop.ws, c.investorId);
    expect(who).toMatchObject({ owed: 0, net: 12000, live: false });
    expect(who.badges[0]).toMatchObject({ kind: "BATCH_MUDARABA", ended: true });
  });

  it("20,000 of loss: 80,000 back, and none of it is the owners'", async () => {
    await start();
    const c = await join("রফিক", 100000);
    must(await buy(c.id, 1000));
    await shop.sell("2027-01-01", 0, true, 1000);
    must(await cost(c.id, 20000));
    expect(await ownersDistributable(shop.ws)).toMatchObject({ investorShare: -20000 });
    must(await end(c.id));
    expect(await finish(c.id)).toBe(80000);
  });

  it("8,000 ahead in March, 6,000 earned in the end: 1,06,000 in all", async () => {
    await start();
    const c = await join("রফিক", 100000);
    must(await buy(c.id, 1000));
    onDay("2027-03-01");
    const o = await shop.sell("2027-03-01", 20000, false, 1000);
    expect(await at(c.id)).toMatchObject({ total: 0, accrued: 8000, running: 1 });
    const ahead = (amount: number) => pools.payAdvance(shop.slug, c.id, fd({ amount, date: today(), requestKey: key() }));
    expect(await ahead(8000.01)).toMatchObject({ ok: false });
    must(await ahead(8000));
    expect(await ahead(1)).toMatchObject({ ok: false });
    expect(await end(c.id)).toMatchObject({ ok: false });
    await shop.finish(o, 120000);
    must(await cost(c.id, 5000));
    expect(await at(c.id)).toMatchObject({ total: 6000, undrawn: 0, value: 98000 });
    must(await end(c.id));
    expect(await finish(c.id)).toBe(106000);
  });

  it("goods left over go to the business at a price agreed that day, never before", async () => {
    await start();
    const c = await join("রফিক", 100000);
    must(await buy(c.id, 1000));
    await shop.sell("2027-01-01", 45000, true, 900);
    expect(await end(c.id)).toMatchObject({ ok: false });
    const { purchaseId } = await prisma.investmentLot.findFirstOrThrow({ where: { contractId: c.id } });
    must(await end(c.id, { [`price:${purchaseId}`]: 90 }));
    // 45,000 less 1,000 on the hundred left.
    expect(await finish(c.id)).toBe(100000 + 44000 * 0.4);
    // Selling those later is the business's own affair.
    const had = (await ownersDistributable(shop.ws)).investorShare;
    await shop.sell("2027-01-01", 5000, true, 100);
    expect((await ownersDistributable(shop.ws)).investorShare).toBe(had);
  });

  it("money that never bought anything goes back whole", async () => {
    await start();
    const c = await join("রফিক", 50000);
    must(await end(c.id));
    expect(await finish(c.id)).toBe(50000);
  });
});

describe("whose goods were sold", () => {
  it("theirs first when they are older: 12 sold is 10 of theirs and 2 of ours", async () => {
    await start();
    const c = await join("রফিক", 1000);
    must(await buy(c.id, 10));
    onDay("2027-01-02");
    await shop.buy(10, "2027-01-02", { unitCost: 120 });
    await shop.sell("2027-01-02", 1200, true, 12);
    expect(await lot(c.id)).toMatchObject({ sold: 10, left: 0 });
    // 12 at 200 each: theirs earned 10 × (200 − 100).
    expect(await at(c.id)).toMatchObject({ profit: 1000, total: 400 });
  });

  it("gift, part return, cancel, lost on the way, broken in the shop", async () => {
    await start();
    const c = await join("রফিক", 10000, 50);
    must(await buy(c.id, 100));
    const make = async (over: object) => must(await createOrder(shop.slug, fd({
      customerId: shop.customer, date: today(), status: "CONFIRMED", deliveryType: "SELF", deliveryCharge: 0, paymentMethod: "CASH", paymentStatus: "UNPAID", packagingCost: 0, discount: 0,
      items: [{ productVariantId: shop.variant, quantity: 10, unitPrice: 200, discount: 0 }], ...over,
    }))) as { id?: string };
    // 10 sold with 1 given: 1,000 on the goods, less the gift's 100, less packaging 50.
    const a = (await make({ gifts: [{ productVariantId: shop.variant, quantity: 1, unitCost: 0 }], packagingCost: 50 })).id!;
    await shop.finish(a, 2000);
    expect(await lot(c.id)).toMatchObject({ sold: 10, given: 1, left: 89 });
    expect(await at(c.id)).toMatchObject({ profit: 850, value: 10425 });
    // Packaging is the batch's once, and still not the shop's a second time.
    expect(await profit()).toBe(900);

    const b = (await make({})).id!;
    await shop.finish(b, 2000);
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: b } });
    must(await createReturn(shop.slug, fd({ orderItemId: item.id, quantity: 4, refundAmount: 800, reason: "ফেরত", goodsInTransit: "false" })));
    expect(await lot(c.id)).toMatchObject({ sold: 16, left: 83 });

    const x = (await make({})).id!;
    must(await updateOrderStatus(shop.slug, x, "SHIPPED"));
    must(await updateOrderStatus(shop.slug, x, "CANCELLED", { deliveryCost: 60, cancelledCollected: 0, goodsInTransit: true }));
    expect(await lot(c.id)).toMatchObject({ onWay: 10, left: 73, lost: 0 });
    const was = (await at(c.id)).profit;
    must(await writeOffReturnedGoods(shop.slug, x, "কুরিয়ার হারিয়েছে"));
    expect(await lot(c.id)).toMatchObject({ onWay: 0, left: 73, lost: 10 });
    expect((await at(c.id)).profit).toBe(was - 1060);

    must(await createStockAdjustment(shop.slug, fd({ productVariantId: shop.variant, type: "DAMAGED", quantity: 3, reason: "ভেঙেছে", date: today() })));
    const now = await lot(c.id);
    expect(now).toMatchObject({ lost: 13, left: 70 });
    expect(now.sold + now.left + now.onWay + now.lost + now.given).toBe(100);
    expect((await variantStockMap(shop.ws, [shop.variant])).get(shop.variant)).toBe(70);
    // The courier's fault was ours to prevent: the batch is made whole for it.
    const cover = (amount: number) => batches.coverNegligence(shop.slug, c.id, fd({ amount, note: "ভুল ঠিকানা লেখা হয়েছিল", requestKey: key() }));
    expect(await cover(50000)).toMatchObject({ ok: false });
    must(await cover(1060));
    expect((await at(c.id)).profit).toBe(was - 300);
  });

  it("two investors in one purchase, 60/40 at their own rates", async () => {
    await start();
    const a = await join("রফিক", 60000, 40);
    const b = await join("করিম", 40000, 50);
    expect(await buy(a.id, 1000, { [`with:${b.id}`]: 30000 })).toMatchObject({ ok: false });
    must(await buy(a.id, 1000, { [`with:${b.id}`]: 40000 }));
    await shop.sell("2027-01-01", 30000, true, 1000);
    expect([(await at(a.id)).total, (await at(b.id)).total]).toEqual([7200, 6000]);
    must(await end(a.id));
    expect([await finish(a.id), (await at(b.id)).value]).toEqual([67200, 46000]);
    must(await end(b.id));
    expect(await finish(b.id)).toBe(46000);
  });
});

describe("cycles", () => {
  it("a return after closing is the next cycle's; the closed one stays; two at once close one", async () => {
    await start();
    const c = await join("রফিক", 10000, 50, { settlementEveryDays: 30 });
    must(await buy(c.id, 100));
    const o = await shop.sell("2027-01-05", 1000, true, 10);
    onDay("2027-02-02");
    const both = await Promise.all([settlements.closeCycle(shop.slug, c.id), settlements.closeCycle(shop.slug, c.id)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    const first = await prisma.investmentSettlement.findFirstOrThrow({ where: { contractId: c.id } });
    expect([Number(first.entitled), Number(first.due)]).toEqual([500, 500]);
    expect(await shop.pay(first.id, 500)).toMatchObject({ ok: false });
    must(await settlements.recordSent(shop.slug, first.id, fd({ sentVia: "WhatsApp", sentTo: "01700000000", sentDay: today(), sentRef: "msg-1" })));
    must(await settlements.recordAnswer(shop.slug, first.id, fd({ answer: "ACCEPTED", answerVia: "ফোনে" })));
    must(await shop.pay(first.id, 500));
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o } });
    must(await createReturn(shop.slug, fd({ orderItemId: item.id, quantity: 10, refundAmount: 2000, reason: "ফেরত", goodsInTransit: "false" })));
    expect(await prisma.investmentSettlement.findUniqueOrThrow({ where: { id: first.id } })).toEqual(first);
    onDay("2027-03-05");
    const second = await shop.close(c.id);
    expect([Number(second.previousEntitled), Number(second.entitled), Number(second.due)]).toEqual([500, 0, 0]);
    // 500 already in their hands comes off the capital.
    expect(await at(c.id)).toMatchObject({ value: 9500, left: 9500 });
    const snap = second.snapshot as { periods: { batch: boolean; goods: { sold: number; left: number }[] }[] };
    expect(snap.periods[0]).toMatchObject({ batch: true, goods: [{ sold: 0, left: 100 }] });
  });
});

describe("beside a pool", () => {
  it("nothing is counted twice: owners, pool and batch add up to the shop's own profit", async () => {
    await start(400000, 500);
    const early = await join("চালান", 20000, 50);
    const pooled = await shop.join("পুল", 100000);
    const agrees = async () => {
      const r = reconcileNow((await loadPool(shop.ws))!, await extraHoldings(shop.ws));
      expect(fromPaisa(r.unexplained)).toBe(0);
    };
    await agrees();
    onDay("2027-01-02");
    must(await buy(early.id, 200));
    await agrees();
    // The shop's older 500 go first, then all of theirs.
    await shop.sell("2027-01-03", 70000, true, 700);
    onDay("2027-01-03");
    await agrees();
    expect(await at(early.id)).toMatchObject({ profit: 20000, total: 10000 });
    must(await cost(early.id, 1000, 3000));
    await agrees();
    must(await batches.coverNegligence(shop.slug, early.id, fd({ amount: 400, note: "ভুল বিজ্ঞাপন চলেছিল", requestKey: key() })));
    await agrees();
    const batch = (await at(early.id)).total;
    expect(batch).toBe(9700);
    const [mine, owners] = [(await shop.at(pooled.id)).total, await shop.ownersNow()];
    // The 200 they gave his batch back counts as drawn by them, so it is in what is left of theirs.
    expect(Math.round((batch + mine + owners.undrawn) * 100) / 100).toBe(70000 - 3000);
    expect(Math.round((owners.entitled - owners.undrawn) * 100) / 100).toBe(200);
    // What the owners put right is theirs, not the pool investor's: his share is of 67,000 − 9,500.
    const share = (await prisma.poolPeriodShare.findFirstOrThrow({ where: { contractId: pooled.id }, include: { period: true } }));
    const part = Number(share.capital) / (Number(share.capital) + Number(share.period.ownersCapital));
    expect(mine).toBeCloseTo((67000 - 9500) * part * 0.5, 1);
    must(await end(early.id));
    await agrees();
    expect(await finish(early.id)).toBe(29700);
    await agrees();
    expect(fromPaisa(batchClaims(await loadBatches(shop.ws)))).toBe(0);
  });
});

describe("an order still on the road", () => {
  it("is estimated once: the batch's part first, the pool shares the rest", async () => {
    await start(400000);
    const early = await join("চালান", 10000, 40);
    const pooled = await shop.join("পুল", 100000);
    onDay("2027-01-02");
    must(await buy(early.id, 100));
    // 100 of theirs at 200, nothing paid yet: 10,000 to come, 4,000 of it theirs.
    const o = await shop.sell("2027-01-02", 10000, false, 100);
    const view = (await loadPool(shop.ws))!;
    const share = await prisma.poolPeriodShare.findFirstOrThrow({ where: { contractId: pooled.id }, include: { period: true } });
    const part = Number(share.capital) / (Number(share.capital) + Number(share.period.ownersCapital));
    const estimate = fromPaisa(view.accrued.get(pooled.id)!);
    expect(estimate).toBeCloseTo(6000 * part * 0.5, 1);
    expect((await at(early.id)).accrued).toBe(4000);
    expect(fromPaisa(reconcileNow(view, await extraHoldings(shop.ws)).unexplained)).toBe(0);
    expect((await ownersDistributable(shop.ws)).investorShare).toBeCloseTo(4000 + estimate, 2);
    // Finishing it makes the estimate the figure.
    await shop.finish(o, 20000);
    expect((await shop.at(pooled.id)).total).toBe(estimate);
    expect(fromPaisa(reconcileNow((await loadPool(shop.ws))!, await extraHoldings(shop.ws)).unexplained)).toBe(0);
  });
});

describe("around it", () => {
  it("the shop's own pages leave a batch's goods alone, and a mistake can be undone", async () => {
    await start();
    const c = await join("রফিক", 10000);
    must(await buy(c.id, 50));
    const { purchaseId } = await prisma.investmentLot.findFirstOrThrow({ where: { contractId: c.id } });
    expect(await deletePurchase(shop.slug, purchaseId)).toMatchObject({ ok: false });
    expect(await updatePurchase(shop.slug, purchaseId, fd({ productVariantId: shop.variant, date: today(), unitCost: 90, quantity: 50, fundingSource: "TREASURY" }))).toMatchObject({ ok: false });
    await expect(prisma.purchase.delete({ where: { id: purchaseId } })).rejects.toThrow();
    const spent = await spendingForRange(shop.ws, { from: new Date("2026-12-30"), to: new Date("2027-01-03") } as never, shop.slug);
    expect(spent.rows.filter((r) => r.id.includes(purchaseId)).map((r) => [r.funding, r.amount])).toEqual([["TREASURY", 5000]]);
    const entry = await prisma.treasuryEntry.findFirstOrThrow({ where: { purchaseId } });
    expect(await deleteTreasuryEntry(shop.slug, entry.id)).toMatchObject({ ok: false });
    expect(await investors.setInvestorSwitch(shop.slug, "batchEnabled", false)).toMatchObject({ ok: false });
    must(await batches.removeLot(shop.slug, c.id, purchaseId));
    expect(await treasuryBalance(shop.ws)).toBe(310000);
    const k = key();
    must(await buy(c.id, 50, { requestKey: k }));
    must(await buy(c.id, 50, { requestKey: k }));
    expect(await prisma.investmentLot.count()).toBe(1);
    await shop.sell("2027-01-01", 10, true, 1);
    expect(await batches.removeLot(shop.slug, c.id, (await prisma.investmentLot.findFirstOrThrow()).purchaseId)).toMatchObject({ ok: false });
  });

  it("a cost can't be carried twice over, and one whose entry is gone stops the closing", async () => {
    await start();
    const [a, b] = [await join("রফিক", 10000), await join("করিম", 10000)];
    must(await cost(a.id, 700, 1000));
    const e = await prisma.treasuryEntry.findFirstOrThrow({ where: { source: "খরচ" } });
    const more = (id: string, amount: number) => batches.addBatchCost(shop.slug, id, fd({ source: `TREASURY:${e.id}`, amount, note: "শর্ত ২", requestKey: key() }));
    expect(await more(b.id, 301)).toMatchObject({ ok: false });
    must(await more(b.id, 300));
    await prisma.treasuryEntry.delete({ where: { id: e.id } });
    expect(await end(a.id)).toMatchObject({ ok: false });
    const link = await prisma.investmentCostLink.findFirstOrThrow({ where: { contractId: a.id } });
    must(await batches.removeBatchCost(shop.slug, a.id, link.id));
    must(await end(a.id));
  });

  it("needs its switch, and has no lock-in, notice or reinvesting", async () => {
    shop = new Shop(`bat${++run}`);
    await shop.open("2027-01-01", 100000);
    await expect(shop.contract("রফিক", 1000, { kind: "BATCH_MUDARABA" })).rejects.toThrow();
    must(await investors.setInvestorSwitch(shop.slug, "batchEnabled", true));
    await expect(shop.contract("রফিক", 1000, { kind: "BATCH_MUDARABA", payoutMode: "REINVEST" })).rejects.toThrow();
    const c = await join("করিম", 1000);
    expect(await pools.giveExitNotice(shop.slug, c.id, fd({}))).toMatchObject({ ok: false });
    expect(await shop.work(c.id)).toMatchObject({ ok: false });
  });

  it("the papers speak of the goods, not of a share in the shop", async () => {
    await start();
    const c = await join("রফিক", 100000);
    must(await buy(c.id, 1000));
    await shop.sell("2027-01-01", 30000, true, 1000);
    must(await end(c.id));
    const papers = await prisma.contractDocument.findMany({ where: { contractId: c.id }, orderBy: { createdAt: "asc" } });
    expect(papers.map((x) => x.kind)).toEqual(["CONTRACT", "RECEIPT", "STATEMENT", "EXIT"]);
    const text = papers.map((x) => JSON.stringify(openPaper(x.bodyEnc)));
    expect(text[0]).toContain("চালান মুদারাবা বিনিয়োগ চুক্তিপত্র");
    expect(text[0]).toContain("এই চালানের লাভের ৪০%");
    expect(text[0]).not.toContain("ব্যবসার পুরো মূলধনের সাথে মিশে");
    for (const x of text.slice(0, 3)) expect(x).not.toContain("চূড়ান্ত অংশ");
    expect(text[2]).toContain("চালানের মাল");
    expect(text[3]).toContain("চালান শেষের হিসাব");
    for (const x of text) expect(x).not.toMatch(/ইসলামি|শরিয়াহ|NaN|undefined/);
  });

  it("comes back from a backup exactly as it was, and goes with the workspace", async () => {
    await start();
    const c = await join("রফিক", 100000);
    must(await buy(c.id, 900));
    await shop.sell("2027-01-01", 5000, true, 100);
    must(await cost(c.id, 500));
    const seen = async () => ({ a: await at(c.id), s: await batchScreen((await loadBatches(shop.ws))!, c.id), e: await investorEarmark(shop.ws), o: await ownersCapital(shop.ws) });
    const before = await seen();
    const file = JSON.parse(JSON.stringify(await buildSnapshot(shop.ws))) as Snapshot;
    for (const mode of ["OVERWRITE", "MERGE"] as const) {
      await restoreSnapshot(shop.ws, file, mode);
      expect(await seen()).toEqual(before);
    }
    await prisma.workspace.delete({ where: { id: shop.ws } });
    expect(await prisma.investmentLot.count()).toBe(0);
  });

  it("changes no figure where there is none", async () => {
    await start(80000, 100);
    await shop.sell("2027-01-01", 5000);
    expect(await loadBatches(shop.ws)).toBeNull();
    expect(await ownersCapital(shop.ws)).toMatchObject(await businessCapitalSummary(shop.ws));
    expect((await balancesWithInvestors(shop.ws, true)).partners).toEqual(await partnerBalances(shop.ws));
    expect(fromPaisa(batchShare(null, today(), today()))).toBe(0);
  });
});
