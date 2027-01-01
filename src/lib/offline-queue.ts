"use client";

// Offline write queue: mutations made while offline are stored in IndexedDB and
// replayed against /api/mutations when connectivity returns. Adopting a form just
// means calling `submitOrQueue(actionType, slug, payload)` instead of the action.

const DB_NAME = "gedusuite-outbox";
const STORE = "mutations";

export type QueuedMutation = {
  id: string;
  actionType: string;
  slug: string;
  payload: Record<string, unknown>;
  createdAt: number;
  /** What it is, in words: the payload mostly holds ids. */
  label?: string;
  /**
   * Whether it was ever sent. False means the server cannot have it. Missing on
   * entries queued by earlier versions, which didn't say.
   */
  attempted?: boolean;
  /**
   * Set when it may or may not have been saved: why, to show. Never sent again
   * on its own. The person compares it and calls retryEntry or discardEntry.
   */
  needsCheck?: string;
};

/**
 * The server forgets request ids after 14 days (PROCESSED_MUTATION_DAYS in the
 * backup cron). An entry it may have seen before then can no longer be sent
 * safely: it would be taken for a new one.
 */
const SAFE_TO_RESEND_MS = 13 * 86_400_000;
const TOO_OLD =
  "This was sent long ago and no answer came back, so it may or may not have been saved. " +
  "Check before entering it again.";

/** Fired on window when what needs checking may have changed. */
export const OUTBOX_CHANGED = "gedusuite-outbox-changed";
function announce(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(OUTBOX_CHANGED));
}

/**
 * One id per intended change, minted before the first attempt and reused by
 * every retry of it.
 *
 * This is what makes a replay safe. "The network dropped" and "the write
 * committed but the answer was lost" look identical from here, so the outbox
 * retries both — and without a stable id the second kind was applied twice.
 */
function newRequestId(): string {
  return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
    t.oncomplete = () => db.close();
  });
}

/**
 * Change an entry if it is still there, in one step. Another tab may be working
 * through the same queue, and must not have an entry it finished put back.
 */
async function change(
  id: string,
  edit: (item: QueuedMutation) => QueuedMutation,
): Promise<boolean> {
  const db = await openDb();
  return new Promise<boolean>((resolve, reject) => {
    const t = db.transaction(STORE, "readwrite");
    const store = t.objectStore(STORE);
    const fail = (r: IDBRequest) => () => reject(r.error);
    const get = store.get(id);
    get.onerror = fail(get);
    get.onsuccess = () => {
      const item = get.result as QueuedMutation | undefined;
      if (!item) return resolve(false);
      const next = edit(item);
      const put = store.put(next);
      put.onerror = fail(put);
      put.onsuccess = () => {
        if (next.id === id) return resolve(true);
        const del = store.delete(id);
        del.onerror = fail(del);
        del.onsuccess = () => resolve(true);
      };
    };
    t.oncomplete = () => db.close();
  });
}

/**
 * `id` doubles as the request id sent to the server — the queue row and the
 * change it stands for are the same thing, so giving them separate identities
 * would only create a way for them to disagree.
 */
export async function enqueue(
  actionType: string,
  slug: string,
  payload: Record<string, unknown>,
  id: string = newRequestId(),
  extra: Pick<QueuedMutation, "label" | "attempted" | "needsCheck"> = {},
): Promise<void> {
  const item: QueuedMutation = {
    id, actionType, slug, payload, createdAt: Date.now(), attempted: false, ...extra,
  };
  await tx("readwrite", (s) => s.add(item));
}

export async function listQueue(): Promise<QueuedMutation[]> {
  const all = await tx<QueuedMutation[]>("readonly", (s) => s.getAll());
  return (all ?? []).sort((a, b) => a.createdAt - b.createdAt);
}

/** Entries only the person can settle. */
export async function listNeedsCheck(): Promise<QueuedMutation[]> {
  return (await listQueue()).filter((item) => item.needsCheck);
}

/**
 * "It isn't there, save it." Goes back in the queue as a new change: the server
 * will never run the old id again, which is the point of the old id.
 */
export async function retryEntry(id: string): Promise<void> {
  await change(id, (item) => ({
    ...item, id: newRequestId(), createdAt: Date.now(), attempted: false, needsCheck: undefined,
  }));
  announce();
}

/** "It is there already", or no longer wanted. */
export async function discardEntry(id: string): Promise<void> {
  await removeItem(id);
  announce();
}

async function removeItem(id: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(id));
}

/** `earmark` comes with a question: the figure a yes would be for. */
type Answer = { ok: boolean; error?: string; confirm?: true; earmark?: number };

/**
 * What came back. Only `answer` settles an entry. Everything else, however it
 * is worded, leaves it on the device.
 */
type Reply =
  | { kind: "answer"; body: Answer }
  /** Nothing was saved, and it will be once somebody says yes to what is asked. */
  | { kind: "question"; body: Answer }
  /** It may or may not have been saved, or can't be accepted as it is. */
  | { kind: "check"; message: string }
  /** Not saved, nothing in doubt: a server error, a login page, still busy. */
  | { kind: "later" }
  | { kind: "offline" };

async function dispatch(m: {
  id: string;
  actionType: string;
  slug: string;
  payload: Record<string, unknown>;
}): Promise<Reply> {
  let res: Response;
  try {
    res = await fetch("/api/mutations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actionType: m.actionType,
        slug: m.slug,
        requestId: m.id,
        payload: m.payload,
      }),
    });
  } catch {
    return { kind: "offline" };
  }
  const body = await res.json().catch(() => null);
  if (res.ok) {
    const settled = body?.ok === true || (body?.ok === false && typeof body.error === "string");
    if (!settled) return { kind: "later" };
    return { kind: body.ok === false && body.confirm ? "question" : "answer", body };
  }
  if (res.status === 409 && body?.uncertain) return { kind: "check", message: String(body.message) };
  // Refused as malformed, which sending it again won't change.
  if (res.status === 400 && body) {
    return { kind: "check", message: String(body.error ?? "The server could not accept this entry.") };
  }
  return { kind: "later" };
}

