import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { dhakaToday } from "@/lib/dhaka-time";
import { treasuryBalance } from "@/lib/finance";
import { ConcurrentWrite, runSerializable } from "@/lib/tx";
import { computeOrderTotals } from "@/lib/orders";
import { round2 } from "@/lib/money";
import { businessOf, nextPaperNumber, storePaper } from "./documents";
import { ratePaper, statementPaper } from "./papers";
import { ZERO, fromPaisa, maxPaisa, minPaisa, sumPaisa, toPaisa } from "./paisa";
import { addDays } from "./contract-rules";
import {
  flows,
  grossValuation,
  heldTotal,
  openPool,
  openQuestions, ownersThere,
  poolAt,
  poolSettingsOf,
  profitUpTo,
  readBooks,
  reconcileNow,
  valuationFacts,
  type Books,
  type HoldingsExtra,
  type LoadedPool,
  type PoolView,
} from "./pool-data";
import { valuationBlockers, valuationLines } from "./pool-valuation";
import { PoolRefused, nextPeriod, type NextPeriod, type PoolChange } from "./pool-change";
import { poolStamp } from "./owner-view";
import { fairCash, nextCycle, schedule, settle, termsOn, type CashClaim, type TermsRow } from "./settlement";
import { extraHoldings } from "./extra-holdings";
import { batchCash } from "./batch-data";

/**
 * Writing to the pool: a new ratio period, or a closed cycle.
 *
 * Everything is worked out before the transaction, from figures that take
 * dozens of reads, and the transaction then checks that nothing it was worked
 * out from has moved. If it has, the person is asked to try again.
 */

/** What somebody confirmed with their own eyes on the day. */
export type Checks = {
  stockCounted: boolean;
  /** Variants whose count on the shelf wasn't the one shown. */
  countedDifferently: { id: string; counted: number }[];
  treasuryCounted: number | null;
  /** Musharaka rates for the new ratio, in percent, and how they were agreed. */
  rates?: { contractId: string; percent: number }[];
  ratesConsent?: string;
};

export type PoolNowData = {
  workspaceId: string;
  books: Books;
  view: PoolView | null;
  extra: HoldingsExtra;
  stamp: string;
};

export async function readPoolNow(workspaceId: string): Promise<PoolNowData> {
  const stamp = await poolStamp(prisma, workspaceId);
  const pool = await openPool(workspaceId);
  const [books, extra] = await Promise.all([readBooks(workspaceId, pool), extraHoldings(workspaceId)]);
  const view = pool ? await poolAt(books, pool, books.today) : null;
  return { workspaceId, books, view, extra, stamp };
}

/** Everything standing in the way of using today's figures. Empty means go. */
export async function problemsNow(now: PoolNowData, checks: Checks | null): Promise<{ key: string; message: string; items?: string[] }[]> {
  const facts = await valuationFacts(now.books);
  const gross = valuationLines(grossValuation(now.books, now.extra)).total;
  const shelf = new Map(facts.shelf.map((s) => [s.id, s]));
  const wrong = (checks?.countedDifferently ?? []).filter((c) => (shelf.get(c.id)?.count ?? 0) !== c.counted);
  const out: { key: string; message: string; items?: string[] }[] = valuationBlockers({
    pendingOrders: facts.pendingOrders,
    negativeStock: facts.negativeStock,
    noCost: facts.noCost,
    stockCountMatches: !checks || (checks.stockCounted ? wrong.length === 0 : null),
    treasuryMatches: !checks || (checks.treasuryCounted === null ? null : round2(checks.treasuryCounted) === now.books.treasury),
    ownersCapital: now.view ? ownersThere(now.view) : gross,
  });
  if (now.view) out.push(...ledgerProblems(now.view, now.extra));
  return out;
}

