/**
 * Which purchase a piece that left the shelf came from (ফেজ ১২).
 *
 * Pure, and never stored: worked out afresh from the shop's own rows, oldest
 * stock first, by one rule for everybody's goods. Nobody can point the good
 * sales at their own lot.
 */

export type StockMove = {
  /** Dhaka day; on one day goods come in, then come back, then go out. */
  day: string;
  /** Keeps rows of one day in the order they were written. */
  order: number;
  variantId: string;
  quantity: number;
} & (
  | { kind: "IN"; purchaseId: string }
  /**
   * What was sold, given or lost: an order line, a gift or an adjustment.
   * `from` names an earlier OUT these very pieces belonged to: a parcel that
   * came back broken is that parcel's loss, not the oldest lot's.
   */
  | { kind: "OUT"; key: string; from?: string }
  /** Pieces of an earlier OUT back on the shelf. They return to their own lot. */
  | { kind: "BACK"; key: string }
);

type Pieces = Map<string, number>;
export type FifoResult = {
  /** OUT key → how many of it came from each purchase, after what came back. */
  taken: Map<string, Pieces>;
  /** The same before anything came back. */
  went: Map<string, Pieces>;
  /** Purchase → pieces still on the shelf. */
  left: Map<string, number>;
  /** Variants where more left the shelf than ever came to it. */
  short: Set<string>;
};

const add = (m: Pieces, id: string, n: number) => m.set(id, (m.get(id) ?? 0) + n);

export function fifo(moves: readonly StockMove[]): FifoResult {
  const outOn = new Map<string, string>();
  for (const m of moves) if (m.kind === "OUT") outOn.set(m.key, m.day);
  // Something sent and back within one day still has to go before it returns.
  const rank = (m: StockMove) =>
    m.kind === "IN" ? 0 : m.kind === "BACK" ? (outOn.get(m.key) === m.day ? 3 : 1) : m.from ? 4 : 2;
  const sorted = moves
    .filter((m) => m.quantity > 0)
    .map((m, i) => ({ m, i, r: rank(m) }))
    .sort((a, b) => (a.m.day < b.m.day ? -1 : a.m.day > b.m.day ? 1 : a.r - b.r || a.m.order - b.m.order || a.i - b.i))
    .map((x) => x.m);

  const layers = new Map<string, { purchaseId: string; left: number }[]>();
  /** Sold before it was written in: owed by whatever comes in next. */
  const owed = new Map<string, { key: string; n: number }[]>();
  const taken: FifoResult["taken"] = new Map();
  const went: FifoResult["went"] = new Map();
  const of = (m: Map<string, Pieces>, key: string) => {
    if (!m.has(key)) m.set(key, new Map());
    return m.get(key)!;
  };
  const shelf = (id: string) => {
    if (!layers.has(id)) layers.set(id, []);
    return layers.get(id)!;
  };
  const take = (layer: { purchaseId: string; left: number }, key: string, most: number) => {
    const n = Math.min(layer.left, most);
    if (n > 0) {
      layer.left -= n;
      add(of(taken, key), layer.purchaseId, n);
      add(of(went, key), layer.purchaseId, n);
    }
    return n;
  };

  for (const m of sorted) {
    const rows = shelf(m.variantId);
    const waiting = owed.get(m.variantId) ?? [];
    if (m.kind === "IN") {
      const layer = { purchaseId: m.purchaseId, left: m.quantity };
      rows.push(layer);
      for (const w of waiting) w.n -= take(layer, w.key, w.n);
      owed.set(m.variantId, waiting.filter((w) => w.n > 0));
      continue;
    }
    let n = m.quantity;
    const mine = of(taken, m.key);
    if (m.kind === "OUT") {
      of(went, m.key);
      if (m.from) for (const id of (went.get(m.from) ?? new Map<string, number>()).keys()) {
        for (const l of rows) if (l.purchaseId === id) n -= take(l, m.key, Math.min(n, went.get(m.from)!.get(id)!));
      }
      for (const l of rows) n -= take(l, m.key, n);
      if (n > 0) owed.set(m.variantId, [...waiting, { key: m.key, n }]);
      continue;
    }
    // What was never really there isn't put back on the shelf either.
    for (const w of waiting) {
      if (w.key !== m.key) continue;
      const k = Math.min(w.n, n);
      w.n -= k;
      n -= k;
    }
    owed.set(m.variantId, waiting.filter((w) => w.n > 0));
    // The last piece taken is the first to come back.
    for (const l of [...rows].reverse()) {
      const back = Math.min(mine.get(l.purchaseId) ?? 0, n);
      if (back <= 0) continue;
      l.left += back;
      n -= back;
      add(mine, l.purchaseId, -back);
    }
  }
  const left = new Map<string, number>();
  for (const rows of layers.values()) for (const l of rows) add(left, l.purchaseId, l.left);
  return { taken, went, left, short: new Set([...owed].filter(([, w]) => w.length > 0).map(([id]) => id)) };
}
