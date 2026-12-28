import { dhakaToday } from "@/lib/dhaka-time";
import { prisma } from "@/lib/prisma";
import { ZERO, fromPaisa, sumPaisa, toPaisa } from "./paisa";
import { grossValuation, openPool, poolAt, readBooks } from "./pool-data";
import { shareBps, valuationLines } from "./pool-valuation";

/** What the owners, and the investors with them, have in the business today. */
export async function ownersCapitalNow(workspaceId: string): Promise<{ owners: number; investors: number }> {
  const pool = await openPool(workspaceId);
  const books = await readBooks(workspaceId, pool);
  if (!pool) return { owners: fromPaisa(valuationLines(grossValuation(books)).total), investors: 0 };
  const v = await poolAt(books, pool, dhakaToday());
  return {
    owners: fromPaisa(v.standing.owners.capital),
    investors: fromPaisa(sumPaisa(v.parts.map((p) => v.standing.contracts.get(p.contractId)!.capital))),
  };
}

/**
 * A contract's share of the business if all its money came today: the figure
 * both sides put their names to. Whoever it takes over from is out of it.
 */
export async function shareAsSigned(workspaceId: string, contractId: string): Promise<number> {
  const c = await prisma.investmentContract.findFirst({ where: { id: contractId, workspaceId }, select: { capital: true, replacesId: true } });
  if (!c) return 0;
  const mine = toPaisa(c.capital.toString());
  const pool = await openPool(workspaceId);
  const books = await readBooks(workspaceId, pool);
  if (!pool) return shareBps(mine, mine + valuationLines(grossValuation(books)).total);
  const v = await poolAt(books, pool, dhakaToday());
  const others = v.parts
    .filter((p) => p.contractId !== c.replacesId && p.contractId !== contractId)
    .map((p) => v.standing.contracts.get(p.contractId)?.capital ?? ZERO);
  return shareBps(mine, mine + v.standing.owners.capital + sumPaisa(others));
}
