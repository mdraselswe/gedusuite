import { prisma } from "@/lib/prisma";
import { variantFullName } from "@/lib/variants";
import { fundingSourceOf } from "@/lib/funding";
import type { DateRange } from "@/lib/reports";
import { dhakaRecordStamp, type DhakaStamp } from "@/lib/dhaka-time";
import { round2 } from "@/lib/money";

const n = (v: unknown) => Number(v ?? 0);

/**
 * What money actually left the business on a given day, and where it went.
 *
 * A question nothing in the app could answer. Reports work in expenses: stock
 * bought to resell doesn't reach them until it sells, and a cost with
 * spreadMonths is smeared across the months it covers. Both are right for
 * profit and neither tells you that ৳30,000 went out of the door on 1 April.
 *
 * Read from the source tables, NOT from the treasury ledger, for two reasons
 * that this shop's own data demonstrates. Most spending never touches the
 * treasury at all — a purchase from a partner's own pocket, or one taken on
 * credit, writes no treasury entry — so a ledger-based view would miss nearly
 * everything. And what the ledger does hold is mostly a mirror: a
 * treasury-funded purchase writes an OUT row carrying `purchaseId`, so adding
 * the ledger to the purchases would count it twice. Only a treasury OUT with
 * no link to anything is its own event, and those are the ones included here.
 */

/** The kinds of spending, in the order they're worth reading. */
export const SPEND_CATEGORIES = [
  "PRODUCT_PURCHASE",
  "INTERNAL_PURCHASE",
  "BOOSTING",
  "PARTNER_EXPENSE",
  "TREASURY_MANUAL",
] as const;
export type SpendCategory = (typeof SPEND_CATEGORIES)[number];

export const spendCategoryLabel: Record<SpendCategory, string> = {
  PRODUCT_PURCHASE: "Product purchase (stock)",
  INTERNAL_PURCHASE: "Internal purchase",
  BOOSTING: "Boosting (ads)",
  PARTNER_EXPENSE: "Partner expense",
  TREASURY_MANUAL: "Treasury entry",
};

/** Whose money it was. The other half of "where did it go". */
export type SpendFunding =
  "TREASURY" | "REIMBURSED" | "PARTNER" | "CREDIT" | "UNRECORDED";

export const spendFundingLabel: Record<SpendFunding, string> = {
  TREASURY: "From the treasury",
  // Kept apart from a plain treasury row rather than folded into it. The money
  // that left was the treasury's either way, so the two belong on the same side
  // of the ledger — but "who actually handed it over" is the question this page
  // exists to answer, and a partner who fronted 1,677.85 on their own card is
  // owed a row that says so.
  REIMBURSED: "From the treasury — a partner fronted it",
  PARTNER: "From a partner's own money",
  CREDIT: "On credit — not paid yet",
  UNRECORDED: "Nobody recorded who paid",
};

export type SpendRow = DhakaStamp & {
  id: string;
  category: SpendCategory;
  /** What it was — a product name, an item, a campaign. */
  label: string;
  /** Supplier, partner, ad set — whatever narrows it further. Optional. */
  detail: string | null;
  funding: SpendFunding;
  /** Named partner, when one paid. */
  paidBy: string | null;
  amount: number;
  /** Supplier metadata exists only for product/internal purchases. */
  supplierId: string | null;
  supplierName: string | null;
  quantity: number | null;
  /** Where to go to see or edit it. */
  href: string;
};

export type SupplierProductSpend = {
  label: string;
  quantity: number;
  amount: number;
  count: number;
};

export type SupplierSpendSummary = {
  key: string;
  supplierId: string | null;
  supplierName: string;
  amount: number;
  paid: number;
  onCredit: number;
  count: number;
  products: SupplierProductSpend[];
};

/**
 * Money that left but isn't spending: partners taking their profit or their
 * capital back. Real cash movement, and emphatically not a cost — counting it
 * as one would report a shop that paid its partners as having had an expensive
 * day.
 */
export type PayoutRow = DhakaStamp & {
  id: string;
  label: string;
  paidBy: string | null;
  amount: number;
};

