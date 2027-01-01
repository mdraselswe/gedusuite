import type { Prisma, ShareEventKind } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { round2 } from "@/lib/money";
import { ConcurrentWrite } from "@/lib/tx";
import { ZERO, fromPaisa, mulDiv, sumPaisa } from "./paisa";
import { ownerBook, shareMoves } from "./owner-shares";
import { SharesRefused, controlChanges, holdingsNow, investorCapProblem, splitByHoldings, totalShares, type Holdings, type ShareMove } from "./shares";

/** Writing the ownership ledger. Every caller is inside poolTx. */

type Tx = Prisma.TransactionClient;
export const PRIOR_PROFIT = ["IN_PRICE", "OWED", "PAID"] as const;
export type PriorProfit = (typeof PRIOR_PROFIT)[number];

/**
 * What becomes of the profit from before somebody new comes in (৩.১৩).
 *
 * A loss always ends with the old owners, whichever way was chosen: nobody is
 * asked to earn back what was lost before they came.
 */
export async function settlePrior(workspaceId: string, way: PriorProfit): Promise<{ settled: Record<string, number>; total: number }> {
  const book = await ownerBook(workspaceId);
  const left = [...(book?.accounts ?? [])].map(([id, a]) => [id, a.left] as const).filter(([, x]) => x !== ZERO);
  const whole = sumPaisa(left.map(([, x]) => x));
  if (whole > ZERO && way === "OWED") return { settled: {}, total: 0 };
  if (whole > ZERO && way === "PAID") {
    throw new SharesRefused(`পুরোনো মালিকদের ${fromPaisa(whole).toFixed(2)} টাকা লাভ এখনো তোলা হয়নি। আগে ট্রেজারি থেকে বণ্টন করুন, বা অন্য পথ বাছুন।`);
  }
  return { settled: Object.fromEntries(left.map(([id, x]) => [id, fromPaisa(x)])), total: fromPaisa(whole) };
}

/**
 * What becomes of a seller's undrawn profit. In the price: it goes with the
 * shares, to the buyer, or out of the business along with the price paid.
 * Separate: it stays theirs to draw. A loss always goes with the shares, since
 * somebody with none left can't earn it back.
 */
export async function settleSold(
  workspaceId: string, ev: { kind: "TRANSFER" | "BUYBACK"; fromId: string; toId: string | null; shares: number }, way: PriorProfit,
): Promise<{ settled: Record<string, number>; total: number; undrawn: number }> {
  const book = await ownerBook(workspaceId);
  // By the ledger, not by today: shares already sold today count from tomorrow.
  const holdings = holdingsNow(book?.moves ?? []);
  const held = holdings.get(ev.fromId) ?? ZERO;
  const left = book?.accounts.get(ev.fromId)?.left ?? ZERO;
  const part = held > ZERO ? mulDiv(left, BigInt(ev.shares), held) : ZERO;
  const undrawn = fromPaisa(part);
  if (part === ZERO || (part > ZERO && way !== "IN_PRICE")) return { settled: {}, total: 0, undrawn };
  if (ev.kind === "TRANSFER") return { settled: { [ev.fromId]: undrawn, [ev.toId!]: fromPaisa(-part) }, total: 0, undrawn };
  if (part > ZERO) return { settled: { [ev.fromId]: undrawn }, total: undrawn, undrawn };
  const staying = new Map([...holdings].filter(([id, n]) => id !== ev.fromId && n > ZERO));
  if (!staying.size) return { settled: {}, total: 0, undrawn };
  return {
    settled: { [ev.fromId]: undrawn, ...Object.fromEntries([...splitByHoldings(-part, staying)].map(([id, x]) => [id, fromPaisa(x)])) },
    total: 0, undrawn,
  };
}

/** Refuses what would take the others past their limit. Asked for a draft, and again when it is agreed. */
export function assertInvestorCap(moves: readonly ShareMove[], next: Omit<ShareMove, "id" | "day">, amount: number) {
  const problem = investorCapProblem(moves, { ...next, id: "next", day: "9999-12-30" }, next.kind === "TRANSFER" && amount === 0);
  if (problem) throw new SharesRefused(problem);
}

