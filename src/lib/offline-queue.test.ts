import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  confirmQueued,
  discardEntry,
  enqueue,
  flushQueue,
  listNeedsCheck,
  listQueue,
  retryEntry,
  submitOrQueue,
} from "@/lib/offline-queue";

/** Just enough IndexedDB for one store: requests answer later, in order. */
function fakeIndexedDB(rows: Map<string, Record<string, unknown>>) {
  const later = <T,>(result: T) => {
    const req: { result: T; onsuccess?: () => void } = { result };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  const store = {
    add: (v: { id: string }) => later(rows.set(v.id, structuredClone(v))),
    put: (v: { id: string }) => later(rows.set(v.id, structuredClone(v))),
    get: (id: string) => later(structuredClone(rows.get(id))),
    getAll: () => later([...rows.values()].map((r) => structuredClone(r))),
    delete: (id: string) => later(rows.delete(id)),
  };
  const db = {
    transaction: () => {
      const t = { objectStore: () => store, oncomplete: undefined as undefined | (() => void) };
      setTimeout(() => t.oncomplete?.());
      return t;
    },
    close: () => {},
  };
  return { open: () => later(db) };
}

const rows = new Map<string, Record<string, unknown>>();
const sent: string[] = [];
const yeses: unknown[] = [];
let answer: (id: string) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const uncertain = () => json({ uncertain: true, message: "check it" }, 409);
const ids = async () => (await listQueue()).map((q) => q.id);

beforeEach(() => {
  rows.clear();
  sent.length = yeses.length = 0;
  answer = () => json({ ok: true });
  vi.stubGlobal("indexedDB", fakeIndexedDB(rows));
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const { requestId, payload } = JSON.parse(init.body);
    sent.push(requestId);
    yeses.push(payload.confirmEarmark);
    return answer(requestId);
  });
});
afterEach(() => vi.unstubAllGlobals());

const add = (id: string) => enqueue("customer.create", "shop", { name: id }, id);

describe("flushing", () => {
  it("removes what was saved and what was refused, and says which", async () => {
    await add("a");
    await add("b");
    answer = (id) => (id === "a" ? json({ ok: true }) : json({ ok: false, error: "No stock" }));
    expect(await flushQueue()).toMatchObject({
      flushed: 1,
      rejected: [{ actionType: "customer.create", error: "No stock" }],
    });
    expect(await ids()).toEqual([]);
  });

  it.each([
    ["a server error page", () => new Response("<html>500</html>", { status: 500 })],
    ["a server error that is JSON", () => json({ ok: false, error: "Internal" }, 500)],
    ["a success that isn't JSON", () => new Response("<html>login</html>", { status: 200 })],
    ["a JSON reply that isn't an answer", () => json({ hello: 1 })],
    ["signed out", () => json({ message: "Sign in" }, 401)],
    ["try again later", () => json({ message: "Later" }, 503)],
  ])("keeps the entry on %s, and goes on with the rest", async (_what, reply) => {
    await add("a");
    await add("b");
    answer = (id) => (id === "a" ? reply() : json({ ok: true }));
    expect(await flushQueue()).toMatchObject({ flushed: 1, rejected: [], needsCheck: 0 });
    expect(await ids()).toEqual(["a"]);
    // Nothing is in doubt, so it simply goes again under the same id.
    answer = () => json({ ok: true });
    expect((await flushQueue()).flushed).toBe(1);
    expect(sent).toEqual(["a", "b", "a"]);
    expect(await ids()).toEqual([]);
  });

  it("says how many are to be tried again soon, and not those that wait for something else", async () => {
    await add("busy");
    await add("asks");
    await add("unsure");
    await add("saved");
    answer = (id) =>
      id === "busy" ? json({ message: "Later" }, 503)
      : id === "asks" ? json({ ok: false, confirm: true, error: "owed", earmark: 1 })
      : id === "unsure" ? uncertain()
      : json({ ok: true });
    expect(await flushQueue()).toMatchObject({ later: 1, flushed: 1, needsCheck: 1 });
  });

  it("stops when the network is gone, keeping everything", async () => {
    await add("a");
    await add("b");
    answer = () => Promise.reject(new TypeError("Failed to fetch"));
    expect((await flushQueue()).flushed).toBe(0);
    expect(sent).toEqual(["a"]);
    expect(await ids()).toEqual(["a", "b"]);
  });

  it("puts an uncertain entry aside, never resends it, and carries on", async () => {
    await add("a");
    await add("b");
    answer = (id) => (id === "a" ? uncertain() : json({ ok: true }));
    expect(await flushQueue()).toMatchObject({ flushed: 1, rejected: [], needsCheck: 1 });
    expect(await listNeedsCheck()).toMatchObject([{ id: "a", payload: { name: "a" }, needsCheck: "check it" }]);
    await flushQueue();
    expect(sent).toEqual(["a", "b"]);
  });

  it("puts aside one the server can't accept instead of dropping it", async () => {
    await add("a");
    answer = () => json({ ok: false, error: "Unknown action" }, 400);
    await flushQueue();
    expect(await listNeedsCheck()).toMatchObject([{ id: "a", needsCheck: "Unknown action" }]);
  });

  it("doesn't bring back an entry another tab finished meanwhile", async () => {
    await add("a");
    answer = async () => {
      rows.delete("a");
      return uncertain();
    };
    await flushQueue();
    expect(await ids()).toEqual([]);
  });

  it("reads entries from the old version, and sends them", async () => {
    rows.set("old", { id: "old", actionType: "customer.create", slug: "shop", payload: {}, createdAt: Date.now() - 1000 });
    expect((await flushQueue()).flushed).toBe(1);
  });

  it("asks about one the server may have saved and forgotten, not one it never saw", async () => {
    const old = Date.now() - 20 * 86_400_000;
    const row = (id: string, extra: object) =>
      rows.set(id, { id, actionType: "customer.create", slug: "shop", payload: {}, createdAt: old, ...extra });
    row("tried", { attempted: true });
    row("unknown", {});
    row("never", { attempted: false });
    await flushQueue();
    expect(sent).toEqual(["never"]);
    expect((await listNeedsCheck()).map((q) => q.id).sort()).toEqual(["tried", "unknown"]);
  });
});