/** The figures any set of spend rows adds up to. */
export type SpendTotals = {
  /**
   * What actually left. Rows bought on credit are NOT in here: the goods have
   * arrived and the money hasn't moved, which is the whole question this page
   * exists to answer. They were inside it, so a day that took 50,000 of stock
   * on terms read as a day that spent 50,000.
   */
  total: number;
  /**
   * Bought on credit — owed, not yet paid. Beside the total rather than inside
   * it, the same way prepaidExpenses sits beside profit.
   */
  onCredit: number;
  /** Every row, credit included: this is the breakdown of what was bought. */
  byCategory: { category: SpendCategory; amount: number; count: number }[];
  /** Every row, credit included — CREDIT is one of the buckets. */
  byFunding: { funding: SpendFunding; amount: number; count: number }[];
};

export type SpendingSummary = SpendTotals & {
  rows: SpendRow[];
  bySupplier: SupplierSpendSummary[];
  payouts: PayoutRow[];
  payoutTotal: number;
};

export const FUNDING_ORDER = [
  "TREASURY",
  "REIMBURSED",
  "PARTNER",
  "CREDIT",
  "UNRECORDED",
] as const;

/**
 * Add up a set of rows — all of them, the ones left after a category is
 * excluded, or just the ones somebody ticked.
 *
 * Pure and exported so the same arithmetic runs on the server for the whole
 * day and in the browser for a subset. Recomputing a filtered view from
 * server-side totals would mean subtracting one set of rounded figures from
 * another, and the breakdown would stop adding up to its own total.
 */
const NO_SUPPLIER_KEY = "__none__";

export function spendSupplierKey(
  row: Pick<SpendRow, "supplierId" | "supplierName">,
): string {
  if (row.supplierId) return `id:${row.supplierId}`;
  if (row.supplierName?.trim())
    return `name:${row.supplierName.trim().toLowerCase()}`;
  return NO_SUPPLIER_KEY;
}

function supplierNameOf(row: Pick<SpendRow, "supplierName">): string {
  return row.supplierName?.trim() || "No supplier recorded";
}

function isSupplierSpendRow(row: SpendRow): boolean {
  return (
    row.category === "PRODUCT_PURCHASE" || row.category === "INTERNAL_PURCHASE"
  );
}

export function summarizeSuppliers(rows: SpendRow[]): SupplierSpendSummary[] {
  const suppliers = new Map<string, SupplierSpendSummary>();

  for (const row of rows) {
    if (!isSupplierSpendRow(row)) continue;

    const key = spendSupplierKey(row);
    let supplier = suppliers.get(key);
    if (!supplier) {
      supplier = {
        key,
        supplierId: row.supplierId,
        supplierName: supplierNameOf(row),
        amount: 0,
        paid: 0,
        onCredit: 0,
        count: 0,
        products: [],
      };
      suppliers.set(key, supplier);
    }

    supplier.amount += row.amount;
    supplier.count += 1;
    if (row.funding === "CREDIT") supplier.onCredit += row.amount;
    else supplier.paid += row.amount;

    const product = supplier.products.find((p) => p.label === row.label);
    if (product) {
      product.quantity += row.quantity ?? 0;
      product.amount += row.amount;
      product.count += 1;
    } else {
      supplier.products.push({
        label: row.label,
        quantity: row.quantity ?? 0,
        amount: row.amount,
        count: 1,
      });
    }
  }

  return [...suppliers.values()]
    .map((supplier) => ({
      ...supplier,
      amount: round2(supplier.amount),
      paid: round2(supplier.paid),
      onCredit: round2(supplier.onCredit),
      products: supplier.products
        .map((product) => ({
          ...product,
          amount: round2(product.amount),
        }))
        .sort((a, b) => b.amount - a.amount || a.label.localeCompare(b.label)),
    }))
    .sort(
      (a, b) =>
        b.amount - a.amount || a.supplierName.localeCompare(b.supplierName),
    );
}

