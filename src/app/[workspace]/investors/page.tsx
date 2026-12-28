import Link from "next/link";
import { redirect } from "next/navigation";
import { HandCoins } from "lucide-react";
import { workspaceAccess } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { PageHeader } from "@/components/ui/page-header";
import { buttonVariants } from "@/components/ui/button";
import { InvestorList, InvestorSettings } from "@/components/investors/investor-list";
import { investorsOverview } from "@/lib/investors/load";
import { refreshInvestorReminders } from "@/lib/investors/reminders";
import { poolSettingsOf } from "@/lib/investors/pool-data";

export default async function InvestorsPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const access = await workspaceAccess(slug);
  if (!access) redirect("/");
  if (!can(access.role, "investors", "view", access.permissions)) redirect(`/${slug}/dashboard`);
  const canManage = can(access.role, "investors", "full", access.permissions);
  const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: access.workspaceId } });
  if (!ws.investorsEnabled && !canManage) redirect(`/${slug}/dashboard`);
  await refreshInvestorReminders(ws.id);
  const rows = ws.investorsEnabled ? await investorsOverview(ws.id) : [];

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<HandCoins />} color="indigo" title="Investor" count={rows.length}
        action={
          ws.investorsEnabled && (
            <div className="flex flex-wrap gap-2">
              <Link href={`/${slug}/investors/pool`} className={buttonVariants({ variant: "outline", size: "sm" })}>
                পুল ও হিসাব
              </Link>
              {ws.debtsEnabled && (
                <Link href={`/${slug}/investors/debts`} className={buttonVariants({ variant: "outline", size: "sm" })}>
                  দেনা
                </Link>
              )}
              {ws.sharesEnabled && (
                <Link href={`/${slug}/investors/shares`} className={buttonVariants({ variant: "outline", size: "sm" })}>
                  কোম্পানির share
                </Link>
              )}
            </div>
          )
        }
      />
      {ws.investorsEnabled && (
        <InvestorList slug={slug} canManage={canManage} rows={rows.map(({ history: _h, ...r }) => r)} />
      )}
      {canManage && (
        <InvestorSettings
          slug={slug} code={ws.investorCode} pool={poolSettingsOf(ws.poolSettings)}
          on={{ investorsEnabled: ws.investorsEnabled, sharesEnabled: ws.sharesEnabled, debtsEnabled: ws.debtsEnabled, batchEnabled: ws.batchEnabled }}
        />
      )}
    </div>
  );
}
