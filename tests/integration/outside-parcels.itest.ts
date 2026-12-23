import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { treasuryBalance } from "@/lib/finance";
import { buildSnapshot, restoreSnapshot } from "@/lib/backup";
import { importCourierPayouts } from "@/server/actions/cash-custody";
import { markPersonalParcel, unmarkPersonalParcel } from "@/server/actions/outside-parcels";
import { deleteTreasuryEntry } from "@/server/actions/treasury";
import { actAs, addMember, createUser, createWorkspaceWithOwner, resetDatabase } from "./harness";

/**
 * An owner's own parcel on the shop's courier account, from every direction it
 * can arrive. The courier is faked; the actions, the ledger and the database
 * are the real ones.
 */
type Consignment = { consignment_id: number; cod_amount: number; invoice?: string; status?: string };
const courierSide = vi.hoisted(() => ({
  payouts: [] as { payment_id: string; [k: string]: unknown }[],
  known: new Set<string>(),
}));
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
  statusByConsignment: async (_c: unknown, id: string) =>
    courierSide.known.has(id) ? { ok: true, data: "delivered" } : { ok: false, error: "Not found" },
}));

const SLUG = "parcels";
let workspaceId: string;
let courierId: string;
let ownerId: string;

function pays(id: string, consignments: Consignment[], dueBills: number, charges: number) {
  const amount = consignments.reduce((s, c) => s + (c.status === "cancelled" ? 0 : c.cod_amount), 0);
  courierSide.payouts.push({
    payment_id: id,
    amount,
    method: "Bank",
    due_bills: dueBills,
    paid_bills: 0,
    charges,
    total: amount - dueBills - charges,
    status_label: "Paid",
    created_at: "2026-11-07 06:00:00",
    ready_at: null,
    paid_at: "2026-11-07 06:00:00",
    consignments: consignments.map((c) => ({
      tracking_code: null,
      recipient_name: "Somebody",
      invoice: null,
      status: "delivered",
      ...c,
    })),
  });
}

/** A delivered COD order of the shop's: 1,000 collected, 60 delivery, no per-order fee. */
async function shopOrder(trackingId: string) {
  return prisma.order.create({
    data: {
      workspaceId,
      courierId,
      courierTrackingId: trackingId,
      deliveryType: "COURIER",
      paymentMethod: "COURIER_COLLECTION",
      paymentStatus: "PAID",
      status: "DELIVERED",
      deliveryCharge: 1000,
      deliveryCost: 60,
      date: new Date("2026-11-01"),
    },
  });
}
const run = async () => {
  const res = await importCourierPayouts(SLUG, courierId);
  if (!res.ok) throw new Error(res.error);
  return res;
};
const balance = () => treasuryBalance(workspaceId);
const difference = () =>
  prisma.treasuryEntry.findFirst({ where: { workspaceId, courierPayoutId: { not: null } } });

/** The books as the old import left them: the stranger's money inside the difference. */
async function oldImport(externalId: string, ids: string[], amount: number) {
  const payout = await prisma.courierPayout.create({
    data: {
      workspaceId,
      courierId,
      externalId,
      amount: 0,
      deliveryBills: 0,
      charges: 0,
      total: 0,
      ordersTotal: 0,
      consignmentIds: ids,
    },
  });
  await prisma.treasuryEntry.create({
    data: {
      workspaceId,
      type: "IN",
      amount,
      source: "Steadfast payout difference",
      note: `Steadfast paid ৳1 on ${externalId}; the 1 order(s) in it come to ৳1. The fee…`,
    },
  });
  const sql = readFileSync("prisma/migrations/20261224000000_outside_parcels/migration.sql", "utf8");
  await prisma.$executeRawUnsafe(sql.slice(sql.indexOf('UPDATE "TreasuryEntry"')));
  return payout;
}

beforeAll(resetDatabase);
beforeEach(async () => {
  // Cascades through everything a test wrote; far quicker than a full reset.
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  courierSide.payouts.length = 0;
  courierSide.known.clear();
  ownerId = (await createUser("o@parcels.test", "Owner")).id;
  workspaceId = (await createWorkspaceWithOwner("Parcels", SLUG, ownerId)).id;
  courierId = (
    await prisma.courier.create({ data: { workspaceId, name: "Steadfast", apiKeyEnc: "x", apiSecretEnc: "x" } })
  ).id;
  await actAs(ownerId);
});

