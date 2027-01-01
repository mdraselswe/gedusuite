import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { treasuryBalance } from "@/lib/finance";
import { importCourierPayouts, markCashDeposited } from "@/server/actions/cash-custody";
import { loadPool, ownersThere, reconcileNow } from "@/lib/investors/pool-data";
import { fromPaisa } from "@/lib/investors/paisa";
import { resetDatabase } from "./harness";
import { must, onDay, Shop } from "./investors-kit";

/** A real payout import in a shop with an investor. Only the courier is faked. */
const courierSide = vi.hoisted(() => ({ payouts: [] as { payment_id: string; [k: string]: unknown }[] }));
vi.mock("@/lib/courier-credentials", async (original) => ({
  ...(await original<object>()),
  loadCourierCredentials: async () => ({ apiKey: "k", secretKey: "s" }),
}));
vi.mock("@/lib/steadfast", async (original) => ({
  ...(await original<object>()),
  listPayments: async () => ({ ok: true, data: courierSide.payouts }),
  getPayment: async (_c: unknown, id: string) => ({ ok: true, data: courierSide.payouts.find((p) => p.payment_id === id) }),
}));

let shop: Shop;
let courierId: string;

beforeEach(async () => {
  await resetDatabase();
  courierSide.payouts.length = 0;
  shop = new Shop("payshop");
  await shop.open("2027-01-01", 100000);
  await shop.join("ক", 100000);
  courierId = (await prisma.courier.create({
    data: { workspaceId: shop.ws, name: "Steadfast", apiKeyEnc: "x", apiSecretEnc: "x", codFeePercent: 1, codFeeBase: "NET" },
  })).id;
  onDay("2027-01-10");
});
afterAll(() => { vi.useRealTimers(); });

const parcel = (tracking: string, over: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
  prisma.order.create({
    data: {
      workspaceId: shop.ws, courierId, courierTrackingId: tracking, deliveryType: "COURIER", paymentMethod: "COURIER_COLLECTION",
      paymentStatus: "PAID", status: "DELIVERED", deliveryCharge: 1000, deliveryCost: 65, codFeeCost: 5, date: new Date(), ...over,
    },
  });
/** What the courier sent for one parcel. Returns what reached the bank. */
function pays(cod: number, due: number, charges: number) {
  const total = cod - due - charges;
  courierSide.payouts.push({
    payment_id: "SFC-1", amount: cod, method: "Bank", due_bills: due, paid_bills: 0, charges, total, status_label: "Paid",
    created_at: "2027-01-10 06:00:00", ready_at: null, paid_at: "2027-01-10 06:00:00",
    consignments: [{ consignment_id: 1, cod_amount: cod, tracking_code: null, recipient_name: "Somebody", invoice: null, status: "delivered" }],
  });
  return total;
}
/** The till went up by this much, the pool's two ways of counting agree, and the owners' capital didn't move. */
async function settledAt(before: number, arrived: number) {
  expect(await treasuryBalance(shop.ws) - before).toBe(arrived);
  const view = (await loadPool(shop.ws))!;
  const r = reconcileNow(view);
  expect({ matches: r.matches, unexplained: fromPaisa(r.unexplained) }).toEqual({ matches: true, unexplained: 0 });
  expect(fromPaisa(ownersThere(view))).toBe(100000);
}

describe("the pool's books after a real payout", () => {
  it("agree when the customer had paid an advance", async () => {
    const before = await treasuryBalance(shop.ws);
    const o = await parcel("1", { paymentStatus: "PARTIAL", amountPaid: 400 });
    must(await markCashDeposited(shop.slug, o.id));
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: "PAID", amountPaid: 0 } });
    expect(pays(600, 65, 5)).toBe(530);
    must(await importCourierPayouts(shop.slug, courierId));
    await settledAt(before, 930);
  });

  it("agree when the parcel was paid for in full beforehand", async () => {
    const before = await treasuryBalance(shop.ws);
    const o = await parcel("1", { paymentMethod: "BKASH", codFeeCost: 0 });
    must(await markCashDeposited(shop.slug, o.id));
    expect(pays(0, 65, 0)).toBe(-65);
    must(await importCourierPayouts(shop.slug, courierId));
    await settledAt(before, 935);
  });
});
