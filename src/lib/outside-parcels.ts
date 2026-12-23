import { round2 } from "@/lib/money";
import { expectedCourierBalance, type CourierRules } from "@/lib/courier";

/**
 * Parcels on the shop's courier account that are not the shop's.
 *
 * An owner sends something of their own through the shop's Steadfast account
 * and the courier pays it out in the same lump as the shop's parcels. Nothing
 * here has an order for it, so its money used to fall into the "payout
 * difference" entry and sit in the treasury as if the shop had earned it.
 *
 * The rule now: a parcel with no order is never counted. The arithmetic is
 * here, pure, so it can be tested without a database.
 */

/**
 * Whether the invoice typed at booking says the parcel is personal:
 * "PERSONAL", "personal-3", "Personal 12". Anchored to the start and to a word
 * end, so an invoice that merely contains the word is left for a person.
 */
export function isPersonalInvoice(invoice: string | null | undefined): boolean {
  return /^\s*personal(?![a-z])/i.test(invoice ?? "");
}

/** What a consignment in a payout collected. A cancelled one keeps its booked COD but brought nothing. */
export function collectedCod(c: { cod_amount: number | string; status?: string | null }): number {
  return /^cancel/i.test(c.status ?? "") ? 0 : round2(Number(c.cod_amount));
}

/** What a parcel adds to a payout before the percentage fee. Negative for a return. */
export function outsideShare(p: { codAmount: unknown; deliveryCharge: unknown }): number {
  return round2(Number(p.codAmount ?? 0) - Number(p.deliveryCharge ?? 0));
}

/**
 * Fill in the delivery charges nobody has typed.
 *
 * The courier bills delivery once per payout. What its bill leaves after the
 * shop's own parcels and any charge already known is what these must have
 * cost: exact for a single parcel when the shop's rates are right, an even
 * split otherwise. A suggestion either way, hence editable.
 */
export function fillDeliveryCharges(
  dueBills: number,
  ownDelivery: number,
  charges: (number | null)[],
): number[] {
  const known = charges.reduce<number>((s, c) => s + (c ?? 0), 0);
  const blanks = charges.filter((c) => c === null).length;
  const left = Math.max(0, round2(dueBills - ownDelivery - known));
  const each = blanks ? Math.floor((left / blanks) * 100) / 100 : 0;
  let seen = 0;
  return charges.map((c) => {
    if (c !== null) return c;
    seen += 1;
    return seen === blanks ? round2(left - each * (blanks - 1)) : each;
  });
}

/**
 * What the parcel's owner is due out of the shop's bank account: the
 * collection less delivery and its part of the courier's percentage fee.
 * Negative means the owner owes the shop for a trip that collected nothing.
 */
export function ownerDue(
  p: { codAmount: unknown; deliveryCharge: unknown },
  rules?: Pick<CourierRules, "codFeePercent" | "codFeeBase">,
): number {
  return expectedCourierBalance(
    [{ codAmount: Number(p.codAmount ?? 0), deliveryCost: Number(p.deliveryCharge ?? 0) }],
    rules,
  );
}