/** What an event would do, or a refusal: too few shares, or control changing unsaid. */
export async function eventEffect(workspaceId: string, move: Omit<ShareMove, "id" | "day">, controlOk: boolean): Promise<{ before: Holdings; after: Holdings }> {
  const moves = await shareMoves(prisma, workspaceId);
  if (!moves.length) throw new SharesRefused("আগে বর্তমান মালিকদের share বসান");
  const before = holdingsNow(moves);
  const after = holdingsNow([...moves, { ...move, id: "next", day: "9999-12-30" }]);
  if (totalShares(after) === ZERO) throw new SharesRefused("কোম্পানির সব share ফেরত কেনা যায় না");
  if (controlChanges(before, after).length && !controlOk) {
    throw new SharesRefused("কারও মালিকানা ৫০% বা ২৫%-এর সীমা পার হচ্ছে, মানে নিয়ন্ত্রণ বদলে যাচ্ছে। জেনে করছেন, টিক দিন।");
  }
  return { before, after };
}

export type NewLine = {
  kind: ShareEventKind; day: string; userId: string; fromId?: string | null; toId?: string | null; shares: number; amount: number;
  companyValue?: number | null; docNumber?: string | null; docDay?: string | null; reason?: string | null;
  prior?: { way: PriorProfit; settled: Record<string, number>; total: number } | null; contractId?: string;
};

/** Put a line in the ledger for good: a draft that is now agreed, or a new one. */
export async function writeLine(tx: Tx, workspaceId: string, line: NewLine, draftId?: string): Promise<string> {
  // Read again here: of two people selling the same shares, only one can.
  const moves = await shareMoves(tx, workspaceId);
  const next = { kind: line.kind, fromId: line.fromId ?? null, toId: line.toId ?? null, shares: BigInt(line.shares) };
  holdingsNow([...moves, { ...next, id: "next", day: line.day }]);
  assertInvestorCap(moves, next, line.amount);
  const last = await tx.shareEvent.aggregate({ where: { workspaceId }, _max: { seq: true } });
  const data = {
    seq: (last._max.seq ?? 0) + 1, status: "CONFIRMED" as const, day: line.day, confirmedAt: new Date(), confirmedById: line.userId,
    shares: line.shares, amount: line.amount, docNumber: line.docNumber, docDay: line.docDay, reason: line.reason, companyValue: line.companyValue,
    priorProfit: line.prior?.way, settled: line.prior?.settled, settledTotal: line.prior?.total ?? 0, contractId: line.contractId,
  };
  let id = draftId;
  if (id) {
    const n = await tx.shareEvent.updateMany({ where: { id, workspaceId, status: "DRAFT" }, data });
    if (!n.count) throw new ConcurrentWrite();
  } else {
    id = (await tx.shareEvent.create({ data: { ...data, workspaceId, kind: line.kind, fromId: line.fromId, toId: line.toId } })).id;
  }
  await syncPercents(tx, workspaceId);
  return id;
}

/** The old percentage column follows the shares, for screens that still read it. */
async function syncPercents(tx: Tx, workspaceId: string) {
  const held = holdingsNow(await shareMoves(tx, workspaceId));
  const total = Number(totalShares(held));
  const linked = await tx.shareholder.findMany({ where: { workspaceId, partnerId: { not: null } }, select: { id: true, partnerId: true } });
  const percent = new Map(linked.map((h) => [h.partnerId!, round2((Number(held.get(h.id) ?? ZERO) / total) * 100)]));
  for (const p of await tx.partner.findMany({ where: { workspaceId }, select: { id: true, profitSharePercent: true } })) {
    const now = percent.get(p.id) ?? 0;
    if (Number(p.profitSharePercent) !== now) await tx.partner.update({ where: { id: p.id }, data: { profitSharePercent: now } });
  }
}

/** The shareholder behind an investor, made the first time they own something. */
export async function holderOfInvestor(tx: Tx, workspaceId: string, investor: { id: string; name: string }): Promise<string> {
  const has = await tx.shareholder.findUnique({ where: { investorId: investor.id } });
  return (has ?? (await tx.shareholder.create({ data: { workspaceId, investorId: investor.id, name: investor.name } }))).id;
}

/** Whether percentages are no longer anybody's to type. */
export async function sharesRule(workspaceId: string): Promise<boolean> {
  return !!(await prisma.shareEvent.findFirst({ where: { workspaceId, status: "CONFIRMED" }, select: { id: true } }));
}
