import { describe, expect, it } from "vitest";
import { fairCash } from "./settlement";
import { ZERO, sumPaisa, toPaisa } from "./paisa";
import { seeded } from "./testkit";

const claim = (contractId: string, whole: number, paid = 0) => ({ contractId, whole: toPaisa(whole), paid: toPaisa(paid) });

describe("cash among everybody leaving (৩.১২)", () => {
  it("is divided by what each is owed", () => {
    const got = fairCash(toPaisa(90000), [claim("a", 200000), claim("b", 100000)]);
    expect([...got.values()]).toEqual([toPaisa(60000), toPaisa(30000)]);
  });

  it("is all of it when there is enough, and nothing when there is none", () => {
    const all = [claim("a", 200000, 50000), claim("b", 100000)];
    expect([...fairCash(toPaisa(250000), all).values()]).toEqual([toPaisa(150000), toPaisa(100000)]);
    expect([...fairCash(ZERO, all).values()]).toEqual([ZERO, ZERO]);
  });

  it("makes whoever has had more wait for the others", () => {
    const got = fairCash(toPaisa(30000), [claim("a", 100000, 60000), claim("b", 100000)]);
    expect([got.get("a"), got.get("b")]).toEqual([ZERO, toPaisa(30000)]);
  });

  it("comes to the same whoever is paid first, and never to more than there is", () => {
    const { next } = seeded(7);
    const n = (max: number) => Math.floor(next() * max) + 1;
    for (let i = 0; i < 300; i++) {
      const claims = Array.from({ length: 1 + n(4) }, (_, k) => claim(`c${k}`, n(1_000_000) / 100));
      const cash = toPaisa(n(1_500_000) / 100);
      const at = fairCash(cash, claims);
      expect(sumPaisa(at.values()) <= cash).toBe(true);
      const first = claims[n(claims.length) - 1];
      const paid = at.get(first.contractId)!;
      const after = fairCash(cash - paid, claims.map((c) => (c === first ? { ...c, paid } : c)));
      for (const c of claims) {
        if (c === first) continue;
        const gap = after.get(c.contractId)! - at.get(c.contractId)!;
        expect(gap >= BigInt(-2) && gap <= BigInt(2)).toBe(true);
      }
    }
  });
});