/** What stops a cycle being closed or a ratio being changed in a running pool. */
export function ledgerProblems(view: PoolView, extra: HoldingsExtra): { key: string; message: string; items?: string[] }[] {
  const q = openQuestions(view);
  const out: { key: string; message: string; items?: string[] }[] = [];
  if (q.untagged.length) {
    out.push({
      key: "untagged", message: "এই ট্রেজারি এন্ট্রিগুলোর ধরন বাছা হয়নি:",
      items: q.untagged.map((e) => `${e.day} · ${e.source} · ${e.amount.toFixed(2)}`),
    });
  }
  if (q.needsDate.length) {
    out.push({ key: "needsDate", message: `${q.needsDate.length}টি অর্ডার কবে ডেলিভারি হয়েছে জানা নেই, তারিখ দিন।` });
  }
  if (q.nobodyPaid.count) {
    out.push({
      key: "nobodyPaid",
      message: `${q.nobodyPaid.count}টি কেনা বা খরচে (${q.nobodyPaid.amount.toFixed(2)}) টাকা কে দিলেন লেখা নেই। উৎস ঠিক করুন।`,
    });
  }
  // Until everybody has sat down over it (ফেজ ৯); see settleOverLoss.
  const over = [...view.standing.contracts].filter(([, c]) => c.overLoss);
  if (over.length) {
    out.push({ key: "overLoss", message: "একজন অংশীদারের লস তাঁর মূলধনের চেয়ে বেশি হয়ে গেছে। আগে সবাই বসে সিদ্ধান্ত নিন।" });
  }
  const r = reconcileNow(view, extra);
  if (!r.matches && out.length === 0) {
    out.push({
      key: "mismatch",
      message: `খাতার হিসাবে থাকার কথা ${fromPaisa(r.ledger).toFixed(2)}, আছে ${fromPaisa(r.actual).toFixed(2)}। ` +
        `${fromPaisa(r.unexplained).toFixed(2)} টাকার কারণ জানা যায়নি।`,
    });
  }
  return out;
}

export function refuseIf(problems: { message: string; items?: string[] }[]) {
  if (problems.length) {
    throw new PoolRefused(problems.map((p) => p.message + (p.items?.length ? ` ${p.items.slice(0, 5).join("; ")}` : "")).join("\n"));
  }
}

const dec = (v: bigint) => fromPaisa(v);

/** The transaction every pool write runs in: nothing may have moved since it was read. */
export async function poolTx<T>(now: PoolNowData, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return runSerializable(async (tx) => {
    if ((await poolStamp(tx, now.workspaceId)) !== now.stamp) throw new ConcurrentWrite();
    if (round2(await treasuryBalance(now.workspaceId, tx)) !== round2(now.books.treasury)) throw new ConcurrentWrite();
    return work(tx);
    // Longer than most: the whole of the books is read again in here.
  }, { timeout: 30_000 });
}

export type PeriodWrite = { now: PoolNowData; next: NextPeriod; pool: LoadedPool | null; reason: string; checks: Checks };

/**
 * A new ratio needs every musharaka partner's rate agreed again, the same or
 * another (ফেজ ৯). Money going out doesn't wait for it: how a rate then comes
 * down was signed in the contract itself.
 */
async function withRates(now: PoolNowData, checks: Checks, list: PoolChange[]): Promise<PoolChange[]> {
  const partners = (now.view?.parts ?? []).filter((p) => p.rate.of === "TOTAL");
  const going = list.flatMap((c) => (c.kind === "LEAVE" ? [c.contractId] : []));
  const staying = partners.filter((p) => !going.includes(p.contractId));
  if (!staying.length || list.every((c) => c.kind === "WITHDRAW" || c.kind === "LEAVE")) return list;
  if (!checks.ratesConsent) throw new PoolRefused("অনুপাত বদলাচ্ছে। মুশারাকা অংশীদারের হার কত থাকবে, আর তিনি কীভাবে সম্মতি দিলেন, লিখুন।");
  const rates = staying.map((p): PoolChange => {
    const typed = checks.rates?.find((r) => r.contractId === p.contractId);
    const bps = typed ? Math.round(typed.percent * 100) : p.rate.bps;
    if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new PoolRefused("হার ০% থেকে ১০০%-এর মধ্যে দিন");
    return { kind: "RATE", contractId: p.contractId, bps };
  });
  return [...rates, ...list];
}

