import { describe, expect, it } from "vitest";
import {
  collectedCod,
  fillDeliveryCharges,
  isPersonalInvoice,
  outsideShare,
  ownerDue,
} from "@/lib/outside-parcels";

describe("isPersonalInvoice", () => {
  it.each(["PERSONAL", "personal-1", " Personal 12", "PERSONAL_3", "Personal7"])("takes %s", (s) =>
    expect(isPersonalInvoice(s)).toBe(true),
  );
  it.each(["GEDUSHOP-1042", "personalised-mug", "not personal", "", null, undefined])(
    "leaves %s",
    (s) => expect(isPersonalInvoice(s)).toBe(false),
  );
});

describe("fillDeliveryCharges", () => {
  it("gives a single parcel exactly what the bill leaves", () =>
    expect(fillDeliveryCharges(255, 130, [null])).toEqual([125]));
  it("keeps a typed charge and splits the rest without losing a paisa", () => {
    const out = fillDeliveryCharges(300, 100, [100, null, null, null]);
    expect(out[0]).toBe(100);
    expect(out.reduce((a, b) => a + b, 0)).toBeCloseTo(200, 10);
  });
  it("never goes negative when the shop's rates run over the bill", () =>
    expect(fillDeliveryCharges(100, 130, [null])).toEqual([0]));
});

describe("what a parcel is worth", () => {
  it("a cancelled parcel collected nothing, whatever it was booked at", () => {
    expect(collectedCod({ cod_amount: 900, status: "cancelled" })).toBe(0);
    expect(collectedCod({ cod_amount: "900.50", status: "delivered" })).toBe(900.5);
  });
  it("a return is a cost", () => expect(outsideShare({ codAmount: 0, deliveryCharge: 60 })).toBe(-60));
  it("the owner gets it less delivery and the percentage", () =>
    expect(
      ownerDue({ codAmount: 14500, deliveryCharge: 125 }, { codFeePercent: 1, codFeeBase: "NET" }),
    ).toBe(14375 - 144));
});
