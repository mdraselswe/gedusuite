import { describe, expect, it } from "vitest";
import { computeOrderTotals, orderNetProfit } from "@/lib/orders";
import { depositAmount } from "@/lib/order-cash";
import { lotResults, lotSum, stockMoves, type LotAdjustment, type LotOrder, type LotPurchase } from "./lot-profit";
import { ZERO, sumPaisa } from "./paisa";
import { p, seeded, t } from "./testkit";

const at = (day: string) => new Date(`${day}T06:00:00.000Z`);
let n = 0;
const buy = (id: string, day: string, quantity: number, unitCost: number, productVariantId = "v"): LotPurchase =>
  ({ id, productVariantId, quantity, unitCost, date: at(day), createdAt: new Date(at(day).getTime() + ++n) });
type Line = { v?: string; q: number; price: number; cost?: number; discount?: number; back?: [number, number, string?] };
const order = (id: string, day: string, lines: Line[], over: object = {}) => ({
  id, date: at(day), createdAt: new Date(at(day).getTime() + ++n), status: "DELIVERED", paymentStatus: "PAID", paymentMethod: "CASH", cashInTreasury: true, amountPaid: null,
  treasuryEntry: null, deliveredDay: day, deliveryType: "SELF", deliveryCharge: 0, deliveryCost: 0, codFeeCost: 0, collectionShortfall: 0, packagingCost: 0, giftCost: 0, discount: 0,
  cancelledCollected: 0, returnLeg: "NONE", returnLegAt: null, gifts: [],
  items: lines.map((l, i) => ({
    id: `${id}-${i}`, productVariantId: l.v ?? "v", quantity: l.q, unitPrice: l.price, unitCost: l.cost ?? 100, discount: l.discount ?? 0,
    returns: l.back ? [{ quantity: l.back[0], refundAmount: l.back[1], receivedAt: at(l.back[2] ?? day) }] : [],
  })),
  ...over,
}) as unknown as LotOrder;
/** What the customer paid, banked in full. */
const paid = (o: LotOrder): LotOrder => {
  const { net } = depositAmount(o as never, computeOrderTotals(o as never));
  return { ...o, treasuryEntry: { type: net < 0 ? "OUT" : "IN", amount: Math.abs(net), date: o.date } } as unknown as LotOrder;
};
const lost = (id: string, day: string, delta: number, type = "LOST", reason: string | null = null, when = at(day)): LotAdjustment =>
  ({ id, productVariantId: "v", type, delta, reason, date: when, createdAt: when });
const run = (purchases: LotPurchase[], orders: LotOrder[], adjustments: LotAdjustment[] = [], asOf = "2027-12-31", to = asOf) => {
  const variants = new Set(purchases.map((x) => x.productVariantId));
  return lotResults({ purchases, orders, adjustments, moves: stockMoves({ purchases, orders, adjustments, variants }), asOf, to, badDebtDays: 60 });
};
const money = (r: ReturnType<typeof run>, id: string) => t(lotSum(r.lots.get(id)!.lines));

