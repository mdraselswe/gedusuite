import { toPaisa, fromPaisa } from "./paisa";

/** Shared by the investor tests: taka in, taka out, and repeatable randomness. */
export const p = (taka: number) => toPaisa(taka);
export const t = (paisa: bigint) => fromPaisa(paisa);

/** Mulberry32 — the same "random" run every time, so a failure can be rerun. */
export function seeded(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => Math.floor(next() * (max - min + 1)) + min,
    chance: (probability: number) => next() < probability,
  };
}
