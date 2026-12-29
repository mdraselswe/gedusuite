import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { operatingExpenses } from "@/lib/finance";
import { orderNetProfit } from "@/lib/orders";
import { dhakaDayEnd, dhakaToday } from "@/lib/dhaka-time";
import { round2 } from "@/lib/money";
import { splitByShare } from "@/lib/profit-share";
import { ZERO, fromPaisa, sumPaisa, toPaisa } from "./paisa";
import { poolAt, readBooks } from "./pool-data";
import { waivedUpTo } from "./debt-view";
import { batchShare, loadBatches } from "./batch-data";
import { ownersDistributable } from "./owner-view";
import { stockBackSinceInvestors } from "./stock-back";
import {
  holdingsAt, ownerEntitlements, ownerEras, payoutByLeft, splitByHoldings, totalShares,
  type Holdings, type OwnerAccount, type OwnerEra, type ShareMove,
} from "./shares";

/**
 * Whose the owners' part of the profit is.
 *
 * Every screen and the payout itself ask ownerShares(). Without company shares
 * it is splitByShare on the partners' percentages, exactly as before there was
 * such a thing.
 */

type Db = Prisma.TransactionClient | typeof prisma;

/** The confirmed ledger, in the order it was written. */
export async function shareMoves(db: Db, workspaceId: string): Promise<ShareMove[]> {
  const rows = await db.shareEvent.findMany({ where: { workspaceId, status: "CONFIRMED" }, orderBy: { seq: "asc" } });
  return rows.map((e) => ({ id: e.id, kind: e.kind, day: e.day!, fromId: e.fromId, toId: e.toId, shares: BigInt(e.shares) }));
}

/** Profit of every order and cost dated up to a day, the way the app counts it. */
async function profitUpTo(workspaceId: string, day: string): Promise<bigint> {
  const range = { from: new Date(0), to: dhakaDayEnd(day) };
  const [orders, costs, found] = await Promise.all([
    prisma.order.findMany({ where: { workspaceId, date: { lte: range.to } }, include: { items: { include: { returns: true } } } }),
    operatingExpenses(workspaceId, range),
    stockBackSinceInvestors(workspaceId, day),
  ]);
  return toPaisa(round2(round2(orders.reduce((s, o) => s + orderNetProfit(o), 0)) - costs.total + found));
}

/** The investors' part of that, by the same day. */
async function investorsUpTo(workspaceId: string, day: string): Promise<bigint> {
  const pools = await prisma.investmentPool.findMany({
    where: { workspaceId, startDay: { lte: day } },
    include: { periods: { orderBy: { seq: "asc" }, include: { shares: { orderBy: { id: "asc" } } } }, contracts: true },
  });
  const batches = await loadBatches(workspaceId);
  let total = batches ? batchShare(batches, day, batches.today, { accrued: true }) : ZERO;
  for (const pool of pools) {
    if (pool.closedDay && pool.closedDay <= day) {
      total += sumPaisa(pool.contracts.map((c) => toPaisa((c.frozenEntitled ?? 0).toString())));
    } else {
      total += sumPaisa((await poolAt(await readBooks(workspaceId, pool), pool, day)).accrued.values());
    }
  }
  return total;
}

/** The investors' part of what a stretch of days made. Nothing without investors. */
export async function investorsDuring(workspaceId: string, from: string, to: string): Promise<number> {
  const [pools, batches] = await Promise.all([
    prisma.investmentPool.count({ where: { workspaceId } }),
    prisma.investmentContract.count({ where: { workspaceId, kind: "BATCH_MUDARABA" } }),
  ]);
  if (!pools && !batches) return 0;
  const today = dhakaToday();
  const end = to > today ? today : to;
  if (from > end) return 0;
  const [until, before] = await Promise.all([investorsUpTo(workspaceId, end), from ? investorsUpTo(workspaceId, dayBefore(from)) : ZERO]);
  return fromPaisa(until - before);
}

/** Profit of a stretch of days that no order or cost shows: lost stock found again, and debt let go of. */
export async function gainsDuring(workspaceId: string, from: string, to: string): Promise<number> {
  if (from > to) return 0;
  const upTo = async (day: string) => {
    const [found, waived] = await Promise.all([stockBackSinceInvestors(workspaceId, day), waivedUpTo(workspaceId, day)]);
    return found + waived;
  };
  const [until, before] = await Promise.all([upTo(to), from ? upTo(dayBefore(from)) : 0]);
  return round2(until - before);
}

export type OwnerBook = {
  people: { id: string; name: string; phone: string | null; partnerId: string | null; userId: string | null; investorId: string | null }[];
  moves: ShareMove[];
  today: string;
  holdings: Holdings;
  eras: OwnerEra[];
  accounts: Map<string, OwnerAccount>;
};

