import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { treasuryBalance } from "@/lib/finance";
import { round2 } from "@/lib/money";
import type { ActionFailure } from "@/lib/form";
import { TAG_KINDS, type TagKind } from "./pool-profit";
import { investorEarmark } from "./owner-view";
import { openPool, readBooks } from "./pool-data";

/**
 * What the rest of the app asks before money moves, once investors are in.
 *
 * Every one of these answers "nothing to say" straight away for a workspace
 * that has the investor part switched off.
 */

const on = async (workspaceId: string) =>
  (await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { investorsEnabled: true } }))?.investorsEnabled ?? false;

/** The running pool's rules, or null when there isn't one. */
export async function runningPool(workspaceId: string) {
  if (!(await on(workspaceId))) return null;
  return prisma.investmentPool.findUnique({ where: { openKey: workspaceId } });
}

/** Said, not refused: the till would go below what belongs to investors. */
export async function earmarkWarning(workspaceId: string, spending: number): Promise<string | null> {
  if (!(await on(workspaceId))) return null;
  const [mark, till] = await Promise.all([investorEarmark(workspaceId), treasuryBalance(workspaceId)]);
  const after = round2(till - spending);
  if (mark.total <= 0 || after >= mark.total) return null;
  return `ট্রেজারির ${mark.total.toFixed(2)} টাকা investor-দের পাওনা বা আমানত। এই ${spending.toFixed(2)} গেলে থাকবে ${after.toFixed(2)}।`;
}

/**
 * What a hand-written treasury entry was. Compulsory while a pool runs: the
 * till moved, and somebody's profit depends on why.
 */
export async function entryKind(
  workspaceId: string, raw: FormDataEntryValue | null, direction: "IN" | "OUT",
): Promise<{ kind: TagKind | null } | ActionFailure> {
  if (!(await runningPool(workspaceId))) return { kind: null };
  const kind = TAG_KINDS.find((k) => k === raw);
  if (!kind || kind === "RELATED_PARTY") return { ok: false, error: "পুল চালু আছে, তাই এন্ট্রির ধরন বাছতে হবে", field: "poolKind" };
  if (kind === "OTHER_INCOME" && direction === "OUT") return { ok: false, error: "টাকা বের হলে সেটা আয় নয়", field: "poolKind" };
  // Their capital goes in through the pool page, with a new ratio.
  if (kind === "OWNER_DRAW" && direction === "IN") return { ok: false, error: "মালিকের টাকা ঢোকাতে পুলের পাতা ব্যবহার করুন", field: "poolKind" };
  return { kind };
}

export const tagTreasuryEntry = (tx: Prisma.TransactionClient, workspaceId: string, entityId: string, kind: TagKind | null) =>
  kind ? tx.poolEntryTag.create({ data: { workspaceId, entity: "TREASURY", entityId, kind } }) : null;

/** Partners' capital moves only with a new ratio; getting back what they fronted is fine. */
export async function partnerMoneyRefusal(
  workspaceId: string, t: { partnerId: string; type: string; fromTreasury: boolean; amount: number },
): Promise<ActionFailure | null> {
  if (t.type !== "DEPOSIT_TO_TREASURY" && !(t.type === "WITHDRAWAL" && t.fromTreasury)) return null;
  if (!(await runningPool(workspaceId))) return null;
  if (t.type === "DEPOSIT_TO_TREASURY") {
    return { ok: false, error: "পুল চালু আছে। মালিকদের মূলধন পুলের পাতা থেকে ঢোকান, যাতে অনুপাত ঠিক থাকে।" };
  }
  const pool = await openPool(workspaceId);
  const due = (await readBooks(workspaceId, pool)).partnerDue.get(t.partnerId) ?? 0;
  if (t.amount <= due) return null;
  return {
    ok: false, field: "amount",
    error: `পুল চালু আছে। তাঁর নিজের পকেট থেকে দেওয়া পাওনা ${Math.max(0, due).toFixed(2)} পর্যন্ত এভাবে তোলা যায়। মূলধন তুলতে পুলের পাতা ব্যবহার করুন।`,
  };
}

/** A partner's line that a ratio was built on can't be deleted from under it. */
export async function capitalEventTxn(workspaceId: string, partnerTxnId: string): Promise<boolean> {
  const [event, share] = await Promise.all([
    prisma.ownerCapitalEvent.findFirst({ where: { workspaceId, partnerTxnId }, select: { id: true } }),
    // The money somebody's shares were bought with, or bought back with.
    prisma.treasuryEntry.findFirst({ where: { workspaceId, partnerTxnId, shareEventId: { not: null } }, select: { id: true } }),
  ]);
  return !!event || !!share;
}

/** Big equipment is spread over its life, or whoever leaves first pays for all of it. */
export async function equipmentRefusal(
  workspaceId: string, p: { category: string; total: number; spreadMonths?: number | null },
): Promise<ActionFailure | null> {
  if (p.category !== "EQUIPMENT" || p.spreadMonths) return null;
  const pool = await runningPool(workspaceId);
  if (!pool || p.total < Number(pool.equipmentSpreadMin)) return null;
  return {
    ok: false, field: "spreadMonths",
    error: `পুল চালু আছে। ${Number(pool.equipmentSpreadMin)} বা তার বেশি দামের যন্ত্রপাতি কত মাসে ভাগ হবে লিখুন (সাধারণত ${pool.equipmentSpreadMonths})।`,
  };
}
