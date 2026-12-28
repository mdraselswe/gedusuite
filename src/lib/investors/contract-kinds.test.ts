import { describe, expect, it } from "vitest";
import { CONTRACT_KINDS } from "./contract-rules";
import { CONTRACT_KIND_INFO, badgesFor } from "./contract-kinds";
import { SWITCHES, switchProblem } from "./switches";

describe("badges", () => {
  it("every kind of contract has a name, a hint and two looks of its own", () => {
    for (const k of CONTRACT_KINDS) {
      const i = CONTRACT_KIND_INFO[k];
      for (const v of [i.label, i.hint, i.solid, i.line]) expect(v).toBeTruthy();
    }
    expect(new Set(CONTRACT_KINDS.map((k) => CONTRACT_KIND_INFO[k].label)).size).toBe(CONTRACT_KINDS.length);
    expect(new Set(CONTRACT_KINDS.map((k) => CONTRACT_KIND_INFO[k].solid)).size).toBe(CONTRACT_KINDS.length);
  });

  it("shows one badge a kind, and only fades it when all of that kind have ended", () => {
    expect(badgesFor([])).toEqual([]);
    const two = badgesFor([
      { kind: "POOL_MUDARABA", ended: true },
      { kind: "POOL_MUDARABA", ended: false },
      { kind: "MUSHARAKA", ended: true },
    ]);
    expect(two.map((b) => [b.kind, b.ended]).sort()).toEqual([
      ["MUSHARAKA", true],
      ["POOL_MUDARABA", false],
    ]);
  });
});

describe("switches", () => {
  const none = Object.fromEntries(SWITCHES.map((s) => [s, 0])) as Record<(typeof SWITCHES)[number], number>;
  const off = Object.fromEntries(SWITCHES.map((s) => [s, false])) as Record<(typeof SWITCHES)[number], boolean>;
  it("nothing else goes on before the main one, or while something is live goes off", () => {
    for (const s of SWITCHES) {
      const alone = switchProblem(s, true, { on: off, live: none });
      if (s === "investorsEnabled") expect(alone).toBeNull();
      else expect(alone).toBeTruthy();
    }
    expect(switchProblem("investorsEnabled", false, { on: { ...off, investorsEnabled: true }, live: { ...none, investorsEnabled: 1 } })).toBeTruthy();
    expect(switchProblem("investorsEnabled", false, { on: { ...off, investorsEnabled: true }, live: none })).toBeNull();
  });
});
