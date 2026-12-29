"use client";

import { confirmDialog } from "@/components/ui/confirm-dialog";

/**
 * Send a form that spends from the till, and if that would reach into what is
 * the investors', ask before sending it again. Null when the answer was no.
 */
export async function askEarmark<R extends { ok: boolean; error?: string }>(fd: FormData, send: (fd: FormData) => Promise<R>): Promise<R | null> {
  const res = await send(fd);
  if (res.ok || !("confirm" in res)) return res;
  const yes = await confirmDialog({ title: "investor-দের টাকায় হাত পড়বে", description: res.error, confirmText: "তবুও করুন", destructive: true });
  if (!yes) return null;
  fd.set("confirmEarmark", "true");
  return send(fd);
}
