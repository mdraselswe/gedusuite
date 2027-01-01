import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { treasuryBalance } from "@/lib/finance";
import { variantStockMap } from "@/lib/inventory";
import { ConcurrentWrite } from "@/lib/tx";
import { markCashDeposited } from "@/server/actions/cash-custody";
import { createReturn } from "@/server/actions/orders";
import { actAs, createUser, createWorkspaceWithOwner, fd, resetDatabase } from "./harness";

const failTx = vi.hoisted(() => ({ next: false }));
vi.mock("@/lib/tx", async (original) => {
  const real = await original<typeof import("@/lib/tx")>();
  return {
    ...real,
    runSerializable: (async (fn, o) => {
      if (failTx.next) throw new real.ConcurrentWrite();
      return real.runSerializable(fn, o);
    }) as typeof real.runSerializable,
  };
});

const SLUG = "returns";
let workspaceId: string;
let variantId: string;
let itemId: string;

/** 10 bought, 4 sold at 100 each and paid in cash that is in the treasury. */
beforeAll(resetDatabase);
beforeEach(async () => {
  failTx.next = false;
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  const owner = await createUser("o@returns.test", "Owner");
  workspaceId = (await createWorkspaceWithOwner("Returns", SLUG, owner.id)).id;
  await actAs(owner.id);
  const product = await prisma.product.create({
    data: { workspaceId, name: "Toy", variants: { create: { sku: "T1" } } },
    include: { variants: true },
  });
  variantId = product.variants[0].id;
  await prisma.purchase.create({
    data: { workspaceId, productVariantId: variantId, date: new Date("2026-10-01"), unitCost: 50, quantity: 10 },
  });
  const order = await prisma.order.create({
    data: {
      workspaceId, date: new Date("2026-10-02"), status: "DELIVERED", deliveryType: "SELF",
      paymentMethod: "CASH", paymentStatus: "PAID",
      items: { create: { productVariantId: variantId, unitPrice: 100, unitCost: 50, quantity: 4 } },
    },
    include: { items: true },
  });
  itemId = order.items[0].id;
  expect(await markCashDeposited(SLUG, order.id)).toMatchObject({ ok: true });
  expect(await state()).toEqual({ stock: 6, treasury: 400, returned: 0 });
});

const state = async () => ({
  stock: (await variantStockMap(workspaceId)).get(variantId),
  treasury: await treasuryBalance(workspaceId),
  returned: (await prisma.return.aggregate({ where: { workspaceId }, _sum: { quantity: true } }))._sum.quantity ?? 0,
});
const giveBack = (quantity: number, refundAmount = quantity * 100) =>
  createReturn(SLUG, fd({ orderItemId: itemId, quantity, refundAmount }));

it("two returns of everything at the same moment: one is recorded", async () => {
  for (let round = 0; round < 5; round++) {
    await prisma.return.deleteMany();
    const results = await Promise.all([giveBack(4), giveBack(4)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ error: "Return quantity exceeds remaining quantity" });
    expect(await state()).toEqual({ stock: 10, treasury: 0, returned: 4 });
    expect(await prisma.activityLog.count({ where: { summary: { startsWith: "Return recorded" } } })).toBe(round + 1);
  }
});

it("part returns still work, together and one after another", async () => {
  expect(await Promise.all([giveBack(1), giveBack(1)])).toEqual([{ ok: true }, { ok: true }]);
  expect(await state()).toEqual({ stock: 8, treasury: 200, returned: 2 });
  expect(await giveBack(3)).toMatchObject({ ok: false });
  expect(await giveBack(1, 101)).toMatchObject({ ok: false });
  expect(await state()).toEqual({ stock: 8, treasury: 200, returned: 2 });
  expect(await giveBack(2)).toEqual({ ok: true });
  expect(await state()).toEqual({ stock: 10, treasury: 0, returned: 4 });
});

it("says so when it keeps losing the race", async () => {
  failTx.next = true;
  expect(await giveBack(1)).toEqual({ ok: false, error: new ConcurrentWrite().message });
  expect((await state()).returned).toBe(0);
});
