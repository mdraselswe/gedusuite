import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { resetDatabase } from "./harness";
import { buildDataset, type DatasetResult } from "../../scripts/demo/dataset";
import { computeFigures } from "./golden-figures";
import { businessCapitalSummary, partnerBalances, totalBusinessProfit } from "@/lib/finance";
import {
  balancesWithInvestors,
  investorEarmark,
  ownersCapital,
  ownersDistributable,
} from "@/lib/investors/owner-view";

/**
 * Golden Master: a fixed business, built through the real actions, whose money
 * figures are pinned in tests/golden/baseline.json.
 *
 *   yarn test:integration                      compare against the baseline
 *   UPDATE_GOLDEN=1 yarn test:integration      rewrite it (only on `main` code)
 *
 * The baseline was recorded from `main`. If this test fails on the upgrade
 * branch, a figure moved — which is exactly what must never happen.
 */
const BASELINE = resolve(process.cwd(), "tests/golden/baseline.json");

describe("golden master", () => {
  let result: DatasetResult;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-01T06:00:00.000Z"));
    await resetDatabase();
    result = await buildDataset({
      slug: "golden",
      workspaceName: "Golden Shop",
      startDay: "2026-07-15",
      days: 70,
      emailDomain: "golden.test",
      ordersPerDay: 2,
    });
  });
  afterAll(() => vi.useRealTimers());

  it("matches the recorded baseline to the paisa", async () => {
    const figures = await computeFigures(result.workspaceId, { from: "2026-08-01", to: "2026-09-15" });
    const text = JSON.stringify(figures, null, 2) + "\n";
    if (process.env.UPDATE_GOLDEN === "1" || !existsSync(BASELINE)) {
      mkdirSync(dirname(BASELINE), { recursive: true });
      writeFileSync(BASELINE, text);
      console.log("[golden] baseline written:", BASELINE);
      return;
    }
    const expected = JSON.parse(readFileSync(BASELINE, "utf8"));
    expect(JSON.parse(text)).toEqual(expected);
  });

  it("the owners' screens show the same figures while nobody has invested", async () => {
    const ws = result.workspaceId;
    const [balances, capital, profit] = await Promise.all([
      partnerBalances(ws), businessCapitalSummary(ws), totalBusinessProfit(ws),
    ]);
    expect((await balancesWithInvestors(ws)).partners).toEqual(balances);
    // Reading the ledger a second way, in owner-view, must be the same reading.
    expect((await balancesWithInvestors(ws, true)).partners).toEqual(balances);
    expect(await ownersCapital(ws)).toEqual({ ...capital, investorInvested: 0, investorSpend: 0, loans: 0 });
    expect(await ownersDistributable(ws)).toEqual({
      profit, investorShare: 0, waived: 0, found: 0, limit: null, distributable: profit.distributableProfit,
    });
    expect((await investorEarmark(ws)).total).toBe(0);
  });
});
