"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { dhakaStampLine } from "@/lib/dhaka-time";
import {
  discardEntry,
  listNeedsCheck,
  OUTBOX_CHANGED,
  retryEntry,
  type QueuedMutation,
} from "@/lib/offline-queue";

/** "unitCost" → "unit cost". Ids are left out: they mean nothing to a reader. */
function details(payload: Record<string, unknown>): [string, string][] {
  return Object.entries(payload)
    .filter(([k, v]) => !/ids?$/i.test(k) && v !== "" && v != null && typeof v !== "object")
    .map(([k, v]) => [k.replace(/([A-Z])/g, " $1").toLowerCase(), String(v)]);
}

/**
 * Entries that may or may not have been saved. They wait here until somebody
 * has looked: saving again could double them, dropping them could lose them.
 */
export function OutboxNeedsCheck({
  labels,
  onRetry,
}: {
  labels: Record<string, string>;
  onRetry: () => void;
}) {
  // Only inside the workspace they were entered in, so not on a shared
  // computer's sign-in page or in somebody else's workspace.
  const slug = usePathname()?.split("/")[1] ?? "";
  const [items, setItems] = useState<QueuedMutation[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    listNeedsCheck().then(setItems, () => {});
  }, []);
  useEffect(() => {
    load();
    window.addEventListener(OUTBOX_CHANGED, load);
    return () => window.removeEventListener(OUTBOX_CHANGED, load);
  }, [load]);

  const mine = items.filter((i) => i.slug === slug);
  if (mine.length === 0) return null;

  async function act(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  }
  async function discard(item: QueuedMutation) {
    const sure = await confirmDialog({
      title: "Discard this entry?",
      description: "It will be removed from this device. Only do this if it is already saved, or not needed.",
      confirmText: "Discard",
      destructive: true,
    });
    if (sure) await discardEntry(item.id);
  }
  async function retry(item: QueuedMutation) {
    const sure = await confirmDialog({
      title: "Save it again?",
      description: "Only do this if you looked and it is not there. If it is, it will be saved twice.",
      confirmText: "Save again",
    });
    if (!sure) return;
    await retryEntry(item.id);
    onRetry();
  }

  return (
    <>
      <div className="fixed bottom-20 left-4 z-40 md:left-68 print:hidden">
        <Button
          type="button"
          onClick={() => setOpen(true)}
          className="bg-amber-500 bg-none text-amber-950 shadow-lg hover:bg-amber-400"
        >
          <TriangleAlert className="size-4" />
          {mine.length} {mine.length === 1 ? "entry needs" : "entries need"} checking
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Needs checking</DialogTitle>
            <DialogDescription>
              These may or may not have been saved. Look for each one first, then save it again or
              discard it.
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-3">
            {mine.map((item) => (
              <li key={item.id} className="space-y-2 rounded-lg border p-3 text-sm">
                <div className="font-medium">
                  <span className="capitalize">{labels[item.actionType] ?? item.actionType}</span>
                  {item.label ? ` — ${item.label}` : ""}
                </div>
                <div className="text-xs text-muted-foreground">
                  Entered {dhakaStampLine(new Date(item.createdAt))}
                </div>
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                  {details(item.payload).map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="text-muted-foreground">{k}</dt>
                      <dd className="break-words">{v}</dd>
                    </div>
                  ))}
                </dl>
                <p className="text-xs text-muted-foreground">{item.needsCheck}</p>
                <div className="flex justify-end gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => act(() => discard(item))}>
                    Discard
                  </Button>
                  <Button type="button" size="sm" disabled={busy} onClick={() => act(() => retry(item))}>
                    Save again
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
    </>
  );
}
