import { prisma } from "@/lib/prisma";
import { requireAccess, type WorkspaceAccess } from "@/lib/authz";
import type { Access } from "@/lib/rbac";
import { InsufficientTreasury, treasuryBalance } from "@/lib/finance";
import { ConcurrentWrite } from "@/lib/tx";
import { round2 } from "@/lib/money";
import { Prisma, type InvestorTxnType } from "@prisma/client";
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

/** The part a contract's kind belongs to. A draft outlives its switch, so every step asks again. */
export async function kindRefusal(db: Prisma.TransactionClient | typeof prisma, workspaceId: string, kind: string): Promise<ActionFailure | null> {
  const part = kind === "BATCH_MUDARABA" ? "batchEnabled" : kind === "MUSHARAKA" ? "sharesEnabled" : null;
  if (!part) return null;
  const ws = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { batchEnabled: true, sharesEnabled: true } });
  if (ws[part]) return null;
  return { ok: false, error: part === "batchEnabled" ? "আগে সেটিং থেকে চালান মুদারাবা চালু করুন" : "আগে সেটিং থেকে মুশারাকা ও share চালু করুন" };
}

/**
 * A form sent again after its answer was lost may have been changed on the way.
 * What was written stands, and the other amount was never written: say so.
 */
export function sameAmount(written: { toString(): string }, asked: number) {
  const was = round2(Number(written.toString()));
  if (was !== round2(asked)) {
    throw new PoolRefused(`এই ফর্ম থেকে আগেই ${was.toFixed(2)} টাকা লেখা হয়ে গেছে, ${round2(asked).toFixed(2)} লেখা হয়নি। পাতাটা আবার খুলে আগের লেনদেনটা দেখে নিন।`);
  }
}

/**
 * The line this very form has already written, if it has. A key met anywhere
 * else is no proof that this was done, so it is refused and not called done.
 */
export async function alreadyWritten(
  db: Prisma.TransactionClient | typeof prisma, requestKey: string, of: { workspaceId: string; contractId: string; type: InvestorTxnType; amount: number },
): Promise<{ id: string } | null> {
  const row = await db.investorTxn.findUnique({ where: { requestKey }, select: { id: true, workspaceId: true, contractId: true, type: true, amount: true } });
  if (!row) return null;
  if (row.workspaceId !== of.workspaceId || row.contractId !== of.contractId || row.type !== of.type) throw new PoolRefused(USED_KEY);
  sameAmount(row.amount, of.amount);
  return row;
}
export const USED_KEY = "এই ফর্মটা অন্য কাজে ব্যবহার হয়ে গেছে। পাতাটা আবার খুলে চেষ্টা করুন।";

/** `earmark`: what is owed as the question was put. A yes is for that much and no more. */
export type NeedsConfirm = { ok: false; error: string; confirm: true; earmark: number; field?: undefined };

/** Something came to be owed after the question was put, or after there was none to put. */
export class MustAsk extends Error {
  constructor(readonly ask: NeedsConfirm) {
    super(ask.error);
    this.name = "MustAsk";
  }
}

/** Refusals a person should read, as an answer; anything else keeps throwing. */
export function refused(e: unknown): ActionFailure {
  if (e instanceof MustAsk) return e.ask;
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
