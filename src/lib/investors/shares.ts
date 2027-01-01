import { ZERO, maxPaisa, mulDiv, splitPaisa, sumPaisa } from "./paisa";

/**
 * Who owns the company, in whole shares (৩.১৩).
 *
 * Pure. Ownership is a ledger that only grows: a mistake is undone by the
 * opposite event, never by an edit. A percentage is always worked out from the
 * shares and never stored, so nobody's part can be typed.
 */

export type ShareKind = "OPENING" | "ISSUE" | "TRANSFER" | "BUYBACK" | "CONVERT";
export type ShareMove = {
  id: string;
  kind: ShareKind;
  /** The Dhaka day it was agreed. Ownership changes from the day after. */
  day: string;
  fromId: string | null;
  toId: string | null;
  shares: bigint;
};
export type Holdings = Map<string, bigint>;

/** Shares in the company when its first owners are written down. */
export const OPENING_SHARES = BigInt(1_000_000);

export class SharesRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SharesRefused";
  }
}

/** Whether an event already counts on a day. The opening does from its own day. */
const counts = (e: ShareMove, day: string) => (e.kind === "OPENING" ? e.day <= day : e.day < day);

function apply(at: Holdings, e: ShareMove) {
  if (e.shares <= ZERO) throw new SharesRefused("Share সংখ্যা শূন্যের বেশি হতে হবে");
  if (e.fromId) {
    const has = at.get(e.fromId) ?? ZERO;
    if (has < e.shares) throw new SharesRefused(`তাঁর আছে ${has}টি share, ${e.shares}টি দেওয়া যাবে না`);
    at.set(e.fromId, has - e.shares);
  }
  if (e.toId) at.set(e.toId, (at.get(e.toId) ?? ZERO) + e.shares);
}

/** Who holds what on a day; everybody who ever held any is in it, at zero. */
export function holdingsAt(events: readonly ShareMove[], day: string): Holdings {
  const at: Holdings = new Map();
  for (const e of [...events].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))) if (counts(e, day)) apply(at, e);
  return at;
}

/** Every event agreed so far, whatever its day: what somebody still has to give. */
export function holdingsNow(events: readonly ShareMove[]): Holdings {
  return holdingsAt(events, "9999-12-31");
}

export const totalShares = (h: Holdings) => sumPaisa(h.values());

/** Shares for the first owners, in proportion to the percentages in use now. */
export function openingShares(percents: readonly { id: string; percent: number }[]): Holdings {
  const bps = percents.map((p) => BigInt(Math.round(p.percent * 100)));
  if (sumPaisa(bps) !== BigInt(10_000)) throw new SharesRefused("সবার % মিলে ঠিক ১০০ হতে হবে");
  const split = splitPaisa(OPENING_SHARES, bps);
  return new Map(percents.map((p, i) => [p.id, split[i]]));
}

export type Quote = {
  shares: bigint;
  /** What those whole shares cost, and what is left of the money. */
  cost: bigint;
  over: bigint;
  /** Hundredths of a paisa, for the screen. */
  pricePerShare: number;
  totalAfter: bigint;
};

/** Whole shares for an amount, at the price the company is worth before it. */
export function issueQuote(amount: bigint, preMoney: bigint, total: bigint): Quote {
  if (total <= ZERO) throw new SharesRefused("আগে বর্তমান মালিকদের share বসান");
  if (preMoney <= ZERO) throw new SharesRefused("কোম্পানির মূল্য শূন্যের বেশি হতে হবে");
  if (amount <= ZERO) throw new SharesRefused("টাকা শূন্যের বেশি হতে হবে");
  const shares = (amount * total) / preMoney;
  if (shares === ZERO) throw new SharesRefused("এই টাকায় একটি share-ও হয় না");
  // Rounded up: never a share for less than its price.
  const cost = (shares * preMoney + total - BigInt(1)) / total;
  return { shares, cost, over: amount - cost, pricePerShare: Number(preMoney) / Number(total) / 100, totalAfter: total + shares };
}

/** A split of money by shares: exact, and the same whoever asks. */
export function splitByHoldings(amount: bigint, h: Holdings): Map<string, bigint> {
  const held = [...h].filter(([, n]) => n > ZERO).sort(([a, x], [b, y]) => (x === y ? (a < b ? -1 : 1) : x > y ? -1 : 1));
  if (held.length === 0) {
    if (amount === ZERO) return new Map();
    throw new SharesRefused("কোনো মালিকের share লেখা নেই");
  }
  const parts = splitPaisa(amount, held.map(([, n]) => n));
  return new Map(held.map(([id], i) => [id, parts[i]]));
}

/** A stretch of days in which nobody's shares changed, and what the owners made in it. */
export type OwnerEra = { from: string; to: string | null; holdings: Holdings; result: bigint };

/** The days ownership changed, as stretches. The first reaches back to the beginning. */
export function ownerEras(events: readonly ShareMove[]): Omit<OwnerEra, "result">[] {
  const opening = events.find((e) => e.kind === "OPENING");
  if (!opening) return [];
  const days = [...new Set(events.filter((e) => e.kind !== "OPENING").map((e) => e.day))].sort();
  const starts = [opening.day, ...days.map(nextDay)];
  return starts.map((from, i) => ({
    from: i === 0 ? "" : from,
    to: days[i] ?? null,
    holdings: holdingsAt(events, i === 0 ? (days[0] ?? opening.day) : from),
  }));
}
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

