import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { buildSnapshot, restoreSnapshot, type Snapshot } from "@/lib/backup";
import { businessCapitalSummary, totalBusinessProfit, treasuryBalance } from "@/lib/finance";
import { spendingForRange } from "@/lib/spending";
import { createProduct } from "@/server/actions/products";
import { deletePurchase, updatePurchase } from "@/server/actions/purchases";
import { deleteSupplier } from "@/server/actions/suppliers";
import { createTreasuryEntry, deleteTreasuryEntry } from "@/server/actions/treasury";
import { createDistribution } from "@/server/actions/distributions";
import * as debts from "@/server/actions/debts";
import * as investors from "@/server/actions/investors";
import { totalDebt, supplierDuesNow } from "@/lib/investors/debt-view";
import { historySlice } from "@/lib/investors/history-slice";
import { investorsOverview } from "@/lib/investors/load";
import { openPaper } from "@/lib/investors/documents";
import { ownersCapital, ownersDistributable } from "@/lib/investors/owner-view";
import { refreshInvestorReminders } from "@/lib/investors/reminders";
import { loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { extraHoldings } from "@/lib/investors/extra-holdings";
import { actAs, fd, resetDatabase } from "./harness";
import { DETAILS, READY, Shop, key, must, onDay } from "./investors-kit";

/** Phase 11: what the business owes outright, through the app's own actions. */
let shop: Shop;
let run = 0;
let lender = "";
let toy = "";
const SIGN = { signedPlace: "ঢাকা", witnesses: "ক, খ" };

const start = async (cash: number, stock = 0) => {
  shop = new Shop(`dbt${++run}`);
  await shop.open("2027-01-01", cash, stock);
  must(await investors.setInvestorSwitch(shop.slug, "debtsEnabled", true));
  lender = must(await investors.saveInvestor(shop.slug, null, fd({ name: "রফিক", ...DETAILS }))).id!;
  must(await createProduct(shop.slug, fd({
    name: "Bear", category: "Toys", lowStockThreshold: 0, attributeNames: ["Size"], variants: [{ attributes: [{ name: "Size", value: "L" }], salePrice: 500, unitCost: 0 }],
  })));
  toy = (await prisma.productVariant.findFirstOrThrow({ where: { product: { workspaceId: shop.ws, name: "Bear" } } })).id;
};
const pay = (id: string, amount: number, over: object = {}) => debts.payDebt(shop.slug, id, fd({ amount, date: today(), requestKey: key(), ...over }));
const today = () => new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);
const goodsDraft = async (over: object = {}) =>
  must(await debts.saveDebt(shop.slug, null, fd({
    investorId: lender, kind: "MURABAHA", productVariantId: toy, quantity: 300, cost: 100000, profit: 10000, count: 3, firstDue: "2027-02-01", everyDays: 30, ...over,
  }))).id!;
