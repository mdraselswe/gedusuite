import { prisma } from "@/lib/prisma";
import { round2 } from "@/lib/money";
import { ZERO, fromPaisa, sumPaisa, toPaisa } from "./paisa";
import { rateOf } from "./contract-rules";
import type { Rate } from "./entitlement";
import { shareMoves } from "./owner-shares";
import { holdingsNow, totalShares } from "./shares";
import { advanceRoom, exitDue, grossValuation, heldTotal, openQuestions, ownersThere, reconcileNow, valuationFacts } from "./pool-data";
import { shareBps, totalClaimBps, valuationLines } from "./pool-valuation";
import { batchAt } from "./batch-data";
import { batchScreen } from "./batch-cycle";
import { dhakaDayKey } from "@/lib/dhaka-time";
import { variantFullName } from "@/lib/variants";
import { fixableEntries } from "./pool-guards";
import { dueCycle, exitCash, problemsNow, type ContractForCycle, type PoolNowData } from "./pool-write";
import { ackState, payableNow, silentFrom, termsOn, type AckState } from "./settlement";

/**
 * The pool's figures as plain numbers, for the screens. Nothing is decided
 * here: every number is one the actions would arrive at themselves.
 */

/** What owners and investors have in the business, from books already read. */
export function capitalOf(now: PoolNowData): { owners: number; investors: number } {
  if (!now.view) return { owners: fromPaisa(valuationLines(grossValuation(now.books, now.extra)).total), investors: 0 };
  const s = now.view.standing;
  return {
    owners: fromPaisa(ownersThere(now.view)),
    investors: fromPaisa(sumPaisa(now.view.parts.map((p) => s.contracts.get(p.contractId)!.capital))),
  };
}

/** What somebody has to look at before confirming a valuation. */
export async function checkSheet(now: PoolNowData) {
  const { shelf } = await valuationFacts(now.books);
  const partners = (now.view?.parts ?? []).filter((p) => p.rate.of === "TOTAL");
  const names = partners.length
    ? await prisma.investmentContract.findMany({ where: { id: { in: partners.map((p) => p.contractId) }, workspaceId: now.workspaceId }, select: { id: true, number: true, investor: { select: { name: true } } } })
    : [];
  return {
    /** Musharaka partners, whose rate has to be agreed again with every new ratio. */
    partners: partners.map((p) => {
      const c = names.find((x) => x.id === p.contractId)!;
      return { contractId: p.contractId, label: `${c.investor.name} (${c.number})`, percent: p.rate.bps / 100 };
    }),
    treasury: now.books.treasury, shelf: shelf.map(({ id, name, count }) => ({ id, name, count })),
  };
}
export type CheckSheet = Awaited<ReturnType<typeof checkSheet>>;

