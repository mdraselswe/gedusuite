import { prisma } from "@/lib/prisma";
import { dhakaDayKey } from "@/lib/dhaka-time";
import { parcelJourney, type JourneyActivity } from "@/lib/parcel-journey";
import type { PoolOrder } from "./pool-profit";

type OrderRow = Omit<PoolOrder, "deliveredDay"> & {
  courierTrackingId: string | null;
  courierStatus: string | null;
  courierStatusAt: Date | null;
  createdAt: Date;
};

/** The delivery day matters only where money is still owed, so only those are looked up. */
export async function withDeliveredDays<T extends OrderRow>(
  workspaceId: string, rows: T[], typed: Map<string, string>,
): Promise<(T & { deliveredDay: string | null })[]> {
  const wanted = rows.filter(
    (o) => o.status === "DELIVERED" && !typed.has(o.id) && (o.paymentStatus !== "PAID" || !o.cashInTreasury),
  );
  const activity = wanted.length
    ? await prisma.activityLog.findMany({
        where: { workspaceId, entity: "Order", entityId: { in: wanted.map((o) => o.id) } },
        select: { entityId: true, createdAt: true, summary: true, changes: true, action: true },
      })
    : [];
  const byOrder = new Map<string, JourneyActivity[]>();
  for (const a of activity) byOrder.set(a.entityId, [...(byOrder.get(a.entityId) ?? []), a]);
  const found = new Map(
    wanted.map((o) => {
      const at = parcelJourney(
        { ...o, cancelledCollected: Number(o.cancelledCollected) },
        byOrder.get(o.id) ?? [],
      ).find((s) => s.key === "arrived")?.at;
      return [o.id, at ? dhakaDayKey(at) : null];
    }),
  );
  return rows.map((o) => ({ ...o, deliveredDay: typed.get(o.id) ?? found.get(o.id) ?? null }));
}
