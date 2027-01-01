import { describe, expect, it } from "vitest";
import {
  cancelledOrderCost,
  computeOrderTotals,
  orderNetProfit,
  type OrderWithTotals,
} from "@/lib/orders";

type Item = OrderWithTotals["items"][number] & { id?: string };

function order(over: Partial<OrderWithTotals>, items: Item[]): OrderWithTotals {
  return {
    deliveryCharge: 0,
    deliveryCost: null,
    codFeeCost: 0,
    collectionShortfall: 0,
    packagingCost: 0,
    giftCost: 0,
    discount: 0,
    ...over,
    items,
  };
}

const line = (over: Partial<Item> = {}): Item => ({
  unitPrice: 500,
  unitCost: 300,
  quantity: 2,
  discount: 0,
  returns: [],
  ...over,
});

describe("computeOrderTotals", () => {
  it("is revenue less cost on a plain order", () => {
    const t = computeOrderTotals(order({}, [line()]));
    expect(t.netRevenue).toBe(1000);
    expect(t.cogs).toBe(600);
    expect(t.netProfit).toBe(400);
    expect(t.customerTotal).toBe(1000);
  });

  it("drops a returned unit's revenue AND its cost, so the margin leaves exactly once", () => {
    const t = computeOrderTotals(
      order({}, [line({ quantity: 2, returns: [{ quantity: 1, refundAmount: 500 }] })]),
    );
    expect(t.netRevenue).toBe(500);
    expect(t.cogs).toBe(300);
    expect(t.netProfit).toBe(200); // one unit's 200 margin, not zero and not 400
    expect(t.returnedUnits).toBe(1);
  });

  it("reports the refund without subtracting it a second time", () => {
    const t = computeOrderTotals(
      order({}, [line({ quantity: 1, returns: [{ quantity: 1, refundAmount: 500 }] })]),
    );
    expect(t.refunds).toBe(500);
    expect(t.netRevenue).toBe(0);
    expect(t.netProfit).toBe(0); // NOT -500
  });

  it("scales a line discount to the quantity actually kept", () => {
    // 100 off four units, two of them returned -> only 50 of the discount applies.
    const t = computeOrderTotals(
      order({}, [
        line({ quantity: 4, discount: 100, returns: [{ quantity: 2, refundAmount: 0 }] }),
      ]),
    );
    expect(t.itemDiscounts).toBe(50);
    expect(t.netRevenue).toBe(950); // 2 x 500 - 50
  });

  it("treats a blank delivery cost as pure pass-through", () => {
    const t = computeOrderTotals(order({ deliveryCharge: 80, deliveryCost: null }, [line()]));
    expect(t.deliveryCost).toBe(80);
    expect(t.deliveryMargin).toBe(0);
    expect(t.netProfit).toBe(400);
    expect(t.customerTotal).toBe(1080);
  });

  it("puts a real delivery margin — either sign — into profit", () => {
    const kept = computeOrderTotals(order({ deliveryCharge: 100, deliveryCost: 60 }, [line()]));
    expect(kept.deliveryMargin).toBe(40);
    expect(kept.netProfit).toBe(440);

    const lost = computeOrderTotals(order({ deliveryCharge: 60, deliveryCost: 100 }, [line()]));
    expect(lost.deliveryMargin).toBe(-40);
    expect(lost.netProfit).toBe(360);
  });

  it("subtracts gifts, the order discount and the COD fee", () => {
    const t = computeOrderTotals(
      order({ packagingCost: 25, giftCost: 40, discount: 100, codFeeCost: 12 }, [line()]),
    );
    expect(t.netRevenue).toBe(900);
    expect(t.netProfit).toBe(900 - 600 - 40 - 12);
  });

  it("reports packaging without charging it", () => {
    // The material was bought as an internal purchase and is already an
    // operating expense there. Charging a per-order share too put the same
    // 5,000 of polybags through the accounts as 10,000.
    const withPack = computeOrderTotals(order({ packagingCost: 25 }, [line()]));
    const without = computeOrderTotals(order({}, [line()]));
    expect(withPack.packagingCost).toBe(25);
    expect(withPack.netProfit).toBe(without.netProfit);
  });

  it("keeps the delivery charge out of revenue but inside what the customer owes", () => {
    const t = computeOrderTotals(order({ deliveryCharge: 120, deliveryCost: 120 }, [line()]));
    expect(t.netRevenue).toBe(1000);
    expect(t.customerTotal).toBe(1120);
  });

  it("survives an order returned in full", () => {
    const t = computeOrderTotals(
      order({ packagingCost: 30 }, [
        line({ quantity: 2, returns: [{ quantity: 2, refundAmount: 1000 }] }),
      ]),
    );
    expect(t.netRevenue).toBe(0);
    expect(t.cogs).toBe(0);
    // Zero, not −30: the packaging was expensed when the bags were bought.
    expect(t.netProfit).toBe(0);
  });

  it("takes the order discount away with the goods on a full return", () => {
    // A discount is a reduction on the sale. Undo the sale and the reduction
    // goes too — left at full size it survived as a standalone negative and
    // invented a 100 loss on an order that never happened.
    const t = computeOrderTotals(
      order({ discount: 100 }, [
        line({ quantity: 2, returns: [{ quantity: 2, refundAmount: 1000 }] }),
      ]),
    );
    expect(t.orderDiscount).toBe(0);
    expect(t.netRevenue).toBe(0);
    expect(t.netProfit).toBe(0);
    expect(t.customerTotal).toBe(0);
  });

  it("keeps the order discount in proportion on a partial return", () => {
    // 2 pieces at 500 with 100 off the order; one comes back, so half the
    // discount belongs to the half that stayed.
    const t = computeOrderTotals(
      order({ discount: 100 }, [
        line({ quantity: 2, returns: [{ quantity: 1, refundAmount: 500 }] }),
      ]),
    );
    expect(t.orderDiscount).toBe(50);
    expect(t.netRevenue).toBe(450);
    expect(t.netProfit).toBe(150); // 450 revenue − 300 cost
  });

  it("leaves the order discount alone when nothing came back", () => {
    const t = computeOrderTotals(order({ discount: 100 }, [line({ quantity: 2 })]));
    expect(t.orderDiscount).toBe(100);
    expect(t.netRevenue).toBe(900);
  });
});

