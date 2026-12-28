import type { HoldingsExtra } from "./pool-data";

/** What the business owes that only the later parts of the system know about. */
export async function extraHoldings(_workspaceId: string): Promise<HoldingsExtra> {
  return {};
}