export function summarizeRows(rows: SpendRow[]): SpendTotals {
  const group = <K extends string>(
    keys: readonly K[],
    pick: (r: SpendRow) => K,
  ) => {
    const acc = new Map<K, { amount: number; count: number }>();
    for (const r of rows) {
      const k = pick(r);
      const cur = acc.get(k) ?? { amount: 0, count: 0 };
      cur.amount += r.amount;
      cur.count += 1;
      acc.set(k, cur);
    }
    // Fixed order, and only the keys actually present — an empty "Boosting"
    // row on a day nobody advertised is noise.
    return keys
      .filter((k) => acc.has(k))
      .map((k) => ({
        key: k,
        amount: round2(acc.get(k)!.amount),
        count: acc.get(k)!.count,
      }));
  };

  const onCredit = rows.filter((r) => r.funding === "CREDIT");
  return {
    total: round2(
      rows
        .filter((r) => r.funding !== "CREDIT")
        .reduce((s, r) => s + r.amount, 0),
    ),
    onCredit: round2(onCredit.reduce((s, r) => s + r.amount, 0)),
    byCategory: group(SPEND_CATEGORIES, (r) => r.category).map((x) => ({
      category: x.key,
      amount: x.amount,
      count: x.count,
    })),
    byFunding: group(FUNDING_ORDER, (r) => r.funding).map((x) => ({
      funding: x.key,
      amount: x.amount,
      count: x.count,
    })),
  };
}

/**
 * A row's funding, for display. The rule itself lives in lib/funding.ts — this
 * only renames the untagged case, which reads as a gap to close here and as a
 * plain default on a form.
 */
function fundingOf(p: {
  paidFromTreasury?: boolean | null;
  paidByPartnerId?: string | null;
  onCredit?: boolean | null;
}): SpendFunding {
  const source = fundingSourceOf(p);
  return source === "NONE" ? "UNRECORDED" : source;
}

