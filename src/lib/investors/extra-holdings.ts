import { totalDebt } from "./debt-view";
import type { HoldingsExtra } from "./pool-data";

/** What the business owes that only the later parts of the system know about. */
export async function extraHoldings(workspaceId: string): Promise<HoldingsExtra> {
  return { debts: (await totalDebt(workspaceId)).beyondSuppliers };
}
