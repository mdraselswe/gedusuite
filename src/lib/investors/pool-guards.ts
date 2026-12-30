import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { InsufficientTreasury, assertTreasuryCovers, treasuryBalance } from "@/lib/finance";
import { round2 } from "@/lib/money";
import type { ActionFailure } from "@/lib/form";
import { TAG_KINDS, type TagKind } from "./pool-profit";
import { investorEarmark, poolStamp } from "./owner-view";
import { loadPool, openPool, readBooks } from "./pool-data";
import { ZERO, fromPaisa, maxPaisa } from "./paisa";
import { MustAsk, heldIn, type NeedsConfirm } from "./gate";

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

/** The till has enough, but some of it is only being held for somebody. */
class HeldMoney extends InsufficientTreasury {
  constructor(free: number, need: number, held: number) {
    super(free, need);
    this.message =
      `ট্রেজারির ${held.toFixed(2)} টাকা investor-দের আমানত, এখনো ব্যবসার নয়। সেটা বাদে আছে ${Math.max(0, free).toFixed(2)}, লাগবে ${need.toFixed(2)}।`;
  }
}

/**
 * assertTreasuryCovers for everything that spends: held money is not in the
 * till at all as far as spending goes, whoever has confirmed what (৩.১১).
 */
export async function assertSpendable(tx: Prisma.TransactionClient, workspaceId: string, need: number, creditBack = 0, look?: SpendLook): Promise<void> {
  await assertTreasuryCovers(tx, workspaceId, need, creditBack);
  await assertHeldSafe(tx, workspaceId, need, creditBack);
  await look?.again(tx);
}

/** Only the second half of that, for what was never asked whether the till covers it. */
export async function assertHeldSafe(tx: Prisma.TransactionClient, workspaceId: string, need: number, creditBack = 0): Promise<void> {
  if (need <= creditBack) return;
  const held = await heldIn(tx, workspaceId);
  if (held <= 0) return;
  const free = round2((await treasuryBalance(workspaceId, tx)) + creditBack - held);
  if (free < need) throw new HeldMoney(free, need, held);
}

export type { NeedsConfirm };

export type SpendLook = {
  /** The question a form has to answer before spending what investors are owed. */
  ask: NeedsConfirm | null;
  /** Looks once more inside the transaction that spends: more may be owed by now. */
  again: (tx: Prisma.TransactionClient) => Promise<void>;
};

export async function askBeforeSpending(workspaceId: string, form: FormData, spending: number): Promise<SpendLook> {
  if (spending <= 0 || !(await on(workspaceId))) return { ask: null, again: async () => {} };
  // A yes carries the figure it was said to, and covers no more than that.
  const agreed = Number(form.get("confirmEarmark") || -1);
  const question = async (): Promise<NeedsConfirm | null> => {
    const w = await earmarkWarning(workspaceId, spending);
    return !w || w.total <= agreed ? null : { ok: false, confirm: true, error: w.text, earmark: w.total };
  };
  const stamp = await poolStamp(prisma, workspaceId);
  return {
    ask: await question(),
    again: async (tx) => {
      if ((await poolStamp(tx, workspaceId)) === stamp) return;
      const ask = await question();
      if (ask) throw new MustAsk(ask);
    },
  };
}

/** Asked, not refused: the till would go below what investors are owed. */
export async function earmarkWarning(workspaceId: string, spending: number): Promise<{ text: string; total: number } | null> {
  if (spending <= 0 || !(await on(workspaceId))) return null;
  const [mark, till] = await Promise.all([investorEarmark(workspaceId), treasuryBalance(workspaceId)]);
  const after = round2(till - spending);
  // Below what is only held, no answer helps: assertSpendable says so itself.
  if (mark.total <= 0 || after >= mark.total || after < mark.held) return null;
  return { text: `ট্রেজারির ${mark.total.toFixed(2)} টাকা investor-দের পাওনা বা আমানত। এই ${spending.toFixed(2)} গেলে থাকবে ${after.toFixed(2)}।`, total: mark.total };
}

/**
 * What a hand-written treasury entry was. Compulsory while a pool runs: the
 * till moved, and somebody's profit depends on why.
 */
