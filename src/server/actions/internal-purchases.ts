"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireAccess } from "@/lib/authz";
import { InsufficientTreasury } from "@/lib/finance";
import { ConcurrentWrite, runSerializable } from "@/lib/tx";
import { removePartnerCredit, syncPartnerCredit } from "@/lib/partner-credit";
import {
  FUNDING_SOURCES,
  creditedPartnerId,
  fundingNeedsPartner,
  resolveFunding,
} from "@/lib/funding";
import { failed, type ActionFailure } from "@/lib/form";
import { diffFields, recordActivity } from "@/lib/activity";
import { dhakaDateField } from "@/lib/date-field";
import { round2 } from "@/lib/money";
import { askBeforeSpending, assertSpendable, equipmentRefusal, type NeedsConfirm } from "@/lib/investors/pool-guards";
import { MustAsk } from "@/lib/investors/gate";

export type ActionResult = { ok: true } | ActionFailure | NeedsConfirm;


// Kept in the same order as the form's dropdown (internal-purchase-manager),
// and as the Prisma enum's own declared order, up to a point: Postgres can
// only ADD an enum value at the end, so the five original categories stay
// first here in their original order and everything since is appended after
// — this array's order is free to differ from the enum's on-disk order
// (nothing depends on that), but keeping the two readable side by side is
// worth more than an alphabetised list.
const CATEGORIES = [
  "OFFICE_SUPPLIES",
  "PACKAGING_MATERIAL",
  "EQUIPMENT",
  "REPAIR_MAINTENANCE",
  "UTILITIES",
  "INTERNET_BILL",
  "MOBILE_BILL",
  "WEBSITE_HOSTING",
  "AI_SUBSCRIPTION",
  "SOFTWARE_SUBSCRIPTION",
  "FACEBOOK_ADS",
  "ONLINE_ADVERTISING",
  "RENT",
  "VEHICLE_RENT",
  "FUEL",
  "FOOD_REFRESHMENT",
  "SALARY_WAGES",
  "BANK_PAYMENT_FEES",
  "PROFESSIONAL_FEES",
  "OTHER",
] as const;

const Schema = z.object({
  itemName: z.string().trim().min(1, "Item name is required").max(160),
  description: z.string().trim().max(500).optional().or(z.literal("")),
  supplierId: z.string().optional().or(z.literal("")),
  // Funding source is one of four mutually exclusive states — driven by a
  // single field instead of trying to infer exclusivity from three raw ones.
  fundingSource: z.enum(FUNDING_SOURCES).default("NONE"),
  paidByPartnerId: z.string().optional().or(z.literal("")),
  cost: z.coerce.number().nonnegative("Cost must be ≥ 0"),
  quantity: z.coerce.number().int().positive("Quantity must be > 0"),
  category: z.enum(CATEGORIES),
  date: dhakaDateField,
  // Blank means "charge it in full on its date" — not zero months, which would
  // be a window of no length. Stripped before coercion so "" doesn't become 0.
  spreadMonths: z.preprocess(
    (v) => (v === "" || v == null ? undefined : v),
    z.coerce.number().int().min(1).max(120).optional(),
  ),
});

function parse(formData: FormData) {
  return Schema.safeParse({
    itemName: formData.get("itemName"),
    description: formData.get("description") ?? undefined,
    supplierId: formData.get("supplierId") ?? undefined,
    fundingSource: formData.get("fundingSource") ?? "NONE",
    paidByPartnerId: formData.get("paidByPartnerId") ?? undefined,
    cost: formData.get("cost"),
    quantity: formData.get("quantity"),
    category: formData.get("category"),
    date: formData.get("date"),
    spreadMonths: formData.get("spreadMonths") ?? undefined,
  });
}

const clean = (s?: string) => (s && s.trim() ? s.trim() : null);
const MODULE = "internal-purchases" as const;

/**
 * Funding touches three ledgers besides this list. Partners is revalidated as
 * a layout so the per-partner detail pages — where the derived credit shows —
 * are refreshed too, not just the list.
 */
function revalidateAll(slug: string) {
  revalidatePath(`/${slug}/internal-purchases`);
  revalidatePath(`/${slug}/treasury`);
  revalidatePath(`/${slug}/partners`, "layout");
  revalidatePath(`/${slug}/dashboard`);
}

/** Resolve a supplierId to {id, name} within the workspace, or null if none given. */
async function resolveSupplier(workspaceId: string, supplierId?: string) {
  if (!supplierId) return null;
  const supplier = await prisma.supplier.findFirst({
    where: { id: supplierId, workspaceId },
    select: { id: true, name: true },
  });
  return supplier;
}