describe("cancelledOrderCost", () => {
  it("counts the gift and the courier's return charge", () => {
    const c = cancelledOrderCost({ packagingCost: 25, giftCost: 40, deliveryCost: 60 });
    // Packaging is reported but not charged — the bags were expensed when they
    // were bought, here as everywhere else.
    expect(c.packagingCost).toBe(25);
    expect(c.total).toBe(100);
  });

  it("treats a missing delivery cost as zero, not as the delivery charge", () => {
    // The opposite of computeOrderTotals on purpose: a cancelled parcel that
    // never shipped was never billed for.
    const c = cancelledOrderCost({ packagingCost: 25, giftCost: 0, deliveryCost: null });
    expect(c.deliveryCost).toBe(0);
    expect(c.total).toBe(0);
  });

  it("nets off what the customer paid anyway on a partial delivery", () => {
    const c = cancelledOrderCost({
      packagingCost: 25,
      giftCost: 0,
      deliveryCost: 60,
      cancelledCollected: 100,
    });
    expect(c.total).toBe(-40); // ended up ahead
  });

  it("is free when nothing was packed or shipped", () => {
    expect(cancelledOrderCost({ packagingCost: 0, giftCost: 0 }).total).toBe(0);
  });

  it("keeps the courier's percentage of what it did collect", () => {
    // The courier hands over the partial payment less its own cut, exactly as
    // on a delivered parcel — 120 collected at 1% is 118.80 arriving.
    const c = cancelledOrderCost({
      packagingCost: 0,
      giftCost: 0,
      deliveryCost: 60,
      codFeeCost: 1.2,
      cancelledCollected: 120,
    });
    expect(c.codFeeCost).toBe(1.2);
    expect(c.total).toBe(-58.8);
  });
});

describe("orderNetProfit", () => {
  it("is the trading margin on an order that was delivered", () => {
    expect(orderNetProfit({ ...order({}, [line()]), status: "DELIVERED" })).toBe(400);
  });

  it("does not pay out the margin on goods a cancellation sent back", () => {
    // The bug this exists to stop: the orders list reported 400 of profit on a
    // parcel the customer refused, because the sold-order math never looks at
    // the status.
    const cancelled = {
      ...order({ deliveryCharge: 120, deliveryCost: 60 }, [line()]),
      status: "CANCELLED",
      cancelledCollected: 120,
    };
    // 120 collected on the doorstep, 60 to the courier for the failed trip.
    expect(orderNetProfit(cancelled)).toBe(60);
  });

  it("takes the courier's fee on the partial payment off the cancellation too", () => {
    const cancelled = {
      ...order({ deliveryCharge: 120, deliveryCost: 60, codFeeCost: 1.2 }, [line()]),
      status: "CANCELLED",
      cancelledCollected: 120,
    };
    // The treasury only ever receives 118.80, so profit cannot claim 120.
    expect(orderNetProfit(cancelled)).toBe(58.8);
  });

  it("is a loss when the return cost more than was collected", () => {
    expect(
      orderNetProfit({
        ...order({ deliveryCharge: 120, deliveryCost: 60, giftCost: 90 }, [line()]),
        status: "CANCELLED",
        cancelledCollected: 0,
      }),
    ).toBe(-150);
  });

  it("charges nothing for a cancellation that never reached the courier", () => {
    expect(
      orderNetProfit({
        ...order({ deliveryCharge: 120 }, [line()]),
        status: "CANCELLED",
      }),
    ).toBe(0);
  });
});

