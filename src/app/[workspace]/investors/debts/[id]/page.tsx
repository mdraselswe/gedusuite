import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { DocSheets } from "@/components/investors/doc-sheets";
import { dhakaToday } from "@/lib/dhaka-time";
import { debtLeft, installmentState } from "@/lib/investors/debt";
import { debtStatement } from "@/lib/investors/debt-paper";
import { movesOf } from "@/lib/investors/debt-view";
import { businessOf } from "@/lib/investors/documents";
import { investorPage } from "@/lib/investors/page-access";
import { toPaisa } from "@/lib/investors/paisa";

/** Where one debt stands today, to print or send. */
export default async function DebtPaperPage({ params }: { params: Promise<{ workspace: string; id: string }> }) {
  const { workspace: slug, id } = await params;
  const { workspaceId } = await investorPage(slug);
  const d = await prisma.debt.findFirst({
    where: { id, workspaceId },
    include: { investor: { select: { name: true } }, txns: { orderBy: [{ date: "asc" }, { createdAt: "asc" }] }, installments: { orderBy: { seq: "asc" } } },
  });
  if (!d) notFound();
  const total = toPaisa(d.amount.toString());
  const moves = movesOf(d.txns);
  const running = d.status === "OPEN" || d.status === "CLOSED";
  const today = dhakaToday();
  const doc = debtStatement(
    { number: `${d.number}-S`, day: today, business: await businessOf(prisma, workspaceId), investor: d.investor.name, contractNumber: d.number },
    { kind: d.kind, total, left: debtLeft(total, moves), moves: d.txns, plan: installmentState(d.installments.map((x) => ({ dueDay: x.dueDay, amount: toPaisa(x.amount.toString()) })), moves) },
  );
  return (
    <div className="space-y-4">
      <Link href={`/${slug}/investors/${d.investorId}`} className="text-sm underline print:hidden">← ফিরে যান</Link>
      {!running && <p className="rounded-lg border p-3 text-sm print:hidden">এই দেনা এখনো শুরু হয়নি, তাই এটা শুধু খসড়া হিসাব।</p>}
      <DocSheets doc={doc} draft={!running} filename={`${d.number}-${today}`} />
    </div>
  );
}