export async function createInternalPurchase(
  slug: string,
  formData: FormData,
): Promise<ActionResult> {
  const gate = await requireAccess(slug, MODULE, "add");
  if (!gate.ok) return gate;
  const parsed = parse(formData);
  if (!parsed.success) {
    return failed(parsed.error);
  }
  const d = parsed.data;
  const workspaceId = gate.access.workspaceId;

  const needsPartner = fundingNeedsPartner(d.fundingSource);
  if (needsPartner && !d.paidByPartnerId) {
    return { ok: false, error: "Select a partner" };
  }

  let namedPartnerId: string | null = null;
  if (needsPartner && d.paidByPartnerId) {
    const partner = await prisma.partner.findFirst({
      where: { id: d.paidByPartnerId, workspaceId },
      select: { id: true },
    });
    if (!partner) return { ok: false, error: "Partner not found" };
    namedPartnerId = partner.id;
  }
  // CREDIT pays nothing yet — no treasury deduction, no partner credit, and a
  // supplier due instead of consumed capital. REIMBURSED names the partner who
  // fronted it and still spends the treasury, so it deducts and does not credit.
  const { paidByPartnerId, paidFromTreasury, onCredit } = resolveFunding(
    d.fundingSource,
    namedPartnerId,
  );
  const creditTo = creditedPartnerId({ paidByPartnerId, paidFromTreasury, onCredit });
  const supplier = await resolveSupplier(workspaceId, d.supplierId);

  const cost = round2(d.cost * d.quantity);
  const unspread = await equipmentRefusal(workspaceId, { ...d, total: cost });
  if (unspread) return unspread;
  const look = paidFromTreasury ? await askBeforeSpending(workspaceId, formData, cost) : undefined;
  if (look?.ask) return look.ask;

  let itemId: string;
  try {
    itemId = await runSerializable(async (tx) => {
      // Inside the transaction so two people saving at once can't both spend
      // the same balance.
      if (paidFromTreasury) await assertSpendable(tx, workspaceId, cost, 0, look);
      const item = await tx.internalPurchase.create({
      data: {
        workspaceId,
        itemName: d.itemName,
        description: clean(d.description),
        supplierId: supplier?.id ?? null,
        supplierName: supplier?.name ?? null,
        paidByPartnerId,
        paidFromTreasury,
        onCredit,
        cost: d.cost,
        quantity: d.quantity,
        category: d.category,
        date: d.date.at,
        dateHasTime: d.date.hasTime,
        spreadMonths: d.spreadMonths ?? null,
      },
    });
    if (paidFromTreasury) {
      await tx.treasuryEntry.create({
        data: {
          workspaceId,
          type: "OUT",
          amount: cost,
          source: `Internal purchase: ${d.itemName}`,
          internalPurchaseId: item.id,
          date: d.date.at,
          dateHasTime: d.date.hasTime,
        },
      });
    }
    if (creditTo) {
      await syncPartnerCredit(tx, {
        workspaceId,
        link: { internalPurchaseId: item.id },
        partnerId: creditTo,
        amount: cost,
        purpose: `Internal purchase: ${d.itemName}`,
        date: d.date.at,
        dateHasTime: d.date.hasTime,
      });
    }
    return item.id;
    });
  } catch (e) {
    if (e instanceof MustAsk) return e.ask;
    if (e instanceof InsufficientTreasury || e instanceof ConcurrentWrite) {
      return { ok: false, error: e.message };
    }
    throw e;
  }

  await recordActivity(gate.access, {
    action: "CREATE",
    entity: "InternalPurchase",
    entityId: itemId,
    entityLabel: d.itemName,
    summary: `Bought ${d.quantity} × ${d.itemName} — ৳${cost} (${d.fundingSource.toLowerCase()})`,
  });

  revalidateAll(slug);
  return { ok: true };
}

