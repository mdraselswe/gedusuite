"use client";

import { useState } from "react";
import { toast } from "sonner";
import { useRouter } from "@/lib/live-router";
import { markPersonalParcel, unmarkPersonalParcel } from "@/server/actions/outside-parcels";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatMoney as money } from "@/lib/money";

export type OutsideParcelRow = {
  id: string;
  consignmentId: string;
  personal: boolean;
  recipientName: string | null;
  note: string | null;
  cod: number | null;
  charge: number | null;
  /** The charge was worked out from the payout, not read off the courier's app. */
  chargeGuessed: boolean;
  /** What its owner gets, after delivery and the courier's percentage. */
  ownerDue: number | null;
  /** The payout that settled it, or null while the courier still has it. */
  payout: string | null;
  /** Its money is still inside an old payout's treasury entry. */
  inTreasury: boolean;
};

/**
 * Parcels sent on the shop's courier account that are not the shop's.
 *
 * Two lists in one box because they are one question asked twice: this is
 * what we know is personal, and this is what nobody has explained.
 */
export function PersonalParcels({
  slug,
  courierId,
  courierName,
  rows,
}: {
  slug: string;
  courierId: string;
  courierName: string;
  rows: OutsideParcelRow[];
}) {
  const router = useRouter();
  /** The row being marked or corrected; "new" for one typed in by its ID. */
  const [open, setOpen] = useState<OutsideParcelRow | "new" | null>(null);
  const [form, setForm] = useState({ id: "", cod: "", charge: "", note: "" });
  const [saving, setSaving] = useState(false);
  const row = open === "new" ? null : open;
  const unexplained = rows.filter((r) => !r.personal);
  const personal = rows.filter((r) => r.personal);

  function show(r: OutsideParcelRow | "new") {
    setForm(
      r === "new"
        ? { id: "", cod: "", charge: "", note: "" }
        : {
            id: r.consignmentId,
            cod: r.cod === null ? "" : String(r.cod),
            charge: r.charge === null ? "" : String(r.charge),
            note: r.note ?? "",
          },
    );
    setOpen(r);
  }

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaving(true);
    const res = await markPersonalParcel(slug, courierId, {
      consignmentId: form.id,
      codAmount: form.cod,
      deliveryCharge: form.charge,
      note: form.note,
    });
    setSaving(false);
    if (!res.ok) return toast.error(res.error);
    toast.success(
      res.treasuryChange === 0
        ? "Saved — this parcel is kept out of the shop's money"
        : `Saved — treasury ${res.treasuryChange < 0 ? "down" : "up"} ${money(Math.abs(res.treasuryChange))}`,
    );
    setOpen(null);
    router.refresh();
  }

  async function unmark(r: OutsideParcelRow) {
    setSaving(true);
    const res = await unmarkPersonalParcel(slug, r.id);
    setSaving(false);
    if (!res.ok) return toast.error(res.error);
    toast.success(
      r.payout
        ? "No longer personal. If it is the shop's, add its order with this tracking ID, then press Get what they paid."
        : "Removed",
    );
    setOpen(null);
    router.refresh();
  }

  const line = (r: OutsideParcelRow) => (
    <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-sm">
      <div className="min-w-0">
        <span className="font-medium tabular-nums">{r.consignmentId}</span>
        {(r.note || r.recipientName) && (
          <span className="text-muted-foreground"> · {r.note || r.recipientName}</span>
        )}
        <div className="text-xs text-muted-foreground">
          {r.payout ? `Paid in ${r.payout}` : "Not paid out yet"}
          {r.cod !== null && ` · COD ${money(r.cod)}`}
          {r.charge !== null && ` · delivery ${money(r.charge)}${r.chargeGuessed ? " (estimated)" : ""}`}
        </div>
      </div>
      <div className="flex items-center gap-2">
        {r.personal && r.ownerDue !== null && (
          <span className="text-xs text-muted-foreground">
            {r.ownerDue < 0 ? "owner owes the shop " : "owner gets "}
            <span className="font-medium tabular-nums text-foreground">{money(Math.abs(r.ownerDue))}</span>
          </span>
        )}
        {!r.personal && (
          <Badge variant="outline">{r.inTreasury ? "counted in treasury" : "left out of treasury"}</Badge>
        )}
        <Button size="sm" variant={r.personal ? "ghost" : "outline"} onClick={() => show(r)}>
          {r.personal ? "Edit" : "It's personal"}
        </Button>
      </div>
    </li>
  );

  return (
    <section className="rounded-lg border p-3" aria-label="Personal parcels">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Personal parcels</h3>
        <Button size="sm" variant="outline" onClick={() => show("new")}>
          Add personal parcel
        </Button>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Sent on this {courierName}{" "}
        account but not the shop&apos;s. Their money never counts as
        the shop&apos;s. Write PERSONAL as the invoice when booking and it is recognised by itself.
      </p>
      {unexplained.length > 0 && (
        <div className="mt-3">
          <div className="text-xs font-medium text-amber-700 dark:text-amber-300">
            Whose are these? {courierName} paid for them, but no order here has their tracking ID.
          </div>
          <ul className="divide-y">{unexplained.map(line)}</ul>
          <p className="text-xs text-muted-foreground">
            If one is the shop&apos;s, put its tracking ID on the order and press Get what they paid.
          </p>
        </div>
      )}
      {personal.length > 0 && <ul className="mt-2 divide-y">{personal.map(line)}</ul>}

      <Dialog open={open !== null} onOpenChange={(o) => !o && setOpen(null)}>
        <DialogContent>
          <form onSubmit={save}>
            <DialogHeader>
              <DialogTitle>{row ? `Parcel ${row.consignmentId}` : "Add personal parcel"}</DialogTitle>
            </DialogHeader>
            <div className="grid gap-3 py-4">
              {row?.inTreasury && (
                <p className="text-sm text-amber-700 dark:text-amber-300">
                  Its money is in the treasury now. Saving takes{" "}
                  {money((row.cod ?? 0) - Number(form.charge || row.charge || 0))} back out.
                </p>
              )}
              {!row && (
                <div className="grid gap-1.5">
                  <Label htmlFor="personalId">Consignment ID</Label>
                  <Input
                    id="personalId"
                    required
                    autoFocus
                    inputMode="numeric"
                    value={form.id}
                    onChange={(e) => setForm({ ...form, id: e.target.value })}
                  />
                </div>
              )}
              <div className="grid gap-1.5">
                <Label htmlFor="personalCod">COD</Label>
                <Input
                  id="personalCod"
                  type="number"
                  step="0.01"
                  min="0"
                  inputMode="decimal"
                  disabled={!!row?.payout}
                  value={form.cod}
                  onChange={(e) => setForm({ ...form, cod: e.target.value })}
                />
                {!row?.payout && (
                  <p className="text-xs text-muted-foreground">
                    Optional. Lets the balance match before the payout; the payout fills in the real figure.
                  </p>
                )}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="personalCharge">Delivery charge, as their app shows it</Label>
                <Input
                  id="personalCharge"
                  type="number"
                  step="0.01"
                  min="0"
                  inputMode="decimal"
                  value={form.charge}
                  onChange={(e) => setForm({ ...form, charge: e.target.value })}
                />
                <p className="text-xs text-muted-foreground">
                  {row?.chargeGuessed
                    ? "Estimated from what the payout's delivery bill left over. Check it in their app."
                    : "Leave empty and it is estimated when the payout arrives."}
                </p>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="personalNote">Note</Label>
                <Input
                  id="personalNote"
                  maxLength={200}
                  value={form.note}
                  placeholder="e.g. owner's phone"
                  onChange={(e) => setForm({ ...form, note: e.target.value })}
                />
              </div>
            </div>
            <DialogFooter>
              {row?.personal && (
                <Button type="button" variant="ghost" disabled={saving} onClick={() => unmark(row)}>
                  Not personal
                </Button>
              )}
              <Button type="submit" disabled={saving}>
                {saving ? "Saving…" : "Save as personal"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
