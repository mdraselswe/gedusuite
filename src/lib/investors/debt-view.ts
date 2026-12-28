import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { supplierDues } from "@/lib/finance";
import { round2 } from "@/lib/money";
import { debtLeft, type DebtMove } from "./debt";
import { ZERO, fromPaisa, sumPaisa, toPaisa } from "./paisa";

/** Debts as the rest of the app needs to know them. Nothing here moves with none. */

type Db = Prisma.TransactionClient | typeof prisma;

export const movesOf = (txns: readonly { type: DebtMove["type"]; amount: { toString(): string } }[]): DebtMove[] =>
  txns.map((t) => ({ type: t.type, amount: toPaisa(t.amount.toString()) }));

export type DebtTotals = {
  /** Interest-free loans not yet paid back. */
  qard: number;
  /** What is left on goods bought on time. */
  murabaha: number;
  /**
   * How far "owed to suppliers" is from the truth. Goods on time are in there
   * at their whole price until the last instalment, and a loan isn't at all.
   */
  beyondSuppliers: number;
};

export async function totalDebt(workspaceId: string, db: Db = prisma): Promise<DebtTotals> {
  const open = await db.debt.findMany({ where: { workspaceId, status: "OPEN" }, include: { txns: true } });
  const of = (kind: string) => open.filter((d) => d.kind === kind);
  const left = (rows: typeof open) => sumPaisa(rows.map((d) => debtLeft(toPaisa(d.amount.toString()), movesOf(d.txns))));
  const qard = left(of("QARD"));
  const murabaha = left(of("MURABAHA"));
  const whole = sumPaisa(of("MURABAHA").map((d) => toPaisa(d.amount.toString())));
  return { qard: fromPaisa(qard), murabaha: fromPaisa(murabaha), beyondSuppliers: fromPaisa(qard + murabaha - whole) };
}

/** Who is owed how much, with paid instalments taken off. */
export async function supplierDuesNow(workspaceId: string) {
  const [dues, open] = await Promise.all([
    supplierDues(workspaceId),
    prisma.debt.findMany({ where: { workspaceId, status: "OPEN", kind: "MURABAHA" }, include: { txns: true } }),
  ]);
  if (!open.length) return dues;
  const paid = new Map<string, bigint>();
  for (const d of open) {
    if (d.supplierId) paid.set(d.supplierId, (paid.get(d.supplierId) ?? ZERO) + toPaisa(d.amount.toString()) - debtLeft(toPaisa(d.amount.toString()), movesOf(d.txns)));
  }
  return dues.map((r) => ({ ...r, amount: round2(r.amount - fromPaisa(paid.get(r.supplierId ?? "") ?? ZERO)) })).sort((a, b) => b.amount - a.amount);
}

/** Debt let go by the lender: the business is better off by it, though no sale made it. */
export async function waivedUpTo(workspaceId: string, day?: string): Promise<number> {
  const r = await prisma.debtTxn.aggregate({ where: { workspaceId, type: "WAIVED", ...(day ? { day: { lte: day } } : {}) }, _sum: { amount: true } });
  return Number(r._sum.amount ?? 0);
}
