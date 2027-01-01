import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { buildSnapshot, restoreSnapshot, validateSnapshot } from "@/lib/backup";
import { buildDataset } from "../../scripts/demo/dataset";
import { computeFigures } from "./golden-figures";
import { resetDatabase } from "./harness";

/**
 * A backup is only worth what can be got back out of it. A whole shop, with
 * goods, boosting and costs out of partners' own pockets, is saved, overwritten
 * and compared: row by row, and in every figure.
 */
const RANGE = { from: "2026-07-01", to: "2026-09-30" };
let ws: string;
const saved = async () => JSON.parse(JSON.stringify(await buildSnapshot(ws))) as { version: number; tables: Record<string, { id: string }[]> };
const sorted = (t: Record<string, { id: string }[]>) =>
  Object.fromEntries(Object.entries(t).map(([k, rows]) => [k, [...rows].sort((a, b) => a.id.localeCompare(b.id))]));

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-30T06:00:00.000Z"));
  await resetDatabase();
  ws = (await buildDataset({ slug: "backup", workspaceName: "Backup", startDay: "2026-08-01", days: 45, emailDomain: "backup.test", ordersPerDay: 2 })).workspaceId;
  const paidBy = (await prisma.partner.findFirstOrThrow({ where: { workspaceId: ws } })).id;
  await prisma.purchase.updateMany({ where: { workspaceId: ws, id: (await prisma.purchase.findFirstOrThrow({ where: { workspaceId: ws } })).id }, data: { paidByPartnerId: paidBy } });
});
afterAll(() => vi.useRealTimers());

const restore = async (file: unknown, mode: "OVERWRITE" | "MERGE") => {
  const v = validateSnapshot(file);
  if (!v.ok) throw new Error(v.error);
  return restoreSnapshot(ws, v.snapshot, mode);
};

describe("a shop's backup", () => {
  it("brings everything back over what is there", async () => {
    const before = await saved();
    const figures = await computeFigures(ws, RANGE);
    await restore(before, "OVERWRITE");
    expect(sorted((await saved()).tables)).toEqual(sorted(before.tables));
    expect(await computeFigures(ws, RANGE)).toEqual(figures);
  });

  it("puts back what was lost, and leaves the rest", async () => {
    const before = await saved();
    await prisma.purchase.deleteMany({ where: { workspaceId: ws, paidByPartnerId: { not: null } } });
    const { inserted } = await restore(before, "MERGE");
    // Only rows that were gone are written; the ones still there are not touched.
    // Deleting a purchase takes what the partner put in for it along.
    expect(Object.keys(inserted).filter((k) => inserted[k] > 0).sort()).toEqual(["partnerTxns", "purchases"]);
    expect(sorted((await saved()).tables).purchases).toEqual(sorted(before.tables).purchases);
  });

  it("made before investors existed comes back the same", async () => {
    const before = await saved();
    const old = JSON.parse(JSON.stringify(before)) as typeof before;
    for (const k of ["investors", "debts", "shareEvents"]) expect(old.tables[k]).toEqual([]);
    for (const [k, rows] of Object.entries(old.tables)) if (rows.length === 0) delete old.tables[k];
    for (const p of old.tables.purchases as object[]) delete (p as { debtId?: unknown }).debtId;
    for (const e of old.tables.treasuryEntries as Record<string, unknown>[]) for (const k of ["investorTxnId", "shareEventId", "debtTxnId"]) delete e[k];
    await restore(old, "OVERWRITE");
    expect(sorted((await saved()).tables)).toEqual(sorted(before.tables));
  });

  it("doesn't stop at goods paid for by a partner who is no longer there", async () => {
    const file = await saved();
    const gone = (file.tables.purchases as { id: string; paidByPartnerId?: string | null }[]).find((p) => p.paidByPartnerId)!;
    gone.paidByPartnerId = "nobody";
    await restore(file, "OVERWRITE");
    expect((await prisma.purchase.findUniqueOrThrow({ where: { id: gone.id } })).paidByPartnerId).toBeNull();
  });
});