/** Work out the next ratio period, or throw with every reason it can't be. */
export async function planPeriod(
  workspaceId: string,
  checks: Checks,
  reason: string,
  changes: (now: PoolNowData) => PoolChange[] | Promise<PoolChange[]>,
): Promise<PeriodWrite> {
  const now = await readPoolNow(workspaceId);
  const problems = await problemsNow(now, checks);
  refuseIf(problems.filter((p) => p.key !== "ownersCapital"));
  const view = now.view;
  const asked = await changes(now);
  // With nothing of the owners' own left, their money coming in and anybody's
  // going out are the ways forward, so neither waits for the other (৩.৩).
  if (!asked.every((c) => ["LEAVE", "WITHDRAW", "OWNERS_IN"].includes(c.kind))) refuseIf(problems);
  const list = await withRates(now, checks, asked);
  const sleeping = new Set(
    (await prisma.investmentContract.findMany({ where: { workspaceId, kind: "MUSHARAKA", investorWorks: false }, select: { id: true } })).map((c) => c.id),
  );
  const gross = valuationLines(grossValuation(now.books, now.extra)).total;
  const next = view
    ? nextPeriod({ standing: { ...view.standing, owners: { ...view.standing.owners, capital: ownersThere(view) } }, parts: view.parts, ownersCapital: view.eras[view.eras.length - 1].ownersCapital, money: view.money, sleeping }, list)
    : nextPeriod(
        {
          standing: {
            profit: ZERO, contracts: new Map(), capital: gross, assets: gross,
            owners: { entitled: ZERO, undrawn: ZERO, capital: gross, value: gross },
          },
          parts: [], ownersCapital: gross, money: [], sleeping,
        },
        list,
      );
  return { now, next, pool: view?.pool ?? null, reason, checks };
}

/** A page for every musharaka partner whose rate is not what it was. */
async function writeRatePapers(tx: Prisma.TransactionClient, w: PeriodWrite) {
  for (const s of w.next.shares) {
    const was = w.now.view?.parts.find((p) => p.contractId === s.contractId);
    if (!was || was.rate.bps === s.rate.bps) continue;
    const c = await tx.investmentContract.findUniqueOrThrow({ where: { id: s.contractId }, include: { investor: { select: { name: true } } } });
    const today = w.now.books.today;
    await storePaper(tx, c.workspaceId, c.id, ratePaper(
      {
        number: await nextPaperNumber(tx, c.id, c.number, "ADDENDUM", "A"), day: today,
        business: await businessOf(tx, c.workspaceId), investor: c.investor.name, contractNumber: c.number,
      },
      { from: was.rate.bps, to: s.rate.bps, startsOn: addDays(today, 1), why: w.next.ratesEased ? null : (w.checks.ratesConsent ?? null) },
    ));
  }
}

