import { describe, expect, it } from "vitest";
import { fifo, type StockMove } from "./lot-fifo";
import { seeded } from "./testkit";

let order = 0;
const row = (day: string, quantity: number, o: { in?: string; out?: string; back?: string }, variantId = "v"): StockMove => {
  const base = { day, quantity, variantId, order: ++order };
  return o.in ? { ...base, kind: "IN", purchaseId: o.in } : o.out ? { ...base, kind: "OUT", key: o.out } : { ...base, kind: "BACK", key: o.back! };
};
const from = (r: ReturnType<typeof fifo>, key: string) => Object.fromEntries([...(r.taken.get(key) ?? [])].filter(([, n]) => n > 0));

describe("oldest goods first", () => {
  it("10 of theirs, then 10 of ours; 12 sold: 10 theirs, 2 ours, all in one line", () => {
    const r = fifo([row("01", 10, { in: "theirs" }), row("02", 10, { in: "ours" }), row("03", 12, { out: "line" })]);
    expect(from(r, "line")).toEqual({ theirs: 10, ours: 2 });
    expect(Object.fromEntries(r.left)).toEqual({ theirs: 0, ours: 8 });
  });
  it("what comes back goes to the lot it came from, last piece first", () => {
    const r = fifo([row("01", 10, { in: "theirs" }), row("02", 10, { in: "ours" }), row("03", 12, { out: "line" }), row("04", 3, { back: "line" }), row("05", 1, { out: "next" })]);
    expect(from(r, "line")).toEqual({ theirs: 9 });
    expect(from(r, "next")).toEqual({ theirs: 1 });
  });
  it("goods bought on the day can be sold on the day, whichever was typed first", () => {
    const r = fifo([row("01", 2, { out: "line" }), row("01", 5, { in: "a" })]);
    expect(from(r, "line")).toEqual({ a: 2 });
    expect(r.short.size).toBe(0);
  });
  it("says so when the shelf can't have had them", () => {
    expect([...fifo([row("01", 1, { in: "a" }), row("02", 2, { out: "line" })]).short]).toEqual(["v"]);
  });
  it("bought = sold + left, through anything", () => {
    const r = seeded(31);
    for (let run = 0; run < 300; run++) {
      const moves: StockMove[] = [];
      const bought = new Map<string, number>();
      const out: { key: string; v: string; n: number }[] = [];
      const shelf = new Map<string, number>();
      for (let d = 10; d < 60; d++) {
        const v = `v${r.int(0, 2)}`;
        const n = r.int(1, 20);
        const has = shelf.get(v) ?? 0;
        const line = out[r.int(0, Math.max(0, out.length - 1))];
        if (r.chance(0.35) || !has) {
          moves.push(row(String(d), n, { in: `p${d}` }, v));
          bought.set(`p${d}`, n);
          shelf.set(v, has + n);
        } else if (line && line.n && r.chance(0.3)) {
          const k = r.int(1, line.n);
          moves.push(row(String(d), k, { back: line.key }, line.v));
          line.n -= k;
          shelf.set(line.v, (shelf.get(line.v) ?? 0) + k);
        } else {
          const k = Math.min(n, has);
          moves.push(row(String(d), k, { out: `o${d}` }, v));
          out.push({ key: `o${d}`, v, n: k });
          shelf.set(v, has - k);
        }
      }
      const f = fifo(moves);
      expect(f.short.size).toBe(0);
      for (const [p, n] of bought) {
        const sold = [...f.taken.values()].reduce((s, m) => s + (m.get(p) ?? 0), 0);
        expect(sold + (f.left.get(p) ?? 0)).toBe(n);
        expect(f.left.get(p)!).toBeGreaterThanOrEqual(0);
      }
      for (const o of out) expect([...f.taken.get(o.key)!.values()].reduce((s, n) => s + n, 0)).toBe(o.n);
    }
  });
});