describe("a payout with parcels that aren't the shop's", () => {
  it("a payout of nothing but a personal parcel leaves the treasury alone", async () => {
    pays("SFC-1", [{ consignment_id: 9001, cod_amount: 14500 }], 125, 143);
    const res = await run();
    expect(res.unmatched).toEqual(["9001"]);
    expect(await balance()).toBe(0);
    const row = await prisma.outsideParcel.findFirstOrThrow();
    expect([Number(row.codAmount), Number(row.deliveryCharge), row.kind]).toEqual([14500, 125, "UNIDENTIFIED"]);
  });

  it("a mixed payout banks the shop's parcels only, and importing twice changes nothing", async () => {
    await shopOrder("1001");
    pays("SFC-1", [{ consignment_id: 1001, cod_amount: 1000 }, { consignment_id: 9001, cod_amount: 14500 }], 185, 153);
    await run();
    expect(await balance()).toBe(940);
    expect((await run()).imported).toBe(0);
    expect(await balance()).toBe(940);
    expect(await prisma.outsideParcel.count()).toBe(1);
  });

  it("PERSONAL on the invoice is enough", async () => {
    pays("SFC-1", [{ consignment_id: 9001, cod_amount: 500, invoice: "PERSONAL-1" }], 60, 4);
    const res = await run();
    expect(res.personal).toEqual(["9001"]);
    expect(res.unmatched).toEqual([]);
    expect(await balance()).toBe(0);
  });

  it("marked beforehand, the note and typed charge survive and the COD becomes the real one", async () => {
    courierSide.known.add("9001");
    expect(
      await markPersonalParcel(SLUG, courierId, { consignmentId: "9001", codAmount: 500, deliveryCharge: 70, note: "phone" }),
    ).toEqual({ ok: true, treasuryChange: 0 });
    pays("SFC-1", [{ consignment_id: 9001, cod_amount: 480 }], 70, 4);
    await run();
    const row = await prisma.outsideParcel.findFirstOrThrow();
    expect([row.kind, row.note, Number(row.codAmount), Number(row.deliveryCharge), row.payoutId !== null]).toEqual([
      "PERSONAL", "phone", 480, 70, true,
    ]);
    expect(await balance()).toBe(0);
  });

  it("correcting the charge moves the treasury by the correction, and back", async () => {
    pays("SFC-1", [{ consignment_id: 9001, cod_amount: 500 }], 80, 4);
    await run();
    const mark = (deliveryCharge: number) => markPersonalParcel(SLUG, courierId, { consignmentId: "9001", deliveryCharge });
    // The courier billed 80 and only 70 of it was this parcel's: 10 is the shop's cost.
    expect(await mark(70)).toEqual({ ok: true, treasuryChange: -10 });
    expect(await balance()).toBe(-10);
    expect((await difference())!.type).toBe("OUT");
    expect(await mark(80)).toEqual({ ok: true, treasuryChange: 10 });
    expect(await balance()).toBe(0);
    expect(await difference()).toBeNull();
  });

  it("an order added late is banked once", async () => {
    pays("SFC-1", [{ consignment_id: 1001, cod_amount: 1000 }], 60, 9);
    await run();
    expect(await balance()).toBe(0);
    await shopOrder("1001");
    await run();
    expect(await balance()).toBe(940);
    expect(await prisma.outsideParcel.count()).toBe(0);
    await run();
    expect(await balance()).toBe(940);
  });
});