export async function updateInternalPurchase(
  slug: string,
  id: string,
  formData: FormData,
): Promise<ActionResult> {
  const gate = await requireAccess(slug, MODULE, "edit");
  if (!gate.ok) return gate;
  const parsed = parse(formData);
  if (!parsed.success) {
    return failed(parsed.error);
  }
  const d = parsed.data;
  const workspaceId = gate.access.workspaceId;

  const needsPartner = fundingNeedsPartner(d.fundingSource);
  if (needsPartner && !d.paidByPartnerId) {
    return { ok: false, error: "Select a partner" };
  }

  const existing = await prisma.internalPurchase.findFirst({
    where: { id, workspaceId },
    include: { treasuryEntry: { select: { id: true, amount: true } } },
  });
  if (!existing) return { ok: false, error: "Entry not found" };

  let namedPartnerId: string | null = null;
  if (needsPartner && d.paidByPartnerId) {
    const partner = await prisma.partner.findFirst({
      where: { id: d.paidByPartnerId, workspaceId },
      select: { id: true },
    });
    if (!partner) return { ok: false, error: "Partner not found" };
    namedPartnerId = partner.id;
  }
  const { paidByPartnerId, paidFromTreasury, onCredit } = resolveFunding(
    d.fundingSource,
    namedPartnerId,
  );
  // Null on a reimbursed row, so the unconditional syncPartnerCredit below
  // removes the credit when a partner-funded entry becomes a reimbursed one.
  const creditTo = creditedPartnerId({ paidByPartnerId, paidFromTreasury, onCredit });
  const supplier = await resolveSupplier(workspaceId, d.supplierId);
  const newCost = round2(d.cost * d.quantity);
  const unspread = await equipmentRefusal(workspaceId, { ...d, total: newCost });
  if (unspread) return unspread;
  const wasTreasuryFunded = existing.paidFromTreasury;
  const oldEntryAmount = existing.treasuryEntry ? Number(existing.treasuryEntry.amount) : 0;
  const look = paidFromTreasury ? await askBeforeSpending(workspaceId, formData, newCost - (wasTreasuryFunded ? oldEntryAmount : 0)) : undefined;
  if (look?.ask) return look.ask;

  try {
    await runSerializable(async (tx) => {
      // Becoming treasury-funded, or staying so with a changed cost — either
      // way the balance has to cover it. When it was already treasury-funded
      // the old entry's amount is credited back: that money is being replaced,
      // not spent a second time.
      if (paidFromTreasury) {
        await assertSpendable(
          tx,
          workspaceId,
          newCost,
          wasTreasuryFunded ? oldEntryAmount : 0,
          look,
        );
      }
      await tx.internalPurchase.update({
      where: { id },
      data: {
        itemName: d.itemName,
        description: clean(d.description),
        supplierId: supplier?.id ?? null,
        supplierName: supplier?.name ?? null,
        paidByPartnerId,
        paidFromTreasury,
        onCredit,
        cost: d.cost,
        quantity: d.quantity,
        category: d.category,
        date: d.date.at,
        dateHasTime: d.date.hasTime,
        spreadMonths: d.spreadMonths ?? null,
      },
    });

    if (wasTreasuryFunded && !paidFromTreasury) {
      // No longer treasury-funded — remove the linked deduction entirely.
      await tx.treasuryEntry.deleteMany({ where: { internalPurchaseId: id } });
    } else if (!wasTreasuryFunded && paidFromTreasury) {
      // Newly treasury-funded — create the linked deduction.
      await tx.treasuryEntry.create({
        data: {
          workspaceId,
          type: "OUT",
          amount: newCost,
          source: `Internal purchase: ${d.itemName}`,
          internalPurchaseId: id,
          date: d.date.at,
          dateHasTime: d.date.hasTime,
        },
      });
    } else if (wasTreasuryFunded && paidFromTreasury && existing.treasuryEntry) {
      // Still treasury-funded — keep the linked entry in sync with the new cost.
      await tx.treasuryEntry.update({
        where: { id: existing.treasuryEntry.id },
        data: {
          amount: newCost,
          source: `Internal purchase: ${d.itemName}`,
          date: d.date.at,
          dateHasTime: d.date.hasTime,
        },
      });
    }

    // Unconditional: this one call covers becoming partner-funded, ceasing to
    // be, switching partner, becoming reimbursed, and a plain cost change.
    await syncPartnerCredit(tx, {
      workspaceId,
      link: { internalPurchaseId: id },
      partnerId: creditTo,
      amount: newCost,
      purpose: `Internal purchase: ${d.itemName}`,
      date: d.date.at,
      dateHasTime: d.date.hasTime,
    });
    });
  } catch (e) {
    if (e instanceof MustAsk) return e.ask;
    if (e instanceof InsufficientTreasury || e instanceof ConcurrentWrite) {
      return { ok: false, error: e.message };
    }
    throw e;
  }

  const ipChanges = diffFields(
    existing,
    { itemName: d.itemName, cost: d.cost, quantity: d.quantity, date: d.date, spreadMonths: d.spreadMonths ?? null },
    ["itemName", "cost", "quantity", "date", "spreadMonths"],
  );
  if (ipChanges) {
    await recordActivity(gate.access, {
      action: "UPDATE",
      entity: "InternalPurchase",
      entityId: id,
      entityLabel: d.itemName,
      summary: "Edited",
      changes: ipChanges,
    });
  }

  revalidateAll(slug);
  return { ok: true };
}

export async function deleteInternalPurchase(
  slug: string,
  id: string,
): Promise<ActionResult> {
  const gate = await requireAccess(slug, MODULE, "edit");
  if (!gate.ok) return gate;
  const workspaceId = gate.access.workspaceId;

  const existing = await prisma.internalPurchase.findFirst({
    where: { id, workspaceId },
    select: { itemName: true, cost: true, quantity: true },
  });

  await prisma.$transaction(async (tx) => {
    // Delete the linked treasury deduction first, if any — the FK is
    // ON DELETE SET NULL, which would otherwise leave a stray entry behind
    // still counting against the treasury balance for an entry that no
    // longer exists.
    await tx.treasuryEntry.deleteMany({ where: { workspaceId, internalPurchaseId: id } });
    await removePartnerCredit(tx, workspaceId, { internalPurchaseId: id });
    await tx.internalPurchase.deleteMany({ where: { id, workspaceId } });
  });

  if (existing) {
    await recordActivity(gate.access, {
      action: "DELETE",
      entity: "InternalPurchase",
      entityId: id,
      entityLabel: existing.itemName,
      summary: `Deleted — ৳${Number(existing.cost) * existing.quantity} came back off the books`,
    });
  }

  revalidateAll(slug);
  return { ok: true };
}
