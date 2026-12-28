import type { Checks } from "./pool-write";

/** What the person at the valuation screen confirmed, read off its form. */
export function checksFrom(form: FormData): Checks {
  const typed = String(form.get("treasuryCounted") ?? "").trim();
  const n = Number(typed);
  return {
    stockCounted: form.get("stockCounted") === "1",
    treasuryCounted: typed !== "" && Number.isFinite(n) ? n : null,
    ratesConsent: String(form.get("ratesConsent") ?? "").trim(),
    rates: [...form.entries()].flatMap(([k, v]) =>
      k.startsWith("rate:") && String(v).trim() !== "" ? [{ contractId: k.slice(5), percent: Number(v) }] : [],
    ),
    countedDifferently: [...form.entries()].flatMap(([k, v]) =>
      k.startsWith("count:") && String(v).trim() !== "" ? [{ id: k.slice(6), counted: Number(v) }] : [],
    ),
  };
}
