"use client";

import { confirmDialog } from "@/components/ui/confirm-dialog";

/**
 * Send a form that spends from the till, and if that would reach into what is
 * the investors', ask before sending it again. A yes is for the figure shown,
 * so if more has come to be owed since, it is asked again. Null when the answer was no.
 */
export async function askEarmark<R extends { ok: boolean; error?: string }>(fd: FormData, send: (fd: FormData) => Promise<R>): Promise<R | null> {
  let res = await send(fd);
  while (!res.ok && "confirm" in res) {
    const yes = await confirmDialog({ title: "investor-দের টাকায় হাত পড়বে", description: res.error, confirmText: "তবুও করুন", destructive: true });
    if (!yes) return null;
    fd.set("confirmEarmark", String((res as { earmark?: number }).earmark));
    res = await send(fd);
  }
  return res;
}