describe("what one purchase earned", () => {
  it("each at its own price: 10 @100 and 10 @120, 12 sold at 200", () => {
    const r = run([buy("theirs", "2027-01-01", 10, 100), buy("ours", "2027-01-02", 10, 120)], [paid(order("a", "2027-01-03", [{ q: 12, price: 200, cost: 110 }]))]);
    expect([money(r, "theirs"), money(r, "ours")]).toEqual([1000, 160]);
    expect([r.lots.get("theirs")!.sold, r.lots.get("ours")!.sold, r.lots.get("ours")!.left]).toEqual([10, 2, 8]);
  });
  it("a gift from the lot pays it back its cost: no profit, no loss", () => {
    const r = run([buy("a", "2027-01-01", 5, 100), buy("b", "2027-01-01", 5, 50, "w")], [
      paid(order("o", "2027-01-02", [{ v: "w", q: 1, price: 300, cost: 50 }], { gifts: [{ id: "g", productVariantId: "v", quantity: 2 }], giftCost: 200 })),
    ]);
    expect(r.lots.get("a")).toMatchObject({ given: 2, left: 3, sold: 0 });
    expect([money(r, "a"), money(r, "b")]).toEqual([0, 50]);
  });
  it("a cancelled parcel costs its own goods the trip, and they are back on the shelf", () => {
    const r = run([buy("a", "2027-01-01", 5, 100)], [order("o", "2027-01-02", [{ q: 2, price: 200 }], { status: "CANCELLED", deliveryCost: 70, packagingCost: 10, returnLeg: "RECEIVED", returnLegAt: at("2027-01-06") })]);
    expect(money(r, "a")).toBe(-80);
    expect(r.lots.get("a")).toMatchObject({ left: 5, sold: 0, onWay: 0 });
  });
  it("one that never came back is its own lot's loss, whichever is oldest by then", () => {
    const gone = at("2027-01-10");
    const orders = [
      order("first", "2027-01-02", [{ q: 3, price: 200 }], { status: "CANCELLED", returnLeg: "RECEIVED", returnLegAt: at("2027-01-09") }),
      order("o", "2027-01-03", [{ q: 2, price: 200 }], { status: "CANCELLED", deliveryCost: 60, returnLeg: "LOST", returnLegAt: gone }),
    ];
    const buys = [buy("old", "2027-01-01", 3, 100), buy("new", "2027-01-01", 5, 120)];
    const r = run(buys, orders, [lost("x", "2027-01-10", -2, "LOST", "Never returned by the courier — order #2", gone)]);
    expect(r.lots.get("old")).toMatchObject({ left: 3, lost: 0 });
    expect(r.lots.get("new")).toMatchObject({ left: 3, lost: 2 });
    expect([money(r, "old"), money(r, "new")]).toEqual([0, -300]);
    // Still out on the road: neither a loss nor for sale.
    const before = run(buys, [orders[0], { ...orders[1], returnLeg: "IN_TRANSIT", returnLegAt: null } as LotOrder]);
    expect(before.lots.get("new")).toMatchObject({ onWay: 2, left: 3 });
    expect(money(before, "new")).toBe(0);
  });
  it("stock counted up by hand is nobody's batch", () => {
    const r = run([buy("a", "2027-01-05", 5, 100)], [paid(order("o", "2027-01-06", [{ q: 4, price: 200 }]))], [lost("up", "2027-01-02", 3, "CORRECTION")]);
    expect(r.lots.get("a")).toMatchObject({ sold: 1, left: 4 });
  });

  it("whatever happens: every piece is somewhere, and the parts are the order", () => {
    const r = seeded(77);
    for (let round = 0; round < 250; round++) {
      const buys: LotPurchase[] = [];
      for (const v of ["v", "w"]) for (let i = 0; i < 3; i++) buys.push(buy(`${v}${i}`, `2027-01-0${i + 1}`, r.int(20, 60), r.int(5000, 30000) / 100, v));
      const orders: LotOrder[] = [];
      for (let i = 0; i < 8; i++) {
        const day = `2027-02-${String(i + 1).padStart(2, "0")}`;
        const lines: Line[] = [];
        for (const v of ["v", "w", "v"]) {
          if (!r.chance(0.6)) continue;
          const q = r.int(1, 7);
          const price = r.int(10000, 60000) / 100;
          const back = r.chance(0.3) ? r.int(1, q) : 0;
          lines.push({ v, q, price, cost: r.int(5000, 30000) / 100, discount: r.int(0, 3000) / 100, back: back ? [back, Math.round(back * price * 80) / 100, `2027-02-${String(i + 10)}`] : undefined });
        }
        if (!lines.length) continue;
        const over = { deliveryCharge: r.int(0, 120), deliveryCost: r.int(0, 150), deliveryType: "COURIER", codFeeCost: r.int(0, 900) / 100, packagingCost: r.int(0, 3000) / 100, giftCost: r.int(0, 40), discount: r.int(0, 50) };
        orders.push(
          r.chance(0.2)
            ? order(`o${i}`, day, lines.map((l) => ({ ...l, back: undefined })), { ...over, status: "CANCELLED", returnLeg: "RECEIVED", returnLegAt: at(`2027-02-${i + 12}`) })
            : paid(order(`o${i}`, day, lines, over)),
        );
      }
      const res = run(buys, orders);
      expect(res.short.size).toBe(0);
      const lots = [...res.lots.values()];
      for (const b of buys) {
        const l = res.lots.get(b.id)!;
        expect(l.sold + l.left + l.onWay + l.lost + l.given).toBe(b.quantity);
      }
      expect(lots.every((l) => l.running.size === 0)).toBe(true);
      const sum = (...keys: (keyof (typeof lots)[number]["lines"])[]) => sumPaisa(lots.flatMap((l) => keys.map((k) => l.lines[k])));
      const cogs = orders.reduce((s, o) => s + (o.status === "CANCELLED" ? ZERO : p(computeOrderTotals(o as never).netProfit) - p(computeOrderTotals({ ...o, items: o.items.map((i) => ({ ...i, unitCost: 0 })) } as never).netProfit)), ZERO);
      // All of every order, less the average cost its lines carry, landed on some lot. To the paisa of a rounded cost.
      const gap = sum("batchSales", "batchOrderCosts", "batchUnpaid") - (sumPaisa(orders.map((o) => p(orderNetProfit(o as never)))) - cogs);
      expect(gap < BigInt(30) && gap > BigInt(-30)).toBe(true);
      expect(-sum("batchPackaging")).toBe(sumPaisa(orders.map((o) => p(Number(o.packagingCost)))));
      expect(-sum("batchGoods")).toBe(sumPaisa(buys.map((b) => BigInt(res.lots.get(b.id)!.sold) * p(Number(b.unitCost)))));
    }
  });
});
