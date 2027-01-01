import type { CourierPayout, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { runSerializable } from "@/lib/tx";
import { round2 } from "@/lib/money";
import { computeOrderTotals } from "@/lib/orders";
import { codCollectable, collectionRecorded, deliveryCostCharged, depositAmount } from "@/lib/order-cash";
import { getPayment, type SteadfastCredentials, type SteadfastPayment, type SteadfastPaymentConsignment } from "@/lib/steadfast";
import { collectedCod, fillDeliveryCharges, isPersonalInvoice, outsideShare } from "@/lib/outside-parcels";

/**
 * The database half of outside-parcels: what the payout import and the
 * "personal parcel" action both have to do, done once.
 */

type Tx = Prisma.TransactionClient;
type PayoutDetail = SteadfastPayment & { consignments: SteadfastPaymentConsignment[] };

const ORDER_INCLUDE = { items: { include: { returns: true } } } as const;
type PayoutOrder = Awaited<
  ReturnType<typeof prisma.order.findFirstOrThrow<{ include: typeof ORDER_INCLUDE }>>
>;

/**
 * What one order adds to a payout, before the fee charged on the whole of it.
 * `advance` is what the customer had already paid the shop on a COD order; the
 * courier was only ever sent to collect the rest.
 */
export function orderShare(
  o: PayoutOrder,
  advance = 0,
): { cod: number; delivery: number; share: number } {
  const totals = computeOrderTotals(o);
  const base =
    o.status === "CANCELLED"
      ? Number(o.cancelledCollected)
      : totals.invoicedTotal - totals.collectionShortfall;
  const cod = codCollectable(o.paymentMethod, base - advance);
  const delivery = deliveryCostCharged(o, totals);
  return { cod, delivery, share: round2(cod - delivery) };
}

/**
 * What a COD customer had paid the shop before the parcel went out.
 *
 * Told by the courier's own figure being short of the invoice by exactly an
 * amount this app has on record: the part payment on the order, or, once the
 * order was marked paid and that was cleared, what the treasury already held.
 * Any other gap is a collection that came up short, and stays one.
 */
export function advanceOn(
  o: PayoutOrder,
  collectedByCourier: number,
  alreadyBanked: number,
): number {
  if (o.status === "CANCELLED") return 0;
  const missing = round2(orderShare(o).cod - collectedByCourier);
  if (missing <= 0) return 0;
  return [Number(o.amountPaid), alreadyBanked].some((a) => Math.abs(a - missing) < 0.01) ? missing : 0;
}

/**
 * The part of a payout that an order's own treasury entry carries, now or once
 * its cash is confirmed. The payout's difference has to carry the rest.
 *
 * That is the whole share except on an order paid in advance. Its entry is the
 * customer's money, which never went through the courier, while the courier
 * still takes the delivery charge out of this payout. Counted as if the entry
 * had it, the charge was in neither place, and the treasury read higher than
 * the bank by every prepaid parcel's delivery.
 */
export function shareInEntry(o: PayoutOrder, advance = 0): { share: number; fee: number } {
  const whole = { share: orderShare(o, advance).share, fee: Number(o.codFeeCost ?? 0) };
  if (o.paymentMethod === "COURIER_COLLECTION") return whole;
  // Nothing collected at all, a giveaway say: the entry is the courier's bill.
  const onlyTheBill = collectionRecorded(o) && depositAmount(o, computeOrderTotals(o)).gross === 0;
  return onlyTheBill ? whole : { share: 0, fee: 0 };
}

/**
 * Move a payout's balancing entry by `delta`, creating, flipping or removing
 * it as the result requires. The entry is the only thing that ever carried an
 * outside parcel's money, so it is the only thing that has to change.
 */
export async function adjustPayoutDifference(
  tx: Tx,
  payout: Pick<CourierPayout, "id" | "workspaceId" | "externalId" | "paidAt">,
  courierName: string,
  delta: number,
): Promise<void> {
  if (Math.abs(delta) < 0.01) return;
  const entry = await tx.treasuryEntry.findUnique({ where: { courierPayoutId: payout.id } });
  const before = entry ? (entry.type === "IN" ? 1 : -1) * Number(entry.amount) : 0;
  const next = round2(before + delta);
  if (Math.abs(next) < 0.01) {
    if (entry) await tx.treasuryEntry.delete({ where: { id: entry.id } });
    return;
  }
  const remark = " Corrected for parcels in this payout that had no order here.";
  const data = { type: next < 0 ? ("OUT" as const) : ("IN" as const), amount: Math.abs(next) };
  if (entry) {
    await tx.treasuryEntry.update({
      where: { id: entry.id },
      data: {
        ...data,
        note: entry.note?.includes(remark.trim()) ? entry.note : `${entry.note ?? ""}${remark}`.trim(),
      },
    });
  } else {
    await tx.treasuryEntry.create({
      data: {
        ...data,
        workspaceId: payout.workspaceId,
        courierPayoutId: payout.id,
        source: `${courierName} payout difference`,
        note: `Balances ${courierName} payout ${payout.externalId}.${remark}`,
        date: payout.paidAt ?? new Date(),
      },
    });
  }
}

/**
 * The parcels in a payout that no order explains, priced and named, ready to
 * be written against it. Anything marked before the payout arrived keeps its
 * note and any charge that was typed; the COD becomes the courier's figure.
 */
export async function planOutsideParcels(
  courierId: string,
  detail: PayoutDetail,
  orders: PayoutOrder[],
) {
  const withOrder = new Set(orders.map((o) => o.courierTrackingId));
  const strangers = detail.consignments.filter((c) => !withOrder.has(String(c.consignment_id)));
  if (strangers.length === 0) return [];
  const existing = new Map(
    (
      await prisma.outsideParcel.findMany({
        where: { courierId, consignmentId: { in: strangers.map((c) => String(c.consignment_id)) } },
      })
    ).map((p) => [p.consignmentId, p]),
  );
  const charges = fillDeliveryCharges(
    Number(detail.due_bills),
    round2(orders.reduce((s, o) => s + orderShare(o).delivery, 0)),
    strangers.map((c) => {
      const row = existing.get(String(c.consignment_id));
      return row?.chargeConfirmed ? Number(row.deliveryCharge) : null;
    }),
  );
  return strangers.map((c, i) => {
    const consignmentId = String(c.consignment_id);
    return {
      consignmentId,
      kind:
        existing.get(consignmentId)?.kind === "PERSONAL" || isPersonalInvoice(c.invoice)
          ? ("PERSONAL" as const)
          : ("UNIDENTIFIED" as const),
      invoice: c.invoice,
      recipientName: c.recipient_name,
      codAmount: collectedCod(c),
      deliveryCharge: charges[i],
    };
  });
}

export async function writeOutsideParcels(
  tx: Tx,
  payout: Pick<CourierPayout, "id" | "workspaceId" | "courierId">,
  parcels: Awaited<ReturnType<typeof planOutsideParcels>>,
  inTreasury: boolean,
) {
  for (const p of parcels) {
    const data = { ...p, payoutId: payout.id, inTreasury };
    await tx.outsideParcel.upsert({
      where: {
        courierId_consignmentId: { courierId: payout.courierId, consignmentId: p.consignmentId },
      },
      create: { ...data, workspaceId: payout.workspaceId, courierId: payout.courierId },
      update: data,
    });
  }
}

/**
 * Look again at a payout imported before outside parcels were tracked, and
 * list the ones in it that have no order.
 *
 * Listed, not removed: their money has been in the treasury since the import,
 * and moving a balance somebody has been working from is a person's decision.
 * The exception is a parcel already named personal, by hand or by invoice.
 *
 * "In the treasury" is checked against the entry rather than assumed: if the
 * entry was deleted by hand, or is far too small to contain these parcels,
 * there is nothing in it to take back out.
 */
export async function traceOldPayout(
  payout: CourierPayout,
  courierName: string,
  creds: SteadfastCredentials,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ids = Array.isArray(payout.consignmentIds) ? payout.consignmentIds.map(String) : [];
  const [orders, traced] = await Promise.all([
    prisma.order.findMany({
      where: { workspaceId: payout.workspaceId, courierTrackingId: { in: ids } },
      include: ORDER_INCLUDE,
    }),
    prisma.outsideParcel.findMany({
      where: { payoutId: payout.id },
      select: { consignmentId: true },
    }),
  ]);
  const explained = new Set([
    ...orders.map((o) => o.courierTrackingId),
    ...traced.map((p) => p.consignmentId),
  ]);
  if (ids.every((id) => explained.has(id))) return { ok: true };

  const detail = await getPayment(creds, payout.externalId);
  if (!detail.ok) return detail;
  const already = new Set(traced.map((p) => p.consignmentId));
  const parcels = (await planOutsideParcels(payout.courierId, detail.data, orders)).filter(
    (p) => !already.has(p.consignmentId),
  );
  const total = parcels.reduce((s, p) => s + outsideShare(p), 0);

  await runSerializable(async (tx) => {
    const entry = await tx.treasuryEntry.findUnique({ where: { courierPayoutId: payout.id } });
    const held = entry ? (entry.type === "IN" ? 1 : -1) * Number(entry.amount) : 0;
    const inTreasury = total > 0 ? held >= total / 2 : held < 0 && held <= total / 2;
    await writeOutsideParcels(tx, payout, parcels, inTreasury);
    if (!inTreasury) return;
    const personal = parcels.filter((p) => p.kind === "PERSONAL");
    if (personal.length === 0) return;
    await tx.outsideParcel.updateMany({
      where: { payoutId: payout.id, consignmentId: { in: personal.map((p) => p.consignmentId) } },
      data: { inTreasury: false },
    });
    await adjustPayoutDifference(
      tx,
      payout,
      courierName,
      -round2(personal.reduce((s, p) => s + outsideShare(p), 0)),
    );
  });
  return { ok: true };
}

/**
 * Parcels whose order turned up after all, and has been banked.
 *
 * The order's own entry now carries the money, so the payout's difference
 * becomes whatever is left between the two. Without this an order added late
 * was counted twice: once inside the difference, once as itself.
 */
export async function settleIdentifiedParcels(courierId: string, courierName: string) {
  const parcels = await prisma.outsideParcel.findMany({
    where: { courierId },
    include: { payout: true },
  });
  if (parcels.length === 0) return 0;
  const orders = await prisma.order.findMany({
    where: {
      workspaceId: parcels[0].workspaceId,
      courierTrackingId: { in: parcels.map((p) => p.consignmentId) },
      cashInTreasury: true,
    },
    include: ORDER_INCLUDE,
  });
  let settled = 0;
  for (const order of orders) {
    const parcel = parcels.find((p) => p.consignmentId === order.courierTrackingId)!;
    const { payout } = parcel;
    if (!payout) continue;
    const { share, fee } = shareInEntry(order);
    await runSerializable(async (tx) => {
      const row = await tx.outsideParcel.findUnique({ where: { id: parcel.id } });
      if (!row) return;
      await adjustPayoutDifference(
        tx,
        payout,
        courierName,
        round2((row.inTreasury ? 0 : outsideShare(row)) - share),
      );
      await tx.courierPayout.update({
        where: { id: payout.id },
        data: { ordersTotal: { increment: round2(share - fee) } },
      });
      await tx.outsideParcel.delete({ where: { id: row.id } });
    });
    settled += 1;
  }
  return settled;
}