export async function poolScreen(now: PoolNowData) {
  const { books, view } = now;
  const input = grossValuation(books, now.extra);
  if (view) {
    input.investorUndrawn = fromPaisa(sumPaisa([...view.standing.contracts.values()].map((c) => c.undrawn)));
    input.ownersUndrawn = fromPaisa(view.standing.owners.undrawn);
  }
  const { lines, total } = valuationLines(input);
  const parts = view?.parts ?? [];
  const capital = capitalOf(now);
  const whole = toPaisa(round2(capital.owners + capital.investors));
  const [problems, contracts, partners] = await Promise.all([
    problemsNow(now, null),
    prisma.investmentContract.findMany({
      where: { workspaceId: now.workspaceId, id: { in: parts.map((p) => p.contractId) } },
      select: { id: true, number: true, investorId: true, investor: { select: { name: true } } },
    }),
    prisma.partner.findMany({ where: { workspaceId: now.workspaceId }, include: { user: { select: { name: true, email: true } } } }),
  ]);
  const people = parts.map((p) => {
    const c = contracts.find((x) => x.id === p.contractId)!;
    const at = view!.standing.contracts.get(p.contractId)!;
    return {
      contractId: p.contractId, investorId: c.investorId, number: c.number, name: c.investor.name, rate: p.rate as Rate,
      capital: fromPaisa(at.capital), undrawn: fromPaisa(at.undrawn), value: fromPaisa(at.value), shareBps: shareBps(at.capital, whole),
    };
  });
  const due = exitDue(books);
  const held = heldTotal(books);
  const q = view ? openQuestions(view) : null;
  const orders = q
    ? await prisma.order.findMany({
        where: { workspaceId: now.workspaceId, id: { in: [...q.needsDate, ...q.courierLate] } },
        select: { id: true, orderNo: true, date: true, customer: { select: { name: true } } },
      })
    : [];
  const named = (ids: string[]) =>
    ids.flatMap((id) => {
      const o = orders.find((x) => x.id === id);
      return o ? [{ id, label: `#${o.orderNo ?? ""} ${o.customer?.name ?? ""}`.trim() }] : [];
    });
  const r = view ? reconcileNow(view, now.extra) : null;
  const marks = view ? await markable(now) : null;
  return {
    running: !!view,
    startDay: view?.pool.startDay ?? null,
    lines: lines.map((l) => ({ key: l.key, amount: fromPaisa(l.amount) })),
    total: fromPaisa(total),
    capital,
    ownersUndrawn: view ? fromPaisa(view.standing.owners.undrawn) : 0,
    claimBps: view ? totalClaimBps(parts, ownersThere(view)) : 0,
    people,
    /** What it would take if every investor and lender asked for everything today. */
    risk: { need: round2(people.reduce((s, p) => s + p.value, 0) + due + (now.extra.batchInvestors ?? 0) + (now.extra.debts ?? 0)), cash: round2(books.treasury - held) },
    held,
    exitDue: due,
    problems,
    periods: (view?.periods ?? []).map(({ row, profit }) => ({
      seq: row.seq, from: row.fromDay, to: row.toDay, reason: row.reason, profit: fromPaisa(profit.profit),
      ownersBps: shareBps(toPaisa(row.ownersCapital.toString()), toPaisa(row.ownersCapital.toString()) + sumPaisa(row.shares.map((s) => toPaisa(s.capital.toString())))),
      running: profit.runningOrders,
    })),
    /** Wrong entries a correction could name, and what may be marked as bought from the owner. */
    fixable: q?.untagged.length ? await fixableEntries(now.workspaceId) : [],
    marks,
    untagged: (q?.untagged ?? []).map((e) => ({ id: e.id, day: e.day, type: e.type, amount: e.amount, source: e.source })),
    needsDate: named(q?.needsDate ?? []),
    courierLate: named(q?.courierLate ?? []),
    reconcile: r && {
      ledger: fromPaisa(r.ledger), actual: fromPaisa(r.actual), unexplained: fromPaisa(r.unexplained), matches: r.matches,
      causes: r.causes.map((c) => ({ key: c.key, amount: fromPaisa(c.amount) })),
    },
    partners: partners.map((p) => ({ id: p.id, name: p.user.name ?? p.user.email, due: books.partnerDue.get(p.id) ?? 0 })),
    others: parts.map((p) => ({
      contractId: p.contractId, capital: fromPaisa(view!.standing.contracts.get(p.contractId)!.capital), rate: p.rate as Rate,
    })),
  };
}
/** Spending since the pool opened: what could be marked, what is, and big things written off at once. */
async function markable(now: PoolNowData) {
  const { books, workspaceId, view } = now;
  const after = (r: { createdAt: Date }) => r.createdAt > view!.pool.createdAt;
  const goods = await prisma.purchase.findMany({
    where: { workspaceId, id: { in: books.purchases.filter(after).map((p) => p.id) } },
    select: { id: true, productVariant: { select: { attributes: true, product: { select: { name: true } } } } },
  });
  const nameOf = new Map(goods.map((g) => [g.id, variantFullName(g.productVariant.product.name, g.productVariant.attributes)]));
  const rows = [
    ...books.purchases.filter(after).map((p) => ({ entity: "PURCHASE", id: p.id, date: p.date, name: nameOf.get(p.id) ?? "মাল", amount: round2(Number(p.unitCost) * p.quantity) })),
    ...books.internals.filter(after).map((p) => ({ entity: "INTERNAL_PURCHASE", id: p.id, date: p.date, name: p.itemName, amount: round2(Number(p.cost) * p.quantity) })),
    ...books.boosts.filter(after).map((p) => ({ entity: "BOOST", id: p.id, date: p.date, name: "বিজ্ঞাপন", amount: Number(p.amount) })),
  ].map(({ date, ...x }) => ({ ...x, day: dhakaDayKey(date) })).sort((a, b) => (a.day < b.day ? 1 : -1));
  const tagOf = new Map(books.tags.map((t) => [`${t.entity}:${t.entityId}`, t]));
  // One thing bought in pieces, or under another heading, is still one thing.
  const big = new Map<string, { name: string; amount: number }>();
  for (const p of books.internals) {
    if (!after(p) || p.spreadMonths || ["PACKAGING_MATERIAL", "FACEBOOK_ADS", "ONLINE_ADVERTISING", "WEBSITE_HOSTING", "UTILITIES"].includes(p.category)) continue;
    const name = p.itemName.trim();
    const key = `${name.toLowerCase()}|${dhakaDayKey(p.date).slice(0, 7)}`;
    big.set(key, { name, amount: round2((big.get(key)?.amount ?? 0) + Number(p.cost) * p.quantity) });
  }
  return {
    rows: rows.filter((r) => !tagOf.has(`${r.entity}:${r.id}`)).slice(0, 200),
    marked: rows.flatMap((r) => {
      const t = tagOf.get(`${r.entity}:${r.id}`);
      return t ? [{ ...r, kind: t.kind as string, marketPrice: t.marketPrice }] : [];
    }),
    big: [...big.values()].filter((x) => x.amount >= Number(view!.pool.equipmentSpreadMin)),
  };
}

