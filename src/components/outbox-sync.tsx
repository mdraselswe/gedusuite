"use client";

import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "@/lib/live-router";
import { toast } from "sonner";
import { OutboxNeedsCheck } from "@/components/outbox-needs-check";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { confirmQueued, discardEntry, flushQueue, type AskingMutation } from "@/lib/offline-queue";

/** Plain names for the queue's action types — "purchase.create" helps nobody. */
const LABELS: Record<string, string> = {
  "purchase.create": "purchase",
  "customer.create": "customer",
  "order.create": "order",
  "internalPurchase.create": "internal purchase",
  "partnerTxn.create": "partner transaction",
  "treasury.create": "treasury entry",
  "stockAdjustment.create": "stock adjustment",
  "boostSpend.create": "boost spend",
};

const CHECK_THEM = "Some offline changes may or may not have been saved. Please check them.";

/**
 * A question is no refusal: the write stays in the queue until somebody
 * answers. Closing the question loses nothing, it is asked again next time.
 */
async function answer(asked: AskingMutation): Promise<boolean> {
  const { item, question } = asked;
  const what = `Offline ${LABELS[item.actionType] ?? item.actionType}`;
  if (await confirmDialog({ title: `${what}: investor-দের টাকায় হাত পড়বে`, description: question, confirmText: "তবুও করুন", cancelText: "এখন না", destructive: true })) {
    const r = await confirmQueued(asked);
    // More has come to be owed since the question was put.
    if (r.kind === "asking") return answer(r.asking);
    if (r.kind === "refused") toast.error(`${what} was not saved: ${r.error}`, { duration: 15000 });
    if (r.kind === "check") toast.warning(CHECK_THEM, { duration: 15000 });
    return r.kind === "saved";
  }
  if (await confirmDialog({ title: "এই এন্ট্রিটা বাদ দেবেন?", description: "বাদ দিলে আর ফেরত আসবে না। না দিলে জমা থাকবে, পরে আবার জিজ্ঞেস করা হবে।", confirmText: "বাদ দিন", cancelText: "জমা থাক", destructive: true })) {
    await discardEntry(item.id);
  }
  return false;
}

// One pass at a time, or the same question is asked twice. A pass asked for
// meanwhile runs after it.
let busy = false;
let again = false;

/**
 * When to send again what the server had no answer to yet. The page reloads
 * itself when the connection comes back, so the first try is often cut off and
 * the next one is told the entry is still being worked on. Then it waits for
 * the next time a page is opened.
 */
const RETRY_AFTER_MS = [3_000, 10_000, 30_000];

// Replays any queued offline mutations on load and whenever connectivity returns.
export function OutboxSync() {
  const router = useRouter();

  const mounted = useRef(true);
  const flushRef = useRef<() => Promise<void>>(undefined);
  const retry = useRef({ tries: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined });

  const flush = useCallback(async () => {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      const { flushed, rejected, needsCheck, asking, later } = await flushQueue();
      if (!mounted.current) return;
      clearTimeout(retry.current.timer);
      if (later === 0) retry.current.tries = 0;
      else if (retry.current.tries < RETRY_AFTER_MS.length) {
        const wait = RETRY_AFTER_MS[retry.current.tries++];
        retry.current.timer = setTimeout(() => void flushRef.current?.(), wait);
      }
      if (flushed > 0) {
        toast.success(`${flushed} offline change${flushed > 1 ? "s" : ""} synced`);
      }
      // A refused write is dropped from the queue because retrying it can't
      // help — but it used to be dropped silently too, so a purchase typed
      // offline could simply cease to exist between "queued" and never being
      // mentioned again. Each one gets said out loud, and stays on screen
      // long enough to be read and acted on.
      for (const r of rejected) {
        toast.error(`Offline ${LABELS[r.actionType] ?? r.actionType} was not saved: ${r.error}`, {
          duration: 15000,
        });
      }
      if (needsCheck > 0) {
        toast.warning(CHECK_THEM, { duration: 15000 });
      }
      let answered = 0;
      for (const a of asking) if (mounted.current && (await answer(a))) answered += 1;
      if (flushed + answered > 0) router.refresh();
    } catch {
      // ignore — will retry on next online event
    } finally {
      busy = false;
      if (again) {
        again = false;
        void flushRef.current?.();
      }
    }
  }, [router]);

  useEffect(() => {
    mounted.current = true;
    flushRef.current = flush;
    flush();
    window.addEventListener("online", flush);
    const pending = retry.current;
    return () => {
      mounted.current = false;
      clearTimeout(pending.timer);
      window.removeEventListener("online", flush);
    };
  }, [flush]);

  return <OutboxNeedsCheck labels={LABELS} onRetry={flush} />;
}