describe("what the person decides", () => {
  beforeEach(async () => {
    await add("a");
    answer = uncertain;
    await flushQueue();
  });

  it("retry sends it as a new change", async () => {
    await retryEntry("a");
    expect(await listNeedsCheck()).toEqual([]);
    answer = () => json({ ok: true });
    expect((await flushQueue()).flushed).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe("a");
    expect(await ids()).toEqual([]);
  });

  it("discard removes it", async () => {
    await discardEntry("a");
    expect(await ids()).toEqual([]);
  });
});

describe("submitting", () => {
  const submit = () => submitOrQueue("customer.create", "shop", { name: "x" }, "Customer x");

  it("passes on the server's answer without queueing", async () => {
    expect(await submit()).toEqual({ ok: true });
    answer = () => json({ ok: false, error: "Name is required" });
    expect(await submit()).toEqual({ ok: false, error: "Name is required" });
    expect(await ids()).toEqual([]);
  });

  it("queues when offline, or when no answer came, under the id already sent", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    expect(await submit()).toEqual({ ok: true, queued: true });
    expect(sent).toEqual([]);
    vi.stubGlobal("navigator", { onLine: true });
    for (const reply of [() => Promise.reject(new TypeError("x")), () => new Response("oops", { status: 502 })]) {
      answer = reply;
      expect(await submit()).toEqual({ ok: true, queued: true });
      expect(await ids()).toContain(sent.at(-1));
    }
    expect((await listQueue()).map((q) => q.attempted)).toEqual([false, true, true]);
  });

  it("keeps an uncertain one on the device and says it isn't known", async () => {
    answer = uncertain;
    expect(await submit()).toEqual({ ok: false, error: "check it" });
    expect(await listNeedsCheck()).toMatchObject([{ label: "Customer x", payload: { name: "x" } }]);
  });
});

describe("a write that waits for a yes", () => {
  const ask = (earmark: number) => () => json({ ok: false, confirm: true, error: `${earmark} owed`, earmark });
  const asked = async () => {
    await add("a");
    answer = ask(100);
    const { asking, rejected, flushed } = await flushQueue();
    expect({ rejected, flushed }).toEqual({ rejected: [], flushed: 0 });
    expect(asking).toMatchObject([{ question: "100 owed", earmark: 100 }]);
    return asking[0];
  };

  it("stays in the queue when the yes is answered with another question", async () => {
    const first = await asked();
    answer = ask(200);
    const second = await confirmQueued(first);
    expect(second).toMatchObject({ kind: "asking", asking: { earmark: 200 } });
    expect(await ids()).toEqual(["a"]);
    answer = () => json({ ok: true });
    if (second.kind !== "asking") throw new Error("not asked again");
    expect(await confirmQueued(second.asking)).toEqual({ kind: "saved" });
    expect(await ids()).toEqual([]);
    // Each yes is for the figure that was on the screen, under the one id.
    expect(yeses).toEqual([undefined, "100", "200"]);
    expect(sent).toEqual(["a", "a", "a"]);
  });

  it("goes once it is refused for good", async () => {
    const first = await asked();
    answer = () => json({ ok: false, error: "no such product" });
    expect(await confirmQueued(first)).toEqual({ kind: "refused", error: "no such product" });
    expect(await ids()).toEqual([]);
  });

  it.each([
    ["the network is gone", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the server fails", () => json({ ok: false, error: "Internal" }, 500)],
  ])("is kept when %s after the yes", async (_what, reply) => {
    const first = await asked();
    answer = reply;
    expect(await confirmQueued(first)).toEqual({ kind: "waiting" });
    expect(await ids()).toEqual(["a"]);
    expect(await listNeedsCheck()).toEqual([]);
  });

  it("is put aside when nobody knows whether the yes was saved", async () => {
    const first = await asked();
    answer = uncertain;
    expect(await confirmQueued(first)).toEqual({ kind: "check" });
    expect(await listNeedsCheck()).toMatchObject([{ id: "a", needsCheck: "check it" }]);
  });

  it("isn't sent again when another tab finished it while the question was up", async () => {
    const first = await asked();
    rows.delete("a");
    expect(await confirmQueued(first)).toEqual({ kind: "waiting" });
    expect(sent).toEqual(["a"]);
  });

  it("is handed to the form when it was entered online, not queued", async () => {
    answer = ask(100);
    expect(await submitOrQueue("purchase.create", "shop", {})).toMatchObject({ confirm: true, earmark: 100 });
    expect(await ids()).toEqual([]);
  });
});
