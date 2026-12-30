import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { POST } from "@/app/api/mutations/route";
import { actAs, createUser, createWorkspaceWithOwner, resetDatabase } from "./harness";

/** What goes wrong next, and where. The database and the actions are real. */
const fail = vi.hoisted(() => ({ alerts: false }));
vi.mock("@/lib/inventory", async (original) => {
  const real = await original<typeof import("@/lib/inventory")>();
  return {
    ...real,
    refreshInventoryAlerts: async (id: string) => {
      if (fail.alerts) throw new Error("alerts down");
      return real.refreshInventoryAlerts(id);
    },
  };
});

const SLUG = "offline";
const date = "2026-11-01";
let workspaceId: string;
let variantId: string;
let partnerId: string;
let adSetId: string;

const ACTIONS: Record<string, { payload: () => Record<string, unknown>; count: () => Promise<number> }> = {
  "customer.create": { payload: () => ({ name: "Rahim" }), count: () => prisma.customer.count() },
  "purchase.create": {
    payload: () => ({ productVariantId: variantId, date, unitCost: 10, quantity: 2, fundingSource: "TREASURY" }),
    count: () => prisma.purchase.count({ where: { quantity: 2 } }),
  },
  "order.create": {
    payload: () => ({
      date, status: "CONFIRMED", deliveryType: "SELF", paymentMethod: "CASH", paymentStatus: "UNPAID",
      items: [{ productVariantId: variantId, unitPrice: 100, quantity: 1, discount: 0 }],
    }),
    count: () => prisma.order.count(),
  },
  "internalPurchase.create": {
    payload: () => ({ itemName: "Tape", cost: 10, quantity: 1, category: "PACKAGING_MATERIAL", date, fundingSource: "TREASURY" }),
    count: () => prisma.internalPurchase.count(),
  },
  "partnerTxn.create": {
    payload: () => ({ partnerId, type: "DEPOSIT_TO_TREASURY", amount: 50, date }),
    count: () => prisma.partnerTxn.count(),
  },
  "treasury.create": {
    payload: () => ({ type: "IN", amount: 77, source: "Test", date }),
    count: () => prisma.treasuryEntry.count({ where: { amount: 77 } }),
  },
  "stockAdjustment.create": {
    payload: () => ({ productVariantId: variantId, type: "DAMAGED", quantity: 1, date }),
    count: () => prisma.stockAdjustment.count(),
  },
  "boostSpend.create": {
    payload: () => ({ adSetId, date, amount: 5, fundingSource: "TREASURY" }),
    count: () => prisma.boostDailySpend.count(),
  },
};
const names = Object.keys(ACTIONS);

async function send(actionType: string, requestId: string, payload = ACTIONS[actionType].payload()) {
  const res = await POST(
    new NextRequest("http://localhost:3000/api/mutations", {
      method: "POST",
      body: JSON.stringify({ actionType, slug: SLUG, requestId, payload }),
    }),
  );
  return { status: res.status, body: await res.json() };
}
/** Neither key, or a copy of the app from before this would drop the entry. */
const keepsOldClients = (body: object) => {
  expect(body).not.toHaveProperty("ok");
  expect(body).not.toHaveProperty("error");
};

beforeAll(resetDatabase);
beforeEach(async () => {
  vi.restoreAllMocks();
  fail.alerts = false;
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  await prisma.processedMutation.deleteMany();
  const owner = await createUser("o@offline.test", "Owner");
  workspaceId = (await createWorkspaceWithOwner("Offline", SLUG, owner.id)).id;
  await actAs(owner.id);
  const product = await prisma.product.create({
    data: { workspaceId, name: "Toy", variants: { create: { sku: "T1" } } },
    include: { variants: true },
  });
  variantId = product.variants[0].id;
  await prisma.purchase.create({
    data: { workspaceId, productVariantId: variantId, date: new Date("2026-10-01"), unitCost: 10, quantity: 50 },
  });
  await prisma.treasuryEntry.create({
    data: { workspaceId, type: "IN", amount: 1000, source: "Opening", date: new Date("2026-10-01") },
  });
  partnerId = (await prisma.partner.create({ data: { workspaceId, userId: owner.id, profitSharePercent: 100 } })).id;
  const campaign = await prisma.boostCampaign.create({
    data: { workspaceId, name: "C", adSets: { create: { workspaceId, name: "A", startDate: new Date("2026-10-01") } } },
    include: { adSets: true },
  });
  adSetId = campaign.adSets[0].id;
});