export type PoolScreen = Awaited<ReturnType<typeof poolScreen>>;

export type SettlementLine = {
  id: string; cycle: number; day: string; change: number; due: number; paid: number;
  state: AckState; silentFrom: string | null; payable: number; latest: boolean;
  /** Their contract turns it into capital: cash only if they ask. */
  reinvest: boolean;
  sentDay: string | null; late: { day: string; note: string } | null;
};

/** One contract's live figures and what can be done with it next. */
export async function contractState(now: PoolNowData, c: ContractForCycle) {
  const books = c.kind === "BATCH_MUDARABA" ? now.books.batches : null;
  const mine = books && c.startDay ? batchAt(books, c.id) : null;
  const at = mine ? { capital: mine.left, undrawn: mine.undrawn, value: mine.value, total: mine.total, overLoss: false } : now.view?.standing.contracts.get(c.id) ?? null;
  const live = c.status === "ACTIVE" && !!at;
  const [settlements, exits, buyers, moves] = await Promise.all([
    prisma.investmentSettlement.findMany({ where: { contractId: c.id }, orderBy: { cycle: "desc" }, include: { ack: true, txns: true } }),
    prisma.investorExit.findMany({ where: { contractId: c.id }, orderBy: { createdAt: "desc" } }),
    prisma.investmentContract.findMany({
      where: { workspaceId: now.workspaceId, status: "SIGNED", id: { not: c.id }, kind: { not: "BATCH_MUDARABA" }, txns: { none: {} } },
      select: { id: true, number: true, investor: { select: { name: true } } },
    }),
    shareMoves(prisma, now.workspaceId),
  ]);
  const lines: SettlementLine[] = settlements.map((s, i) => {
    const paid = round2(s.txns.filter((t) => t.type === "PROFIT_PAID").reduce((n, t) => n + Number(t.amount), 0));
    const allowed = payableNow({
      payable: toPaisa((s.snapshot as { payable: number }).payable), paid: toPaisa(paid), today: now.books.today,
      ack: s.ack && { ...s.ack, disputedAmount: s.ack.disputedAmount === null ? null : toPaisa(s.ack.disputedAmount.toString()) },
    });
    return {
      id: s.id, cycle: s.cycle, day: s.asOfDay, change: round2(Number(s.entitled) - Number(s.previousEntitled)), due: Number(s.due), paid,
      state: ackState(s.ack, now.books.today), silentFrom: s.ack ? silentFrom(s.ack.sentDay, s.ack.disputeDays) : null,
      payable: i === 0 && live ? Math.min(fromPaisa(allowed), fromPaisa(at!.undrawn)) : 0, latest: i === 0,
      reinvest: s.payoutMode === "REINVEST", sentDay: s.ack?.sentDay ?? null, late: s.ack?.lateDay ? { day: s.ack.lateDay, note: s.ack.lateNote ?? "" } : null,
    };
  });
  const signedPapers = new Set(
    (await prisma.contractDocument.findMany({ where: { contractId: c.id, kind: "ADDENDUM", status: "SIGNED" }, select: { id: true } })).map((d) => d.id),
  );
  const cycle = live ? dueCycle(c, now.books.today) : null;
  return {
    live,
    capital: at ? fromPaisa(at.capital) : 0, undrawn: at ? fromPaisa(at.undrawn) : 0, value: at ? fromPaisa(at.value) : 0,
    /** Profit so far with orders still on their way counted as if they arrive. Owed to nobody. */
    estimate: live ? fromPaisa(mine ? mine.accrued : (now.view!.accrued.get(c.id) ?? ZERO)) : 0,
    entitled: at ? fromPaisa(at.total) : 0,
    /** The most an advance can be today. A batch works its own out. */
    /** Cash ahead of time only if they ask for it: the contract keeps profit back. */
    keepsProfit: termsOn(c.terms as unknown as { effectiveDay: string | null; payoutMode: string }[], now.books.today).payoutMode !== "PAY_EACH",
    advance: live && !mine && now.view ? fromPaisa(advanceRoom(now.view, c.id)) : null,
    exitRoute: termsOn(c.terms as unknown as { effectiveDay: string | null; exitRoute: string }[], now.books.today).exitRoute,
    /** Their part of the cash there is, among everybody leaving. */
    exitCash: exitCash(now, c.id),
    ownersUndrawn: now.view ? fromPaisa(now.view.standing.owners.undrawn) : 0,
    whole: round2(Object.values(capitalOf(now)).reduce((a, b) => a + b, 0)),
    rate: now.view?.parts.find((p) => p.contractId === c.id)?.rate ?? rateOf(c),
    overLoss: at?.overLoss ?? false,
    /** The goods behind a batch contract. */
    batch: mine ? await batchScreen(books!, c.id) : null,
    next: cycle?.next ? { day: cycle.next.day, payout: cycle.next.payout, late: cycle.late } : null,
    settlements: lines,
    exits: exits.map((e) => ({
      id: e.id, status: e.status, partial: e.partialAmount === null ? null : Number(e.partialAmount), noticeDay: e.noticeDay, readyDay: e.readyDay,
      ready: now.books.today >= e.readyDay, route: e.route, agreedRoute: e.agreedRoute, routeSigned: !!e.routePaperId && signedPapers.has(e.routePaperId), valueDay: e.valueDay, value: e.value === null ? null : Number(e.value),
      adjustment: e.finalAdjustment === null ? null : Number(e.finalAdjustment), finalised: !!e.finalisedDay,
      left: e.value === null || e.partialAmount !== null ? 0 : exitDue(now.books, c.id),
    })),
    /** Shares in the company, once there are any: they can take some instead of cash. */
    companyShares: Number(totalShares(holdingsNow(moves))),
    buyers: buyers.map((b) => ({ id: b.id, label: `${b.number} · ${b.investor.name}` })),
  };
}
export type ContractState = Awaited<ReturnType<typeof contractState>>;
