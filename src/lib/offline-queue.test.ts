import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmQueued, enqueue, flushQueue, listQueue } from "./offline-queue";

/** As much of IndexedDB as the queue uses. */
function fakeDb() {
  const rows = new Map<string, unknown>();
  const later = <T,>(result: T, t?: { oncomplete?: () => void }) => {
    const req = { result } as { result: T; onsuccess?: () => void };
    queueMicrotask(() => { req.onsuccess?.(); t?.oncomplete?.(); });
    return req;
  };
  const db = {
    close() {}, createObjectStore() {},
    transaction() {
      const t: { oncomplete?: () => void; objectStore: () => object } = {
        objectStore: () => ({
          add: (x: { id: string }) => later(rows.set(x.id, x) && x.id, t),
          getAll: () => later([...rows.values()], t),
          delete: (id: string) => later(rows.delete(id), t),
        }),
      };
      return t;
    },
  };
  return { open: () => later(db) };
}

const answers: object[] = [];
const sent: { payload: Record<string, unknown> }[] = [];
beforeEach(() => {
  answers.length = sent.length = 0;
  vi.stubGlobal("indexedDB", fakeDb());
  vi.stubGlobal("fetch", async (_: string, o: { body: string }) => {
    sent.push(JSON.parse(o.body));
    return { json: async () => answers.shift() };
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("a write that waits for a yes", () => {
  const ask = (earmark: number) => ({ ok: false, confirm: true, error: `${earmark} owed`, earmark });

  it("stays in the queue when the yes is answered with another question", async () => {
    await enqueue("purchase.create", "shop", { quantity: 1 }, "a");
    answers.push(ask(100));
    const { asking } = await flushQueue();
    answers.push(ask(200));
    const second = await confirmQueued(asking[0]);
    expect(second).toMatchObject({ ok: false, confirm: true });
    expect(await listQueue()).toHaveLength(1);
    answers.push({ ok: true });
    expect(await confirmQueued({ item: asking[0].item, question: "", earmark: 200 })).toMatchObject({ ok: true });
    expect(await listQueue()).toHaveLength(0);
    // Each yes is for the figure that was on the screen.
    expect(sent.map((s) => s.payload.confirmEarmark)).toEqual([undefined, "100", "200"]);
  });

  it("goes once it is refused for good", async () => {
    await enqueue("purchase.create", "shop", {}, "a");
    answers.push(ask(100));
    const { asking } = await flushQueue();
    answers.push({ ok: false, error: "no such product" });
    await confirmQueued(asking[0]);
    expect(await listQueue()).toHaveLength(0);
  });
});
