import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { treasuryBalance } from "@/lib/finance";
import { spendingForRange } from "@/lib/spending";
import { importCourierPayouts, markCashDeposited } from "@/server/actions/cash-custody";
import { recordCollectedAmount, updateOrderStatus, updatePaymentStatus } from "@/server/actions/orders";
import { actAs, createUser, createWorkspaceWithOwner, resetDatabase } from "./harness";

/**
 * The rule every case here checks: once a payout is in, the treasury holds what
 * the courier sent to the bank plus what customers paid the shop directly. To
 * the paisa. The courier is faked; the rest is real.
 */
const courierSide = vi.hoisted(() => ({ payouts: [] as { payment_id: string; [k: string]: unknown }[] }));
vi.mock("@/lib/courier-credentials", async (original) => ({
  ...(await original<object>()),
  loadCourierCredentials: async () => ({ apiKey: "k", secretKey: "s" }),
}));
vi.mock("@/lib/steadfast", async (original) => ({
  ...(await original<object>()),
  listPayments: async () => ({ ok: true, data: courierSide.payouts }),
  getPayment: async (_c: unknown, id: string) => ({
    ok: true,
    data: courierSide.payouts.find((p) => p.payment_id === id),
  }),
}));

const SLUG = "payouts";
let workspaceId: string;
let courierId: string;
let zoneId: string;

/** What the courier sent. Returns the sum that reached the bank. */
function pays(id: string, cods: [number, number][], dueBills: number, charges: number) {
  const amount = cods.reduce((s, [, cod]) => s + cod, 0);
  const total = Math.round((amount - dueBills - charges) * 100) / 100;
  courierSide.payouts.push({
    payment_id: id, amount, method: "Bank", due_bills: dueBills, paid_bills: 0, charges, total,
    status_label: "Paid", created_at: "2026-11-07 06:00:00", ready_at: null, paid_at: "2026-11-07 06:00:00",
    consignments: cods.map(([consignment_id, cod_amount]) => ({
      consignment_id, cod_amount, tracking_code: null, recipient_name: "Somebody", invoice: null, status: "delivered",
    })),
  });
  return total;
}

/** Delivered, billed 1,000, 60 to carry it, 9.40 fee on a COD. */
function parcel(trackingId: string, over: Partial<Prisma.OrderUncheckedCreateInput> = {}) {
  return prisma.order.create({
    data: {
      workspaceId, courierId, courierTrackingId: trackingId, deliveryType: "COURIER",
      paymentMethod: "COURIER_COLLECTION", paymentStatus: "PAID", status: "DELIVERED",
      deliveryCharge: 1000, deliveryCost: 60, codFeeCost: 9.4, date: new Date("2026-11-01"), ...over,
    },
  });
}
const prepaid = { paymentMethod: "BKASH", codFeeCost: 0 } as const;
const run = async () => {
  const res = await importCourierPayouts(SLUG, courierId);
  if (!res.ok) throw new Error(res.error);
  return res;
};
const balance = () => treasuryBalance(workspaceId);
const banked = async (id: string) => {
  const res = await markCashDeposited(SLUG, id);
  if (!res.ok) throw new Error(res.error);
};
const difference = async () => {
  const e = await prisma.treasuryEntry.findFirst({ where: { workspaceId, courierPayoutId: { not: null } } });
  return e ? (e.type === "IN" ? 1 : -1) * Number(e.amount) : 0;
};

beforeAll(resetDatabase);
beforeEach(async () => {
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  courierSide.payouts.length = 0;
  const owner = await createUser("o@payouts.test", "Owner");
  workspaceId = (await createWorkspaceWithOwner("Payouts", SLUG, owner.id)).id;
  courierId = (
    await prisma.courier.create({
      data: { workspaceId, name: "Steadfast", apiKeyEnc: "x", apiSecretEnc: "x", codFeePercent: 1, codFeeBase: "NET" },
    })
  ).id;
  zoneId = (await prisma.courierZone.create({ data: { workspaceId, courierId, name: "Outside", rate: 135 } })).id;
  await actAs(owner.id);
});