export type OwnerAccount = { entitled: bigint; paid: bigint; left: bigint };

/**
 * What each owner has earned and drawn.
 *
 * Each stretch is divided by the shares held in it, so somebody new gets none
 * of what was made or lost before them, and an old order corrected later still
 * lands on the people who owned the company then.
 */
export function ownerEntitlements(eras: readonly OwnerEra[], payouts: readonly { ownerId: string; amount: bigint }[]): Map<string, OwnerAccount> {
  const out = new Map<string, OwnerAccount>();
  const at = (id: string) => {
    if (!out.has(id)) out.set(id, { entitled: ZERO, paid: ZERO, left: ZERO });
    return out.get(id)!;
  };
  for (const e of eras) for (const [id, part] of splitByHoldings(e.result, e.holdings)) at(id).entitled += part;
  for (const p of payouts) at(p.ownerId).paid += p.amount;
  for (const a of out.values()) a.left = a.entitled - a.paid;
  return out;
}

/**
 * Who gets what out of a payout: everybody in proportion to what is still
 * theirs. Somebody behind, because their shares only ever saw a loss or they
 * were paid too much once, gets nothing until they have caught up. Anything
 * past all of it goes by today's shares.
 */
export function payoutByLeft(left: ReadonlyMap<string, bigint>, now: Holdings, amount: bigint): Map<string, bigint> {
  const due = [...left].filter(([, n]) => n > ZERO);
  const whole = sumPaisa(due.map(([, n]) => n));
  if (amount <= whole) return splitByHoldings(amount, new Map(due));
  const out = new Map(due);
  for (const [id, part] of splitByHoldings(amount - whole, now)) out.set(id, (out.get(id) ?? ZERO) + part);
  return out;
}

/** The most that people who came after the first owners may hold together. */
export const INVESTOR_MAX_PERCENT = 40;

/**
 * Why an event would leave the first owners with too little, or null.
 *
 * They are whoever the ledger was opened with, so a login given to an investor
 * later doesn't make one of them. Only an event that raises the others' part
 * is refused: one that lowers it is always a way back. A gift or an
 * inheritance is nobody investing, and isn't stopped.
 */
export function investorCapProblem(events: readonly ShareMove[], next: ShareMove, free = false): string | null {
  if (next.kind === "OPENING" || free) return null;
  const first = new Set(events.filter((e) => e.kind === "OPENING").map((e) => e.toId));
  const part = (h: Holdings) => ({ held: sumPaisa([...h].filter(([id]) => !first.has(id)).map(([, n]) => n)), total: totalShares(h) });
  const [before, after] = [part(holdingsNow(events)), part(holdingsNow([...events, next]))];
  const grew = after.held * before.total > before.held * after.total;
  if (!grew || after.held * BigInt(100) <= after.total * BigInt(INVESTOR_MAX_PERCENT)) return null;
  const would = Math.ceil((Number(after.held) / Number(after.total)) * 10_000) / 100;
  return `এতে পরে আসা সবার মালিকানা মিলে ${would}% হবে। সীমা ${INVESTOR_MAX_PERCENT}%, বাকিটা শুরুর মালিকদের হাতে থাকতে হবে।`;
}

export type Offer = { sellerId: string; shares: number; untilDay: string; closed: boolean; answers: Record<string, { yes: boolean }> };

/**
 * Why shares can't go to somebody outside yet: the other owners are asked
 * first. Between owners, as a gift or to an heir, nobody has to be asked.
 */
export function offerProblem(o: { holders: readonly string[]; sellerId: string; toId: string; shares: number; price: number; today: string; offers: readonly Offer[] }): string | null {
  if (o.price === 0 || o.holders.includes(o.toId)) return null;
  const others = o.holders.filter((id) => id !== o.sellerId);
  if (others.length === 0) return null;
  const mine = o.offers.filter((x) => !x.closed && x.sellerId === o.sellerId && x.shares >= o.shares);
  if (!mine.length) return "বাইরের কাউকে বেচার আগে বর্তমান মালিকদের প্রস্তাব দিন";
  const settled = mine.some((x) => o.today > x.untilDay || others.every((id) => x.answers[id]?.yes === false));
  return settled ? null : "প্রস্তাবের সময় শেষ হয়নি, আর সব মালিক এখনো \"না\" বলেননি";
}

/** Whether an event moves anybody across a line that changes who is in control. */
export function controlChanges(before: Holdings, after: Holdings): { id: string; line: 25 | 50 }[] {
  const [a, b] = [totalShares(before), totalShares(after)];
  const over = (n: bigint, total: bigint, line: number) => total > ZERO && n * BigInt(100) > total * BigInt(line);
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((id) =>
    ([50, 25] as const)
      .filter((line) => over(before.get(id) ?? ZERO, a, line) !== over(after.get(id) ?? ZERO, b, line))
      .slice(0, 1)
      .map((line) => ({ id, line })),
  );
}

/** A holding as basis points of the company, for people. */
export const holdingBps = (n: bigint, total: bigint) => (total > ZERO ? Number(mulDiv(n, BigInt(10_000), total)) : 0);