export async function entryKind(
  workspaceId: string, form: FormData, direction: "IN" | "OUT", amount: number,
): Promise<{ kind: TagKind | null; fixesId?: string } | ActionFailure> {
  const raw = form.get("poolKind");
  if (!(await runningPool(workspaceId))) return { kind: null };
  const kind = TAG_KINDS.find((k) => k === raw);
  if (!kind || kind === "RELATED_PARTY") return { ok: false, error: "পুল চালু আছে, তাই এন্ট্রির ধরন বাছতে হবে", field: "poolKind" };
  if (kind === "OTHER_INCOME" && direction === "OUT") return { ok: false, error: "টাকা বের হলে সেটা আয় নয়", field: "poolKind" };
  // Their capital goes in through the pool page, with a new ratio.
  if (kind === "OWNER_DRAW" && direction === "IN") return { ok: false, error: "মালিকের টাকা ঢোকাতে পুলের পাতা ব্যবহার করুন", field: "poolKind" };
  if (kind === "OWNER_DRAW") {
    // Beyond their profit it is capital, and capital only goes out with a new ratio.
    const left = fromPaisa(maxPaisa((await loadPool(workspaceId))!.standing.owners.undrawn, ZERO));
    if (amount > left) {
      return { ok: false, field: "amount", error: `মালিকদের না-তোলা লাভ আছে ${left.toFixed(2)}। এর বেশি নিলে সেটা মূলধন, পুলের পাতা থেকে তুলুন।` };
    }
    // Their profit may be on the shelf. What is in the till for investors is not theirs to take, asked or not.
    const theirs = await earmarkWarning(workspaceId, amount);
    if (theirs) return { ok: false, field: "amount", error: `${theirs.text} মালিকের তোলা এই টাকা থেকে হয় না।` };
  }
  if (kind !== "CORRECTION") return { kind };
  const fixesId = String(form.get("fixesId") ?? "");
  const problem = await correctionProblem(workspaceId, { fixesId, direction, amount });
  return problem ?? { kind, fixesId };
}

export const tagTreasuryEntry = (tx: Prisma.TransactionClient, workspaceId: string, entityId: string, t: { kind: TagKind | null; fixesId?: string }) =>
  t.kind ? tx.poolEntryTag.create({ data: { workspaceId, entity: "TREASURY", entityId, kind: t.kind, fixesId: t.fixesId ?? null } }) : null;

/** Hand-written entries since the pool opened that something could still put right, and by how much. */
export async function fixableEntries(workspaceId: string, exceptId?: string) {
  const pool = await openPool(workspaceId);
  if (!pool) return [];
  const { hand } = await readBooks(workspaceId, pool);
  const tags = await prisma.poolEntryTag.findMany({ where: { workspaceId, entity: "TREASURY" } });
  const amount = new Map(hand.map((h) => [h.id, h.amount]));
  return hand.flatMap((h) => {
    const tag = tags.find((t) => t.entityId === h.id);
    if (!h.sincePool || h.id === exceptId || !tag || tag.kind === "CORRECTION") return [];
    const fixed = tags.filter((t) => t.fixesId === h.id && t.entityId !== exceptId).reduce((s, t) => s + (amount.get(t.entityId) ?? 0), 0);
    const left = round2(h.amount - fixed);
    return left > 0 ? [{ id: h.id, day: h.day, type: h.type, source: h.source, kind: tag.kind, left }] : [];
  });
}
export type FixableEntry = Awaited<ReturnType<typeof fixableEntries>>[number];

/** A correction undoes one named mistake, the opposite way and never by more than it was. */
export async function correctionProblem(
  workspaceId: string, c: { fixesId: string; direction: "IN" | "OUT"; amount: number; entryId?: string },
): Promise<ActionFailure | null> {
  const was = (await fixableEntries(workspaceId, c.entryId)).find((e) => e.id === c.fixesId);
  if (!was) {
    return { ok: false, field: "fixesId", error: "কোন ভুল এন্ট্রিটা ঠিক করছেন, বাছুন। হাতে গুনে নগদ কম পেলে সেটা ব্যবসার খরচ বা মালিকের খরচ, বেশি পেলে অন্য আয়।" };
  }
  if (was.type === c.direction) return { ok: false, field: "fixesId", error: "সংশোধন ভুল এন্ট্রিটার উল্টো দিকের হতে হবে" };
  if (c.amount > was.left) return { ok: false, field: "amount", error: `ওই এন্ট্রিটার বাকি আছে ${was.left.toFixed(2)}, এর বেশি সংশোধন হয় না` };
  return null;
}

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
