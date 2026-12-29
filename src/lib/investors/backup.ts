import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * The investor half of a workspace snapshot.
 *
 * Kept beside the tables it copies rather than inside lib/backup, so that
 * adding a table and backing it up are one edit. Encrypted columns travel as
 * they are stored: a backup file never holds an ID number in the clear.
 */

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;
type Insert = (
  name: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: { createMany: (a: any) => Promise<{ count: number }> },
  data: Row[],
) => Promise<void>;

/** Parents before children: the order to insert in, and to delete in reverse. */
const ORDER = [
  ["investors", "investor"],
  ["debts", "debt"],
  ["investmentPools", "investmentPool"],
  ["poolPeriods", "poolPeriod"],
  ["investmentContracts", "investmentContract"],
  ["poolPeriodShares", "poolPeriodShare"],
  ["ownerCapitalEvents", "ownerCapitalEvent"],
  ["poolEntryTags", "poolEntryTag"],
  ["contractTerms", "contractTerms"],
  ["debtInstallments", "debtInstallment"],
  ["debtTxns", "debtTxn"],
  ["contractDocuments", "contractDocument"],
  ["badDebtDates", "badDebtDate"],
  ["investorExits", "investorExit"],
  ["investmentSettlements", "investmentSettlement"],
  ["settlementAcks", "settlementAck"],
  ["investorTxns", "investorTxn"],
  ["investmentLots", "investmentLot"],
  ["investmentCostLinks", "investmentCostLink"],
  ["shareholders", "shareholder"],
  ["shareEvents", "shareEvent"],
  ["shareOffers", "shareOffer"],
  ["ownerPayouts", "ownerPayout"],
] as const;
/** Needed before the purchases that point at them. */
const FIRST = ["investors", "debts"];

type Reader = { findMany: (a: { where: { workspaceId: string } }) => Promise<Row[]> };
type Writer = {
  deleteMany: (a: { where: { workspaceId: string } }) => Promise<unknown>;
  createMany: (a: unknown) => Promise<{ count: number }>;
};

export async function readInvestorTables(workspaceId: string): Promise<Tables> {
  const client = prisma as unknown as Record<string, Reader>;
  const lists = await Promise.all(
    ORDER.map(([, model]) => client[model].findMany({ where: { workspaceId } })),
  );
  return Object.fromEntries(ORDER.map(([name], i) => [name, lists[i]]));
}

export function validIds(tables: Tables, name: string): Set<string> {
  return new Set((tables[name] ?? []).map((x) => x.id as string));
}

export async function clearInvestorTables(tx: Prisma.TransactionClient, workspaceId: string) {
  await tx.purchase.updateMany({ where: { workspaceId, debtId: { not: null } }, data: { debtId: null } });
  const client = tx as unknown as Record<string, Writer>;
  for (const [, model] of [...ORDER].reverse()) {
    await client[model].deleteMany({ where: { workspaceId } });
  }
}

/** Tables outside these that they point into, by the name each has in a snapshot. */
const OUTSIDE: Record<string, string> = { Purchase: "purchases", ProductVariant: "productVariants", Partner: "partners", Order: "orders" };
export const FOREIGN_ROWS = "ব্যাকআপ ফাইলের investor অংশে অন্য ওয়ার্কস্পেসের তথ্য আছে, তাই কিছুই ফেরত বসানো হয়নি";

/**
 * Every row is filed under this workspace, so every row it points at has to be
 * from the same file. One that isn't would tie this shop's money to somebody
 * else's investor.
 */
async function assertOwnRows(tx: Prisma.TransactionClient, workspaceId: string, tables: Tables) {
  const client = tx as unknown as Record<string, { findFirst: (a: unknown) => Promise<unknown> }>;
  const nameOf = new Map<string, string>(ORDER.map(([name, model]) => [model.toLowerCase(), name]));
  for (const [name, model] of ORDER) {
    const rows = tables[name] ?? [];
    if (!rows.length) continue;
    const taken = await client[model].findFirst({
      where: { id: { in: rows.map((r) => r.id) }, workspaceId: { not: workspaceId } }, select: { id: true },
    });
    if (taken) throw new Error(FOREIGN_ROWS);
    const fields = Prisma.dmmf.datamodel.models.find((m) => m.name.toLowerCase() === model.toLowerCase())!.fields;
    for (const f of fields) {
      const column = f.relationFromFields?.[0];
      const parent = nameOf.get(f.type.toLowerCase()) ?? OUTSIDE[f.type];
      if (!column || !parent) continue;
      // A partner is dropped with the login behind it, and the link with them.
      if (f.type === "Partner") continue;
      const ids = validIds(tables, parent);
      if (rows.some((r) => r[column] != null && !ids.has(r[column] as string))) throw new Error(FOREIGN_ROWS);
    }
  }
}

export async function insertInvestorTables(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  tables: Tables,
  known: { userIds: Set<string>; partnerIds: Set<string> },
  insert: Insert,
  part: "FIRST" | "REST",
) {
  if (part === "FIRST") await assertOwnRows(tx, workspaceId, tables);
  const client = tx as unknown as Record<string, Writer>;
  for (const [name, model] of ORDER) {
    if (FIRST.includes(name) !== (part === "FIRST")) continue;
    const rows = (tables[name] ?? []).map((r): Row => {
      const row: Row = { ...r, workspaceId };
      if (name === "investors") {
        row.userId = known.userIds.has(r.userId as string) ? r.userId : null;
      }
      // createMany wants to be told that a JSON column is empty on purpose.
      if (name === "shareEvents" && r.settled === null) row.settled = undefined;
      if (name === "shareholders") row.partnerId = known.partnerIds.has(r.partnerId as string) ? r.partnerId : null;
      // A pool that was open stays open — in the workspace it lands in.
      if (name === "investmentPools") row.openKey = r.openKey ? workspaceId : null;
      return row;
    });
    await insert(name, client[model], rows);
  }
}
