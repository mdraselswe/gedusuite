"use client";

import { useState } from "react";
import { useRouter } from "@/lib/live-router";
import { toast } from "sonner";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { askEarmark } from "@/components/investors/ask-earmark";
import {
  createInternalPurchase,
  updateInternalPurchase,
  deleteInternalPurchase,
} from "@/server/actions/internal-purchases";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type ComboOption } from "@/components/ui/async-combobox";
import { SupplierPicker } from "@/components/products/supplier-picker";
import { DataTable, type Column } from "@/components/ui/data-table";
import { useFilterBar, type FilterDef } from "@/components/ui/filter-bar";
import { readLastFundingSource, writeLastFundingSource } from "@/lib/last-funding-source";
import { fundingSourceOf, type FundingSource } from "@/lib/funding";
import {
  FundingPicker,
  NO_PARTNER,
  fundingLabel,
  fundingPartnerField,
} from "@/components/shared/funding-picker";
import { Receipt } from "lucide-react";
import { Money } from "@/components/ui/money";
import { formatMoney as money } from "@/lib/money";
import { Field, FormError, type FieldError } from "@/components/ui/field";
import { Stamp } from "@/components/ui/stamp";
import { toDhakaInputValue, type DhakaStamp } from "@/lib/dhaka-time";

type Item = DhakaStamp & {
  id: string;
  itemName: string;
  description: string | null;
  supplierId: string | null;
  supplierName: string | null;
  paidBy: string | null;
  paidByPartnerId: string | null;
  paidFromTreasury: boolean;
  /** Bought on account and still owed for. */
  onCredit: boolean;
  cost: number;
  quantity: number;
  /** Months the cost covers, or null when it's charged in full on its date. */
  spreadMonths: number | null;
  category: string;
};
type Perms = { canAdd: boolean; canEdit: boolean };

// Grouped rather than alphabetised — office/equipment, bills, tech
// subscriptions, marketing, premises/transport, food, people, finance, then
// the catch-all last — so the dropdown reads as categories of categories
// instead of a wall of unrelated words in Z order.
const CATEGORIES = [
  "OFFICE_SUPPLIES",
  "PACKAGING_MATERIAL",
  "EQUIPMENT",
  "REPAIR_MAINTENANCE",
  "UTILITIES",
  "INTERNET_BILL",
  "MOBILE_BILL",
  "WEBSITE_HOSTING",
  "AI_SUBSCRIPTION",
  "SOFTWARE_SUBSCRIPTION",
  "FACEBOOK_ADS",
  "ONLINE_ADVERTISING",
  "RENT",
  "VEHICLE_RENT",
  "FUEL",
  "FOOD_REFRESHMENT",
  "SALARY_WAGES",
  "BANK_PAYMENT_FEES",
  "PROFESSIONAL_FEES",
  "OTHER",
];
const LABEL: Record<string, string> = {
  OFFICE_SUPPLIES: "Office supplies",
  PACKAGING_MATERIAL: "Packaging material",
  EQUIPMENT: "Equipment",
  REPAIR_MAINTENANCE: "Repair & maintenance",
  UTILITIES: "Utilities",
  INTERNET_BILL: "Internet bill",
  MOBILE_BILL: "Mobile bill",
  WEBSITE_HOSTING: "Website & hosting",
  AI_SUBSCRIPTION: "AI tools",
  SOFTWARE_SUBSCRIPTION: "Software & subscriptions",
  FACEBOOK_ADS: "Facebook / Meta ads",
  ONLINE_ADVERTISING: "Other online advertising",
  RENT: "Office / warehouse rent",
  VEHICLE_RENT: "Vehicle rent",
  FUEL: "Fuel",
  FOOD_REFRESHMENT: "Food & refreshments",
  SALARY_WAGES: "Salary & wages",
  BANK_PAYMENT_FEES: "Bank & payment gateway fees",
  PROFESSIONAL_FEES: "Professional & legal fees",
  OTHER: "Other",
};

