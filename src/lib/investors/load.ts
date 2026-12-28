import { prisma } from "@/lib/prisma";
import { buildHistory, summarise, type HistoryRow } from "./history";
import { badgesFor, bn, type BadgeSource, type KindBadge } from "./contract-kinds";
import { rateOf } from "./contract-rules";
import { shareMoves } from "./owner-shares";
import { debtLeft } from "./debt";
import { movesOf } from "./debt-view";
import { ZERO, fromPaisa, sumPaisa, toPaisa } from "./paisa";
import { holdingBps, holdingsNow, totalShares } from "./shares";

/** Reading investors for the screens: the list and one person's page. */

const ENDED = ["CLOSED", "CANCELLED"];

export type InvestorOverview = {
  id: string;
  name: string;
  phone: string | null;
  badges: KindBadge[];
  live: boolean;
  /** Capital they put in and have not taken back. */
  working: number;
  net: number;
  owed: number;
  /** What the business owes them outright, apart from any investment. */
  debt: number;
  history: HistoryRow[];
};

export async function investorsOverview(workspaceId: string, id?: string): Promise<InvestorOverview[]> {
  const held = holdingsNow(await shareMoves(prisma, workspaceId));
  const whole = totalShares(held);
  const rows = await prisma.investor.findMany({
    where: { workspaceId, ...(id ? { id } : {}) },
    orderBy: { createdAt: "asc" },
    select: {
      id: true, name: true, phone: true,
      contracts: {
        where: { status: { not: "CANCELLED" } },
        select: { id: true, kind: true, status: true, startDay: true, closedDay: true, settlements: true, exits: true },
      },
      txns: true, shareholder: { select: { id: true } },
      debts: { where: { status: { not: "CANCELLED" } }, include: { txns: true } },
    },
  });
  return rows.map((r) => {
    const history = buildHistory({
      contracts: r.contracts,
      txns: r.txns,
      settlements: r.contracts.flatMap((c) => c.settlements),
      exits: r.contracts.flatMap((c) => c.exits),
      debts: r.debts,
    });
    const sum = summarise(history);
    const badges: BadgeSource[] = r.contracts.map((c) => ({ kind: c.kind, ended: ENDED.includes(c.status) }));
    for (const d of r.debts) badges.push({ kind: d.kind, ended: d.status === "CLOSED" });
    const debt = sumPaisa(r.debts.filter((d) => d.status === "OPEN").map((d) => debtLeft(toPaisa(d.amount.toString()), movesOf(d.txns))));
    const own = r.shareholder ? held.get(r.shareholder.id) : undefined;
    if (own !== undefined) badges.push({ kind: "SHARE", ended: own === ZERO, suffix: own > ZERO ? `${bn((holdingBps(own, whole) / 100).toFixed(2))}%` : undefined });
    const returned = r.txns.filter((t) => t.type === "CAPITAL_RETURN").reduce((s, t) => s + Number(t.amount), 0);
    const live = r.contracts.some((c) => !ENDED.includes(c.status));
    return {
      id: r.id, name: r.name, phone: r.phone, badges: badgesFor(badges), live: live || r.debts.some((d) => d.status !== "CLOSED"), debt: fromPaisa(debt),
      working: live ? Math.max(0, Math.round((sum.deposited - returned) * 100) / 100) : 0,
      net: sum.net, owed: sum.owed, history,
    };
  });
}

export function contractRow(c: {
  id: string; number: string; kind: "BATCH_MUDARABA" | "POOL_MUDARABA" | "MUSHARAKA"; status: string;
  capital: unknown; profitShareOfOwnBps: number | null; profitShareOfTotalBps: number | null;
  termDays: number; signedShareBps: number | null; startDay: string | null; endDay: string | null; closedDay: string | null;
}) {
  const rate = rateOf(c);
  return {
    id: c.id, number: c.number, kind: c.kind, status: c.status as "DRAFT", capital: Number(c.capital),
    rate, termDays: c.termDays, signedShareBps: c.signedShareBps,
    startDay: c.startDay, endDay: c.endDay, closedDay: c.closedDay,
  };
}
export type ContractRow = ReturnType<typeof contractRow>;
