import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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
let answer: (id: string) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const uncertain = () => json({ uncertain: true, message: "check it" }, 409);
const ids = async () => (await listQueue()).map((q) => q.id);

beforeEach(() => {
  rows.clear();
  sent.length = 0;
  answer = () => json({ ok: true });
  vi.stubGlobal("indexedDB", fakeIndexedDB(rows));
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const { requestId } = JSON.parse(init.body);
    sent.push(requestId);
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