export type SubmitResult = { ok: boolean; queued?: boolean; error?: string };

/**
 * Try the mutation online; if the network is unavailable, queue it and report
 * `queued`. Server-side validation errors are returned as-is (not queued).
 *
 * The id is minted once, up here, and used for both the direct attempt and the
 * queued copy. That is the whole point: when the write reached the server and
 * only the reply was lost, the replay carries the id the server has already
 * seen and gets the original answer back instead of buying the stock again.
 */
export async function submitOrQueue(
  actionType: string,
  slug: string,
  payload: Record<string, unknown>,
  label?: string,
): Promise<SubmitResult> {
  const id = newRequestId();
  let attempted = false;
  if (typeof navigator !== "undefined" && navigator.onLine) {
    attempted = true;
    const reply = await dispatch({ id, actionType, slug, payload });
    // A question goes back to the form, which asks it and submits again.
    if (reply.kind === "answer" || reply.kind === "question") return reply.body;
    if (reply.kind === "check") {
      await enqueue(actionType, slug, payload, id, { label, attempted, needsCheck: reply.message });
      announce();
      return { ok: false, error: reply.message };
    }
    // No answer — fall through to queue, under the same id.
  }
  await enqueue(actionType, slug, payload, id, { label, attempted });
  return { ok: true, queued: true };
}

/** A queued write the server refused — kept so somebody can be told. */
export type RejectedMutation = { actionType: string; error: string };

/** One the server would do, but only after somebody has said yes to what it asks. */
export type AskingMutation = { item: QueuedMutation; question: string; earmark?: number };

const asks = (item: QueuedMutation, r: Answer): AskingMutation => ({
  item, question: r.error ?? "", earmark: r.earmark,
});

export type FlushResult = {
  flushed: number;
  /** Still in the queue, untouched, until answered. */
  asking: AskingMutation[];
  /**
   * Rejections are dropped from the queue (retrying won't change the answer)
   * but they are NOT dropped from the story. A purchase entered offline that
   * the server later refuses used to vanish without a word — the person who
   * typed it saw "queued", and then nothing, ever.
   */
  rejected: RejectedMutation[];
  /** Put aside just now for the person to look at. See `needsCheck`. */
  needsCheck: number;
  /** The server was reached but gave no answer yet, so worth sending again soon. */
  later: number;
};

/** Keep it for the person to look at. False when another tab finished it meanwhile. */
const putAside = (id: string, message: string) =>
  change(id, (item) => ({ ...item, needsCheck: message }));

/**
 * Replay queued mutations. Stops when the network is gone. Anything else wrong
 * with one entry leaves that one where it is and goes on to the next.
 */
export async function flushQueue(): Promise<FlushResult> {
  const result: FlushResult = { flushed: 0, asking: [], rejected: [], needsCheck: 0, later: 0 };
  for (const item of await listQueue()) {
    if (item.needsCheck) continue;
    if (item.attempted !== false && Date.now() - item.createdAt > SAFE_TO_RESEND_MS) {
      if (await putAside(item.id, TOO_OLD)) result.needsCheck += 1;
      continue;
    }
    // Noted before it is sent: the page can be closed before the reply.
    if (!(await change(item.id, (i) => ({ ...i, attempted: true })))) continue;
    const reply = await dispatch(item);
    if (reply.kind === "offline") break; // offline again — leave the rest queued
    if (reply.kind === "check" && (await putAside(item.id, reply.message))) result.needsCheck += 1;
    if (reply.kind === "later") result.later += 1;
    if (reply.kind === "question") result.asking.push(asks(item, reply.body));
    if (reply.kind !== "answer") continue;
    // Saved, or definitively refused (it won't succeed on retry).
    await removeItem(item.id);
    if (reply.body.ok) result.flushed += 1;
    else result.rejected.push({ actionType: item.actionType, error: reply.body.error! });
  }
  if (result.needsCheck > 0) announce();
  return result;
}

/** What became of an entry sent with a yes. */
export type ConfirmResult =
  | { kind: "saved" }
  | { kind: "refused"; error: string }
  /** More has come to be owed since, so there is a new figure to say yes to. */
  | { kind: "asking"; asking: AskingMutation }
  /** It may or may not have been saved. Put aside to be looked at. */
  | { kind: "check" }
  /** No answer. Still in the queue, and the question is asked again next time. */
  | { kind: "waiting" };

/**
 * Send one again with the yes it was waiting for, under the same id. Only an
 * answer takes it out of the queue.
 */
export async function confirmQueued({ item, earmark }: AskingMutation): Promise<ConfirmResult> {
  // Another tab may have finished it, or put it aside, while the question was up.
  const current = (await listQueue()).find((i) => i.id === item.id);
  if (!current || current.needsCheck) return { kind: "waiting" };
  const reply = await dispatch({ ...item, payload: { ...item.payload, confirmEarmark: String(earmark) } });
  switch (reply.kind) {
    case "question":
      return { kind: "asking", asking: asks(item, reply.body) };
    case "check":
      await putAside(item.id, reply.message);
      announce();
      return { kind: "check" };
    case "answer":
      await removeItem(item.id);
      return reply.body.ok ? { kind: "saved" } : { kind: "refused", error: reply.body.error! };
    default:
      return { kind: "waiting" };
  }
}
