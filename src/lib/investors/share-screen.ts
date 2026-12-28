import { prisma } from "@/lib/prisma";
import { ownerBook, shareMoves } from "./owner-shares";
import { ZERO, fromPaisa, sumPaisa } from "./paisa";
import { SharesRefused, controlChanges, holdingBps, holdingsAt, holdingsNow, totalShares, type Holdings } from "./shares";

/** The ownership page as plain numbers. */

const pct = (h: Holdings, id: string) => holdingBps(h.get(id) ?? ZERO, totalShares(h)) / 100;

export async function shareScreen(workspaceId: string, askedDay?: string) {
  const [book, rows, offers, partners, investors, holders] = await Promise.all([
    ownerBook(workspaceId),
    prisma.shareEvent.findMany({
      where: { workspaceId }, orderBy: [{ seq: "desc" }, { createdAt: "desc" }],
      include: { from: { select: { name: true } }, to: { select: { name: true } } },
    }),
    prisma.shareOffer.findMany({ where: { workspaceId, closed: false }, orderBy: { createdAt: "desc" }, include: { seller: { select: { name: true } } } }),
    prisma.partner.findMany({ where: { workspaceId }, include: { user: { select: { name: true, email: true } }, shareholder: { select: { id: true } } }, orderBy: { createdAt: "asc" } }),
    prisma.investor.findMany({ where: { workspaceId, shareholder: null }, select: { id: true, name: true } }),
    prisma.shareholder.findMany({ where: { workspaceId }, select: { id: true, name: true } }),
  ]);
  const moves = book?.moves ?? [];
  const now = holdingsNow(moves);
  const day = askedDay && /^\d{4}-\d{2}-\d{2}$/.test(askedDay) ? askedDay : (book?.today ?? "");
  const shown = holdingsAt(moves, day);
  const nameOf = new Map(holders.map((h) => [h.id, h.name]));
  const events = rows.map((e) => ({
    id: e.id, kind: e.kind, draft: e.status === "DRAFT", day: e.day, from: e.from?.name ?? null, to: e.to?.name ?? null, shares: e.shares,
    amount: Number(e.amount), companyValue: e.companyValue === null ? null : Number(e.companyValue), promised: e.promised === null ? null : Number(e.promised),
    docNumber: e.docNumber, docDay: e.docDay, reason: e.reason, prior: e.priorProfit, settled: Number(e.settledTotal),
  }));
  const drafts = rows.filter((e) => e.status === "DRAFT").map((e) => {
    let after: Holdings | null = null;
    let problem: string | null = null;
    try {
      after = holdingsNow([...moves, { id: e.id, kind: e.kind, day: "9999-12-30", fromId: e.fromId, toId: e.toId, shares: BigInt(e.shares) }]);
    } catch (x) {
      if (!(x instanceof SharesRefused)) throw x;
      problem = x.message;
    }
    const people = after ? [...new Set([...now.keys(), ...after.keys()])] : [];
    return {
      ...events.find((x) => x.id === e.id)!, problem,
      sides: people.map((id) => ({ id, name: nameOf.get(id) ?? "", before: pct(now, id), after: pct(after!, id), shares: Number(after!.get(id) ?? ZERO) })),
      control: after ? controlChanges(now, after).map((c) => `${nameOf.get(c.id) ?? ""}: ${c.line}%`) : [],
    };
  });
  return {
    open: !!book, day, total: Number(totalShares(now)),
    prior: book ? fromPaisa(sumPaisa([...book.accounts.values()].map((a) => a.left))) : 0,
    people: (book?.people ?? []).filter((x) => now.has(x.id)).map((x) => {
      const a = book!.accounts.get(x.id);
      return {
        id: x.id, name: x.name, phone: x.phone, login: !!x.partnerId, investorId: x.investorId,
        shares: Number(now.get(x.id) ?? ZERO), percent: pct(now, x.id),
        onDay: Number(shown.get(x.id) ?? ZERO), onDayPercent: pct(shown, x.id),
        earned: fromPaisa(a?.entitled ?? ZERO), paid: fromPaisa(a?.paid ?? ZERO), left: fromPaisa(a?.left ?? ZERO),
      };
    }),
    events: events.filter((e) => !e.draft), drafts,
    offers: offers.map((o) => ({
      id: o.id, sellerId: o.sellerId, seller: o.seller.name, shares: o.shares, price: Number(o.price), day: o.day, untilDay: o.untilDay,
      answers: Object.entries(o.answers as Record<string, { yes: boolean; how: string; day: string }>).map(([id, a]) => ({ name: nameOf.get(id) ?? "", ...a })),
    })),
    opening: partners.filter((p) => Number(p.profitSharePercent) > 0).map((p) => ({ name: p.user.name ?? p.user.email, percent: Number(p.profitSharePercent) })),
    /** Everybody who could be given shares, and who is not in the ledger yet. */
    others: [
      ...partners.filter((p) => !p.shareholder).map((p) => ({ value: `partner:${p.id}`, label: `${p.user.name ?? p.user.email} (পার্টনার)` })),
      ...investors.map((i) => ({ value: `investor:${i.id}`, label: `${i.name} (investor)` })),
    ],
    freePartners: partners.filter((p) => !p.shareholder).map((p) => ({ value: p.id, label: p.user.name ?? p.user.email })),
  };
}
export type ShareScreen = Awaited<ReturnType<typeof shareScreen>>;

/** One owner's own figures, for their statement. */
export async function holderStatement(workspaceId: string, id: string) {
  const [book, rows, payouts] = await Promise.all([
    ownerBook(workspaceId),
    prisma.shareEvent.findMany({ where: { workspaceId, status: "CONFIRMED", OR: [{ fromId: id }, { toId: id }] }, orderBy: { seq: "asc" }, include: { from: true, to: true } }),
    prisma.ownerPayout.findMany({ where: { workspaceId, shareholderId: id }, include: { distribution: { select: { date: true } } }, orderBy: { distribution: { date: "asc" } } }),
  ]);
  const person = book?.people.find((x) => x.id === id);
  if (!book || !person) return null;
  const now = holdingsNow(await shareMoves(prisma, workspaceId));
  return {
    person, shares: Number(now.get(id) ?? ZERO), total: Number(totalShares(now)), percent: pct(now, id), account: book.accounts.get(id) ?? { entitled: ZERO, paid: ZERO, left: ZERO },
    events: rows, payouts, today: book.today,
  };
}