/** Write the period. Opens the pool if this is its first. Returns the period's id, and the valuation line by line as far as everybody's capital before it. */
export async function writePeriod(tx: Prisma.TransactionClient, w: PeriodWrite): Promise<{ poolId: string; periodId: string; lines: { key: string; amount: number }[] }> {
  const { now, next, workspaceId } = { ...w, workspaceId: w.now.workspaceId };
  const today = now.books.today;
  const input = grossValuation(now.books, now.extra);
  if (now.view) {
    input.investorUndrawn = fromPaisa(sumPaisa([...now.view.standing.contracts.values()].map((c) => c.undrawn)));
    input.ownersUndrawn = fromPaisa(now.view.standing.owners.undrawn);
  }
  const { lines, total } = valuationLines(input);
  const valuation = {
    day: today,
    lines: lines.map((l) => ({ key: l.key, amount: fromPaisa(l.amount) })),
    checks: { stockCounted: w.checks.stockCounted, treasuryCounted: w.checks.treasuryCounted },
    flows: flows(now.books),
    claimBps: next.claimBps,
    ratesEased: next.ratesEased,
  };

  let poolId = w.pool?.id;
  let seq = 1;
  if (!poolId) {
    const ws = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { poolSettings: true } });
    const s = poolSettingsOf(ws.poolSettings);
    // Judged with the limit the pool will run on, not the default.
    const before = await profitUpTo({ ...now.books, pool: { ...s, startDay: today } as never }, today);
    const pool = await tx.investmentPool.create({
      data: { workspaceId, openKey: workspaceId, startDay: today, ...s, profitBefore: dec(before.accrued) },
    });
    poolId = pool.id;
  } else {
    const last = w.pool!.periods[w.pool!.periods.length - 1];
    seq = last.seq + 1;
    await tx.poolPeriod.update({ where: { id: last.id }, data: { toDay: today } });
  }
  const period = await tx.poolPeriod.create({
    data: {
      workspaceId, poolId, seq, fromDay: addDays(today, 1), reason: w.reason,
      ownersCapital: dec(next.ownersCapital),
      ownersBase: dec(now.view ? now.view.owners.capital : next.ownersCapital),
      ownersTaken: dec(now.view ? now.view.owners.taken : ZERO),
      valuation, valuationTotal: dec(total),
      shares: {
        create: next.shares.map((s) => ({
          workspaceId, contractId: s.contractId, capital: dec(s.capital),
          rateOfTotal: s.rate.of === "TOTAL", rateBps: s.rate.bps,
          base: dec(s.base), taken: dec(s.taken), finalised: dec(s.finalised), keepNum: dec(s.keepNum), keepDen: dec(s.keepDen),
        })),
      },
    },
  });
  await writeRatePapers(tx, w);
  // The shelf and the ledger differ by orders on their way; a paper that ends in
  // everybody's capital has to say so.
  const gap = now.view ? ownersThere(now.view) + sumPaisa(now.view.parts.map((p) => now.view!.standing.contracts.get(p.contractId)!.capital)) - total : ZERO;
  return { poolId, periodId: period.id, lines: [...valuation.lines, { key: "booksGap", amount: fromPaisa(gap) }] };
}

/** The cash a pool write may spend: the till less everything held, owed to investors who left, or in other people's batches. */
export async function assertCash(tx: Prisma.TransactionClient, now: PoolNowData, need: number, ownDue = 0, ownBatches: readonly string[] = []) {
  const input = grossValuation(now.books, now.extra);
  const free = round2(now.books.treasury - (input.held ?? 0) - Math.max(0, round2((input.exitDue ?? 0) - ownDue)) - fromPaisa(batchCash(now.books.batches, ownBatches)));
  if (free < need) {
    throw new PoolRefused(
      `দেওয়ার মতো নগদ নেই: আমানত ও আগের পাওনা বাদে আছে ${free.toFixed(2)}, লাগবে ${need.toFixed(2)}। টাকাটা পাওনা হিসেবে থাকবে।`,
    );
  }
}

/** Everybody leaving with something still to come: a fixed price, or a notice that has run out. */
function leavers(now: PoolNowData): CashClaim[] {
  const paidOut = (exitId: string) => sumPaisa(now.books.investorTxns.filter((t) => t.exitId === exitId).map((t) => toPaisa(t.amount.toString())));
  return now.books.exits.flatMap((e): CashClaim[] => {
    const paid = paidOut(e.id);
    if (e.value !== null) {
      if (e.partialAmount !== null || e.route === "SELL_DOWN" || e.status === "CANCELLED") return [];
      return [{ contractId: e.contractId, whole: toPaisa(e.value.toString()) + toPaisa((e.finalAdjustment ?? 0).toString()), paid }];
    }
    const at = now.view?.standing.contracts.get(e.contractId);
    if (!at || !["NOTICE", "PAYING"].includes(e.status) || e.readyDay > now.books.today) return [];
    const left = e.partialAmount === null ? at.value : minPaisa(at.value, toPaisa(e.partialAmount.toString()));
    return [{ contractId: e.contractId, whole: paid + left, paid }];
  }).filter((c) => c.whole > c.paid);
}

/** What one of them may be paid today: their part of the cash there is (৩.১২). */
export function exitCash(now: PoolNowData, contractId: string): { mine: number; others: number } {
  const cash = maxPaisa(toPaisa(now.books.treasury) - toPaisa(heldTotal(now.books)) - batchCash(now.books.batches), ZERO);
  const all = leavers(now);
  return { mine: fromPaisa(fairCash(cash, all).get(contractId) ?? ZERO), others: all.filter((c) => c.contractId !== contractId).length };
}