/** The owners' accounts, or null while the company has no shares written down. */
export async function ownerBook(workspaceId: string): Promise<OwnerBook | null> {
  const moves = await shareMoves(prisma, workspaceId);
  if (!moves.length) return null;
  const today = dhakaToday();
  const [people, owners, given, payouts, events] = await Promise.all([
    prisma.shareholder.findMany({ where: { workspaceId }, include: { partner: { select: { userId: true } } }, orderBy: { createdAt: "asc" } }),
    ownersDistributable(workspaceId),
    prisma.profitDistribution.findMany({ where: { workspaceId, ownerPayouts: { none: {} } }, select: { totalAmount: true } }),
    prisma.ownerPayout.findMany({ where: { workspaceId } }),
    prisma.shareEvent.findMany({ where: { workspaceId, status: "CONFIRMED" }, select: { settled: true } }),
  ]);
  const stretches = ownerEras(moves);
  const upTo: bigint[] = [];
  for (const e of stretches.slice(0, -1)) {
    // The day may still be running, and what it brings belongs to the old owners.
    const [made, theirs, waived] = await Promise.all([profitUpTo(workspaceId, e.to!), investorsUpTo(workspaceId, e.to!), waivedUpTo(workspaceId, e.to!)]);
    upTo.push(made + toPaisa(waived) - theirs);
  }
  // The last stretch is whatever is left, so the parts always make the whole.
  upTo.push(toPaisa(round2(owners.profit.netProfit + owners.waived + owners.found - owners.investorShare)));
  const eras = stretches.map((e, i) => ({ ...e, result: upTo[i] - (upTo[i - 1] ?? ZERO) }));
  const before = sumPaisa(given.map((g) => toPaisa(g.totalAmount.toString())));
  const accounts = ownerEntitlements(eras, [
    // Paid out before there were shares: nobody's in particular, so everybody's.
    ...[...splitByHoldings(before, eras[0].holdings)].map(([ownerId, amount]) => ({ ownerId, amount })),
    ...payouts.map((x) => ({ ownerId: x.shareholderId, amount: toPaisa(x.amount.toString()) })),
    ...events.flatMap((e) => Object.entries((e.settled ?? {}) as Record<string, number>).map(([ownerId, x]) => ({ ownerId, amount: toPaisa(x) }))),
  ]);
  return {
    people: people.map(({ partner, ...x }) => ({
      id: x.id, name: x.name, phone: x.phone, partnerId: x.partnerId, investorId: x.investorId, userId: partner?.userId ?? null,
    })),
    moves, today, holdings: holdingsAt(moves, today), eras, accounts,
  };
}

export type OwnerCut = {
  /** The shareholder's id with shares on, the partner's without. */
  id: string;
  partnerId: string | null;
  userId: string | null;
  name: string;
  percent: number;
  effectivePercent: number;
  amount: number;
};

export type Wanted =
  /** What is still theirs to draw; the owners' whole undrawn part. */
  | { kind: "LEFT"; amount: number }
  /** Everything they have ever earned, drawn or not. */
  | { kind: "EARNED"; amount: number }
  /** A payout of this much. */
  | { kind: "PAY"; amount: number }
  /** What a stretch of days made. */
  | { kind: "RANGE"; amount: number; from: string; to: string };

/** Everybody's part, and whether it came from company shares. */
export async function ownerShares(workspaceId: string, want: Wanted): Promise<{ shares: boolean; cuts: OwnerCut[]; left: Map<string, bigint>; holdings: Holdings }> {
  const book = await ownerBook(workspaceId);
  if (!book) {
    const partners = await prisma.partner.findMany({
      where: { workspaceId }, include: { user: { select: { name: true, email: true } } }, orderBy: { createdAt: "asc" },
    });
    const cuts = splitByShare(
      partners.map((p) => ({ id: p.id, partnerId: p.id, userId: p.userId, name: p.user.name ?? p.user.email, percent: Number(p.profitSharePercent) })),
      want.amount,
    );
    return { shares: false, cuts, left: new Map(), holdings: new Map() };
  }
  const left = new Map([...book.accounts].map(([id, a]) => [id, a.left]));
  const parts = await partsOf(workspaceId, book, left, want);
  const total = totalShares(book.holdings);
  const cuts = book.people
    .filter((x) => (book.holdings.get(x.id) ?? ZERO) > ZERO || (parts.get(x.id) ?? ZERO) !== ZERO)
    .map((x) => {
      const percent = round2((Number(book.holdings.get(x.id) ?? ZERO) / Number(total)) * 100);
      return { id: x.id, partnerId: x.partnerId, userId: x.userId, name: x.name, percent, effectivePercent: percent, amount: fromPaisa(parts.get(x.id) ?? ZERO) };
    });
  return { shares: true, cuts, left, holdings: book.holdings };
}

async function partsOf(workspaceId: string, book: OwnerBook, left: Map<string, bigint>, want: Wanted): Promise<Map<string, bigint>> {
  const amount = toPaisa(want.amount);
  if (want.kind === "EARNED") return new Map([...book.accounts].map(([id, a]) => [id, a.entitled]));
  if (want.kind === "RANGE") return rangeParts(workspaceId, book, amount, want.from, want.to);
  if (want.kind === "LEFT" && (amount === sumPaisa(left.values()) || amount <= ZERO)) return left;
  return payoutByLeft(left, book.holdings, amount);
}

/** A report's profit by the shares held while it was made. */
async function rangeParts(workspaceId: string, book: OwnerBook, amount: bigint, from: string, to: string) {
  const inside = book.eras.filter((e) => e.from <= to && (e.to === null || e.to >= from));
  const out = new Map<string, bigint>();
  let gone = ZERO;
  /** What the owners had made by a day: the profit, less the investors' part. */
  const theirs = async (day: string) => (await profitUpTo(workspaceId, day)) - (await investorsUpTo(workspaceId, day));
  let last = inside.length > 1 && from ? await theirs(dayBefore(from)) : ZERO;
  for (const [i, e] of inside.entries()) {
    let part = amount - gone;
    if (i < inside.length - 1) {
      const until = await theirs(e.to!);
      part = until - last;
      last = until;
    }
    gone += part;
    for (const [id, x] of splitByHoldings(part, e.holdings)) out.set(id, (out.get(id) ?? ZERO) + x);
  }
  return out;
}
const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

