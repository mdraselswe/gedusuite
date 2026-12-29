import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { totalBusinessProfit, treasuryBalance } from "@/lib/finance";
import { createPartnerTxn } from "@/server/actions/partners";
import { createReturn, updateOrderStatus } from "@/server/actions/orders";
import { createInternalPurchase } from "@/server/actions/internal-purchases";
import { createStockAdjustment as adjustStock } from "@/server/actions/stock-adjustments";
import * as pools from "@/server/actions/investment-pools";
import * as investors from "@/server/actions/investors";
import * as settlements from "@/server/actions/settlements";
import { grossValuation, loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { shareBps } from "@/lib/investors/pool-valuation";
import { toPaisa } from "@/lib/investors/paisa";
import { investorEarmark, ownersDistributable } from "@/lib/investors/owner-view";
import { investorsOverview } from "@/lib/investors/load";
import { sliceHistory } from "@/lib/investors/history";
import { seeded } from "@/lib/investors/testkit";
import { actAs, fd, resetDatabase } from "./harness";
import { Shop, key, must, onDay } from "./investors-kit";

/** Phase 6: the edge cases of ৩.১০–৩.১২, one shop each. */
let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  shop = new Shop("edge");
  await shop.open("2027-01-01", 73493.79, 200);
});
afterAll(async () => {
  await actAs(null);
  vi.useRealTimers();
});

const agrees = async () => {
  const v = (await loadPool(shop.ws))!;
  const r = reconcileNow(v);
  expect({ matches: r.matches, unexplained: Number(r.unexplained) / 100, causes: r.causes }).toMatchObject({ matches: true });
  return v;
};
const exitOf = async (contractId: string, over: object = {}) => {
  must(await pools.giveExitNotice(shop.slug, contractId, fd({ ...over })));
  return (await prisma.investorExit.findFirstOrThrow({ where: { contractId }, orderBy: { createdAt: "desc" } })).id;
};
const leave = async (exitId: string, over: object) =>
  pools.settleExit(shop.slug, exitId, await shop.checks({ consent: "দুজনে মেনে নিলাম", ...over }));

