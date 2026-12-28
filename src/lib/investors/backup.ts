import type { Prisma } from "@prisma/client";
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

export async function insertInvestorTables(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  tables: Tables,
  known: { userIds: Set<string>; partnerIds: Set<string> },
  insert: Insert,
  part: "FIRST" | "REST",
) {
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