describe("invoicedTotal", () => {
  const item = (over: Partial<{ unitPrice: number; unitCost: number; quantity: number; discount: number; returns: { quantity: number; refundAmount: number }[] }> = {}) => ({
    unitPrice: 500,
    unitCost: 300,
    quantity: 2,
    discount: 0,
    returns: [] as { quantity: number; refundAmount: number }[],
    ...over,
  });
  const base = { deliveryCharge: 100, collectionShortfall: 0, packagingCost: 0, giftCost: 0, discount: 0 };

  it("matches the customer total while nothing has come back", () => {
    const t = computeOrderTotals({ ...base, items: [item()] });
    expect(t.invoicedTotal).toBe(1100);
    expect(t.invoicedTotal).toBe(t.customerTotal);
  });

  /**
   * The reason it exists: the courier's percentage fee is charged on what it
   * collected at the door, and a return recorded afterwards must not move it.
   */
  it("holds still when a unit is returned, unlike the customer total", () => {
    const t = computeOrderTotals({
      ...base,
      items: [item({ returns: [{ quantity: 1, refundAmount: 500 }] })],
    });
    expect(t.customerTotal).toBe(600);
    expect(t.invoicedTotal).toBe(1100);
  });

  it("takes both discounts off at full size, not scaled to what was kept", () => {
    const t = computeOrderTotals({
      ...base,
      discount: 50,
      items: [item({ discount: 100, returns: [{ quantity: 1, refundAmount: 400 }] })],
    });
    // 1,000 goods − 100 line − 50 order + 100 delivery, none of it scaled.
    expect(t.invoicedTotal).toBe(950);
    // The kept-quantity figure, for contrast: half the goods went back, so
    // both discounts halve with them — 500 − 50 − 25. Delivery is not scaled;
    // the parcel was carried whatever came back afterwards.
    expect(t.customerTotal).toBe(525);
  });

  it("won't let a stale shortfall outlive the invoice it was measured against", () => {
    // 900 collected on a 1,100 parcel leaves 200 short. Then the order is
    // edited down to one unit, so it invoices 600 — and the stored 200 is a
    // gap against a bill that no longer exists. Left at full size it was
    // subtracted from profit whole, and the order carried a loss bigger than
    // the sale had ever been.
    const t = computeOrderTotals({
      ...base,
      collectionShortfall: 200,
      items: [item({ quantity: 1 })],
    });
    expect(t.invoicedTotal).toBe(600);
    expect(t.collectionShortfall).toBe(200);

    const shrunk = computeOrderTotals({
      ...base,
      deliveryCharge: 0,
      collectionShortfall: 200,
      items: [item({ quantity: 1, unitPrice: 150 })],
    });
    expect(shrunk.invoicedTotal).toBe(150);
    expect(shrunk.collectionShortfall).toBe(150);
    // Not −200 against 150 of revenue.
    expect(shrunk.netProfit).toBe(150 - 300 - 150);
  });

  // A parcel billed 1,040 and taken for 200, the 840 toy handed back.
  const partDelivered = (over: { shortfall: number; refund?: number; returned?: number }) =>
    computeOrderTotals({
      ...base,
      deliveryCharge: 80,
      deliveryCost: 65,
      codFeeCost: 1.35,
      collectionShortfall: over.shortfall,
      items: [
        item({ unitPrice: 840, unitCost: 620, quantity: 1, returns: [{ quantity: over.returned ?? 1, refundAmount: over.refund ?? 0 }] }),
        item({ unitPrice: 120, unitCost: 60, quantity: 1 }),
      ],
    });

  it("doesn't charge a shortfall for goods that came back", () => {
    const t = partDelivered({ shortfall: 840 });
    // The gap against the courier's ledger is still the whole 840…
    expect(t.collectionShortfall).toBe(840);
    // …but nothing was lost: 200 came in, 60 of goods stayed out, 66.35 went to the courier.
    expect(t.shortfallLoss).toBe(0);
    expect(t.netProfit).toBe(73.65);
  });

  it("still charges what is missing beyond the goods that came back", () => {
    expect(partDelivered({ shortfall: 900 }).shortfallLoss).toBe(60);
    expect(partDelivered({ shortfall: 900 }).netProfit).toBe(13.65);
    // Nothing back: all of it is a loss.
    expect(partDelivered({ shortfall: 60, returned: 0 }).shortfallLoss).toBe(60);
  });

  it("counts a refund on top of a shortfall, and never more than the shortfall", () => {
    // 200 came in and 100 of it was given back: 100 less than what they kept is worth.
    expect(partDelivered({ shortfall: 840, refund: 100 }).shortfallLoss).toBe(100);
    // Paid 980 of 1,040, then refunded the toy in full: the 60 is still missing.
    expect(partDelivered({ shortfall: 60, refund: 840 }).shortfallLoss).toBe(60);
    expect(partDelivered({ shortfall: 0, refund: 840 }).shortfallLoss).toBe(0);
  });

  it("prices a giveaway at the delivery alone", () => {
    // goodsDiscount makes the discount exactly the goods total.
    const t = computeOrderTotals({ ...base, discount: 1000, items: [item()] });
    expect(t.invoicedTotal).toBe(100);
  });
});