describe("after a payout the treasury equals the bank", () => {
  it("on ordinary parcels, with the fee rounded on the whole payout", async () => {
    await parcel("1");
    await parcel("2");
    const bank = pays("SFC-1", [[1, 1000], [2, 1000]], 120, 18);
    await run();
    expect(await balance()).toBe(bank);
    expect(await difference()).toBe(0.8);
  });

  it("when a parcel in it was paid for in advance", async () => {
    await parcel("1");
    const paid = await parcel("2", prepaid);
    await banked(paid.id);
    expect(await balance()).toBe(1000);
    const bank = pays("SFC-1", [[1, 1000], [2, 0]], 120, 9.4);
    await run();
    // 1,000 by bKash, and the courier kept 60 of the other order's money for this trip.
    expect(await balance()).toBe(bank + 1000);
    expect(await difference()).toBe(-60);
    expect((await run()).imported).toBe(0);
    expect(await balance()).toBe(bank + 1000);
  });

  it("when the advance order's cash is only confirmed by the import, or later", async () => {
    await parcel("1", prepaid);
    const late = await parcel("2", { ...prepaid, paymentStatus: "UNPAID" });
    const bank = pays("SFC-1", [[1, 0], [2, 0]], 120, 0);
    await run();
    expect(await balance()).toBe(bank + 1000);
    await updatePaymentStatus(SLUG, late.id, "PAID");
    await banked(late.id);
    expect(await balance()).toBe(bank + 2000);
  });

  it("when a prepaid parcel was refused, or was a giveaway: its entry is already the bill", async () => {
    await parcel("1", { ...prepaid, status: "CANCELLED" });
    await parcel("2", { ...prepaid, deliveryCharge: 0 });
    const bank = pays("SFC-1", [[1, 0], [2, 0]], 120, 0);
    await run();
    expect(await balance()).toBe(bank);
    expect(await difference()).toBe(0);
  });

  // 7 September: the import ran nine minutes before the parcel was marked delivered.
  it("when an order is marked paid only after the import", async () => {
    await parcel("1");
    const late = await parcel("2", { status: "SHIPPED", paymentStatus: "UNPAID" });
    const bank = pays("SFC-1", [[1, 1000], [2, 1000]], 120, 18.8);
    await run();
    expect(await balance()).toBe(930.6);
    await prisma.order.update({ where: { id: late.id }, data: { status: "DELIVERED", paymentStatus: "PAID" } });
    await run();
    expect(await balance()).toBe(bank);
    await run();
    expect(await balance()).toBe(bank);
  });

  it("when a COD customer had paid part of it to the shop", async () => {
    const o = await parcel("1", { paymentStatus: "PARTIAL", amountPaid: 300 });
    await banked(o.id);
    expect(await balance()).toBe(300);
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: "PAID", amountPaid: 0 } });
    const bank = pays("SFC-1", [[1, 700]], 60, 6.4);
    const res = await run();
    expect(res.collectionGaps).toEqual([]);
    expect(await balance()).toBe(bank + 300);
  });

  it("1,000 billed, 400 already banked, 600 collected: 530 arrives and the treasury holds 930", async () => {
    const o = await parcel("1", { paymentStatus: "PARTIAL", amountPaid: 400, deliveryCost: 65, codFeeCost: 5 });
    await banked(o.id);
    expect(await balance()).toBe(400);
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: "PAID", amountPaid: 0 } });
    expect(pays("SFC-1", [[1, 600]], 65, 5)).toBe(530);
    expect((await run()).collectionGaps).toEqual([]);
    expect(await balance()).toBe(930);
    await run();
    expect(await balance()).toBe(930);
  });

  it("when that part payment is still open at the import", async () => {
    const o = await parcel("1", { paymentStatus: "PARTIAL", amountPaid: 300 });
    const bank = pays("SFC-1", [[1, 700]], 60, 6.4);
    expect((await run()).collectionGaps).toEqual([]);
    await updatePaymentStatus(SLUG, o.id, "PAID");
    await banked(o.id);
    // The order's fee was quoted on the whole 1,000: 3 more than was charged.
    expect(await balance()).toBe(bank + 300);
  });

  it("a real shortfall is still reported, not taken for an advance", async () => {
    await parcel("1");
    pays("SFC-1", [[1, 940]], 60, 8.8);
    expect((await run()).collectionGaps).toMatchObject([{ expected: 1000, collected: 940, gap: -60 }]);
  });

  it("keeps a personal parcel's money and fee out", async () => {
    await parcel("1");
    pays("SFC-1", [[1, 1000], [9, 14375]], 415, 149.6);
    await run();
    expect(await balance()).toBe(930.6);
    expect(await difference()).toBe(0);
  });
});

it("a payout difference is not in the spending list", async () => {
  await parcel("1", prepaid);
  pays("SFC-1", [[1, 0]], 60, 0);
  await run();
  expect(await difference()).toBe(-60);
  const range = { from: new Date("2026-11-01"), to: new Date("2026-11-30") };
  expect((await spendingForRange(workspaceId, range, SLUG)).rows).toEqual([]);
});

it("a status change keeps the fee on the charge the courier really billed", async () => {
  const o = await parcel("1", { status: "SHIPPED", courierZoneId: zoneId, deliveryCharge: 470, deliveryCost: 115, codFeeCost: 3.55 });
  expect(await updateOrderStatus(SLUG, o.id, "DELIVERED")).toEqual({ ok: true });
  expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).codFeeCost)).toBe(3.55);
});

it("a shortfall can't be recorded where the courier collects nothing", async () => {
  const o = await parcel("1", prepaid);
  expect((await recordCollectedAmount(SLUG, o.id, 0, "")).ok).toBe(false);
  expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).collectionShortfall)).toBe(0);
});
