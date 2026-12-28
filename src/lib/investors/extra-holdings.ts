import { batchClaims, loadBatches } from "./batch-data";
import { totalDebt } from "./debt-view";
import { fromPaisa } from "./paisa";
import type { HoldingsExtra } from "./pool-data";

/** What the business owes that only the later parts of the system know about. */
export async function extraHoldings(workspaceId: string): Promise<HoldingsExtra> {
  const [debt, batches] = await Promise.all([totalDebt(workspaceId), loadBatches(workspaceId)]);
  return { debts: debt.beyondSuppliers, batchInvestors: fromPaisa(batchClaims(batches)) };
}
