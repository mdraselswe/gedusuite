import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { totalBusinessProfit, treasuryBalance } from "@/lib/finance";
import { createDistribution } from "@/server/actions/distributions";
import { createPartnerTxn } from "@/server/actions/partners";
import { createInternalPurchase } from "@/server/actions/internal-purchases";
import * as pools from "@/server/actions/investment-pools";
import * as settlements from "@/server/actions/settlements";
import { investorEarmark, ownersDistributable } from "@/lib/investors/owner-view";
import { loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { investorsOverview } from "@/lib/investors/load";
import { contractForCycle, readPoolNow } from "@/lib/investors/pool-write";
import { contractState, poolScreen } from "@/lib/investors/screen";
import { refreshInvestorReminders } from "@/lib/investors/reminders";
import { whatIf } from "@/lib/investors/pool-valuation";
import { fromPaisa, toPaisa } from "@/lib/investors/paisa";
import { actAs, fd, resetDatabase } from "./harness";
import { Shop, key, must, onDay } from "./investors-kit";

/**
 * Phase 6, start to finish through the real actions: the ২ লাখ example of
 * ৩.১০ and ৩.১১, four ninety-day cycles, to the paisa.
 */
describe("a pool of mixed money", () => {
  const shop = new Shop("pool");
  let a: { id: string; investorId: string };
  const closed: string[] = [];

  beforeAll(async () => {
    await resetDatabase();
    await shop.open("2027-01-01", 73493.79, 300);
  });
  afterAll(async () => {
    await actAs(null);
    vi.useRealTimers();
  });

  it("stops at every reason not to trust the valuation, and writes nothing", async () => {
    a = await shop.contract("আব্দুর রহমান", 200000);
    await shop.sign(a.id);
    await shop.deposit(a.id, 200000);
    const till = await treasuryBalance(shop.ws);
    const no = async (over: object, text: string) =>
      expect(await shop.work(a.id, over)).toMatchObject({ ok: false, error: expect.stringContaining(text) });
    await no({ stockCounted: "" }, "স্টক");
    await no({ treasuryCounted: till - 1 }, "ট্রেজারি");
    await no({ [`count:${shop.variant}`]: 299 }, "স্টক");
    const pending = await shop.sell("2027-01-01", 100, false);
    await prisma.order.update({ where: { id: pending }, data: { status: "PENDING" } });
    await no({}, "Pending");
    await prisma.order.delete({ where: { id: pending } });
    expect(await prisma.investmentPool.count()).toBe(0);
    expect(await treasuryBalance(shop.ws)).toBe(till);
  });

  it("opens at 73.13%, once, however many times it is pressed", async () => {
    const [x, y] = await Promise.all([shop.work(a.id), shop.work(a.id)]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    const pool = await prisma.investmentPool.findFirstOrThrow({ include: { periods: { include: { shares: true } } } });
    expect(pool.periods).toHaveLength(1);
    expect(Number(pool.periods[0].ownersCapital)).toBe(73493.79);
    expect(pool.periods[0].fromDay).toBe("2027-01-02");
    const c = await prisma.investmentContract.findUniqueOrThrow({ where: { id: a.id } });
    expect(c).toMatchObject({ status: "ACTIVE", signedShareBps: 7313, startDay: "2027-01-01", endDay: "2027-12-27" });
    expect(await shop.at(a.id)).toEqual({ total: 0, undrawn: 0, capital: 200000, value: 200000 });
  });

  it("counts only finished orders, and shows the owners the cautious figure", async () => {
    onDay("2027-01-10");
    const id = await shop.sell("2027-01-10", 30000, false);
    expect((await shop.at(a.id)).total).toBe(0);
    const o = await ownersDistributable(shop.ws);
    expect(o.investorShare).toBe(10969.17);
    expect(o.distributable).toBe(0);
    await shop.finish(id, 30100);
    expect((await shop.at(a.id)).total).toBe(10969.17);
    expect((await shop.ownersNow()).entitled).toBe(19030.83);
    expect(o.investorShare + (await shop.ownersNow()).entitled).toBeCloseTo((await totalBusinessProfit(shop.ws)).netProfit, 2);
  });

  it("the screens say the same as the engine, and the calculator the same as both", async () => {
    const now = await readPoolNow(shop.ws);
    const p = await poolScreen(now);
    expect(p.problems).toEqual([]);
    expect(p.reconcile).toMatchObject({ matches: true, unexplained: 0 });
    expect(p.lines.reduce((n, l) => n + Math.round(l.amount * 100), 0)).toBe(Math.round(p.total * 100));
    expect(p.people[0]).toMatchObject({ capital: 200000, undrawn: 10969.17, shareBps: 7313 });
    expect(p.capital.owners).toBe(73493.79);
    expect(p.risk.need).toBe(210969.17);
    const guess = whatIf({
      ownersCapital: toPaisa(73493.79), others: [], amount: toPaisa(200000), rate: { of: "OWN", bps: 5000 }, monthlyProfit: toPaisa(30000),
    });
    expect([guess.investor, guess.owners].map(fromPaisa)).toEqual([10969.17, 19030.83]);
    const c = await contractState(now, (await contractForCycle(shop.ws, a.id))!);
    expect(c).toMatchObject({ live: true, value: 210969.17, estimate: 10969.17, next: { day: "2027-04-01", late: false } });
  });

  it("reminds a week ahead, once, and again when late, without naming anybody", async () => {
    const all = () => prisma.notification.findMany({ where: { workspaceId: shop.ws, dedupeKey: { startsWith: "investor-cycle:" } } });
    await refreshInvestorReminders(shop.ws, "2027-03-24");
    expect(await all()).toHaveLength(0);
    await refreshInvestorReminders(shop.ws, "2027-03-25");
    await prisma.notification.updateMany({ data: { read: true } });
    await refreshInvestorReminders(shop.ws, "2027-04-01");
    const [soon] = await all();
    expect(soon.read).toBe(true);
    expect(soon.message).not.toContain("আব্দুর");
    await refreshInvestorReminders(shop.ws, "2027-04-02");
    const late = await all();
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ read: false, dedupeKey: expect.stringContaining(":late") });
  });

  it("keeps the owners off the investors' money", async () => {
    const give = (amount: number) => createDistribution(shop.slug, fd({ amount, date: "2027-01-10", confirmBeyondProfit: "true" }));
    expect(await give(19030.84)).toMatchObject({ ok: false });
    expect(await createPartnerTxn(shop.slug, fd({ partnerId: shop.partner, type: "DEPOSIT_TO_TREASURY", amount: 5, date: "2027-01-10" }))).toMatchObject({ ok: false });
    expect(await createPartnerTxn(shop.slug, fd({ partnerId: shop.partner, type: "WITHDRAWAL", fromTreasury: "true", amount: 5, date: "2027-01-10" }))).toMatchObject({ ok: false });
    expect((await investorEarmark(shop.ws)).undrawn).toBe(10969.17);
  });

  it("asks what a hand-written entry was, and spreads big equipment", async () => {
    expect(await shop.spend("2027-01-10", 10, "")).toMatchObject({ ok: false, field: "poolKind" });
    const buy = (cost: number, spreadMonths?: number) =>
      createInternalPurchase(shop.slug, fd({ itemName: "Printer", cost, quantity: 1, category: "EQUIPMENT", date: "2027-01-10", fundingSource: "TREASURY", spreadMonths }));
    expect(await buy(5000)).toMatchObject({ ok: false, field: "spreadMonths" });
    must(await buy(4999.99));
    must(await buy(5000, 24));
    await prisma.treasuryEntry.deleteMany({ where: { internalPurchaseId: { not: null } } });
    await prisma.internalPurchase.deleteMany();
  });

  it("won't close a cycle before its day, or pay before the statement is answered", async () => {
    expect(await settlements.closeCycle(shop.slug, a.id)).toMatchObject({ ok: false });
    onDay("2027-04-01");
    expect(await settlements.closeCycle(shop.slug, a.id)).toMatchObject({ ok: false }); // the day itself isn't over
    onDay("2027-04-02");
    const both = await Promise.all([settlements.closeCycle(shop.slug, a.id), settlements.closeCycle(shop.slug, a.id)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    const s = await prisma.investmentSettlement.findFirstOrThrow();
    expect(s).toMatchObject({ cycle: 1, asOfDay: "2027-04-01" });
    expect([s.entitled, s.profitPart, s.due, s.poolProfit].map(Number)).toEqual([10969.17, 10969.17, 10969.17, 30000]);
    closed.push(s.id);

    expect(await shop.pay(s.id, 1)).toMatchObject({ ok: false });
    expect(await settlements.recordSent(shop.slug, s.id, fd({ sentVia: "WhatsApp", sentTo: "017", sentDay: "2027-04-02" }))).toMatchObject({ ok: false, field: "sentRef" });
    must(await settlements.recordSent(shop.slug, s.id, fd({ sentVia: "WhatsApp", sentTo: "01700000000", sentDay: "2027-04-02", sentRef: "msg" })));
    must(await settlements.recordAnswer(shop.slug, s.id, fd({ answer: "DISPUTED", disputedAmount: 969.17, disputeReason: "একটা খরচ নিয়ে", answerVia: "ফোনে" })));
    expect(await shop.pay(s.id, 1)).toMatchObject({ ok: false });
    onDay("2027-04-09"); // seven days run from the day after sending
    expect(await shop.pay(s.id, 1)).toMatchObject({ ok: false });
    onDay("2027-04-10");
    expect(await shop.pay(s.id, 10000.01)).toMatchObject({ ok: false });
    must(await shop.pay(s.id, 10000));
    must(await settlements.resolveDispute(shop.slug, s.id, fd({ resolution: "হিসাব দেখে মেনে নিলেন" })));
    must(await shop.pay(s.id, 969.17));
    expect(await shop.pay(s.id, 0.01)).toMatchObject({ ok: false });
    expect(await prisma.investmentSettlement.findUniqueOrThrow({ where: { id: s.id } })).toEqual(s);
  });

  it("goes through a loss, its refill and a profit exactly as ৩.১১ says", async () => {
    // [day of trade, result, day after the cycle, change, entitled, paid]
    const cycles = [
      ["2027-05-01", -10000, "2027-07-01", -3656.39, 7312.78, 0],
      ["2027-07-10", 20000, "2027-09-29", 7312.78, 14625.56, 3656.39],
      ["2027-10-10", 40000, "2027-12-28", 14625.56, 29251.12, 14625.56],
    ] as const;
    for (const [on, result, after, change, entitled, paid] of cycles) {
      onDay(on);
      if (result < 0) must(await shop.spend(on, -result));
      else await shop.sell(on, result);
      onDay(after);
      const s = await shop.close(a.id);
      expect([Number(s.entitled) - Number(s.previousEntitled), Number(s.entitled), Number(s.due)].map((n) => Math.round(n * 100) / 100))
        .toEqual([change, entitled, paid]);
      if (paid) must(await shop.pay(s.id, paid));
      expect((await shop.at(a.id)).undrawn).toBe(0);
      closed.push(s.id);
    }
    const paid = await prisma.investorTxn.aggregate({ where: { type: "PROFIT_PAID" }, _sum: { amount: true } });
    expect(Number(paid._sum.amount)).toBe(29251.12);
    expect(await settlements.closeCycle(shop.slug, a.id)).toMatchObject({ ok: false });
  });

  it("the shelf and the ledger agree, and the history tells the same story", async () => {
    const v = (await loadPool(shop.ws))!;
    const r = reconcileNow(v);
    expect(r).toMatchObject({ matches: true, unexplained: BigInt(0) });
    const [seen] = await investorsOverview(shop.ws);
    expect(seen.owed).toBe((await shop.at(a.id)).value);
    expect(seen.net).toBe(29251.12);
  });

  it("lets them leave with exactly what is theirs, and nothing is left owing", async () => {
    must(await pools.giveExitNotice(shop.slug, a.id, fd({})));
    const exit = await prisma.investorExit.findFirstOrThrow();
    must(await pools.settleExit(shop.slug, exit.id, await shop.checks({ route: "CASH", consent: "দুজনে বসে মেনে নিলাম" })));
    const paid = await prisma.investorTxn.findFirstOrThrow({ where: { type: "EXIT_PAID" } });
    expect(Number(paid.amount)).toBe(200000);
    expect(await pools.closeExit(shop.slug, exit.id, fd({ releaseDay: "2027-12-28" }))).toMatchObject({ ok: false });
    must(await pools.finaliseExit(shop.slug, exit.id));
    must(await pools.closeExit(shop.slug, exit.id, fd({ releaseDay: "2027-12-28" })));
    expect(await prisma.investmentPool.count({ where: { openKey: { not: null } } })).toBe(0);
    expect((await investorEarmark(shop.ws)).total).toBe(0);
    const [seen] = await investorsOverview(shop.ws);
    expect(seen).toMatchObject({ owed: 0, live: false, working: 0 });
    // What the owners have to hand out is all the profit less what the investor had.
    const o = await ownersDistributable(shop.ws);
    expect(o.investorShare).toBe(29251.12);
    expect(o.distributable).toBeCloseTo((await totalBusinessProfit(shop.ws)).netProfit - 29251.12, 2);
    void key;
  });
});