export function InternalPurchaseManager({
  slug,
  items,
  partnerOptions,
  treasuryBalance,
  equipment,
  perms,
}: {
  slug: string;
  items: Item[];
  partnerOptions: { id: string; label: string }[];
  treasuryBalance: number;
  /** The investor pool's rule for big equipment. Null while no pool runs. */
  equipment?: { min: number; months: number } | null;
  perms: Perms;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Item | null>(null);
  // Now, in Dhaka — the form records a moment, not just a day. Controlled so the
  // value can move with the clock without a defaultValue changing under an
  // uncontrolled input, and so a form.reset() doesn't put back a stale time.
  const [dateInput, setDateInput] = useState(() => toDhakaInputValue(new Date()));
  const [category, setCategory] = useState("OTHER");
  const [supplier, setSupplier] = useState<ComboOption | null>(null);
  // Seeded from the last choice on this device — see last-funding-source.
  const [fundingSource, setFundingSource] = useState<FundingSource>(() =>
    readLastFundingSource(slug, "internal-purchase"),
  );
  const [paidByPartnerId, setPaidByPartnerId] = useState(NO_PARTNER);
  const [loading, setLoading] = useState(false);
  // The last refusal, kept so the Field it names can show it. A toast alone
  // left the message hovering over a form with no sign of which box it meant.
  const [formError, setFormError] = useState<FieldError>(null);
  // Cost, quantity and spread are controlled so the per-month preview below
  // can react as they're typed. The rest of the form stays uncontrolled.
  const [costInput, setCostInput] = useState("");
  const [qtyInput, setQtyInput] = useState("1");
  const [spread, setSpread] = useState("");

  // Fills in the usual number of months once a piece of equipment is big enough
  // to need one. Never over a number somebody has typed.
  function spreadEquipment(cat: string, cost: string, qty: string) {
    if (!equipment || cat !== "EQUIPMENT" || spread) return;
    if ((parseFloat(cost) || 0) * (parseInt(qty, 10) || 1) >= equipment.min) setSpread(String(equipment.months));
  }

  // What the entered figures mean per month, said back to them. "12" is
  // abstract; "405.08 a month for 12 months" is the decision being made.
  const spreadPreview = (() => {
    const months = parseInt(spread, 10);
    if (!Number.isFinite(months) || months < 1) return null;
    const total = (parseFloat(costInput) || 0) * (parseInt(qtyInput, 10) || 1);
    if (total <= 0) return `Charged evenly across ${months} month(s).`;
    return `${money(total / months)} a month for ${months} month(s), from the date above.`;
  })();
  const filters: FilterDef<Item>[] = [
    {
      key: "category",
      label: "All categories",
      kind: "select",
      primary: true,
      options: CATEGORIES.map((c) => ({ value: c, label: LABEL[c] })),
      match: (i, v) => i.category === v,
    },
    {
      key: "funding",
      label: "Paid with",
      kind: "select",
      options: [
        { value: "PARTNER", label: "A partner's money" },
        { value: "TREASURY", label: "Treasury" },
        { value: "REIMBURSED", label: "Treasury (a partner fronted it)" },
        { value: "CREDIT", label: "On credit (unpaid)" },
        { value: "NONE", label: "Not recorded" },
      ],
      match: (i, v) => fundingSourceOf(i) === v,
    },
    {
      key: "partner",
      label: "Which partner",
      kind: "select",
      options: partnerOptions.map((p) => ({ value: p.id, label: p.label })),
      match: (i, v) => i.paidByPartnerId === v,
    },
    {
      key: "supplier",
      label: "Supplier",
      kind: "select",
      options: [...new Map(
        items.filter((i) => i.supplierId && i.supplierName).map((i) => [i.supplierId!, i.supplierName!]),
      )].map(([value, label]) => ({ value, label })),
      match: (i, v) => i.supplierId === v,
    },
    { key: "date", label: "Date range", kind: "dateRange", value: (i) => i.date },
    {
      key: "total",
      label: "Total spent",
      kind: "numberRange",
      value: (i) => i.cost * i.quantity,
    },
  ];

  const { rows: filtered, bar, active } = useFilterBar(items, filters, {
    summary: (shown) => (
      <span className="text-muted-foreground">
        Spent{" "}
        <span className="font-semibold text-foreground tabular-nums">
          <Money value={shown.reduce((s, i) => s + i.cost * i.quantity, 0)} />
        </span>
      </span>
    ),
  });

  function openNew() {
    setEditing(null);
    setCostInput("");
    setQtyInput("1");
    setSpread("");
    setCategory("OTHER");
    setSupplier(null);
    setFundingSource(readLastFundingSource(slug, "internal-purchase"));
    setPaidByPartnerId(NO_PARTNER);
    setDateInput(toDhakaInputValue(new Date()));
    setOpen(true);
  }
  function openEdit(i: Item) {
    setEditing(i);
    setDateInput(i.dateInput);
    setCostInput(String(i.cost));
    setQtyInput(String(i.quantity));
    setSpread(i.spreadMonths != null ? String(i.spreadMonths) : "");
    setCategory(i.category);
    setSupplier(i.supplierId && i.supplierName ? { value: i.supplierId, label: i.supplierName } : null);
    setFundingSource(fundingSourceOf(i));
    setPaidByPartnerId(i.paidByPartnerId ?? NO_PARTNER);
    setOpen(true);
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLoading(true);
    const fd = new FormData(e.currentTarget);
    fd.set("category", category);
    fd.set("supplierId", supplier?.value ?? "");
    fd.set("fundingSource", fundingSource);
    fd.set("paidByPartnerId", fundingPartnerField(fundingSource, paidByPartnerId));
    const res = await askEarmark(fd, (f) =>
      editing ? updateInternalPurchase(slug, editing.id, f) : createInternalPurchase(slug, f),
    );
    setLoading(false);
    if (!res) return;
    if (!res.ok) {
      setFormError(res);
      if (!res.field) toast.error(res.error);
      return;
    }
    setFormError(null);
    // Only a fresh entry says anything about how this shop funds things now;
    // correcting an old row shouldn't change what the next new one defaults to.
    if (!editing) writeLastFundingSource(slug, "internal-purchase", fundingSource);
    toast.success(editing ? "Updated" : "Added");
    setOpen(false);
    router.refresh();
  }

  async function onDelete(i: Item) {
    const ok = await confirmDialog({
      title: "Delete entry?",
      description: `"${i.itemName}" will be deleted; a linked treasury deduction (if any) is reversed.`,
      confirmText: "Delete",
      destructive: true,
    });
    if (!ok) return;
    const res = await deleteInternalPurchase(slug, i.id);
    if (!res.ok) {
      setFormError(res);
      if (!res.field) toast.error(res.error);
      return;
    }
    setFormError(null);
    toast.success("Deleted");
    router.refresh();
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">{bar}</div>
        {perms.canAdd && (
          <Button size="sm" onClick={openNew}>
            + Add entry
          </Button>
        )}
      </div>

      <DataTable
        rows={filtered}
        rowKey={(i) => i.id}
        colorGroupBy={(i) => i.date}
        colorToggleLabel="Color by date"
        searchText={(i) => `${i.itemName} ${i.description ?? ""} ${i.supplierName ?? ""} ${i.category}`}
        searchPlaceholder="Search item, supplier…"
        empty={{
          icon: Receipt,
          title: active > 0 ? "No entries match these filters" : "No entries",
        }}
        columns={
          [
            {
              key: "date",
              header: "Date",
              cell: (i) => <Stamp date={i.date} time={i.time} entered={i.entered} />,
              sortValue: (i) => i.date,
            },
            {
              key: "item",
              header: "Item",
              cardTitle: true,
              wrap: true,
              sortValue: (i) => i.itemName.toLowerCase(),
              cell: (i) => (
                <span>
                  {i.itemName}
                  {i.description && (
                    <span className="block text-xs font-normal text-muted-foreground">
                      {i.description}
                    </span>
                  )}
                </span>
              ),
            },
            {
              key: "category",
              header: "Category",
              hideable: true,
              cell: (i) => <Badge variant="secondary">{LABEL[i.category] ?? i.category}</Badge>,
            },
            { key: "supplier", header: "Supplier", hideable: true, wrap: true, cell: (i) => i.supplierName ?? "—" },
            {
              key: "funding",
              header: "Funding",
              hideable: true,
              cell: (i) => fundingLabel(i),
            },
            { key: "cost", header: "Cost", align: "right", hideable: true, sortValue: (i) => i.cost, cell: (i) => <Money value={i.cost} /> },
            {
              key: "spread",
              header: "Spread",
              align: "right",
              hideable: true,
              sortValue: (i) => i.spreadMonths ?? 0,
              cell: (i) =>
                i.spreadMonths ? (
                  <span className="text-muted-foreground">{i.spreadMonths} mo</span>
                ) : (
                  "—"
                ),
            },
            { key: "qty", header: "Qty", align: "right", sortValue: (i) => i.quantity, cell: (i) => i.quantity },
            {
              key: "total",
              header: "Total",
              align: "right",
              sortValue: (i) => i.cost * i.quantity,
              cell: (i) => <Money value={i.cost * i.quantity} />,
            },
            ...(perms.canEdit
              ? [
                  {
                    key: "actions",
                    header: "",
                    cardFullWidth: true,
                    cell: (i: Item) => (
                      <>
                        <Button variant="ghost" size="sm" onClick={() => openEdit(i)}>
                          Edit
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => onDelete(i)}>
                          Delete
                        </Button>
                      </>
                    ),
                  },
                ]
              : []),
          ] as Column<Item>[]
        }
      />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing ? "Edit entry" : "Add internal purchase"}</DialogTitle>
          </DialogHeader>
          <form key={editing?.id ?? "new"} onSubmit={onSubmit} className="space-y-4">
            <Field name="itemName" error={formError} label="Item name" required>
              <Input id="ip-name" name="itemName" required defaultValue={editing?.itemName ?? ""} />
            </Field>
            <Field name="description" error={formError} label="Description">
              <Textarea id="ip-desc" name="description" defaultValue={editing?.description ?? ""} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label>Category</Label>
                <Select value={category} onValueChange={(v) => {
                  setCategory(v ?? "OTHER");
                  spreadEquipment(v ?? "OTHER", costInput, qtyInput);
                }}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CATEGORIES.map((c) => (
                      <SelectItem key={c} value={c}>
                        {LABEL[c]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Supplier / shop</Label>
                <SupplierPicker slug={slug} value={supplier} onChange={setSupplier} />
              </div>
              <FundingPicker
                idPrefix="internal-funding"
                value={fundingSource}
                onChange={setFundingSource}
                partnerId={paidByPartnerId}
                onPartnerChange={setPaidByPartnerId}
                partnerOptions={partnerOptions}
                treasuryBalance={treasuryBalance}
              />
              <Field name="cost" error={formError} label="Unit cost" required>
                <Input
                  id="ip-cost"
                  name="cost"
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  value={costInput}
                  onChange={(e) => {
                    setCostInput(e.target.value);
                    spreadEquipment(category, e.target.value, qtyInput);
                  }}
                />
              </Field>
              <Field name="quantity" error={formError} label="Quantity" required>
                <Input
                  id="ip-qty"
                  name="quantity"
                  type="number"
                  min="1"
                  required
                  value={qtyInput}
                  onChange={(e) => setQtyInput(e.target.value)}
                />
              </Field>
              <Field name="date" error={formError} label="Date" required>
                <Input
                  id="ip-date"
                  name="date"
                  type="datetime-local"
                  required
                  value={dateInput}
                  onChange={(e) => setDateInput(e.target.value)}
                />
              </Field>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="ip-spread">Spread over (months)</Label>
                <Input
                  id="ip-spread"
                  name="spreadMonths"
                  type="number"
                  min="1"
                  max="120"
                  placeholder="Leave blank to charge it all to this month"
                  value={spread}
                  onChange={(e) => setSpread(e.target.value)}
                />
                {equipment && category === "EQUIPMENT" && (
                  <p className="text-xs font-medium">
                    পুল চালু আছে: {equipment.min} বা তার বেশি দামের যন্ত্রপাতি কত মাসে ভাগ হবে লিখতেই হবে।
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  {spreadPreview ??
                    "A year of hosting isn't this month's expense. Enter 12 and it's charged across the twelve months it covers instead — the money still left the account today, and the treasury still says so."}
                </p>
              </div>
            </div>
            <FormError error={formError} />
            <DialogFooter>
              <Button type="submit" disabled={loading}>
                {loading ? "Saving…" : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
