import { redirect } from "next/navigation";
import { workspaceAccess } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { InternalPurchaseManager } from "@/components/internal-purchases/internal-purchase-manager";
import { treasuryBalance } from "@/lib/finance";
import { serverT } from "@/lib/session";
import { Pagination, parsePage } from "@/components/ui/pagination";
import { EarmarkNotice } from "@/components/investors/earmark-notice";
import { runningPool } from "@/lib/investors/pool-guards";
import { PageHeader } from "@/components/ui/page-header";
import { ClipboardList } from "lucide-react";
import { Money } from "@/components/ui/money";
import { dhakaRecordStamp } from "@/lib/dhaka-time";

const PAGE_SIZE = 50;

export default async function InternalPurchasesPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  const { workspace: slug } = await params;
  const page = parsePage((await searchParams).page);
  const access = await workspaceAccess(slug);
  if (!access) redirect("/");
  if (!can(access.role, "internal-purchases", "view", access.permissions)) {
    redirect(`/${slug}/dashboard`);
  }

  const perms = {
    canAdd: can(access.role, "internal-purchases", "add", access.permissions),
    canEdit: can(access.role, "internal-purchases", "edit", access.permissions),
  };

  const pool = await runningPool(access.workspaceId);
  const [itemCount, items, partners, allCostQuantities, treasury] = await Promise.all([
    prisma.internalPurchase.count({ where: { workspaceId: access.workspaceId } }),
    prisma.internalPurchase.findMany({
      where: { workspaceId: access.workspaceId },
      orderBy: { date: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        supplier: { select: { name: true } },
        paidByPartner: { select: { id: true, user: { select: { name: true, email: true } } } },
      },
    }),
    prisma.partner.findMany({
      where: { workspaceId: access.workspaceId },
      select: { id: true, user: { select: { name: true, email: true } } },
    }),
    // Lightweight full-table fetch (no relations) just for the total-spend
    // figure — must reflect every row, not just the current page.
    prisma.internalPurchase.findMany({
      where: { workspaceId: access.workspaceId },
      select: { cost: true, quantity: true },
    }),
    treasuryBalance(access.workspaceId),
  ]);

  const rows = items.map((i) => ({
    id: i.id,
    ...dhakaRecordStamp(i.date, i.createdAt, i.dateHasTime),
    itemName: i.itemName,
    description: i.description,
    supplierId: i.supplierId,
    supplierName: i.supplier?.name ?? i.supplierName,
    paidBy: i.paidByPartner ? (i.paidByPartner.user.name ?? i.paidByPartner.user.email) : null,
    paidByPartnerId: i.paidByPartnerId,
    paidFromTreasury: i.paidFromTreasury,
    onCredit: i.onCredit,
    cost: Number(i.cost),
    quantity: i.quantity,
    spreadMonths: i.spreadMonths,
    category: i.category,
  }));

  const partnerOptions = partners.map((p) => ({
    id: p.id,
    label: p.user.name ?? p.user.email,
  }));

  const totalSpend = allCostQuantities.reduce((s, r) => s + Number(r.cost) * r.quantity, 0);

  return (
    <div className="space-y-6">
      <EarmarkNotice workspaceId={access.workspaceId} />
      <PageHeader
        icon={<ClipboardList />}
        color="indigo"
        count={itemCount}
        title={(await serverT())("internalPurchases")}
        action={
          <span className="text-sm text-muted-foreground">
            Total spend: <span className="font-semibold"><Money value={totalSpend} /></span>
          </span>
        }
      />
      <InternalPurchaseManager
        slug={slug}
        items={rows}
        partnerOptions={partnerOptions}
        treasuryBalance={treasury}
        equipment={pool ? { min: Number(pool.equipmentSpreadMin), months: pool.equipmentSpreadMonths } : null}
        perms={perms}
      />
      <Pagination
        page={page}
        totalPages={Math.ceil(itemCount / PAGE_SIZE)}
        basePath={`/${slug}/internal-purchases`}
      />
    </div>
  );
}
