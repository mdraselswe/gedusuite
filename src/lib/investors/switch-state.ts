import { prisma } from "@/lib/prisma";
import { heldIn } from "./gate";
import type { SwitchState } from "./switches";

/** What each switch has live behind it, read from the database. */
export async function switchState(workspaceId: string): Promise<SwitchState> {
  const [ws, contracts, pools, held, shares, debts, batches] = await Promise.all([
    prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { investorsEnabled: true, sharesEnabled: true, debtsEnabled: true, batchEnabled: true } }),
    prisma.investmentContract.count({
      where: { workspaceId, status: { in: ["SIGNED", "ACTIVE", "EXITING"] } },
    }),
    prisma.investmentPool.count({ where: { openKey: workspaceId } }),
    prisma.$transaction((tx) => heldIn(tx, workspaceId)),
    prisma.shareEvent.count({ where: { workspaceId, status: "CONFIRMED" } }),
    prisma.debt.count({ where: { workspaceId, status: { in: ["SIGNED", "OPEN"] } } }),
    prisma.investmentContract.count({ where: { workspaceId, kind: "BATCH_MUDARABA", status: { in: ["SIGNED", "ACTIVE", "EXITING"] } } }),
  ]);
  return {
    on: { investorsEnabled: ws.investorsEnabled, sharesEnabled: ws.sharesEnabled, debtsEnabled: ws.debtsEnabled, batchEnabled: ws.batchEnabled },
    live: { investorsEnabled: contracts + pools + (held > 0 ? 1 : 0), sharesEnabled: shares, debtsEnabled: debts, batchEnabled: batches },
  };
}