describe("who carries what", () => {
  it("a second investor joins after a loss: the first's loss is still theirs to refill", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-05");
    must(await shop.spend("2027-01-05", 20000));
    expect((await shop.at(a.id)).capital).toBe(185374.44);
    onDay("2027-01-10");
    const early = await shop.sell("2027-01-10", 1000, false);
    const b = await shop.join("খ", 100000);
    onDay("2027-01-15");
    await shop.sell("2027-01-15", 40000);
    expect((await shop.at(a.id)).total).toBe(3175.35);
    expect((await shop.at(b.id)).total).toBe(5657.81);
    // An order from before the second one came goes wrong: not their loss.
    must(await updateOrderStatus(shop.slug, early, "CANCELLED", { deliveryCost: 1000, cancelledCollected: 0, goodsInTransit: false } as never));
    expect((await shop.at(b.id)).total).toBe(5657.81);
    expect((await shop.at(a.id)).total).toBe(2809.71);
    await agrees();
  });

  it("what began before the pool stays with the old owners, good or bad", async () => {
    const good = await shop.sell("2027-01-01", 500, false);
    const bad = await shop.sell("2027-01-01", 700, false);
    const a = await shop.join("ক", 200000);
    const before = await shop.at(a.id);
    onDay("2027-01-08");
    await shop.finish(good, 600);
    must(await updateOrderStatus(shop.slug, bad, "CANCELLED", { deliveryCost: 60, cancelledCollected: 0, goodsInTransit: false } as never));
    expect(await shop.at(a.id)).toEqual(before);
    // They were counted at what they'd have brought in; what they didn't is the owners'.
    expect((await shop.ownersNow()).undrawn + (await shop.ownersNow()).capital).toBeCloseTo(73493.79 + 1200 - 760, 2);
    await agrees();
  });

  it("an order taken in one cycle and finished in the next is counted once", async () => {
    const a = await shop.join("ক", 200000, { settlementEveryDays: 30 });
    onDay("2027-01-20");
    const slow = await shop.sell("2027-01-20", 3000, false);
    const done = await shop.sell("2027-01-20", 1000);
    onDay("2027-02-01");
    const first = await shop.close(a.id);
    expect(Number(first.poolProfit)).toBe(1000);
    onDay("2027-02-10");
    await shop.finish(slow, 3100);
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: done } });
    must(await createReturn(shop.slug, fd({ orderItemId: item.id, quantity: 1, refundAmount: 1100, reason: "ফেরত", goodsInTransit: "false" })));
    onDay("2027-03-03");
    const second = await shop.close(a.id);
    // The locked month stays as it was; the return comes off the next.
    expect(await prisma.investmentSettlement.findUniqueOrThrow({ where: { id: first.id } })).toEqual(first);
    expect([Number(second.poolProfit), Number(second.poolProfitChange)]).toEqual([3000, 2000]);
    const orders = (second.snapshot as { periods: { orders: { id: string; profit: number }[]; profit: number }[] }).periods[0];
    expect(orders.orders.filter((o) => o.id === slow)).toHaveLength(1);
    expect(orders.orders.reduce((s, o) => s + o.profit, 0)).toBe(orders.profit);
  });

  it("a delivered order nobody ever paid becomes a loss on its own day, once", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    const o = await shop.sell("2027-01-10", 1900, false);
    must(await updateOrderStatus(shop.slug, o, "DELIVERED"));
    expect(await pools.setDeliveredDay(shop.slug, fd({ orderId: o, day: "2027-01-05" }))).toMatchObject({ ok: false });
    must(await pools.setDeliveredDay(shop.slug, fd({ orderId: o, day: "2027-01-10" })));
    onDay("2027-03-01");
    expect((await shop.at(a.id)).total).toBe(0);
    onDay("2027-04-20");
    expect((await shop.at(a.id)).total).toBe(-73.13);
    await agrees();
    await shop.finish(o, 2000).catch(() => null);
    await prisma.order.findUniqueOrThrow({ where: { id: o } });
  });

  it("a partner's pocket money is owed back to them, and becomes capital only by consent", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.buy(30, "2027-01-10", { fundingSource: "PARTNER", paidByPartnerId: shop.partner });
    const v = await agrees();
    expect(v.books.partnerDue.get(shop.partner)).toBe(3000);
    expect((await shop.at(a.id)).total).toBe(0);
    const take = (amount: number) => createPartnerTxn(shop.slug, fd({ partnerId: shop.partner, type: "WITHDRAWAL", fromTreasury: "true", amount, date: "2027-01-10" }));
    expect(await take(3000.01)).toMatchObject({ ok: false, field: "amount" });
    must(await take(1000));
    const capital = async (kind: string, amount: number, over: object = {}) =>
      pools.changeOwnersCapital(shop.slug, await shop.checks({ kind, amount, consent: "সবাই মিলে রাজি", partnerId: shop.partner, ...over }));
    expect(await capital("DUE_TO_CAPITAL", 2000.01)).toMatchObject({ ok: false });
    expect(await capital("DUE_TO_CAPITAL", 2000, { consent: "" })).toMatchObject({ ok: false, field: "consent" });
    must(await capital("DUE_TO_CAPITAL", 2000));
    expect((await shop.ownersNow()).capital).toBe(75493.79);
    must(await capital("IN", 10000));
    must(await capital("OUT", 5000));
    expect((await shop.ownersNow()).capital).toBe(80493.79);
    expect(await capital("OUT", 80493.79)).toMatchObject({ ok: false });
    await agrees();
  });

  it("the owners' own costs, damage and a found shortage each land where they should", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 10000);
    must(await shop.spend("2027-01-10", 2000, "OWNER_COST"));
    expect((await shop.at(a.id)).total).toBe(3656.39);
    expect((await shop.ownersNow()).undrawn).toBe(4343.61);
    must(await shop.spend("2027-01-10", 1000, "OWNER_DRAW"));
    expect((await shop.ownersNow()).undrawn).toBe(3343.61);
    must(await adjustStock(shop.slug, fd({ productVariantId: shop.variant, type: "DAMAGED", quantity: 10, reason: "ভেঙেছে", date: "2027-01-10" })));
    expect((await shop.at(a.id)).total).toBe(3290.75);
    await agrees();
  });

  it("equipment is worth what is left of it on the way out", async () => {
    await shop.join("ক", 200000);
    must(await createInternalPurchase(shop.slug, fd({ itemName: "Camera", cost: 24000, quantity: 1, category: "EQUIPMENT", date: "2027-01-01", fundingSource: "TREASURY", spreadMonths: 24 })));
    onDay("2027-06-30");
    expect(grossValuation((await loadPool(shop.ws))!.books).prepaid).toBeCloseTo((24000 * 184) / 244, -3);
  });
});