describe.each(names)("%s", (name) => {
  const { count } = ACTIONS[name];

  it("saves once, and a repeat gets the same answer", async () => {
    expect(await send(name, "r1")).toMatchObject({ status: 200, body: { ok: true } });
    expect(await send(name, "r1")).toMatchObject({ status: 200, body: { ok: true } });
    expect(await count()).toBe(1);
  });

  it("failing before the write is safe to retry, and then saves once", async () => {
    // The access check is the first thing every one of them does.
    vi.spyOn(prisma.membership, "findFirst").mockRejectedValueOnce(new Error("db down") as never);
    const first = await send(name, "r1");
    expect(first.status).toBe(503);
    keepsOldClients(first.body);
    expect(await count()).toBe(0);
    expect(await send(name, "r1")).toMatchObject({ status: 200, body: { ok: true } });
    expect(await count()).toBe(1);
  });

  it("losing the commit's reply is reported as uncertain, and never saves twice", async () => {
    const lost = new Error("connection lost");
    if (name === "customer.create" || name === "stockAdjustment.create") {
      const model = name === "customer.create" ? prisma.customer : prisma.stockAdjustment;
      const real = model.create.bind(model) as (a: unknown) => Promise<unknown>;
      vi.spyOn(model as typeof prisma.customer, "create").mockImplementationOnce((async (a: unknown) => {
        await real(a);
        throw lost;
      }) as never);
    } else {
      const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
      vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...a: unknown[]) => {
        await real(...a);
        throw lost;
      }) as never);
    }
    for (let i = 0; i < 3; i++) {
      const r = await send(name, "r1");
      expect(r).toMatchObject({ status: 409, body: { uncertain: true } });
      keepsOldClients(r.body);
      expect(await count()).toBe(1);
    }
  });
});

it.each(["purchase.create", "order.create", "stockAdjustment.create"])(
  "%s: the alerts failing after the commit doesn't make the save uncertain",
  async (name) => {
    fail.alerts = true;
    expect(await send(name, "r1")).toMatchObject({ status: 200, body: { ok: true } });
    expect(await send(name, "r1")).toMatchObject({ status: 200, body: { ok: true } });
    expect(await ACTIONS[name].count()).toBe(1);
  },
);

it("a failure inside the transaction rolls back and can be retried", async () => {
  const real = prisma.$transaction.bind(prisma) as (fn: unknown, o: unknown) => Promise<unknown>;
  vi.spyOn(prisma, "$transaction").mockImplementationOnce(((fn: (tx: unknown) => Promise<unknown>, o: unknown) =>
    real(async (tx: { purchase: { create: unknown }; treasuryEntry: object }) => {
      const broken = new Proxy(tx, {
        get: (t, k) => (k === "treasuryEntry"
          ? new Proxy(t.treasuryEntry, { get: (m, f) => (f === "create" ? async () => { throw new Error("boom"); } : m[f as never]) })
          : t[k as never]),
      });
      return fn(broken);
    }, o)) as never);
  expect((await send("purchase.create", "r1")).status).toBe(503);
  expect(await ACTIONS["purchase.create"].count()).toBe(0);
  expect((await send("purchase.create", "r1")).body).toMatchObject({ ok: true });
  expect(await ACTIONS["purchase.create"].count()).toBe(1);
});

it("a refusal is final, and repeats itself", async () => {
  const bad = { ...ACTIONS["treasury.create"].payload(), type: "OUT", amount: 99999 };
  const first = await send("treasury.create", "r1", bad);
  expect(first).toMatchObject({ status: 200, body: { ok: false, error: expect.any(String) } });
  expect((await send("treasury.create", "r1", bad)).body.error).toBe(first.body.error);
});

it("a request still being worked on is asked about again; one that died is uncertain", async () => {
  const claim = (requestId: string, createdAt: Date) =>
    prisma.processedMutation.create({
      data: { requestId: `${workspaceId}:${requestId}`, workspaceId, actionType: "customer.create", createdAt },
    });
  await claim("busy", new Date());
  await claim("dead", new Date(Date.now() - 3_600_000));
  expect((await send("customer.create", "busy")).status).toBe(503);
  expect((await send("customer.create", "dead")).status).toBe(409);
  expect(await prisma.customer.count()).toBe(0);
});

it("the same entry sent by two tabs at once is saved once", async () => {
  const both = await Promise.all([send("customer.create", "r1"), send("customer.create", "r1")]);
  expect(both.some((r) => r.body.ok)).toBe(true);
  expect(both.some((r) => r.status === 409)).toBe(false);
  expect(await prisma.customer.count()).toBe(1);
});

it("a signed-out browser is told so without using up the entry", async () => {
  await actAs(null);
  const r = await send("customer.create", "r1");
  expect(r.status).toBe(401);
  keepsOldClients(r.body);
  expect(await prisma.processedMutation.count()).toBe(0);
});
