import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { heldIn } from "./gate";
import type { SwitchState } from "./switches";

/**
 * What each switch has live behind it, read from the database. Turning one off
 * reads it inside the same transaction, so nothing can start in between.
 */
export async function switchState(workspaceId: string, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<SwitchState> {
  const [ws, contracts, pools, held, shares, debts, batches, partners] = await Promise.all([
    db.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { investorsEnabled: true, sharesEnabled: true, debtsEnabled: true, batchEnabled: true } }),
    db.investmentContract.count({
      where: { workspaceId, status: { in: ["SIGNED", "ACTIVE", "EXITING"] } },
    }),
    db.investmentPool.count({ where: { openKey: workspaceId } }),
    heldIn(db as Prisma.TransactionClient, workspaceId),
    db.shareEvent.count({ where: { workspaceId, status: "CONFIRMED" } }),
    db.debt.count({ where: { workspaceId, status: { in: ["SIGNED", "OPEN"] } } }),
    db.investmentContract.count({ where: { workspaceId, kind: "BATCH_MUDARABA", status: { in: ["SIGNED", "ACTIVE", "EXITING"] } } }),
    db.investmentContract.count({ where: { workspaceId, kind: "MUSHARAKA", status: { in: ["SIGNED", "ACTIVE", "EXITING"] } } }),
  ]);
  return {
    on: { investorsEnabled: ws.investorsEnabled, sharesEnabled: ws.sharesEnabled, debtsEnabled: ws.debtsEnabled, batchEnabled: ws.batchEnabled },
    live: { investorsEnabled: contracts + pools + (held > 0 ? 1 : 0), sharesEnabled: shares + partners, debtsEnabled: debts, batchEnabled: batches },
  };
}