describe("money in, and the way out", () => {
  it("instalments: only what has come counts, and a moved share needs a new signature", async () => {
    const c = await shop.contract("ক", 200000);
    await shop.sign(c.id);
    await shop.deposit(c.id, 50000);
    must(await shop.work(c.id));
    expect(await shop.at(c.id)).toMatchObject({ capital: 50000 });
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 30000);
    await shop.deposit(c.id, 150000);
    must(await shop.work(c.id));
    expect(await shop.at(c.id)).toMatchObject({ capital: 200000 });
    await agrees();
    // The owners put in a lot more: what the next one signed for is no longer true.
    const d = await shop.contract("খ", 100000);
    await shop.sign(d.id);
    await shop.deposit(d.id, 100000);
    const capital = await pools.changeOwnersCapital(shop.slug, await shop.checks({ kind: "IN", amount: 50000, consent: "সবাই মিলে রাজি", partnerId: shop.partner }));
    must(capital);
    const till = await treasuryBalance(shop.ws);
    const before = await ownersDistributable(shop.ws);
    expect(await shop.work(d.id)).toMatchObject({ ok: false, error: expect.stringContaining("আবার সই") });
    expect(await treasuryBalance(shop.ws)).toBe(till);
    must(await investors.returnHeldMoney(shop.slug, d.id, fd({ amount: 100000, date: "2027-01-10", requestKey: key() })));
    expect(await treasuryBalance(shop.ws)).toBe(till - 100000);
    expect(await ownersDistributable(shop.ws)).toEqual(before);
  });

  it("takes part of it out: profit first, then capital, and the ratio follows", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 20000);
    const exit = await exitOf(a.id, { partialAmount: 50000 });
    must(await leave(exit, {}));
    expect(await shop.at(a.id)).toMatchObject({ capital: 157312.78, undrawn: 0 });
    const p = await prisma.poolPeriod.findFirstOrThrow({ orderBy: { seq: "desc" }, include: { shares: true } });
    expect(shareBps(toPaisa(p.shares[0].capital.toString()), toPaisa(p.shares[0].capital.toString()) + toPaisa(p.ownersCapital.toString()))).toBe(6816);
    const [seen] = await investorsOverview(shop.ws);
    expect(seen.owed).toBe(157312.78);
    await agrees();
  });

  it("profit left to grow: both sides or only theirs, and never without consent", async () => {
    const a = await shop.join("ক", 200000, { payoutMode: "REINVEST" });
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 30000);
    const go = async (over: object) => pools.reinvestProfit(shop.slug, a.id, await shop.checks({ amount: 10969.17, consent: "হোয়াটসঅ্যাপে লিখে দিলেন", ...over }));
    expect(await go({ consent: "" })).toMatchObject({ ok: false, field: "consent" });
    expect(await go({ amount: 10969.18 })).toMatchObject({ ok: false });
    must(await go({ ownersAmount: 19030.83 }));
    const at = await shop.at(a.id);
    expect(at).toMatchObject({ capital: 210969.17, undrawn: 0 });
    expect((await shop.ownersNow()).capital).toBe(92524.62);
    expect(shareBps(toPaisa(210969.17), toPaisa(210969.17 + 92524.62))).toBe(6951);
    expect((await investorsOverview(shop.ws))[0].owed).toBe(210969.17);
    await agrees();
  });

  it("saved-up profit is paid on its day, or at the end of a cycle if they ask", async () => {
    const a = await shop.join("ক", 200000, { payoutMode: "ACCUMULATE", settlementEveryDays: 90, payoutEveryDays: 180 });
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 30000);
    onDay("2027-04-02");
    const one = await shop.close(a.id);
    expect([Number(one.due), one.isPayoutDay]).toEqual([0, false]);
    expect((await investorEarmark(shop.ws)).undrawn).toBe(10969.17);
    must(await shop.pay(one.id, 969.17));
    must(await investors.changeTerms(shop.slug, a.id, fd({ settlementEveryDays: 45, payoutMode: "PAY_EACH", lockInDays: 0, exitNoticeDays: 0, consent: "লিখিত সম্মতি আছে" })));
    await shop.signLast(a.id);
    onDay("2027-07-01");
    const two = await shop.close(a.id);
    // Changed terms begin with the cycle after the one that was running.
    expect([two.asOfDay, Number(two.due)]).toEqual(["2027-06-30", 10000]);
    expect(await shop.pay(one.id, 1)).toMatchObject({ ok: false });
    onDay("2027-08-15");
    expect((await shop.close(a.id)).asOfDay).toBe("2027-08-14");
  });

  it("an advance comes off what is earned next", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    const order = await shop.sell("2027-01-10", 30000, false);
    must(await pools.payAdvance(shop.slug, a.id, fd({ amount: 5000, date: "2027-01-10", requestKey: key() })));
    expect(await shop.at(a.id)).toMatchObject({ capital: 195000, undrawn: 0 });
    await shop.finish(order, 30100);
    expect(await shop.at(a.id)).toMatchObject({ capital: 200000, undrawn: 5969.17 });
    await agrees();
  });

  it("a price fixed and paid in parts: later losses are not theirs, one last correction is", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    const o = await shop.sell("2027-01-10", 20000);
    onDay("2027-01-20");
    const exit = await exitOf(a.id);
    await shop.agreeRoute(exit, "INSTALMENTS");
    must(await leave(exit, { route: "INSTALMENTS" }));
    expect((await investorEarmark(shop.ws)).exitDue).toBe(207312.78);
    const pay = (amount: number) => pools.payExit(shop.slug, exit, fd({ amount, date: "2027-01-20", requestKey: key() }));
    must(await pay(100000));
    onDay("2027-01-25");
    must(await shop.spend("2027-01-25", 9000));
    expect((await investorEarmark(shop.ws)).exitDue).toBe(107312.78);
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o } });
    must(await createReturn(shop.slug, fd({ orderItemId: item.id, quantity: 1, refundAmount: 20100, reason: "ফেরত", goodsInTransit: "false" })));
    expect((await investorEarmark(shop.ws)).exitDue).toBe(107312.78);
    must(await pools.finaliseExit(shop.slug, exit));
    expect(await pools.finaliseExit(shop.slug, exit)).toMatchObject({ ok: false });
    expect((await investorEarmark(shop.ws)).exitDue).toBe(100000);
    await agrees();
    must(await pay(100000));
    must(await pools.closeExit(shop.slug, exit, fd({ releaseDay: "2027-01-25" })));
    expect((await investorsOverview(shop.ws))[0]).toMatchObject({ owed: 0, net: 0 });
    const o2 = await ownersDistributable(shop.ws);
    expect(o2.distributable).toBeCloseTo((await totalBusinessProfit(shop.ws)).netProfit, 2);
  });

  it("selling down: the part still in keeps sharing the loss", async () => {
    const a = await shop.join("ক", 200000);
    const exit = await exitOf(a.id);
    onDay("2027-01-10");
    must(await leave(exit, { route: "SELL_DOWN", amount: 100000 }));
    onDay("2027-01-11");
    must(await shop.spend("2027-01-11", 10000));
    const left = (await shop.at(a.id)).value;
    expect(left).toBe(Math.round((100000 - (10000 * 100000) / 173493.79) * 100) / 100);
    must(await leave(exit, { amount: 999999 }));
    const paid = await prisma.investorTxn.aggregate({ where: { type: { in: ["CAPITAL_RETURN", "EXIT_PAID"] } }, _sum: { amount: true } });
    expect(Number(paid._sum.amount)).toBe(100000 + left);
    must(await pools.finaliseExit(shop.slug, exit));
    must(await pools.closeExit(shop.slug, exit, fd({ releaseDay: "2027-01-11" })));
    expect((await investorsOverview(shop.ws))[0].owed).toBe(0);
  });

  it("somebody else buys the part: no cash moves", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 20000);
    // Signed as taking the seller's place, not as coming in beside them.
    const b = await shop.contract("খ", 207312.78, { replacesId: a.id });
    await shop.sign(b.id);
    const till = await treasuryBalance(shop.ws);
    const exit = await exitOf(a.id);
    must(await leave(exit, { route: "TRANSFER", buyerContractId: b.id }));
    expect(await treasuryBalance(shop.ws)).toBe(till);
    expect(await shop.at(b.id)).toMatchObject({ capital: 207312.78, undrawn: 0 });
    must(await pools.finaliseExit(shop.slug, exit));
    must(await pools.closeExit(shop.slug, exit, fd({ releaseDay: "2027-01-10" })));
    expect(await prisma.investmentPool.count({ where: { openKey: { not: null } } })).toBe(1);
    await agrees();
  });

  it("a lock-in holds until both sides agree to lift it, and notice is waited out", async () => {
    const a = await shop.join("ক", 200000, { lockInDays: 180, exitNoticeDays: 60 });
    onDay("2027-02-01");
    expect(await pools.giveExitNotice(shop.slug, a.id, fd({}))).toMatchObject({ ok: false, field: "earlyConsent" });
    onDay("2027-07-01");
    const exit = await exitOf(a.id);
    expect((await prisma.investorExit.findUniqueOrThrow({ where: { id: exit } })).readyDay).toBe("2027-08-30");
    expect(await leave(exit, { route: "CASH" })).toMatchObject({ ok: false });
    must(await pools.cancelExitNotice(shop.slug, exit));
    await prisma.investmentContract.update({ where: { id: a.id }, data: { startDay: "2027-06-01" } });
    const now = await exitOf(a.id, { earlyConsent: "অসুস্থতা, দুজনে রাজি" });
    expect((await prisma.investorExit.findUniqueOrThrow({ where: { id: now } })).readyDay).toBe("2027-07-01");
  });

  it("two investors on two calendars don't touch each other's figures", async () => {
    const a = await shop.join("ক", 100000, { settlementEveryDays: 30 });
    const b = await shop.join("খ", 100000, { settlementEveryDays: 45, payoutMode: "ACCUMULATE" });
    onDay("2027-01-20");
    await shop.sell("2027-01-20", 9000);
    onDay("2027-02-16");
    const before = await shop.at(b.id);
    const s = await shop.close(a.id);
    must(await shop.pay(s.id, Number(s.due)));
    expect(await shop.at(b.id)).toEqual(before);
    expect(Number((await shop.close(b.id)).entitled)).toBe(before.total);
    await agrees();
  });
});