export function assertExitCash(now: PoolNowData, contractId: string, need: number, hint = "") {
  const { mine, others } = exitCash(now, contractId);
  if (need <= mine) return;
  throw new PoolRefused(
    (others
      ? `আরও ${others} জনের পাওনা বাকি। নগদ সবার পাওনার অনুপাতে ভাগ হয়, তাঁর ভাগে এখন ${mine.toFixed(2)}, লাগবে ${need.toFixed(2)}।`
      : `দেওয়ার মতো নগদ নেই: আমানত বাদে আছে ${mine.toFixed(2)}, লাগবে ${need.toFixed(2)}।`) + (hint ? ` ${hint}` : ""),
  );
}

// ── Cycles ──────────────────────────────────────────────────────────

export type ContractForCycle = Prisma.InvestmentContractGetPayload<{ include: { terms: true; settlements: true } }>;

export async function contractForCycle(workspaceId: string, contractId: string): Promise<ContractForCycle | null> {
  return prisma.investmentContract.findFirst({
    where: { id: contractId, workspaceId },
    include: { terms: { orderBy: { createdAt: "asc" } }, settlements: { orderBy: { cycle: "asc" } } },
  });
}

export function dueCycle(c: ContractForCycle, today: string) {
  const last = c.settlements[c.settlements.length - 1] ?? null;
  const next = nextCycle(c, c.terms as TermsRow[], last?.asOfDay ?? null);
  return { last, next, late: !!next && next.day < today };
}

export type SettlementSnapshot = {
  payable: number;
  periods: {
    from: string; to: string; /** What customers were charged on the orders counted. */ sales?: number; capital: number; totalCapital: number; rateBps: number; rateOf: "OWN" | "TOTAL"; profit: number;
    lines: { key: string; amount: number }[];
    orders: { id: string; profit: number; state: string }[];
    runningOrders: number;
    /** A batch of their own: nobody else's capital is in it. */
    batch?: true;
    /** …and which pieces of it had gone where on the day. */
    goods?: { purchaseId: string; name: string; day: string; unitCost: number; amount: number; bought: number; sold: number; onWay: number; lost: number; given: number; left: number }[];
  }[];
  capital: number;
  undrawn: number;
};

/** Everything a statement says, worked out as of a day. Nothing is written. */
export function cycleFigures(view: PoolView, today: PoolView, c: ContractForCycle, opts: { payoutDay: boolean; terms: TermsRow }) {
  const at = view.standing.contracts.get(c.id);
  if (!at) throw new PoolRefused("এই চুক্তি পুলে নেই");
  const last = c.settlements[c.settlements.length - 1] ?? null;
  const previous = last ? toPaisa(last.entitled.toString()) : ZERO;
  const eras = view.eras.map((e, i) => ({ e, i })).filter(({ e }) => e.parts.some((p) => p.contractId === c.id));
  const poolProfit = sumPaisa(eras.map(({ e }) => e.profit));
  const now = today.standing.contracts.get(c.id)!;
  const s = settle({
    total: at.total, previousTotal: previous, undrawn: at.undrawn, undrawnNow: now.undrawn,
    mode: opts.terms.payoutMode, isPayoutDay: opts.payoutDay,
  });
  const money = view.money.find((m) => m.contractId === c.id)!;
  const sold = new Map(view.books.orders.map((o) => [o.id, o]));
  const snapshot: SettlementSnapshot = {
    payable: fromPaisa(s.payable),
    periods: eras.map(({ e, i }) => {
      const part = e.parts.find((p) => p.contractId === c.id)!;
      const total = sumPaisa(e.parts.map((p) => p.capital)) + e.ownersCapital;
      const p = view.periods[i];
      return {
        from: p.row.fromDay, to: p.row.toDay && p.row.toDay < view.asOf ? p.row.toDay : view.asOf,
        capital: fromPaisa(part.capital), totalCapital: fromPaisa(total),
        rateBps: part.rate.bps, rateOf: part.rate.of,
        profit: fromPaisa(e.profit),
        sales: round2(p.profit.orders.reduce((n, o) => {
          const order = o.state === "REALISED" ? sold.get(o.id) : undefined;
          return n + (order?.status === "DELIVERED" ? computeOrderTotals(order).customerTotal : 0);
        }, 0)),
        lines: p.profit.lines.map((l) => ({ key: l.key, amount: fromPaisa(l.amount) })),
        orders: p.profit.orders.map((o) => ({ id: o.id, profit: fromPaisa(o.profit), state: o.state })),
        runningOrders: p.profit.runningOrders,
      };
    }),
    capital: fromPaisa(at.capital), undrawn: fromPaisa(at.undrawn),
  };
  return {
    poolProfit, poolProfitChange: poolProfit - (last ? toPaisa(last.poolProfit.toString()) : ZERO),
    entitled: at.total, previousEntitled: previous, ...s,
    taken: money.taken + (money.finalised ?? ZERO), value: at.value, snapshot,
  };
}

