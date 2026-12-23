"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireAccess } from "@/lib/authz";
import { failed, type ActionFailure } from "@/lib/form";
import { recordActivity } from "@/lib/activity";
import { round2 } from "@/lib/money";
import { ConcurrentWrite, runSerializable } from "@/lib/tx";
import { loadCourierCredentials } from "@/lib/courier-credentials";
import { statusByConsignment } from "@/lib/steadfast";
import { outsideShare } from "@/lib/outside-parcels";
import { adjustPayoutDifference, traceOldPayout } from "@/lib/courier-payouts";

const optionalMoney = z
  .union([z.literal(""), z.coerce.number().nonnegative().max(9_999_999)])
  .optional()
  .transform((v) => (v === "" || v === undefined ? null : round2(v)));

const PersonalSchema = z.object({
  consignmentId: z
    .string()
    .trim()
    .regex(/^\d{4,20}$/, "Enter the consignment ID — the number the courier's app shows on the parcel"),
  codAmount: optionalMoney,
  deliveryCharge: optionalMoney,
  note: z.string().trim().max(200).optional(),
});

export type PersonalParcelInput = z.input<typeof PersonalSchema>;
export type PersonalParcelResult =
  | { ok: true; /** How far the treasury moved. Zero when its money was never in it. */ treasuryChange: number }
  | ActionFailure;

/**
 * Say that a parcel on the shop's courier account is somebody's own.
 *
 * Works before the parcel is paid out, after, and on a payout imported long
 * ago — the last being the one that moves the treasury, because that is the
 * only case where the money had already been counted. Saving again corrects
 * the charge or the note.
 *
 * Gated like the payout import, since both decide what the treasury holds.
 */
export async function markPersonalParcel(
  slug: string,
  courierId: string,
  input: PersonalParcelInput,
): Promise<PersonalParcelResult> {
  const gate = await requireAccess(slug, "treasury", "full");
  if (!gate.ok) return gate;
  const workspaceId = gate.access.workspaceId;

  const parsed = PersonalSchema.safeParse(input);
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;

  const courier = await prisma.courier.findFirst({
    where: { id: courierId, workspaceId },
    select: { id: true, name: true },
  });
  if (!courier) return { ok: false, error: "Courier not found" };

  const order = await prisma.order.findFirst({
    where: { workspaceId, courierTrackingId: d.consignmentId },
    select: { orderNo: true },
  });
  if (order) {
    return {
      ok: false,
      error: `That parcel belongs to order ${order.orderNo ?? ""} here, so it is the shop's`.replace("  ", " "),
    };
  }

  const key = { courierId_consignmentId: { courierId, consignmentId: d.consignmentId } };
  if (!(await prisma.outsideParcel.findUnique({ where: key, select: { id: true } }))) {
    const creds = await loadCourierCredentials(courier.id);
    if (!creds) return { ok: false, error: `${courier.name} has no API key — add one in Settings → Couriers` };

    const payouts = await prisma.courierPayout.findMany({ where: { courierId } });
    const payout = payouts.find(
      (p) => Array.isArray(p.consignmentIds) && p.consignmentIds.map(String).includes(d.consignmentId),
    );
    if (payout) {
      const traced = await traceOldPayout(payout, courier.name, creds);
      if (!traced.ok) return traced;
    } else {
      // A mistyped number would sit here forever, waiting for a parcel that
      // doesn't exist, while the real one went unexplained.
      const status = await statusByConsignment(creds, d.consignmentId);
      if (!status.ok) {
        return { ok: false, error: `Could not confirm that parcel with ${courier.name}: ${status.error}` };
      }
    }
  }

  let saved: { id: string; treasuryChange: number };
  try {
    saved = await runSerializable(async (tx) => {
      const row = await tx.outsideParcel.findUnique({ where: key, include: { payout: true } });
      const next = {
        kind: "PERSONAL" as const,
        // Once paid out, what it collected is the courier's figure, not a typed one.
        codAmount: row?.payoutId ? row.codAmount : (d.codAmount ?? row?.codAmount ?? null),
        deliveryCharge: d.deliveryCharge ?? row?.deliveryCharge ?? null,
        chargeConfirmed: d.deliveryCharge !== null || (row?.chargeConfirmed ?? false),
        note: d.note === undefined ? (row?.note ?? null) : d.note || null,
        inTreasury: false,
      };
      if (!row) {
        const created = await tx.outsideParcel.create({
          data: { ...next, workspaceId, courierId, consignmentId: d.consignmentId },
        });
        return { id: created.id, treasuryChange: 0 };
      }
      await tx.outsideParcel.update({ where: { id: row.id }, data: next });
      if (!row.payout) return { id: row.id, treasuryChange: 0 };
      const leftOutBefore = row.inTreasury ? 0 : outsideShare(row);
      const treasuryChange = round2(leftOutBefore - outsideShare(next));
      await adjustPayoutDifference(tx, row.payout, courier.name, treasuryChange);
      return { id: row.id, treasuryChange };
    });
  } catch (e) {
    if (e instanceof ConcurrentWrite) return { ok: false, error: e.message };
    throw e;
  }

  await recordActivity(gate.access, {
    action: "UPDATE",
    entity: "OutsideParcel",
    entityId: saved.id,
    entityLabel: `${courier.name} · ${d.consignmentId}`,
    summary:
      "Marked personal — not the shop's money" +
      (saved.treasuryChange !== 0
        ? `. Treasury ${saved.treasuryChange < 0 ? "down" : "up"} ৳${Math.abs(saved.treasuryChange)}`
        : ""),
  });
  refresh(slug);
  return { ok: true, treasuryChange: saved.treasuryChange };
}

/**
 * Take the personal mark back off.
 *
 * Not yet paid out, the row simply goes. Paid out, it returns to being a
 * parcel nobody has explained: its money stays out of the treasury until an
 * order with its tracking ID exists, which is what makes it the shop's.
 */
export async function unmarkPersonalParcel(
  slug: string,
  id: string,
): Promise<{ ok: true } | ActionFailure> {
  const gate = await requireAccess(slug, "treasury", "full");
  if (!gate.ok) return gate;
  const row = await prisma.outsideParcel.findFirst({
    where: { id, workspaceId: gate.access.workspaceId },
    include: { courier: { select: { name: true } } },
  });
  if (!row) return { ok: false, error: "Parcel not found" };

  if (row.payoutId) {
    await prisma.outsideParcel.update({ where: { id }, data: { kind: "UNIDENTIFIED" } });
  } else {
    await prisma.outsideParcel.delete({ where: { id } });
  }
  await recordActivity(gate.access, {
    action: "UPDATE",
    entity: "OutsideParcel",
    entityId: id,
    entityLabel: `${row.courier.name} · ${row.consignmentId}`,
    summary: "No longer marked personal",
  });
  refresh(slug);
  return { ok: true };
}

function refresh(slug: string) {
  revalidatePath(`/${slug}/couriers`);
  revalidatePath(`/${slug}/treasury`);
  revalidatePath(`/${slug}/dashboard`);
}
