import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { buildSnapshot, restoreSnapshot, type Snapshot } from "@/lib/backup";
import { deleteTreasuryEntry } from "@/server/actions/treasury";
import { spendingForRange } from "@/lib/spending";
import { actAs, createUser, createWorkspaceWithOwner, resetDatabase } from "./harness";

/** Phase 3: the tables hold, travel in a backup, and stay out of the books. */
const day = "2027-01-01";

async function fill(workspaceId: string, tag = "") {
  const own = { workspaceId };
  const investor = await prisma.investor.create({
    data: { ...own, name: `A${tag}`, nationalIdEnc: "iv:tag:data" },
  });
  const pool = await prisma.investmentPool.create({
    data: { ...own, openKey: workspaceId, startDay: day, profitBefore: -1305.33 },
  });
  const period = await prisma.poolPeriod.create({
    data: {
      ...own, poolId: pool.id, seq: 1, fromDay: day, reason: "start",
      ownersCapital: 73493.79, ownersBase: 73493.79, ownersTaken: 0,
      valuation: { lines: [] }, valuationTotal: 73493.79,
    },
  });
  const contract = await prisma.investmentContract.create({
    data: {
      ...own, investorId: investor.id, poolId: pool.id, number: "T-INV-2027-001", year: 2027, serial: 1,
      kind: "POOL_MUDARABA", status: "ACTIVE", capital: 200000, profitShareOfOwnBps: 5000, termDays: 365,
      terms: { create: { ...own } },
      documents: { create: { ...own, kind: "CONTRACT", number: "T-INV-2027-001", bodyEnc: "x:y:z" } },
      exits: { create: { ...own, noticeDay: day, readyDay: day } },
    },
  });
  await prisma.poolPeriodShare.create({
    data: { ...own, periodId: period.id, contractId: contract.id, capital: 200000, base: 200000, rateBps: 5000 },
  });
  await prisma.ownerCapitalEvent.create({
    data: { ...own, poolId: pool.id, periodId: period.id, kind: "IN", amount: 1, day, consent: "ok" },
  });
  await prisma.poolEntryTag.create({ data: { ...own, entity: "TREASURY", entityId: "x", kind: "EXPENSE" } });
  await prisma.badDebtDate.create({ data: { ...own, orderId: `order${tag}`, day } });
  const settlement = await prisma.investmentSettlement.create({
    data: {
      ...own, contractId: contract.id, cycle: 1, asOfDay: day, poolProfit: 30000, poolProfitChange: 30000,
      entitled: 10969.17, previousEntitled: 0, profitPart: 10969.17, taken: 0, due: 10969.17,
      payoutMode: "PAY_EACH", isPayoutDay: true, value: 210969.17, snapshot: { eras: [] },
      ack: { create: { ...own, sentVia: "WhatsApp", sentTo: "01", sentDay: day, sentRef: "r", disputeDays: 7 } },
    },
  });
  const move = (type: "CAPITAL_IN" | "PROFIT_PAID", amount: number) =>
    prisma.investorTxn.create({
      data: {
        ...own, investorId: investor.id, contractId: contract.id, type, amount, date: new Date(`${day}T06:00:00Z`), day,
        periodId: period.id, settlementId: type === "PROFIT_PAID" ? settlement.id : null,
        treasuryEntry: {
          create: { ...own, type: type === "CAPITAL_IN" ? "IN" : "OUT", amount, source: "Investor", date: new Date(`${day}T06:00:00Z`) },
        },
      },
    });
  await move("CAPITAL_IN", 200000);
  const paid = await move("PROFIT_PAID", 10969.17);
  return { investor, contract, paid };
}

const plain = (s: Snapshot) => {
  const sorted = Object.entries(JSON.parse(JSON.stringify(s.tables)) as Snapshot["tables"]).map(
    ([k, rows]) => [k, [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)))] as const,
  );
  return Object.fromEntries(sorted);
};

describe("investor tables", () => {
  let workspaceId: string;
  let made: Awaited<ReturnType<typeof fill>>;
  beforeAll(async () => {
    await resetDatabase();
    const owner = await createUser("o@inv.test", "Owner");
    workspaceId = (await createWorkspaceWithOwner("Inv", "inv", owner.id)).id;
    await actAs(owner.id);
    made = await fill(workspaceId);
  });
  afterAll(() => actAs(null));

  it("takes one rate, in the box its kind uses", async () => {
    const base = {
      workspaceId, investorId: made.investor.id, year: 2027, capital: 1, termDays: 30,
    };
    const bad = [
      { kind: "POOL_MUDARABA", profitShareOfTotalBps: 1000 },
      { kind: "MUSHARAKA", profitShareOfOwnBps: 1000 },
      { kind: "POOL_MUDARABA", profitShareOfOwnBps: 1000, profitShareOfTotalBps: 1000 },
      { kind: "POOL_MUDARABA" },
      { kind: "POOL_MUDARABA", profitShareOfOwnBps: 10001 },
    ] as const;
    for (const [i, b] of bad.entries()) {
      await expect(
        prisma.investmentContract.create({ data: { ...base, ...b, serial: 90 + i, number: `bad${i}` } }),
      ).rejects.toThrow(/InvestmentContract_one_rate/);
    }
  });

  it("won't let an investor with a contract be deleted, nor their money from the treasury page", async () => {
    await expect(prisma.investor.delete({ where: { id: made.investor.id } })).rejects.toThrow();
    const entry = await prisma.treasuryEntry.findFirstOrThrow({ where: { investorTxnId: made.paid.id } });
    expect(await deleteTreasuryEntry("inv", entry.id)).toMatchObject({ ok: false });
    expect(await prisma.treasuryEntry.count({ where: { id: entry.id } })).toBe(1);
  });

  it("doesn't call paying an investor a business expense", async () => {
    const range = { from: new Date("2026-12-01"), to: new Date("2027-02-01") };
    const s = await spendingForRange(workspaceId, range, "inv");
    expect(s.rows).toEqual([]);
  });

  it("comes back from a backup exactly as it was, wiped or merged", async () => {
    const before = await buildSnapshot(workspaceId);
    const file = JSON.parse(JSON.stringify(before)) as Snapshot;
    await restoreSnapshot(workspaceId, file, "OVERWRITE");
    expect(plain(await buildSnapshot(workspaceId))).toEqual(plain(before));
    await restoreSnapshot(workspaceId, file, "MERGE");
    expect(plain(await buildSnapshot(workspaceId))).toEqual(plain(before));
  });

  it("restores a backup from before investors existed", async () => {
    const file = JSON.parse(JSON.stringify(await buildSnapshot(workspaceId))) as Snapshot;
    for (const k of Object.keys(file.tables)) {
      if (/^(investor|investment|pool|owner|contract|badDebt|settlement)/.test(k)) delete file.tables[k];
    }
    for (const e of file.tables.treasuryEntries) delete e.investorTxnId;
    await restoreSnapshot(workspaceId, file, "OVERWRITE");
    expect(await prisma.investor.count({ where: { workspaceId } })).toBe(0);
    expect(await prisma.treasuryEntry.count({ where: { workspaceId } })).toBe(2);
  });

  it("goes with the workspace, and only with it", async () => {
    const owner = await prisma.user.findFirstOrThrow();
    const other = await createWorkspaceWithOwner("Other", "other", owner.id);
    await fill(other.id, "2");
    await prisma.workspace.delete({ where: { id: other.id } });
    expect(await prisma.investorTxn.count({ where: { workspaceId: other.id } })).toBe(0);
    expect(await prisma.investmentContract.count({ where: { workspaceId: other.id } })).toBe(0);
  });
});