export async function writeCycle(
  tx: Prisma.TransactionClient,
  c: ContractForCycle,
  day: string,
  f: ReturnType<typeof cycleFigures>,
  meta: { payoutDay: boolean; mode: TermsRow["payoutMode"]; userId: string },
) {
  const cycle = (c.settlements[c.settlements.length - 1]?.cycle ?? 0) + 1;
  const row = await tx.investmentSettlement.create({
    data: {
      workspaceId: c.workspaceId, contractId: c.id, cycle, asOfDay: day,
      poolProfit: dec(f.poolProfit), poolProfitChange: dec(f.poolProfitChange),
      entitled: dec(f.entitled), previousEntitled: dec(f.previousEntitled),
      refilled: dec(f.refilled), profitPart: dec(f.profit), lossPart: dec(f.loss),
      taken: dec(f.taken), due: dec(f.due), payoutMode: meta.mode, isPayoutDay: meta.payoutDay,
      value: dec(f.value), snapshot: f.snapshot, createdById: meta.userId,
    },
  });
  // The page they are sent, kept as it was: a name or a wording changed later
  // doesn't change a statement somebody has already read.
  const [business, who] = [
    await businessOf(tx, c.workspaceId),
    await tx.investor.findUniqueOrThrow({ where: { id: c.investorId }, select: { name: true } }),
  ];
  await storePaper(tx, c.workspaceId, c.id, statementPaper(
    { number: statementNumber(c.number, cycle), day: dhakaToday(), business, investor: who.name, contractNumber: c.number },
    {
      cycle, asOf: day, poolProfit: dec(f.poolProfit), previous: dec(f.previousEntitled), entitled: dec(f.entitled), refilled: dec(f.refilled),
      profit: dec(f.profit), loss: dec(f.loss), taken: dec(f.taken), due: dec(f.due), value: dec(f.value),
      mode: meta.mode, payoutDay: meta.payoutDay, disputeDays: termsOn(c.terms as TermsRow[], day).disputeDays, snapshot: f.snapshot,
    },
  ), "LOCKED");
  return row;
}

export const statementNumber = (contract: string, cycle: number) => `${contract}-H${cycle}`;

/**
 * Close the books on one contract today, between two cycles.
 *
 * Taking money out settles part of the result for good, so what it was has to
 * be on record first. Cycles that are already due must be closed before it.
 */
export function interimCycle(now: PoolNowData, c: ContractForCycle) {
  const view = now.view!;
  const { next, last, late } = dueCycle(c, now.books.today);
  if (late) throw new PoolRefused(`আগে ${next!.day} তারিখের হিসাব বন্ধ করুন`);
  const terms = next?.terms ?? (c.terms[c.terms.length - 1] as TermsRow);
  // Settled today already and nothing has moved: the same figures again say nothing.
  const f = cycleFigures(view, view, c, { payoutDay: true, terms });
  const needed = !last || last.asOfDay !== now.books.today || f.entitled !== toPaisa(last.entitled.toString());
  return { figures: f, terms, needed };
}

export { schedule };