const step = (id: string, name: string, day = today()) => debts.takeStep(shop.slug, id, fd({ step: name, day }));
/** All the way to goods on the shelf. */
const murabaha = async (over: object = {}) => {
  const id = await goodsDraft(over);
  for (const s of ["requestedDay", "boughtDay", "possessedDay"]) must(await step(id, s));
  must(await debts.makeDebtReady(shop.slug, id, fd(READY)));
  must(await debts.signDebt(shop.slug, id, fd({ ...SIGN, signedDay: today() })));
  must(await debts.stockDebtGoods(shop.slug, id, fd({ day: today() })));
  return id;
};
const qard = async (amount: number, count = 1) => {
  const id = must(await debts.saveDebt(shop.slug, null, fd({ investorId: lender, kind: "QARD", amount, count, firstDue: "2027-03-01", everyDays: 30 }))).id!;
  must(await debts.makeDebtReady(shop.slug, id, fd(READY)));
  must(await debts.signDebt(shop.slug, id, fd({ ...SIGN, signedDay: today() })));
  return id;
};
const borrow = async (amount: number, count = 1) => {
  const id = await qard(amount, count);
  must(await debts.receiveLoan(shop.slug, id, fd({ date: today(), requestKey: key() })));
  return id;
};
const left = async (id: string) => {
  const d = await prisma.debt.findUniqueOrThrow({ where: { id }, include: { txns: true } });
  return Math.round((Number(d.amount) - d.txns.filter((t) => t.type !== "RECEIVED").reduce((s, t) => s + Number(t.amount), 0)) * 100) / 100;
};
const profit = async () => (await totalBusinessProfit(shop.ws)).netProfit;
/** Sell the whole lot, a hundred pieces, for one sum. (Of 300 the shop's own average cost is 366.67, a taka over in all.) */
const sellAll = async (sum: number) => {
  const { createOrder } = await import("@/server/actions/orders");
  must(await createOrder(shop.slug, fd({
    customerId: shop.customer, date: today(), deliveryType: "SELF", deliveryCharge: 0, paymentMethod: "CASH", paymentStatus: "PAID", status: "DELIVERED",
    items: [{ productVariantId: toy, quantity: 100, unitPrice: sum / 100 }],
  })));
  const { markAllCashDeposited } = await import("@/server/actions/cash-custody");
  must(await markAllCashDeposited(shop.slug, (await prisma.order.findMany({ where: { workspaceId: shop.ws } })).map((o) => o.id)));
};

beforeEach(async () => {
  vi.useRealTimers();
  await resetDatabase();
});
afterAll(async () => {
  await actAs(null);
  vi.useRealTimers();
});

