import Link from "next/link";
import { redirect } from "next/navigation";
import { HandCoins } from "lucide-react";
import { prisma } from "@/lib/prisma";
import { PageHeader } from "@/components/ui/page-header";
import { StatGrid, StatTile } from "@/components/ui/stat-tile";
import { DebtCard } from "@/components/investors/debt-forms";
import { Fold } from "@/components/investors/bits";
import { dhakaToday } from "@/lib/dhaka-time";
import { debtRows, goodsList } from "@/lib/investors/debt-screen";
import { totalDebt } from "@/lib/investors/debt-view";
import { businessOf } from "@/lib/investors/documents";
import { investorPage } from "@/lib/investors/page-access";

export default async function DebtsPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const { workspaceId, canManage } = await investorPage(slug);
  const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { debtsEnabled: true } });
  if (!ws.debtsEnabled) redirect(`/${slug}/investors`);
  const [rows, total, goods, business, papers] = await Promise.all([
    debtRows(workspaceId), totalDebt(workspaceId), goodsList(workspaceId), businessOf(prisma, workspaceId),
    prisma.contractDocument.count({ where: { workspaceId, kind: "CONTRACT" } }),
  ]);
  const today = dhakaToday();
  const next = rows.filter((d) => d.status === "OPEN").flatMap((d) => d.plan.filter((x) => x.left > 0).map((x) => ({ ...x, d }))).sort((a, b) => a.dueDay.localeCompare(b.dueDay))[0];
  const over = (s: string) => s === "CLOSED" || s === "CANCELLED";
  const card = (d: (typeof rows)[number]) => <DebtCard key={d.id} slug={slug} d={d} goods={goods} business={business} today={today} canManage={canManage} first={papers === 0} named />;
  const old = rows.filter((d) => over(d.status));
  return (
    <div className="space-y-6">
      <PageHeader icon={<HandCoins />} color="indigo" title="দেনা" action={<Link href={`/${slug}/investors`} className="text-sm underline">সব investor</Link>} />
      <StatGrid>
        <StatTile label="মাল কেনার বাকি (মুরাবাহা)" value={total.murabaha} />
        <StatTile label="ধার (কর্জে হাসানা)" value={total.qard} />
        <StatTile label="সামনের কিস্তি" value={next ? next.left : 0} sub={next ? `${next.d.lender} · ${next.dueDay}` : "কিছু বাকি নেই"} />
      </StatGrid>
      <p className="text-sm text-muted-foreground">নতুন দেনা লিখতে অর্থদাতার নিজের পাতায় যান, সেখানে “দেনা” অংশ আছে। দেনা কখনো লাভ-লসে ধরা হয় না, আর দেরিতে বাড়ে না।</p>
      {rows.filter((d) => !over(d.status)).map(card)}
      {old.length > 0 && <Fold title="শেষ হওয়া ও বাতিল"><div className="space-y-4">{old.map(card)}</div></Fold>}
    </div>
  );
}
