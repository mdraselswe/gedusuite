"use client";

import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "@/lib/live-router";
import { toast } from "sonner";
import { OutboxNeedsCheck } from "@/components/outbox-needs-check";
import { flushQueue } from "@/lib/offline-queue";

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

// Replays any queued offline mutations on load and whenever connectivity returns.
export function OutboxSync() {
  const router = useRouter();

  const mounted = useRef(true);

  const flush = useCallback(async () => {
    try {
      const { flushed, rejected, needsCheck } = await flushQueue();
      if (!mounted.current) return;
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
        toast.warning("Some offline changes may or may not have been saved. Please check them.", {
          duration: 15000,
        });
      }
      if (flushed > 0) router.refresh();
    } catch {
      // ignore — will retry on next online event
    }
  }, [router]);

  useEffect(() => {
    mounted.current = true;
    flush();
    window.addEventListener("online", flush);
    return () => {
      mounted.current = false;
      window.removeEventListener("online", flush);
    };
  }, [flush]);

  return <OutboxNeedsCheck labels={LABELS} onRetry={flush} />;
}