describe("goods on time", () => {
  it("can't be sold before the lender has them, and each step keeps its order", async () => {
    await start(50000);
    const id = await goodsDraft();
    expect(await step(id, "boughtDay")).toMatchObject({ ok: false });
    must(await step(id, "requestedDay", "2026-12-20"));
    expect(await step(id, "boughtDay", "2026-12-19")).toMatchObject({ ok: false });
    must(await step(id, "boughtDay", "2026-12-25"));
    expect(await debts.makeDebtReady(shop.slug, id, fd(READY))).toMatchObject({ ok: false, error: expect.stringContaining("দখলে") });
    expect(await step(id, "soldDay")).toMatchObject({ ok: false });
    expect(await debts.saveDebt(shop.slug, id, fd({ investorId: lender, kind: "MURABAHA", productVariantId: toy, quantity: 300, cost: 90000, profit: 20000, count: 3, firstDue: "2027-02-01", everyDays: 30 }))).toMatchObject({ ok: false });
    must(await step(id, "possessedDay", "2026-12-28"));
    expect(await debts.signDebt(shop.slug, id, fd({ ...SIGN, signedDay: today() }))).toMatchObject({ ok: false });
    expect(await debts.stockDebtGoods(shop.slug, id, fd({ day: today() }))).toMatchObject({ ok: false });
    await expect(prisma.debt.update({ where: { id }, data: { status: "OPEN" } })).rejects.toThrow(/Debt_steps/);
    expect(await prisma.purchase.count({ where: { workspaceId: shop.ws, debtId: id } })).toBe(0);
  });

  it("দ-১: three instalments leave the till once, and the price is the goods' cost to the paisa", async () => {
    await start(150000);
    const bought = await profit();
    const id = await murabaha();
    const rows = await prisma.purchase.findMany({ where: { debtId: id }, orderBy: { quantity: "desc" } });
    expect(rows.map((r) => [r.quantity, Number(r.unitCost), r.onCredit])).toEqual([[200, 366.67, true], [100, 366.66, true]]);
    expect(rows.reduce((s, r) => s + Math.round(Number(r.unitCost) * 100) * r.quantity, 0)).toBe(11000000);
    expect(await profit()).toBe(bought);
    expect((await prisma.debtInstallment.findMany({ where: { debtId: id }, orderBy: { seq: "asc" } })).map((x) => Number(x.amount))).toEqual([36666.67, 36666.67, 36666.66]);
    expect(await treasuryBalance(shop.ws)).toBe(150000);
    const worth = (await ownersCapital(shop.ws)).businessHoldings;
    must(await pay(id, 36666.67));
    expect(await left(id)).toBe(73333.33);
    const c = await ownersCapital(shop.ws);
    expect(c.businessHoldings).toBe(worth);
    expect(c.supplierDue).toBe(73333.33);
    expect(await supplierDuesNow(shop.ws)).toMatchObject([{ supplierName: "রফিক", amount: 73333.33 }]);
    // দ-৪: two months late, and still the same.
    onDay("2027-05-01");
    expect(await left(id)).toBe(73333.33);
    must(await pay(id, 36666.67));
    expect(await pay(id, 36666.67)).toMatchObject({ ok: false, error: expect.stringContaining("36666.66") });
    must(await pay(id, 36666.66));
    expect(await treasuryBalance(shop.ws)).toBe(40000);
    expect(await prisma.treasuryEntry.count({ where: { workspaceId: shop.ws, OR: [{ purchase: { debtId: id } }, { debtTxnId: { not: null } }] } })).toBe(3);
    expect(await prisma.purchase.count({ where: { debtId: id, onCredit: false, paidFromTreasury: true } })).toBe(2);
    expect(await totalDebt(shop.ws)).toEqual({ qard: 0, murabaha: 0, beyondSuppliers: 0 });
    const end = await ownersCapital(shop.ws);
    expect([end.businessHoldings, end.supplierDue]).toEqual([worth, 0]);
    expect(await profit()).toBe(bought);
    expect((await spendingForRange(shop.ws, { from: new Date("2026-12-31"), to: new Date("2027-06-01") }, shop.slug)).rows.some((r) => /দেনা/.test(JSON.stringify(r)))).toBe(false);
    expect((await prisma.debt.findUniqueOrThrow({ where: { id } })).status).toBe("CLOSED");
  });

  it("দ-২ and দ-৩: a good sale or a bad one, the lender's money is the same", async () => {
    for (const [price, other, result] of [[150000, 20000, 20000], [90000, 0, -20000]]) {
      await start(1000);
      const id = await murabaha({ quantity: 100 });
      const was = await profit();
      await sellAll(price);
      if (other) {
        const { createPartnerTxn } = await import("@/server/actions/partners");
        must(await createPartnerTxn(shop.slug, fd({ partnerId: shop.partner, type: "EXPENSE", amount: other, date: today() })));
      }
      expect(Math.round(((await profit()) - was) * 100) / 100).toBe(result);
      expect(await left(id)).toBe(110000);
    }
  });

  it("is closed to every other page", async () => {
    await start(50000);
    const id = await murabaha();
    const row = await prisma.purchase.findFirstOrThrow({ where: { debtId: id } });
    expect(await deletePurchase(shop.slug, row.id)).toMatchObject({ ok: false });
    expect(await updatePurchase(shop.slug, row.id, fd({ productVariantId: toy, fundingSource: "TREASURY", date: today(), unitCost: 1, quantity: row.quantity }))).toMatchObject({ ok: false });
    expect(await deleteSupplier(shop.slug, row.supplierId!)).toMatchObject({ ok: false });
    must(await pay(id, 1000));
    const entry = await prisma.treasuryEntry.findFirstOrThrow({ where: { workspaceId: shop.ws, debtTxnId: { not: null } } });
    expect(await deleteTreasuryEntry(shop.slug, entry.id)).toMatchObject({ ok: false });
    expect(await investors.deleteInvestor(shop.slug, lender)).toMatchObject({ ok: false });
    expect(await investors.setInvestorSwitch(shop.slug, "debtsEnabled", false)).toMatchObject({ ok: false });
    expect(await debts.cancelDebt(shop.slug, id, fd({ reason: "আর লাগবে না" }))).toMatchObject({ ok: false });
  });

  it("pays an instalment once, however it is pressed", async () => {
    await start(150000);
    const id = await murabaha();
    const same = { requestKey: key(), seen: 110000 };
    const twice = await Promise.all([pay(id, 36666.67, same), pay(id, 36666.67, same)]);
    expect(twice.some((r) => r.ok)).toBe(true);
    must(await pay(id, 36666.67, same));
    expect(await left(id)).toBe(73333.33);
    // Two people, two tabs.
    const both = await Promise.all([pay(id, 36666.67, { seen: 73333.33 }), pay(id, 36666.67, { seen: 73333.33 })]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(await left(id)).toBe(36666.66);
    expect(await treasuryBalance(shop.ws)).toBe(76666.66);
  });

  it("a discount the lender chose is told apart, and the goods keep their price", async () => {
    await start(150000);
    const id = await murabaha();
    must(await pay(id, 100000));
    expect(await debts.waiveDebt(shop.slug, id, fd({ amount: 10000, requestKey: key() }))).toMatchObject({ ok: false, field: "note" });
    const before = await ownersDistributable(shop.ws);
    must(await debts.waiveDebt(shop.slug, id, fd({ amount: 10000, note: "ফোনে বললেন", requestKey: key() })));
    expect(await treasuryBalance(shop.ws)).toBe(50000);
    expect((await prisma.debt.findUniqueOrThrow({ where: { id } })).status).toBe("CLOSED");
    expect(Number((await prisma.purchase.findFirstOrThrow({ where: { debtId: id }, orderBy: { quantity: "desc" } })).unitCost)).toBe(366.67);
    const after = await ownersDistributable(shop.ws);
    expect([after.waived, after.profit.netProfit]).toEqual([10000, before.profit.netProfit]);
    expect(after.distributable).toBeCloseTo(before.distributable + 10000, 2);
  });
});

describe("a loan with nothing on top", () => {
  it("দ-৫: moves the till and the debt together, and nothing else", async () => {
    await start(80000, 100);
    await shop.sell("2027-01-01", 5000);
    const seen = async () => {
      const [c, o] = [await ownersCapital(shop.ws), await ownersDistributable(shop.ws)];
      return { holdings: c.businessHoldings, net: c.netInvested, capital: c.totalRemaining, profit: o.profit.netProfit, left: o.distributable };
    };
    const [was, till] = [await seen(), await treasuryBalance(shop.ws)];
    const id = await borrow(50000);
    expect(await treasuryBalance(shop.ws)).toBe(till + 50000);
    expect(await seen()).toEqual(was);
    must(await pay(id, 20000));
    expect(await left(id)).toBe(30000);
    expect(await seen()).toEqual(was);
    expect(await totalDebt(shop.ws)).toMatchObject({ qard: 30000 });
    expect(await pay(id, 30000.01)).toMatchObject({ ok: false, error: expect.stringContaining("30000.00") });
    // Paying the owners must not be done with it unnoticed.
    expect(await createDistribution(shop.slug, fd({ amount: till + 1, date: today() }))).toMatchObject({ ok: false, confirm: true, error: expect.stringContaining("30000.00 is owed to suppliers and lenders") });
    must(await pay(id, 30000));
    expect(await seen()).toEqual(was);
    expect(await treasuryBalance(shop.ws)).toBe(till);
    expect(await pay(id, 1)).toMatchObject({ ok: false });
  });

  it("needs a signature first, comes in once, and isn't paid with money the till hasn't got", async () => {
    await start(1000);
    const draft = must(await debts.saveDebt(shop.slug, null, fd({ investorId: lender, kind: "QARD", amount: 50000, count: 1, firstDue: "2027-03-01", everyDays: 30 }))).id!;
    expect(await debts.receiveLoan(shop.slug, draft, fd({ date: today(), requestKey: key() }))).toMatchObject({ ok: false });
    must(await debts.cancelDebt(shop.slug, draft, fd({ reason: "লাগবে না" })));
    const id = await qard(50000);
    const got = await Promise.all([1, 2].map(() => debts.receiveLoan(shop.slug, id, fd({ date: today(), requestKey: key() }))));
    expect(got.filter((r) => r.ok)).toHaveLength(1);
    expect(await treasuryBalance(shop.ws)).toBe(51000);
    must(await createTreasuryEntry(shop.slug, fd({ type: "OUT", amount: 40000, source: "Rent", date: today() })));
    expect(await pay(id, 20000)).toMatchObject({ ok: false });
    expect(await left(id)).toBe(50000);
  });

  it("reminds without a name or a figure, and stops once paid", async () => {
    await start(80000);
    const id = await borrow(50000, 2);
    const notes = async () => (await prisma.notification.findMany({ where: { workspaceId: shop.ws, dedupeKey: { startsWith: "investor-debt:" } } })).map((n) => n.message);
    await refreshInvestorReminders(shop.ws, "2027-02-10");
    expect(await notes()).toEqual([]);
    await refreshInvestorReminders(shop.ws, "2027-02-24");
    expect(await notes()).toHaveLength(1);
    expect((await notes())[0]).not.toMatch(/রফিক|২৫|25/);
    must(await pay(id, 25000));
    await refreshInvestorReminders(shop.ws, "2027-02-24");
    expect(await notes()).toEqual([]);
    const second = await prisma.debtInstallment.findFirstOrThrow({ where: { debtId: id, seq: 2 } });
    must(await debts.moveInstalment(shop.slug, second.id, fd({ dueDay: "2027-06-01" })));
    expect(await left(id)).toBe(25000);
  });
});

describe("debts beside everything else", () => {
  it("come off the business before a pool's ratio, and a pool still balances through every step", async () => {
    await start(100000);
    const loan = await borrow(50000);
    const goods = await murabaha({ quantity: 100 });
    must(await pay(goods, 36666.67));
    const joined = await shop.join("আব্দুর", 100000);
    const balanced = async () => reconcileNow((await loadPool(shop.ws))!, await extraHoldings(shop.ws));
    const v = (await loadPool(shop.ws))!;
    // 1,00,000 of the owners' own, whatever is owed beside it.
    expect(Number(v.eras.at(-1)!.ownersCapital)).toBe(10000000);
    expect((await balanced()).matches).toBe(true);
    onDay("2027-01-02");
    must(await pay(loan, 20000));
    must(await pay(goods, 36666.67));
    expect((await balanced()).matches).toBe(true);
    await sellAll(150000);
    must(await debts.waiveDebt(shop.slug, goods, fd({ amount: 6666.66, note: "নিজে বললেন", requestKey: key() })));
    must(await pay(goods, 30000));
    const r = await balanced();
    expect(r.matches).toBe(true);
    // 40,000 on the goods and 6,666.66 let go; a quarter of it is 11,666.665.
    const view = (await loadPool(shop.ws))!;
    expect(view.periods.at(-1)!.profit.lines.find((l) => l.key === "debtWaived")?.amount).toBe(BigInt(666666));
    expect((await shop.at(joined.id)).total).toBe(11666.67);
  });

  it("wear their own badge, tell their own story and print their own papers", async () => {
    await start(150000);
    const id = await murabaha();
    const loan = await borrow(50000);
    must(await pay(id, 110000));
    const [p] = await investorsOverview(shop.ws, lender);
    expect(p.badges.map((b) => b.text)).toEqual(["মুরাবাহা · শেষ", "কর্জে হাসানা"]);
    expect([p.debt, p.owed, p.net, p.working]).toEqual([50000, 0, 0, 0]);
    const h = (await historySlice(shop.ws, lender, { only: "debt" }))!;
    expect(h.rows.map((r) => [r.event, r.amount, r.owed])).toEqual([["DEBT_GOODS", 110000, 0], ["DEBT_RECEIVED", 50000, 0], ["DEBT_REPAID", -110000, 0]]);
    expect(h.rows.every((r) => h.numbers.get(r.contractId))).toBe(true);
    const papers = await prisma.contractDocument.findMany({ where: { workspaceId: shop.ws, debtId: { not: null } }, orderBy: { createdAt: "asc" } });
    expect(papers.map((x) => x.kind)).toEqual(["CONTRACT", "CONTRACT", "RECEIPT", "RECEIPT"]);
    const texts = papers.map((x) => JSON.stringify(openPaper(x.bodyEnc)));
    expect(texts[0]).toContain("১,১০,০০০");
    expect(texts[0]).toContain("জরিমানা বা বাড়তি টাকা যোগ হবে না");
    expect(texts[1]).toContain("এর বেশি কিছু নয়");
    expect(texts[3]).toContain("দেনা পুরো শেষ");
    expect(texts.join()).not.toMatch(/ইসলামিক|শরিয়াহ|undefined|NaN/);
    expect(await prisma.debt.count({ where: { id: loan, status: "OPEN" } })).toBe(1);
  });

  it("come back from a backup exactly as they were, and go with the workspace", async () => {
    await start(150000);
    const id = await murabaha();
    await borrow(50000);
    must(await pay(id, 36666.67));
    const seen = async () => ({ debt: await totalDebt(shop.ws), c: await ownersCapital(shop.ws), linked: await prisma.purchase.count({ where: { debtId: id } }), till: await treasuryBalance(shop.ws), papers: await prisma.contractDocument.count() });
    const before = await seen();
    const file = JSON.parse(JSON.stringify(await buildSnapshot(shop.ws))) as Snapshot;
    for (const mode of ["OVERWRITE", "MERGE"] as const) {
      await restoreSnapshot(shop.ws, file, mode);
      expect(await seen()).toEqual(before);
    }
    must(await pay(id, 73333.33));
    await prisma.workspace.delete({ where: { id: shop.ws } });
    expect(await prisma.debt.count()).toBe(0);
  });

  it("change no figure where there are none", async () => {
    await start(80000, 100);
    await shop.sell("2027-01-01", 5000);
    const plain = await businessCapitalSummary(shop.ws);
    expect(await ownersCapital(shop.ws)).toMatchObject(plain);
    expect(await ownersDistributable(shop.ws)).toMatchObject({ waived: 0, distributable: (await totalBusinessProfit(shop.ws)).distributableProfit });
    expect(await extraHoldings(shop.ws)).toEqual({ debts: 0, batchInvestors: 0 });
  });
});

describe("goods the lender has already bought", () => {
  const draftForm = (over: object = {}) => fd({
    investorId: lender, kind: "MURABAHA", productVariantId: toy, quantity: 300, cost: 100000, profit: 10000, count: 3, firstDue: "2027-02-01", everyDays: 30, ...over,
  });

  it("can't become other goods, or fewer of them", async () => {
    await start(100000);
    const id = await goodsDraft();
    for (const s of ["requestedDay", "boughtDay"]) must(await step(id, s));
    expect(await debts.saveDebt(shop.slug, id, draftForm({ quantity: 200 }))).toMatchObject({ ok: false });
    expect(await debts.saveDebt(shop.slug, id, draftForm({ productVariantId: shop.variant }))).toMatchObject({ ok: false });
    must(await debts.saveDebt(shop.slug, id, draftForm({ profit: 9000 })));
  });

  it("are sold once it is signed, so it is no draft again", async () => {
    await start(100000);
    const id = await goodsDraft();
    for (const s of ["requestedDay", "boughtDay", "possessedDay"]) must(await step(id, s));
    must(await debts.makeDebtReady(shop.slug, id, fd(READY)));
    must(await debts.signDebt(shop.slug, id, fd({ ...SIGN, signedDay: today() })));
    expect(await debts.reopenDebt(shop.slug, id)).toMatchObject({ ok: false });
    must(await debts.stockDebtGoods(shop.slug, id, fd({ day: today() })));
  });
});