describe("a payout imported before this existed", () => {
  // The 7 November case.
  it("marking the parcel takes exactly its money out, once", async () => {
    pays("SFC-7", [{ consignment_id: 9001, cod_amount: 14500 }], 125, 143);
    await oldImport("SFC-7", ["9001"], 14375);
    expect(await balance()).toBe(14375);
    const mark = () => markPersonalParcel(SLUG, courierId, { consignmentId: "9001", note: "owner's" });
    expect(await mark()).toEqual({ ok: true, treasuryChange: -14375 });
    expect(await balance()).toBe(0);
    expect(await mark()).toEqual({ ok: true, treasuryChange: 0 });
    await run();
    expect(await balance()).toBe(0);
  });

  it("in a mixed payout the shop's rounding stays", async () => {
    await shopOrder("1001");
    pays("SFC-7", [{ consignment_id: 1001, cod_amount: 1000 }, { consignment_id: 9001, cod_amount: 14500 }], 185, 153);
    await oldImport("SFC-7", ["1001", "9001"], 14375.4);
    await markPersonalParcel(SLUG, courierId, { consignmentId: "9001" });
    expect(await balance()).toBe(0.4);
  });

  it("an import lists it but moves nothing until somebody decides", async () => {
    pays("SFC-7", [{ consignment_id: 9001, cod_amount: 14500 }], 125, 143);
    await oldImport("SFC-7", ["9001"], 14375);
    await run();
    expect(await balance()).toBe(14375);
    expect((await prisma.outsideParcel.findFirstOrThrow()).inTreasury).toBe(true);
  });

  it("if the entry was already deleted by hand, nothing is taken out twice", async () => {
    pays("SFC-7", [{ consignment_id: 9001, cod_amount: 14500 }], 125, 143);
    await oldImport("SFC-7", ["9001"], 14375);
    await prisma.treasuryEntry.deleteMany();
    expect(await markPersonalParcel(SLUG, courierId, { consignmentId: "9001" })).toEqual({ ok: true, treasuryChange: 0 });
    expect(await balance()).toBe(0);
  });

  it("an order added late is not counted a second time", async () => {
    pays("SFC-7", [{ consignment_id: 1001, cod_amount: 1000 }], 60, 9);
    await oldImport("SFC-7", ["1001"], 940);
    await run();
    await shopOrder("1001");
    await run();
    expect(await balance()).toBe(940);
  });
});

describe("guards", () => {
  it("refuses the shop's own parcel, an unknown number, and nonsense", async () => {
    await shopOrder("1001");
    for (const consignmentId of ["1001", "9999", "abc"]) {
      expect((await markPersonalParcel(SLUG, courierId, { consignmentId })).ok, consignmentId).toBe(false);
    }
    expect(await prisma.outsideParcel.count()).toBe(0);
  });

  it("needs full treasury access", async () => {
    const staff = await createUser("s@parcels.test", "Staff");
    await addMember(workspaceId, staff.id, "STAFF");
    courierSide.known.add("9001");
    await actAs(staff.id);
    expect((await markPersonalParcel(SLUG, courierId, { consignmentId: "9001" })).ok).toBe(false);
  });

  it("another workspace's courier is out of reach", async () => {
    const other = await createUser("x@parcels.test", "Other");
    await createWorkspaceWithOwner("Other", "other", other.id);
    await actAs(other.id);
    expect((await markPersonalParcel("other", courierId, { consignmentId: "9001" })).ok).toBe(false);
  });

  it("unmarking keeps a paid parcel's money out, and forgets an unpaid one", async () => {
    courierSide.known.add("9002");
    pays("SFC-1", [{ consignment_id: 9001, cod_amount: 500, invoice: "PERSONAL" }], 60, 4);
    await run();
    await markPersonalParcel(SLUG, courierId, { consignmentId: "9002" });
    for (const p of await prisma.outsideParcel.findMany()) await unmarkPersonalParcel(SLUG, p.id);
    const left = await prisma.outsideParcel.findMany();
    expect(left.map((p) => [p.consignmentId, p.kind])).toEqual([["9001", "UNIDENTIFIED"]]);
    expect(await balance()).toBe(0);
  });

  it("a payout's entry can't be deleted from the treasury list", async () => {
    pays("SFC-7", [{ consignment_id: 9001, cod_amount: 14500 }], 125, 143);
    await oldImport("SFC-7", ["9001"], 14375);
    expect((await deleteTreasuryEntry(SLUG, (await difference())!.id)).ok).toBe(false);
  });

  it("a backup brings payouts and marks back, so a re-import adds nothing", async () => {
    await shopOrder("1001");
    pays("SFC-1", [{ consignment_id: 1001, cod_amount: 1000 }, { consignment_id: 9001, cod_amount: 500 }], 130.5, 13);
    await run();
    await markPersonalParcel(SLUG, courierId, { consignmentId: "9001", deliveryCharge: 60 });
    const before = await balance();
    const snap = JSON.parse(JSON.stringify(await buildSnapshot(workspaceId)));
    await restoreSnapshot(workspaceId, snap, "OVERWRITE");
    expect(await balance()).toBe(before);
    expect((await run()).imported).toBe(0);
    expect(await balance()).toBe(before);
    expect((await prisma.outsideParcel.findFirstOrThrow()).kind).toBe("PERSONAL");
  });
});
