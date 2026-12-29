import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { prisma } from "@/lib/prisma";
import { totalBusinessProfit } from "@/lib/finance";
import * as pools from "@/server/actions/investment-pools";
import { loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { investorsOverview } from "@/lib/investors/load";
import { ownersDistributable } from "@/lib/investors/owner-view";
import { actAs, fd, resetDatabase } from "./harness";
import { computeFigures } from "./golden-figures";
import { Shop, must, onDay } from "./investors-kit";

/**
 * Phase 8: a year with two investors, one of whom leaves early.
 *
 * The figures here were worked out from the guide's rules with plain fractions,
 * away from this app's code, before the test was run:
 *
 *   shares    A alone 200,000 / 273,493.79; with B 200,000 and 100,000 / 373,493.79
 *   A (50%)   (30,000 x 73.13% - 10,000 x 53.55% + 20,000 x 53.55% + 40,000 x 73.13%) / 2
 *   B (40%)   (-10,000 + 20,000) x 26.77% x 40%
 *
 * Everything the app then shows is pinned in tests/golden/investors.json. The
 * file is written only when it is missing; nothing rewrites it.
 */
const GOLDEN = resolve(process.cwd(), "tests/golden/investors.json");
const A = [10969.17, 8291.75, 13646.59, 28272.15];
const B = [-2677.42, 1070.97];

describe("a year's rehearsal", () => {
  const shop = new Shop("rehearsal");
  let a: { id: string; investorId: string };
  let b: { id: string; investorId: string };

  beforeAll(async () => {
    await resetDatabase();
    await shop.open("2027-01-01", 73493.79, 300);
  });
  afterAll(async () => {
    await actAs(null);
    vi.useRealTimers();
  });

  const cycle = async (c: { id: string }, day: string, entitled: number, due: number) => {
    onDay(day);
    const s = await shop.close(c.id);
    expect([Number(s.entitled), Number(s.due)]).toEqual([entitled, due]);
    return s;
  };
  const result = async (day: string, amount: number) => {
    onDay(day);
    if (amount < 0) must(await shop.spend(day, -amount));
    else await shop.sell(day, amount);
  };

  it("pays both of them what the hand calculation says, cycle by cycle", async () => {
    a = await shop.join("আব্দুর রহমান", 200000);
    await result("2027-01-10", 30000);
    const a1 = await cycle(a, "2027-04-02", A[0], A[0]);
    must(await shop.pay(a1.id, A[0]));

    b = await shop.join("বিলকিস", 100000, { ratePercent: 40 });
    await result("2027-04-10", -10000);
    await cycle(a, "2027-07-01", A[1], 0);
    await cycle(b, "2027-07-02", B[0], 0);

    await result("2027-07-10", 20000);
    const a3 = await cycle(a, "2027-09-29", A[2], 2677.42);
    must(await shop.pay(a3.id, 2677.42));
    await cycle(b, "2027-09-30", B[1], B[1]);

    must(await pools.giveExitNotice(shop.slug, b.id, fd({})));
    const exit = await prisma.investorExit.findFirstOrThrow({ where: { contractId: b.id } });
    must(await pools.settleExit(shop.slug, exit.id, await shop.checks({ route: "CASH", consent: "দুজনে মেনে নিলাম" })));
    must(await pools.finaliseExit(shop.slug, exit.id));
    must(await pools.closeExit(shop.slug, exit.id, fd({ releaseDay: "2027-09-30" })));

    await result("2027-10-10", 40000);
    const a4 = await cycle(a, "2027-12-28", A[3], 14625.56);
    must(await shop.pay(a4.id, 14625.56));
  });

  it("leaves nothing over and nothing missing", async () => {
    const got = async (id: string) =>
      Number((await prisma.investorTxn.aggregate({ where: { contractId: id, type: { in: ["PROFIT_PAID", "EXIT_PAID"] } }, _sum: { amount: true } }))._sum.amount);
    expect(await got(a.id)).toBe(A[3]);
    expect(await got(b.id)).toBe(101070.97);
    expect((await shop.ownersNow()).entitled).toBe(50656.88);
    // The app's own profit has never counted an expense typed straight into the
    // treasury; the pool does. That is the 10,000 between the two.
    expect((await totalBusinessProfit(shop.ws)).netProfit - 10000).toBeCloseTo(50656.88 + A[3] + B[1], 2);
    expect(reconcileNow((await loadPool(shop.ws))!)).toMatchObject({ matches: true, unexplained: BigInt(0) });
  });

  it("shows exactly what it showed when this was recorded", async () => {
    const people = await investorsOverview(shop.ws);
    const settlements = await prisma.investmentSettlement.findMany({ orderBy: [{ asOfDay: "asc" }], include: { contract: { select: { number: true } } } });
    // Debts came later: with none of them this is nothing, and the recording never had it.
    // So did stock found again.
    const { waived, found, ...owners } = await ownersDistributable(shop.ws);
    expect([waived, found]).toEqual([0, 0]);
    const text = JSON.stringify({
      figures: await computeFigures(shop.ws, { from: "2027-04-01", to: "2027-09-30" }),
      owners,
      people: people.map((p) => ({
        name: p.name, badges: p.badges.map((x) => x.text), owed: p.owed, net: p.net, working: p.working,
        history: p.history.map((h) => [h.day, h.event, h.amount, h.owed]),
      })).sort((x, y) => x.name.localeCompare(y.name)),
      settlements: settlements.map((s) => [
        s.contract.number, s.cycle, s.asOfDay, ...[s.poolProfit, s.entitled, s.refilled, s.profitPart, s.lossPart, s.due, s.value].map(Number),
      ]),
    }, null, 2) + "\n";
    if (!existsSync(GOLDEN)) {
      writeFileSync(GOLDEN, text);
      throw new Error("tests/golden/investors.json was missing and has been written. Check it, then run again.");
    }
    expect(JSON.parse(text)).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
  });
});
