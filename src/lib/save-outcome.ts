import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Did the write happen? For a caller that has to know when an action throws.
 *
 * An exception on its own doesn't say. An action can save and then fail on the
 * work after it (stock alerts), and a commit can go through with its reply lost.
 * So the place that does the write notes how far it got:
 *
 *   "nothing"  no commit was attempted, or it was certainly rolled back
 *   "unknown"  a commit was sent and no answer came back
 *   "saved"    the database confirmed it
 *
 * Only true of actions that make ONE write, by runSerializable or singleWrite.
 */
export type SaveOutcome = "nothing" | "unknown" | "saved";

const store = new AsyncLocalStorage<{ outcome: SaveOutcome }>();

/** Run `fn`, reporting how far its write got alongside its result or error. */
export async function trackSave<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; outcome: SaveOutcome } | { thrown: unknown; outcome: SaveOutcome }> {
  const note = { outcome: "nothing" as SaveOutcome };
  try {
    return { result: await store.run(note, fn), outcome: note.outcome };
  } catch (thrown) {
    return { thrown, outcome: note.outcome };
  }
}

/** For the code that writes. Does nothing when nobody is tracking. */
export function noteSave(): (outcome: SaveOutcome) => void {
  const note = store.getStore();
  return (outcome) => {
    if (note) note.outcome = outcome;
  };
}

/** A write outside a transaction: one statement, so sent and committed at once. */
export async function singleWrite<T>(write: () => Promise<T>): Promise<T> {
  const note = noteSave();
  note("unknown");
  const result = await write();
  note("saved");
  return result;
}
