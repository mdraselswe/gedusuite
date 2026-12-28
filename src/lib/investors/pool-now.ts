import { dhakaToday } from "@/lib/dhaka-time";
import { fromPaisa, sumPaisa } from "./paisa";
import { grossValuation, openPool, poolAt, readBooks } from "./pool-data";
import { valuationLines } from "./pool-valuation";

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
