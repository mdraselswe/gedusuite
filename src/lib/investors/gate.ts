import { prisma } from "@/lib/prisma";
import { requireAccess, type WorkspaceAccess } from "@/lib/authz";
import type { Access } from "@/lib/rbac";
import { InsufficientTreasury, treasuryBalance } from "@/lib/finance";
import { ConcurrentWrite } from "@/lib/tx";
import { round2 } from "@/lib/money";
import { Prisma } from "@prisma/client";
import type { ActionFailure } from "@/lib/form";
import type { Switch } from "./switches";
import { PoolRefused } from "./pool-change";
import { SharesRefused } from "./shares";

export type InvestorResult = { ok: true; id?: string; message?: string } | ActionFailure;

/**
 * Everything on the investor side goes through here: the role, the plan, and
 * the part's own switch. A page hidden by a switch is not enough — an action
 * can be called without its page.
 */
export async function investorGate(
  slug: string,
  need: Access,
  part: Switch = "investorsEnabled",
): Promise<{ ok: true; access: WorkspaceAccess; workspaceId: string } | ActionFailure> {
  const gate = await requireAccess(slug, "investors", need);
  if (!gate.ok) return gate;
  const ws = await prisma.workspace.findUniqueOrThrow({
    where: { id: gate.access.workspaceId },
  });
  if (!ws.investorsEnabled || !(ws as unknown as Record<string, boolean>)[part]) {
    return { ok: false, error: "এই অংশটি এখনো চালু করা হয়নি" };
  }
  return { ok: true, access: gate.access, workspaceId: gate.access.workspaceId };
}

/** Refusals a person should read, as an answer; anything else keeps throwing. */
export function refused(e: unknown): ActionFailure {
  if (e instanceof PoolRefused || e instanceof SharesRefused || e instanceof InsufficientTreasury || e instanceof ConcurrentWrite) {
    return { ok: false, error: e.message };
  }
  // Two people making the same number, cycle or period at the same moment.
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
    return { ok: false, error: new ConcurrentWrite().message };
  }
  throw e;
}

/** Investor money held in trust, inside a transaction. */
export async function heldIn(tx: Prisma.TransactionClient, workspaceId: string, contractId?: string) {
  const rows = await tx.investorTxn.groupBy({
    by: ["type", "via"],
    where: { workspaceId, ...(contractId ? { contractId } : {}), type: { in: ["HELD_IN", "HELD_RETURNED", "CAPITAL_IN"] } },
    _sum: { amount: true },
  });
  let held = 0;
  for (const r of rows) {
    const amount = Number(r._sum.amount ?? 0);
    if (r.type === "HELD_IN") held += amount;
    else if (r.type === "HELD_RETURNED" || r.via === "HELD") held -= amount;
  }
  return round2(held);
}

/**
 * Cash that is really the business's to pay out: the till, less what is only
 * being held for somebody. A payment to one investor can't come from another's.
 */
export async function assertFreeCash(tx: Prisma.TransactionClient, workspaceId: string, need: number) {
  const free = round2((await treasuryBalance(workspaceId, tx)) - (await heldIn(tx, workspaceId)));
  if (free < need) {
    throw new PoolRefused(
      `দেওয়ার মতো নগদ নেই: আমানত বাদে ট্রেজারিতে আছে ${free.toFixed(2)}, লাগবে ${need.toFixed(2)}। টাকাটা পাওনা হিসেবে থাকবে।`,
    );
  }
}
