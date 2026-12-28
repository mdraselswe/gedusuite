import { prisma } from "@/lib/prisma";
import { dhakaToday } from "@/lib/dhaka-time";
import { addDays } from "./contract-rules";
import { bn } from "./contract-kinds";
import { installmentState } from "./debt";
import { movesOf } from "./debt-view";
import { ZERO, toPaisa } from "./paisa";
import { nextCycle, type TermsRow } from "./settlement";

/**
 * A week before a statement is due, and again once it is late.
 *
 * Everybody in the workspace can read notifications, so these name the contract
 * and never the investor or a figure.
 */
export async function refreshInvestorReminders(workspaceId: string, today = dhakaToday()): Promise<void> {
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId }, select: { slug: true, investorsEnabled: true },
  });
  if (!ws?.investorsEnabled) return;
  const contracts = await prisma.investmentContract.findMany({
    where: { workspaceId, status: "ACTIVE", kind: { not: "BATCH_MUDARABA" } },
    include: { terms: { orderBy: { createdAt: "asc" } }, settlements: { orderBy: { cycle: "desc" }, take: 1 } },
  });
  const wanted = contracts.flatMap((c) => {
    const next = nextCycle(c, c.terms as TermsRow[], c.settlements[0]?.asOfDay ?? null);
    if (!next || next.day > addDays(today, 7)) return [];
    const late = next.day < today;
    return [{
      dedupeKey: `investor-cycle:${c.id}:${next.day}:${late ? "late" : "soon"}`,
      link: `/${ws.slug}/investors/${c.investorId}`,
      message: late
        ? `চুক্তি ${c.number}: ${bn(next.day)} তারিখের হিসাব বন্ধ করা বাকি`
        : `চুক্তি ${c.number}: ${bn(next.day)} তারিখে হিসাবের দিন`,
    }];
  });
  const due = await prisma.debtInstallment.findMany({
    where: { workspaceId, dueDay: { lte: addDays(today, 7) }, debt: { status: "OPEN" } },
    include: { debt: { include: { txns: true, installments: { orderBy: { seq: "asc" } } } } },
  });
  for (const x of due) {
    const plan = installmentState(x.debt.installments.map((i) => ({ dueDay: i.dueDay, amount: toPaisa(i.amount.toString()) })), movesOf(x.debt.txns));
    if (plan[x.seq - 1].left === ZERO) continue;
    const late = x.dueDay < today;
    wanted.push({
      dedupeKey: `investor-debt:${x.id}:${x.dueDay}:${late ? "late" : "soon"}`,
      link: `/${ws.slug}/investors/debts`,
      message: late ? `${x.debt.number}: ${bn(x.dueDay)} তারিখের কিস্তি দেওয়া বাকি` : `${x.debt.number}: ${bn(x.dueDay)} তারিখে কিস্তি`,
    });
  }
  await prisma.$transaction([
    ...wanted.map((n) =>
      prisma.notification.upsert({
        where: { workspaceId_dedupeKey: { workspaceId, dedupeKey: n.dedupeKey } },
        create: { workspaceId, type: "GENERAL", ...n },
        update: {},
      }),
    ),
    prisma.notification.deleteMany({
      where: { workspaceId, AND: [{ OR: [{ dedupeKey: { startsWith: "investor-cycle:" } }, { dedupeKey: { startsWith: "investor-debt:" } }] }, { dedupeKey: { notIn: wanted.map((n) => n.dedupeKey) } }] },
    }),
  ]);
}