export async function spendingForRange(
  workspaceId: string,
  range: DateRange,
  slug: string,
): Promise<SpendingSummary> {
  const where = { workspaceId, date: { gte: range.from, lte: range.to } };
  const partnerName = (
    p: { user: { name: string | null; email: string } } | null,
  ) => (p ? (p.user.name ?? p.user.email) : null);

  const [
    purchases,
    internals,
    boosts,
    partnerExpenses,
    treasuryOut,
    distributions,
    withdrawals,
  ] = await Promise.all([
    prisma.purchase.findMany({
      where,
      include: {
        supplier: { select: { id: true, name: true } },
        paidByPartner: {
          include: { user: { select: { name: true, email: true } } },
        },
        productVariant: {
          select: { attributes: true, product: { select: { name: true } } },
        },
        // Bought with a batch investor's money, which was in the treasury.
        _count: { select: { lots: true } },
      },
      orderBy: { date: "asc" },
    }),
    prisma.internalPurchase.findMany({
      where,
      include: {
        supplier: { select: { id: true, name: true } },
        paidByPartner: {
          include: { user: { select: { name: true, email: true } } },
        },
      },
      orderBy: { date: "asc" },
    }),
    prisma.boostDailySpend.findMany({
      where,
      include: {
        paidByPartner: {
          include: { user: { select: { name: true, email: true } } },
        },
        adSet: {
          select: {
            name: true,
            campaign: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { date: "asc" },
    }),
    prisma.partnerTxn.findMany({
      where: { ...where, type: "EXPENSE" },
      include: {
        partner: { include: { user: { select: { name: true, email: true } } } },
      },
      orderBy: { date: "asc" },
    }),
    // Hand-entered only. Every link here means the row mirrors something
    // already counted above — including it would double the amount.
    prisma.treasuryEntry.findMany({
      where: {
        ...where,
        type: "OUT",
        partnerTxnId: null,
        orderId: null,
        purchaseId: null,
        internalPurchaseId: null,
        distributionId: null,
        boostSpendId: null,
        // Paying an investor is not something the shop spent money on.
        investorTxnId: null,
        shareEventId: null,
        debtTxnId: null,
        courierPayoutId: null,
      },
      orderBy: { date: "asc" },
    }),
    prisma.profitDistribution.findMany({ where, orderBy: { date: "asc" } }),
    prisma.partnerTxn.findMany({
      where: { ...where, type: "WITHDRAWAL", distributionId: null },
      include: {
        partner: { include: { user: { select: { name: true, email: true } } } },
      },
      orderBy: { date: "asc" },
    }),
  ]);

  // The day in Dhaka, and the time the line was entered — both of which a
  // day's spending is read in the order of.
  const stamp = (r: { date: Date; createdAt: Date; dateHasTime: boolean }) =>
    dhakaRecordStamp(r.date, r.createdAt, r.dateHasTime);
  const rows: SpendRow[] = [
    ...purchases.map((p) => ({
      id: `pu-${p.id}`,
      ...stamp(p),
      category: "PRODUCT_PURCHASE" as const,
      label: variantFullName(
        p.productVariant.product.name,
        p.productVariant.attributes,
      ),
      detail: p.supplier?.name
        ? `${p.quantity} × from ${p.supplier.name}`
        : `${p.quantity} pcs`,
      funding: p._count.lots ? ("TREASURY" as const) : fundingOf(p),
      paidBy: partnerName(p.paidByPartner),
      amount: round2(n(p.unitCost) * p.quantity),
      supplierId: p.supplierId,
      supplierName: p.supplier?.name ?? null,
      quantity: p.quantity,
      href: `/${slug}/purchases`,
    })),
    ...internals.map((ip) => ({
      id: `ip-${ip.id}`,
      ...stamp(ip),
      category: "INTERNAL_PURCHASE" as const,
      label: ip.itemName,
      detail:
        ip.supplier?.name ??
        ip.supplierName ??
        (ip.quantity > 1 ? `${ip.quantity} pcs` : null),
      funding: fundingOf(ip),
      paidBy: partnerName(ip.paidByPartner),
      amount: round2(n(ip.cost) * ip.quantity),
      supplierId: ip.supplierId,
      supplierName: ip.supplier?.name ?? ip.supplierName,
      quantity: ip.quantity,
      href: `/${slug}/internal-purchases`,
    })),
    ...boosts.map((b) => ({
      id: `bs-${b.id}`,
      ...stamp(b),
      category: "BOOSTING" as const,
      label: b.adSet.campaign.name,
      detail: b.adSet.name,
      // Boost spends have no credit state — an ad is paid when it runs — but
      // the rest of the rule is the same one, so it comes from the same place.
      funding: fundingOf(b),
      paidBy: partnerName(b.paidByPartner),
      amount: round2(n(b.amount)),
      supplierId: null,
      supplierName: null,
      quantity: null,
      href: `/${slug}/boosting/${b.adSet.campaign.id}`,
    })),
    ...partnerExpenses.map((t) => ({
      id: `px-${t.id}`,
      ...stamp(t),
      category: "PARTNER_EXPENSE" as const,
      label: t.purpose ?? "Expense",
      detail: null,
      // A partner's manual expense is their own money by definition.
      funding: "PARTNER" as const,
      paidBy: partnerName(t.partner),
      amount: round2(n(t.amount)),
      supplierId: null,
      supplierName: null,
      quantity: null,
      href: `/${slug}/partners/${t.partnerId}`,
    })),
    ...treasuryOut.map((e) => ({
      id: `te-${e.id}`,
      ...stamp(e),
      category: "TREASURY_MANUAL" as const,
      label: e.source,
      detail: e.note,
      funding: "TREASURY" as const,
      paidBy: null,
      amount: round2(n(e.amount)),
      supplierId: null,
      supplierName: null,
      quantity: null,
      href: `/${slug}/treasury`,
    })),
  ].sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);

  const payouts: PayoutRow[] = [
    ...distributions.map((d) => ({
      id: `pd-${d.id}`,
      ...stamp(d),
      label: "Profit distribution",
      paidBy: null,
      amount: round2(n(d.totalAmount)),
    })),
    ...withdrawals.map((w) => ({
      id: `pw-${w.id}`,
      ...stamp(w),
      label: w.purpose ?? "Capital taken back",
      paidBy: partnerName(w.partner),
      amount: round2(n(w.amount)),
    })),
  ].sort((a, b) => a.date.localeCompare(b.date));

  return {
    rows,
    bySupplier: summarizeSuppliers(rows),
    payouts,
    ...summarizeRows(rows),
    payoutTotal: round2(payouts.reduce((s, p) => s + p.amount, 0)),
  };
}
