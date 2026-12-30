"use client";

import { useEffect } from "react";
import { useRouter } from "@/lib/live-router";
import { toast } from "sonner";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { confirmQueued, dropQueued, flushQueue, type AskingMutation } from "@/lib/offline-queue";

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
    if (r.asking) return answer(r.asking);
    if (!r.ok) toast.error(`${what} was not saved: ${r.error}`, { duration: 15000 });
    return r.ok;
  }
  if (await confirmDialog({ title: "এই এন্ট্রিটা বাদ দেবেন?", description: "বাদ দিলে আর ফেরত আসবে না। না দিলে জমা থাকবে, পরে আবার জিজ্ঞেস করা হবে।", confirmText: "বাদ দিন", cancelText: "জমা থাক", destructive: true })) {
    await dropQueued(item);
  }
  return false;
}

let busy = false;

// Replays any queued offline mutations on load and whenever connectivity returns.
export function OutboxSync() {
  const router = useRouter();

  useEffect(() => {
    let cancelled = false;
    async function flush() {
      // One at a time, or the same question is asked twice.
      if (busy) return;
      busy = true;
      try {
        const { flushed, rejected, asking } = await flushQueue();
        if (cancelled) return;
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
        let answered = 0;
        for (const a of asking) if (!cancelled && (await answer(a))) answered += 1;
        if (flushed + answered > 0) router.refresh();
      } catch {
        // ignore — will retry on next online event
      } finally {
        busy = false;
      }
    }
    flush();
    window.addEventListener("online", flush);
    return () => {
      cancelled = true;
      window.removeEventListener("online", flush);
    };
  }, [router]);

  return null;
}