describe("months of ordinary trading", () => {
  it("a random year: ledger, shelf, history and owners all come to the same", async () => {
    const r = seeded(20270101);
    const a = await shop.join("ক", 150000, { settlementEveryDays: 30, payoutMode: "PAY_EACH" });
    let b: { id: string } | null = null;
    const open: { id: string; total: number }[] = [];
    for (let i = 1; i <= 45; i++) {
      const day = new Date(Date.UTC(2027, 0, 2 + i * 4)).toISOString().slice(0, 10);
      onDay(day);
      if (i % 6 === 1) await shop.buy(r.int(20, 60), day);
      const profit = r.int(-40, 900);
      const q = r.int(1, 4);
      const id = await shop.sell(day, profit * q, false, q);
      open.push({ id, total: (100 + profit) * q });
      if (r.chance(0.6)) {
        const o = open.splice(r.int(0, open.length - 1), 1)[0];
        await shop.finish(o.id, o.total);
        if (r.chance(0.2)) {
          const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id } });
          must(await createReturn(shop.slug, fd({ orderItemId: item.id, quantity: 1, refundAmount: Number(item.unitPrice), reason: "ফেরত", goodsInTransit: "false" })));
        }
      } else if (r.chance(0.3)) {
        const o = open.splice(0, 1)[0];
        must(await updateOrderStatus(shop.slug, o.id, "CANCELLED", { deliveryCost: r.int(0, 80), cancelledCollected: 0, goodsInTransit: false } as never));
      }
      if (r.chance(0.3)) must(await shop.spend(day, r.int(50, 900)));
      if (i === 14) b = await shop.join("খ", 80000);
      if (i % 9 === 0) {
        while ((await settlements.closeCycle(shop.slug, a.id)).ok);
        const s = await prisma.investmentSettlement.findFirstOrThrow({ where: { contractId: a.id }, orderBy: { cycle: "desc" } });
        // A cycle closed by taking money out was agreed to on the spot.
        const sent = await settlements.recordSent(shop.slug, s.id, fd({ sentVia: "WhatsApp", sentTo: "01700000000", sentDay: day, sentRef: "msg" }));
        if (sent.ok) must(await settlements.recordAnswer(shop.slug, s.id, fd({ answer: "ACCEPTED", answerVia: "ফোনে" })));
        const can = Math.min((await shop.at(a.id)).undrawn, (s.snapshot as { payable: number }).payable);
        if (can > 0) must(await shop.pay(s.id, can));
        await agrees();
      }
      if (i === 30) while ((await settlements.closeCycle(shop.slug, a.id)).ok);
      if (i === 30) must(await leave(await exitOf(a.id, { partialAmount: 20000 }), {}));
    }
    const v = await agrees();
    // Close both as of today, so the history has everything in it.
    const people = await investorsOverview(shop.ws);
    for (const [c, p] of [[a, people[0]], [b!, people[1]]] as const) {
      const last = await prisma.investmentSettlement.findFirst({ where: { contractId: c.id }, orderBy: { cycle: "desc" } });
      const at = v.standing.contracts.get(c.id)!;
      const since = Number(at.total) / 100 - Number(last?.entitled ?? 0);
      expect(p.owed + since).toBeCloseTo(Number(at.value) / 100, 2);
      const cut = sliceHistory(p.history, { from: "2027-03-01", to: "2027-05-01" });
      expect(cut.opening + cut.rows.reduce((n, x) => n + x.change, 0)).toBeCloseTo(cut.closing, 2);
    }
    const all = [...v.standing.contracts.values()].reduce((n, c) => n + Number(c.total), 0) + Number(v.standing.owners.entitled);
    expect(all).toBe(Number(v.standing.profit));
  }, 180_000);
});
