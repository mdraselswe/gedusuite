"use client";

import { useState } from "react";
import { useRouter } from "@/lib/live-router";
import { toast } from "sonner";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { FixesPick } from "@/components/investors/fixes-pick";
import type { FixableEntry } from "@/lib/investors/pool-guards";
import { askEarmark } from "@/components/investors/ask-earmark";
import {
  createTreasuryEntry,
  deleteTreasuryEntry,
} from "@/server/actions/treasury";
import {
  markAllCashDeposited,
  markCashDeposited,
  unmarkCashDeposited,
} from "@/server/actions/cash-custody";
import { createDistribution, deleteDistribution } from "@/server/actions/distributions";
import { beyondDistributableProfit, splitByShare } from "@/lib/profit-share";
import { payoutByLeft } from "@/lib/investors/shares";
import { fromPaisa, toPaisa } from "@/lib/investors/paisa";
import { Money } from "@/components/ui/money";
import { Field, FormError, type FieldError } from "@/components/ui/field";
import { MoneyInput } from "@/components/ui/money-input";
import { formatMoney, round2 } from "@/lib/money";
import { InfoNote } from "@/components/ui/info-note";
import { toneForBalance } from "@/lib/money";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import { DataTable, type Column } from "@/components/ui/data-table";
import { useFilterBar, type FilterDef } from "@/components/ui/filter-bar";
import { Wallet } from "lucide-react";
import { Stamp } from "@/components/ui/stamp";
import { toDhakaInputValue, type DhakaStamp } from "@/lib/dhaka-time";

type Entry = DhakaStamp & {
  id: string;
  type: string;
  amount: number;
  source: string;
  note: string | null;
  partnerName: string | null;
  fromDeposit: boolean;
  fromOrder: boolean;
  orderId: string | null;
  fromPurchase: boolean;
  fromDistribution: boolean;
  fromBoost: boolean;
  fromPayout: boolean;
  fromInvestor: boolean;
};
/** `left` (paisa) and `shares` only when the company has shares. */
type SharePartner = { id: string; label: string; percent: number; left?: number; shares?: number };
type Distribution = DhakaStamp & {
  id: string;
  totalAmount: number;
  note: string | null;
};
type Overdue = DhakaStamp & {
  orderId: string;
  daysOverdue: number;
  amount: number;
  customerName: string;
  heldByName: string | null;
};
type HeldCash = {
  membershipId: string;
  holderName: string;
  amount: number;
  orderCount: number;
};
type NotDeposited = DhakaStamp & {
  orderId: string;
  customerName: string;
  /** What the treasury will receive — the courier's cut already taken off. */
  amount: number;
  /** What the customer paid. */
  gross: number;
  courierName: string | null;
  /** The next payout will already be short of this charge — see finance.ts. */
  settlesAtPayout: boolean;
  /** How much of this order's cash the treasury already holds. */
  alreadyBanked: number;
  /** Delivery cost + COD fee the courier keeps before remitting. */
  courierCharges: number;
  paymentMethod: string;
  heldByName: string | null;
  isCourierCollection: boolean;
  /** A refused parcel that collected the shipping anyway — not a sale. */
  cancelled: boolean;
};
const NONE = "__none__";

/** The same arithmetic the payout uses: by percent, or by company shares. */
function previewSplit(people: SharePartner[], amount: number) {
  if (people[0]?.shares === undefined) return splitByShare(people, amount);
  const cuts = amount > 0
    ? payoutByLeft(new Map(people.map((p) => [p.id, BigInt(p.left ?? 0)])), new Map(people.map((p) => [p.id, BigInt(p.shares ?? 0)])), toPaisa(amount))
    : new Map<string, bigint>();
  return people.map((p) => ({ ...p, effectivePercent: p.percent, amount: fromPaisa(cuts.get(p.id) ?? BigInt(0)) }));
}

export function TreasuryManager({
  slug,
  balance,
  entries,
  partnerOptions,
  sharePartners,
  distributions,
  overdue,
  heldCash,
  notDeposited,
  distributableProfit,
  investorShare = 0,
  poolOpen = false,
  fixable = [],
  netProfit,
  alreadyDistributed,
  supplierDues,
  canManage,
}: {
  slug: string;
  balance: number;
  entries: Entry[];
  partnerOptions: { id: string; label: string }[];
  sharePartners: SharePartner[];
  distributions: Distribution[];
  overdue: Overdue[];
  heldCash: HeldCash[];
  notDeposited: NotDeposited[];
  /** What is LEFT to hand out — earnings less everything already distributed. */
  distributableProfit: number;
  /** Investors' part of the profit, already off the figure above. */
  investorShare?: number;
  /** While investors' money is working, an entry has to say what it was. */
  poolOpen?: boolean;
  /** Hand-written entries a correction could put right. */
  fixable?: FixableEntry[];
  /** Lifetime earnings, shown so the remaining figure can be explained. */
  netProfit: number;
  /** Total of every distribution made so far. */
  alreadyDistributed: number;
  /** What is owed for goods bought on credit, by supplier. */
  supplierDues: { supplierId: string | null; supplierName: string; amount: number; rows: number }[];
  canManage: boolean;
}) {
  const router = useRouter();
  const [depositing, setDepositing] = useState<string | null>(null);
  // Which batch is in flight, so only its own button says so.
  const [bulkDepositing, setBulkDepositing] = useState<string | null>(null);
  const [distOpen, setDistOpen] = useState(false);
  const [distAmount, setDistAmount] = useState("");
  const [distDate, setDistDate] = useState(() => toDhakaInputValue(new Date()));
  const [distLoading, setDistLoading] = useState(false);

  const totalPercent = sharePartners.reduce((s, p) => s + p.percent, 0);
  const distAmountNum = parseFloat(distAmount) || 0;
  // The payout's own function, not a fourth copy of the same arithmetic — the preview has to
  // be what actually gets paid, down to the rounding remainder.
  const preview = previewSplit(sharePartners, distAmountNum);
  // How much of this isn't profit. Cash and profit are different questions and
  // only cash was ever asked; this is the other one, asked before it matters.
  const beyondProfit = beyondDistributableProfit(distributableProfit, distAmountNum);

  async function onSubmitDistribution(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    setDistLoading(true);
    let res = await createDistribution(slug, fd);
    // The server asks rather than refuses when the amount goes past profit:
    // taking capital out is a decision partners may make, just not by accident.
    if (!res.ok && "confirm" in res) {
      setDistLoading(false);
      const ok = await confirmDialog({
        title: "Take this out anyway?",
        description: res.error,
        confirmText: "Distribute anyway",
        destructive: true,
      });
      if (!ok) return;
      fd.set("confirmBeyondProfit", "true");
      setDistLoading(true);
      res = await createDistribution(slug, fd);
    }
    setDistLoading(false);
    if (!res.ok) return toast.error(res.error);
    toast.success("Distributed to partners");
    setDistOpen(false);
    setDistAmount("");
    router.refresh();
  }

  async function onDeleteDistribution(id: string) {
    const ok = await confirmDialog({
      title: "Delete distribution?",
      description: "Every partner's share from this distribution will be removed too.",
      confirmText: "Delete",
      destructive: true,
    });
    if (!ok) return;
    const res = await deleteDistribution(slug, id);
    if (!res.ok) return toast.error(res.error);
    toast.success("Distribution deleted");
    router.refresh();
  }
  // A negative row is not cash waiting to come in — it is the courier's bill
  // for a parcel that collected nothing (or less than the trip cost) to pay it
  // with. Filed apart from the two "who is holding your money" cards, which it
  // would otherwise sit in as a minus sign nobody can act on.
  const owedToCourier = notDeposited.filter((o) => o.amount < 0);
  const withCourier = notDeposited.filter((o) => o.amount > 0 && o.isCourierCollection);
  const withMembers = notDeposited.filter((o) => o.amount > 0 && !o.isCourierCollection);
  const owedToCourierTotal = owedToCourier.reduce((s, o) => s + Math.abs(o.amount), 0);
  // A courier that nets its charges inside the balance it holds takes this out
  // of the next payout by itself, and recording it here as well would take it
  // out twice — once by hand, and again when a payout arrives already short of
  // it. So those rows are shown and not offered a button.
  const owedSelfSettling = owedToCourier.filter((o) => o.settlesAtPayout);
  const owedToRecord = owedToCourier.filter((o) => !o.settlesAtPayout);
  const courierTotal = withCourier.reduce((s, o) => s + o.amount, 0);
  const courierGross = withCourier.reduce((s, o) => s + o.gross, 0);
  const courierCharges = withCourier.reduce((s, o) => s + o.courierCharges, 0);
  // The two courier cards are one pot of money, not two. A courier settles
  // everything it is holding in a single payout: the charges on the parcels
  // that collected nothing come out of the collections on the parcels that
  // did, so what actually lands is the difference. Shown because reading the
  // two cards as separate figures is what makes this page look like it
  // disagrees with the courier's own app.
  const courierNet = round2(courierTotal - owedToCourierTotal);
  // Whether the courier holding this money can be asked what it paid. Where it
  // can, ticking these rows off by hand is the worse of the two routes — it
  // banks the app's own per-parcel figures and leaves the payout's rounding
  // unaccounted for, while the import books the exact amount and writes the
  // difference. The card said nothing about that, so the hand route was the
  // only one visible from here.
  const courierSelfPays = withCourier.some((o) => o.settlesAtPayout);
  const membersTotal = withMembers.reduce((s, o) => s + o.amount, 0);
  // Grouped by who is holding it, because that is who hands it over. One
  // "mark all" across the card would confirm money from people who haven't
  // handed anything in — a courier settles as one payout, a person doesn't.
  const byHolder = new Map<string, NotDeposited[]>();
  for (const o of withMembers) {
    const who = o.heldByName ?? "Unassigned";
    byHolder.set(who, [...(byHolder.get(who) ?? []), o]);
  }
  const holderGroups = [...byHolder.entries()]
    .map(([name, rows]) => ({
      name,
      rows,
      total: rows.reduce((s, o) => s + o.amount, 0),
    }))
    .sort((a, b) => b.total - a.total);
  const owedToSuppliers = supplierDues.reduce((s, r) => s + r.amount, 0);

  async function onMarkDeposited(orderId: string) {
    setDepositing(orderId);
    const res = await markCashDeposited(slug, orderId);
    setDepositing(null);
    if (!res.ok) return toast.error(res.error);
    toast.success("Marked as deposited to treasury");
    router.refresh();
  }

  /**
   * Bank a batch of orders' cash on one confirmation.
   *
   * `key` is only which button says "Marking…" — the batch itself is whatever
   * rows were passed. The dialog names the figure rather than the count:
   * fifteen orders means nothing next to the payout on somebody's screen, and
   * the amount is what they are actually checking against.
   */
  async function onBankAll(
    key: string,
    rows: NotDeposited[],
    wording: { title: string; body: string; confirm: string; done: string },
  ) {
    const total = rows.reduce((s, o) => s + o.amount, 0);
    const ok = await confirmDialog({
      title: wording.title,
      description:
        `${formatMoney(Math.abs(total))} will ${total < 0 ? "come out of" : "go into"} the ` +
        `treasury as ${rows.length} separate entries, one per order. ${wording.body} ` +
        `Each one can be undone individually.`,
      confirmText: wording.confirm,
    });
    if (!ok) return;
    setBulkDepositing(key);
    const res = await markAllCashDeposited(
      slug,
      rows.map((o) => o.orderId),
    );
    setBulkDepositing(null);
    if (!res.ok) return toast.error(res.error);
    if (res.banked > 0) {
      toast.success(
        `${res.banked} order(s) ${wording.done} — ${formatMoney(Math.abs(res.total))} ` +
          `${res.total < 0 ? "out of" : "into"} the treasury`,
      );
    }
    // Named, not swallowed. A silent skip is how a row sits unbanked for weeks
    // while the total on the card quietly disagrees with what the payer says.
    for (const s of res.skipped) toast.error(`${s.label}: ${s.error}`);
    router.refresh();
  }

  async function onUnmarkDeposited(orderId: string) {
    const ok = await confirmDialog({
      title: "Undo deposit?",
      description: "The linked treasury entry will be removed.",
      confirmText: "Undo",
      destructive: true,
    });
    if (!ok) return;
    setDepositing(orderId);
    const res = await unmarkCashDeposited(slug, orderId);
    setDepositing(null);
    if (!res.ok) return toast.error(res.error);
    toast.success("Undone");
    router.refresh();
  }
  const [type, setType] = useState("IN");
  /** What the entry was, asked only while a pool is open. */
  const [poolKind, setPoolKind] = useState("");
  const [amount, setAmount] = useState("");
  // Now, in Dhaka — the form records a moment, not just a day. Controlled so the
  // value can move with the clock without a defaultValue changing under an
  // uncontrolled input, and so a form.reset() doesn't put back a stale time.
  const [entryDate, setEntryDate] = useState(() => toDhakaInputValue(new Date()));
  // The whole failure, kept so the field it names can turn red. A toast alone
  // left "Amount must be > 0" hovering over a form with six inputs.
  const [formError, setFormError] = useState<FieldError>(null);
  const [partnerId, setPartnerId] = useState(NONE);
  const [loading, setLoading] = useState(false);

  const filters: FilterDef<Entry>[] = [
    {
      key: "direction",
      label: "In and out",
      kind: "select",
      primary: true,
      options: [
        { value: "IN", label: "IN" },
        { value: "OUT", label: "OUT" },
      ],
      match: (e, v) => e.type === v,
    },
    {
      key: "partner",
      label: "Partner",
      kind: "select",
      primary: true,
      options: partnerOptions.map((p) => ({ value: p.id, label: p.label })),
      // Entries carry the partner's name, not their id — match through the
      // options list rather than denormalising the row.
      match: (e, v) => e.partnerName === partnerOptions.find((p) => p.id === v)?.label,
    },
    {
      key: "origin",
      label: "Where it came from",
      kind: "select",
      options: [
        { value: "manual", label: "Entered by hand" },
        { value: "deposit", label: "Partner deposit" },
        { value: "order", label: "Order cash" },
        { value: "purchase", label: "Purchase" },
        { value: "distribution", label: "Profit distribution" },
        { value: "boost", label: "Boosting" },
        { value: "payout", label: "Courier payout" },
      ],
      match: (e, v) => {
        if (v === "manual") {
          return !e.fromDeposit && !e.fromOrder && !e.fromPurchase && !e.fromDistribution && !e.fromBoost && !e.fromPayout && !e.fromInvestor;
        }
        if (v === "deposit") return e.fromDeposit;
        if (v === "order") return e.fromOrder;
        if (v === "purchase") return e.fromPurchase;
        if (v === "distribution") return e.fromDistribution;
        if (v === "payout") return e.fromPayout;
        return e.fromBoost;
      },
    },
    { key: "date", label: "Date range", kind: "dateRange", value: (e) => e.date },
    { key: "amount", label: "Amount", kind: "numberRange", value: (e) => e.amount },
  ];

  const { rows: filtered, bar, active } = useFilterBar(entries, filters, {
    // Net is the number a treasury ledger is actually read for.
    summary: (shown) => {
      const inSum = shown.filter((e) => e.type === "IN").reduce((s, e) => s + e.amount, 0);
      const outSum = shown.filter((e) => e.type === "OUT").reduce((s, e) => s + e.amount, 0);
      return (
        <>
          <span className="text-muted-foreground">
            In <span className="font-semibold text-foreground tabular-nums"><Money value={inSum} /></span>
          </span>
          <span className="text-muted-foreground">
            Out <span className="font-semibold text-foreground tabular-nums"><Money value={outSum} /></span>
          </span>
          <span className="text-muted-foreground">
            Net{" "}
            <span className="font-semibold text-foreground tabular-nums">
              <Money value={(inSum - outSum)} />
            </span>
          </span>
        </>
      );
    },
  });

  const totalOverdue = overdue.reduce((s, o) => s + o.amount, 0);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLoading(true);
    const fd = new FormData(e.currentTarget);
    fd.set("type", type);
    fd.set("partnerId", partnerId === NONE ? "" : partnerId);
    const res = await askEarmark(fd, (f) => createTreasuryEntry(slug, f));
    setLoading(false);
    if (!res) return;
    if (res.ok) setPoolKind("");
    if (!res.ok) {
      setFormError(res);
      return toast.error(res.error);
    }
    setFormError(null);
    toast.success("Entry added");
    (e.target as HTMLFormElement).reset();
    setAmount("");
    setEntryDate(toDhakaInputValue(new Date()));
    setPartnerId(NONE);
    router.refresh();
  }

  async function onDelete(id: string) {
    const ok = await confirmDialog({
      title: "Delete entry?",
      description: "This treasury entry will be permanently removed.",
      confirmText: "Delete",
      destructive: true,
    });
    if (!ok) return;
    const res = await deleteTreasuryEntry(slug, id);
    if (!res.ok) return toast.error(res.error);
    toast.success("Entry deleted");
    router.refresh();
  }

  return (
    <div className="space-y-6">
      {/* Outstanding dues by responsible team member — every unpaid/partial
          order with a holder assigned, not just the ones old enough to count
          as overdue. This is money NOT yet collected from the customer. */}
      {heldCash.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              Outstanding dues by team member — <Money value={heldCash.reduce((s, h) => s + h.amount, 0)} />{" "}
              across {heldCash.reduce((s, h) => s + h.orderCount, 0)} order(s)
            </CardTitle>
          </CardHeader>
          <CardContent>
            <DataTable
              rows={heldCash}
              rowKey={(h) => h.membershipId}
              empty={{ title: "No outstanding dues" }}
              columns={
                [
                  {
                    key: "holder",
                    header: "Responsible",
                    cardTitle: true,
                    cell: (h) => h.holderName,
                  },
                  { key: "orders", header: "Orders", align: "right", cell: (h) => h.orderCount },
                  {
                    key: "amount",
                    header: "Amount due",
                    align: "right",
                    cell: (h) => <span className="font-medium"><Money value={h.amount} /></span>,
                  },
                ] as Column<HeldCash>[]
              }
            />
          </CardContent>
        </Card>
      )}

      {/* The other direction: money in the treasury that is already spoken for.
          Goods bought on terms are a bill that arrives whether or not anyone
          remembered it when they last looked at the balance. */}
      {supplierDues.length > 0 && (
        <Card className="border-amber-500/40">
          <CardHeader>
            <CardTitle className="text-base text-amber-800 dark:text-amber-300">
              Owed to suppliers — <Money value={owedToSuppliers} />
            </CardTitle>
            {/* The one thing that must be read stays visible; the how-to folds
                away. Before this both were one paragraph and neither got read. */}
            {owedToSuppliers > balance ? (
              <InfoNote
                tone="warn"
                title={
                  <>
                    The treasury balance (<Money value={balance} />) doesn&apos;t cover
                    this
                  </>
                }
              >
                <p>
                  Settle a bill by editing the purchase and changing its funding to
                  Treasury or a partner — that writes the payment and clears it from
                  here.
                </p>
              </InfoNote>
            ) : (
              <InfoNote title="How to settle one of these">
                <p>
                  Edit the purchase and change its funding from Credit to Treasury or a
                  partner. That writes the payment exactly as it would have been at the
                  time, and the row drops off this list.
                </p>
              </InfoNote>
            )}
          </CardHeader>
          <CardContent>
            <div className="space-y-1 text-sm">
              {supplierDues.map((r) => (
                <div key={r.supplierId ?? "__none__"} className="flex justify-between gap-4">
                  <span className="text-muted-foreground">
                    {r.supplierName}{" "}
                    <span className="text-xs">
                      ({r.rows} item{r.rows === 1 ? "" : "s"})
                    </span>
                  </span>
                  <span className="font-medium tabular-nums"><Money value={r.amount} /></span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* The other direction: parcels the courier carried but collected nothing
          on — a giveaway, an order already paid another way, a refused parcel.
          The delivery charge is still owed, and the courier takes it out of the
          next payout, so it leaves the treasury whether or not anybody records
          it. Profit has always counted it; the balance never did. */}
      {owedToCourier.length > 0 && (
        <Card className="border-amber-300 dark:border-amber-800">
          <CardHeader>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <CardTitle className="text-base text-amber-800 dark:text-amber-300">
                Owed to courier (charges with nothing collected against them) —{" "}
                <Money value={owedToCourierTotal} /> across {owedToCourier.length} parcel(s)
              </CardTitle>
              {canManage && owedToRecord.length > 1 && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    onBankAll("owed", owedToRecord, {
                      title: `Record ${owedToRecord.length} courier charges?`,
                      body: "Confirm this once the courier has actually taken them off your balance.",
                      confirm: "Record all",
                      done: "charged",
                    })
                  }
                  disabled={bulkDepositing !== null || depositing !== null}
                >
                  {bulkDepositing === "owed" ? "Recording…" : `Record all ${owedToRecord.length}`}
                </Button>
              )}
            </div>
            {courierTotal > 0 && (
              <InfoNote
                title={
                  <>
                    Not a separate bill — it comes out of the{" "}
                    <Money value={courierTotal} /> above
                  </>
                }
              >
                <p>
                  A courier settles everything it is holding in one payout. The charges
                  on these parcels are taken out of the collections on the others, so
                  what actually arrives is the difference:{" "}
                  <b>
                    {formatMoney(courierTotal)} − {formatMoney(owedToCourierTotal)} ={" "}
                    {formatMoney(courierNet)}
                  </b>
                  . Two cards, one pot.
                </p>
                <p>
                  The <b>Courier balance</b>{" "}page is the one to compare against the
                  courier&apos;s own app. It works the percentage fee out the way the
                  courier does — once on the whole payout, rounded down — while these
                  figures carry a fee worked out per parcel, because profit is a
                  per-order question. The two land a taka or two apart on a set this
                  size, and importing the payout writes the difference into the ledger
                  so nothing is left hanging.
                </p>
              </InfoNote>
            )}
            <InfoNote title="Why a parcel can cost money instead of bringing it in">
              <p>
                A courier charges for the trip, not for the sale. When it collects nothing
                at the door — a free gift, an order already paid by bKash, a parcel sent
                back — there is nothing for it to take its delivery charge out of, so it
                comes off your courier balance instead.
              </p>
              <p>
                Where the courier takes that out of the balance it is already holding,
                nothing needs recording: the next payout arrives that much smaller and the
                treasury follows it. Those rows are listed here so the money is visible
                while it is still owed, not because anything is waiting to be done to
                them. Record a charge only where a courier bills you for it separately.
              </p>
            </InfoNote>
          </CardHeader>
          <CardContent>
            <DataTable
              rows={owedToCourier}
              rowKey={(o) => o.orderId}
              colorGroupBy={(o) => o.date}
              colorToggleLabel="Color by date"
              empty={{ title: "Nothing owed to a courier" }}
              columns={
                [
                  {
                    key: "date",
                    header: "Date",
                    cell: (o) => <Stamp date={o.date} time={o.time} entered={o.entered} />,
                  },
                  {
                    key: "customer",
                    header: "Customer",
                    cardTitle: true,
                    cell: (o) => (
                      <span className="inline-flex items-center gap-2">
                        {o.customerName}
                        {o.cancelled && (
                          <span
                            className="rounded bg-orange-500/10 px-1.5 py-0.5 text-xs text-orange-700 dark:text-orange-300"
                            title="Cancelled order — the courier still charged for the trip"
                          >
                            returned
                          </span>
                        )}
                      </span>
                    ),
                  },
                  {
                    key: "amount",
                    header: "Charge",
                    align: "right",
                    // The magnitude, with the card's title saying which way it
                    // goes: a column of minus signs under a heading that already
                    // says "owed" reads as a double negative.
                    cell: (o) => (
                      <span className="font-medium"><Money value={Math.abs(o.amount)} /></span>
                    ),
                  },
                  ...(canManage
                    ? [
                        {
                          key: "actions",
                          header: "",
                          cardFullWidth: true,
                          // No button where the courier settles it itself. The
                          // charge is already inside the balance it is holding,
                          // so it comes off the next payout whether anybody
                          // presses anything — and pressing takes it out twice.
                          cell: (o: NotDeposited) =>
                            o.settlesAtPayout ? (
                              <span className="text-xs text-muted-foreground">
                                {o.courierName ?? "The courier"} takes this off your next payout
                              </span>
                            ) : (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => onMarkDeposited(o.orderId)}
                                disabled={depositing === o.orderId || bulkDepositing !== null}
                              >
                                {depositing === o.orderId ? "Saving…" : "Record charge"}
                              </Button>
                            ),
                        },
                      ]
                    : []),
                ] as Column<NotDeposited>[]
              }
            />
          </CardContent>
        </Card>
      )}

      {/* Paid, but the cash isn't confirmed in the treasury yet — either sitting
          with the courier (collected from the customer, not yet remitted) or
          with whichever team member collected it directly. */}
      {withCourier.length > 0 && (
        <Card className="border-blue-300 dark:border-blue-800">
          <CardHeader>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <CardTitle className="text-base text-blue-800 dark:text-blue-300">
                Cash with courier (paid, not yet remitted) — <Money value={courierTotal} /> across{" "}
                {withCourier.length} order(s)
              </CardTitle>
              {/* A courier settles its collections as one transfer, so the whole
                  card is usually confirmed in one go. Only worth offering when
                  there's more than one row — for a single order the button
                  already sitting in it is the shorter path. */}
              {canManage && withCourier.length > 1 && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    onBankAll("courier", withCourier, {
                      title: `Mark ${withCourier.length} orders as remitted?`,
                      body: courierSelfPays
                        ? "Confirm this only once the courier's payout has actually arrived — and if it can be asked what it paid, \"Get what they paid\" on the Courier balance page is the better route: it books the exact amount and records the difference. This banks the app's own per-parcel figures instead."
                        : "Confirm this only once the courier's payout has actually arrived.",
                      confirm: "Mark all remitted",
                      done: "remitted",
                    })
                  }
                  disabled={bulkDepositing !== null || depositing !== null}
                >
                  {bulkDepositing === "courier"
                    ? "Marking…"
                    : `Mark all ${withCourier.length} remitted`}
                </Button>
              )}
            </div>
            {courierSelfPays && (
              <p className="text-xs text-muted-foreground">
                These clear themselves: press <b>Get what they paid</b> on the{" "}
                <b>Courier balance</b>{" "}page once the money arrives, and it banks them at
                the amount the courier actually paid, difference and all. Marking them
                here by hand banks the app&apos;s own per-parcel figures instead, which
                lands a taka or two apart.
              </p>
            )}
            {courierCharges > 0 && (
              <InfoNote
                title={
                  <>
                    Customers paid <Money value={courierGross} />; the courier keeps{" "}
                    <Money value={courierCharges} />
                  </>
                }
              >
                <p>
                  A courier doesn&apos;t hand over what it collected — it hands over what
                  is left after its delivery charge and its percentage fee. The figures
                  above are what will actually reach the treasury, which is why they read
                  lower than the invoices.
                </p>
                {owedToCourierTotal > 0 && (
                  <p>
                    {formatMoney(courierTotal)} here, less the{" "}
                    {formatMoney(owedToCourierTotal)} of charges on the parcels that
                    collected nothing, is <b>{formatMoney(courierNet)}</b>{" "}— the courier
                    pays one payout covering both. Compare that against the courier&apos;s
                    own app on the <b>Courier balance</b>{" "}page, which works the fee out
                    the courier&apos;s way (once on the whole payout) rather than per
                    parcel, so it can read a taka or two apart from this.
                  </p>
                )}
              </InfoNote>
            )}
          </CardHeader>
          <CardContent>
            <DataTable
              rows={withCourier}
              rowKey={(o) => o.orderId}
              colorGroupBy={(o) => o.date}
              colorToggleLabel="Color by date"
              empty={{ title: "Nothing pending from courier" }}
              columns={
                [
                  {
                    key: "date",
                    header: "Date",
                    cell: (o) => <Stamp date={o.date} time={o.time} entered={o.entered} />,
                  },
                  {
                    key: "customer",
                    header: "Customer",
                    cardTitle: true,
                    // A cancelled row is here because the courier really is
                    // holding the shipping a refused parcel collected — but it
                    // is not a sale, and an unmarked row reads like one.
                    cell: (o) => (
                      <span className="inline-flex items-center gap-2">
                        {o.customerName}
                        {o.cancelled && (
                          <span
                            className="rounded bg-orange-500/10 px-1.5 py-0.5 text-xs text-orange-700 dark:text-orange-300"
                            title="Cancelled order — the customer paid the delivery and sent the goods back"
                          >
                            partial
                          </span>
                        )}
                      </span>
                    ),
                  },
                  {
                    key: "amount",
                    header: "Amount",
                    align: "right",
                    cell: (o) => (
                      <span className="font-medium">
                        <Money value={o.amount} />
                        {/* Only the part still to come. An order banked while it
                            was part-paid, that has since taken another instalment,
                            is listed for the instalment alone — saying just "160"
                            against a 660 order reads like a mistake without this. */}
                        {o.alreadyBanked !== 0 && (
                          <span className="ml-1 text-xs font-normal text-muted-foreground">
                            (<Money value={o.alreadyBanked} /> already in)
                          </span>
                        )}
                      </span>
                    ),
                  },
                  ...(canManage
                    ? [
                        {
                          key: "actions",
                          header: "",
                          cardFullWidth: true,
                          cell: (o: NotDeposited) => (
                            <Button
                              size="sm"
                              onClick={() => onMarkDeposited(o.orderId)}
                              disabled={depositing === o.orderId || bulkDepositing !== null}
                            >
                              {depositing === o.orderId ? "Saving…" : "Mark remitted"}
                            </Button>
                          ),
                        },
                      ]
                    : []),
                ] as Column<NotDeposited>[]
              }
            />
          </CardContent>
        </Card>
      )}

      {withMembers.length > 0 && (
        <Card className="border-blue-300 dark:border-blue-800">
          <CardHeader className="space-y-3">
            <CardTitle className="text-base text-blue-800 dark:text-blue-300">
              Cash with team members (paid, not yet deposited) — <Money value={membersTotal} /> across{" "}
              {withMembers.length} order(s)
            </CardTitle>
            {/* One button per person, because that is how the money arrives:
                somebody hands over everything they are holding at once. A
                single button for the card would confirm cash from people who
                haven't handed anything in. */}
            {canManage && holderGroups.some((g) => g.rows.length > 1) && (
              <div className="flex flex-wrap gap-2">
                {holderGroups
                  .filter((g) => g.rows.length > 1)
                  .map((g) => (
                    <Button
                      key={g.name}
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        onBankAll(`member:${g.name}`, g.rows, {
                          title: `Deposit ${g.rows.length} orders held by ${g.name}?`,
                          body: `Confirm this only once ${g.name} has actually handed the cash over.`,
                          confirm: "Mark all deposited",
                          done: "deposited",
                        })
                      }
                      disabled={bulkDepositing !== null || depositing !== null}
                    >
                      {bulkDepositing === `member:${g.name}`
                        ? "Marking…"
                        : `${g.name}: all ${g.rows.length} (${formatMoney(g.total)})`}
                    </Button>
                  ))}
              </div>
            )}
          </CardHeader>
          <CardContent>
            <DataTable
              rows={withMembers}
              rowKey={(o) => o.orderId}
              colorGroupBy={(o) => o.date}
              colorToggleLabel="Color by date"
              empty={{ title: "Nothing pending deposit" }}
              columns={
                [
                  {
                    key: "date",
                    header: "Date",
                    cell: (o) => <Stamp date={o.date} time={o.time} entered={o.entered} />,
                  },
                  {
                    key: "customer",
                    header: "Customer",
                    cardTitle: true,
                    cell: (o) => o.customerName,
                  },
                  { key: "holder", header: "Held by", cell: (o) => o.heldByName ?? "—" },
                  {
                    key: "amount",
                    header: "Amount",
                    align: "right",
                    cell: (o) => (
                      <span className="font-medium">
                        <Money value={o.amount} />
                        {/* Only the part still to come. An order banked while it
                            was part-paid, that has since taken another instalment,
                            is listed for the instalment alone — saying just "160"
                            against a 660 order reads like a mistake without this. */}
                        {o.alreadyBanked !== 0 && (
                          <span className="ml-1 text-xs font-normal text-muted-foreground">
                            (<Money value={o.alreadyBanked} /> already in)
                          </span>
                        )}
                      </span>
                    ),
                  },
                  ...(canManage
                    ? [
                        {
                          key: "actions",
                          header: "",
                          cardFullWidth: true,
                          cell: (o: NotDeposited) => (
                            <Button
                              size="sm"
                              onClick={() => onMarkDeposited(o.orderId)}
                              disabled={depositing === o.orderId || bulkDepositing !== null}
                            >
                              {depositing === o.orderId ? "Saving…" : "Mark deposited"}
                            </Button>
                          ),
                        },
                      ]
                    : []),
                ] as Column<NotDeposited>[]
              }
            />
          </CardContent>
        </Card>
      )}

      {/* Every unpaid/partial order — rows past 7 days are flagged Overdue,
          so nothing due can hide below the overdue threshold. */}
      {overdue.length > 0 && (
        <Card className="border-amber-300 dark:border-amber-800">
          <CardHeader>
            <CardTitle className="text-base text-amber-800 dark:text-amber-300">
              Payment due — <Money value={totalOverdue} /> across {overdue.length} order(s)
            </CardTitle>
          </CardHeader>
          <CardContent>
            <DataTable
              rows={overdue}
              rowKey={(o) => o.orderId}
              colorGroupBy={(o) => o.date}
              colorToggleLabel="Color by date"
              empty={{ title: "No due payments" }}
              columns={
                [
                  {
                    key: "date",
                    header: "Date",
                    sortValue: (o) => o.date,
                    cell: (o) => <Stamp date={o.date} time={o.time} entered={o.entered} />,
                  },
                  {
                    key: "customer",
                    header: "Customer",
                    cardTitle: true,
                    wrap: true,
                    cell: (o) => o.customerName,
                  },
                  { key: "heldBy", header: "Held by", cell: (o) => o.heldByName ?? "—" },
                  {
                    key: "days",
                    header: "Days",
                    align: "right",
                    sortValue: (o) => o.daysOverdue,
                    cell: (o) =>
                      o.daysOverdue >= 7 ? (
                        <span className="font-medium text-amber-700 dark:text-amber-400">
                          {o.daysOverdue} · overdue
                        </span>
                      ) : (
                        o.daysOverdue
                      ),
                  },
                  {
                    key: "amount",
                    header: "Amount",
                    align: "right",
                    sortValue: (o) => o.amount,
                    cell: (o) => (
                      <span className="font-medium text-destructive"><Money value={o.amount} /></span>
                    ),
                  },
                ] as Column<Overdue>[]
              }
            />
          </CardContent>
        </Card>
      )}

      {/* Add entry */}
      {canManage && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Add treasury entry</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={onSubmit} className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-2">
                <Label>Direction</Label>
                <Select value={type} onValueChange={(v) => setType(v ?? "IN")}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="IN">IN</SelectItem>
                    <SelectItem value="OUT">OUT</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Field name="amount" label="Amount" error={formError} required>
                <MoneyInput
                  name="amount"
                  min="0"
                  required
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </Field>
              <Field name="date" label="Date" error={formError} required>
                <Input
                  name="date"
                  type="datetime-local"
                  required
                  value={entryDate}
                  onChange={(e) => setEntryDate(e.target.value)}
                />
              </Field>
              <Field name="source" label="Source" error={formError} hint="What this money was for" required>
                <Input name="source" required placeholder="Sales, Rent, …" />
              </Field>
              {poolOpen && (
                <Field name="poolKind" label="এটা কী ছিল" error={formError} required>
                  <select
                    name="poolKind"
                    required
                    value={poolKind}
                    onChange={(e) => setPoolKind(e.target.value)}
                    className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm"
                  >
                    <option value="" disabled>বাছুন</option>
                    <option value="EXPENSE">ব্যবসার খরচ</option>
                    {type === "IN" && <option value="OTHER_INCOME">অন্য আয়</option>}
                    {type === "OUT" && <option value="OWNER_DRAW">মালিকের তোলা</option>}
                    <option value="OWNER_SALARY">মালিকের বেতন</option>
                    {type === "OUT" && <option value="OWNER_COST">মালিকের ব্যক্তিগত খরচ</option>}
                    <option value="CORRECTION">আগের ভুল এন্ট্রির সংশোধন</option>
                  </select>
                </Field>
              )}
              {poolOpen && poolKind === "CORRECTION" && <FixesPick entries={fixable} type={type} />}
              <div className="space-y-2">
                <Label>Partner (optional)</Label>
                <Select
                  value={partnerId}
                  onValueChange={(v) => setPartnerId(v ?? NONE)}
                  items={[
                    { value: NONE, label: "—" },
                    ...partnerOptions.map((p) => ({ value: p.id, label: p.label })),
                  ]}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>—</SelectItem>
                    {partnerOptions.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Field name="note" label="Note" error={formError}>
                <Input name="note" />
              </Field>
              <div className="space-y-3 sm:col-span-3">
                <FormError error={formError} />
                <Button type="submit" disabled={loading}>
                  {loading ? "Saving…" : "Add entry"}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {/* Distribute treasury cash to partners by profit share */}
      {canManage && sharePartners.length > 0 && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
            <CardTitle className="text-base">Distribute to partners</CardTitle>
            <Button size="sm" onClick={() => setDistOpen(true)}>
              Distribute
            </Button>
          </CardHeader>
          {distributions.length > 0 && (
            <CardContent>
              <DataTable
                rows={distributions}
                rowKey={(d) => d.id}
                colorGroupBy={(d) => d.date}
                colorToggleLabel="Color by date"
                empty={{ title: "No distributions yet" }}
                columns={
                  [
                    {
                      key: "date",
                      header: "Date",
                      sortValue: (d) => d.date,
                      cell: (d) => <Stamp date={d.date} time={d.time} entered={d.entered} />,
                    },
                    { key: "note", header: "Note", cardTitle: true, cell: (d) => d.note ?? "—" },
                    {
                      key: "amount",
                      header: "Amount",
                      align: "right",
                      cell: (d) => <span className="font-medium"><Money value={d.totalAmount} /></span>,
                    },
                    {
                      key: "actions",
                      header: "",
                      cardFullWidth: true,
                      cell: (d: Distribution) => (
                        <Button variant="ghost" size="sm" onClick={() => onDeleteDistribution(d.id)}>
                          Delete
                        </Button>
                      ),
                    },
                  ] as Column<Distribution>[]
                }
              />
            </CardContent>
          )}
        </Card>
      )}

      <Dialog open={distOpen} onOpenChange={setDistOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Distribute to partners</DialogTitle>
          </DialogHeader>
          <form onSubmit={onSubmitDistribution} className="space-y-4">
            <div className="space-y-1 text-sm text-muted-foreground">
              <p>
                Treasury balance:{" "}
                <span className="font-medium text-foreground"><Money value={balance} /></span>{" "}
                <span className="text-xs">— the cash actually there</span>
              </p>
              <p>
                Distributable profit:{" "}
                <span
                  className={
                    distributableProfit < 0
                      ? "font-medium text-destructive"
                      : "font-medium text-emerald-600 dark:text-emerald-400"
                  }
                >
                  <Money value={distributableProfit} />
                </span>{" "}
                <span className="text-xs">— what is still left to hand out</span>
              </p>
              {/* Spelled out, because "distributable profit" going down after a
                  payout is otherwise indistinguishable from the business having
                  had a bad month. */}
              {investorShare !== 0 && (
                <p className="text-xs">
                  Investors&apos; part, <Money value={investorShare} />, is already taken off.
                </p>
              )}
              {alreadyDistributed > 0 && (
                <p className="text-xs">
                  Earned <Money value={netProfit} /> in total, <Money value={alreadyDistributed} />{" "}
                  already distributed.
                </p>
              )}
            </div>
            <Field
              name="amount"
              label="Amount to distribute"
              hint={`At most ${formatMoney(balance)} — the cash actually in the treasury`}
              required
            >
              <MoneyInput
                name="amount"
                min="0"
                required
                value={distAmount}
                onChange={(e) => setDistAmount(e.target.value)}
              />
            </Field>
            <Field name="date" label="Date" required>
              <Input
                name="date"
                type="datetime-local"
                required
                value={distDate}
                onChange={(e) => setDistDate(e.target.value)}
              />
            </Field>
            <Field name="note" label="Note (optional)">
              <Input id="dist-note" name="note" />
            </Field>
            {distAmountNum > 0 && (
              <div className="rounded-md bg-muted p-3 text-sm">
                <div className="mb-2 font-medium">
                  Preview{totalPercent !== 100 && sharePartners[0]?.shares === undefined ? ` (shares normalized to ${totalPercent.toFixed(2)}% → 100%)` : ""}
                </div>
                <div className="space-y-1">
                  {preview.map((p) => (
                    <div key={p.id} className="flex justify-between">
                      <span className="text-muted-foreground">
                        {p.label} ({p.effectivePercent.toFixed(2)}%)
                      </span>
                      <span className="font-medium"><Money value={p.amount} /></span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {distAmountNum > balance && (
              <p className="text-sm text-destructive">
                Amount exceeds current treasury balance (<Money value={balance} />).
              </p>
            )}
            {/* A treasury that can't cover the supplier bill after this payout
                is the same failure as distributing capital, one creditor along
                — and this one has a date on it. */}
            {distAmountNum > 0 &&
              distAmountNum <= balance &&
              owedToSuppliers > 0 &&
              balance - distAmountNum < owedToSuppliers && (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
                  <p className="font-medium text-amber-800 dark:text-amber-300">
                    <Money value={owedToSuppliers} /> is owed to suppliers
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    This leaves <Money value={(balance - distAmountNum)} /> in the treasury,
                    which doesn&apos;t cover it. You&apos;ll be asked to confirm.
                  </p>
                </div>
              )}
            {distAmountNum > 0 && distAmountNum <= balance && beyondProfit > 0 && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
                <p className="font-medium text-amber-800 dark:text-amber-300">
                  <Money value={beyondProfit} /> of this isn&apos;t profit
                </p>
                <p className="mt-1 text-muted-foreground">
                  {distributableProfit <= 0
                    ? "The business hasn't made a distributable profit, so all of this comes out of capital and sales cash — the money the next restock is paid from."
                    : "The rest comes out of capital and sales cash rather than what the business earned."}{" "}
                  You&apos;ll be asked to confirm.
                </p>
              </div>
            )}
            <DialogFooter>
              <Button type="submit" disabled={distLoading || distAmountNum <= 0 || distAmountNum > balance}>
                {distLoading ? "Distributing…" : "Distribute"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Ledger + filters */}
      <div>
        <div className="mb-3 space-y-2">
          <h2 className="text-lg font-semibold">Ledger</h2>
          {bar}
        </div>
        <DataTable
          rows={filtered}
          rowKey={(e) => e.id}
          colorGroupBy={(e) => e.date}
          colorToggleLabel="Color by date"
          searchText={(e) => `${e.source} ${e.partnerName ?? ""} ${e.note ?? ""}`}
          searchPlaceholder="Search source, partner, note…"
          empty={{
            icon: Wallet,
            title: active > 0 ? "No entries match these filters" : "No entries",
          }}
          columns={
            [
              {
                key: "date",
                header: "Date",
                sortValue: (e) => e.date,
                cell: (e) => <Stamp date={e.date} time={e.time} entered={e.entered} />,
              },
              {
                key: "dir",
                header: "Dir",
                cell: (e) => (
                  <Badge variant={e.type === "IN" ? "secondary" : "outline"}>{e.type}</Badge>
                ),
              },
              { key: "source", header: "Source", cardTitle: true, cell: (e) => e.source },
              { key: "partner", header: "Partner", hideable: true, cell: (e) => e.partnerName ?? "—" },
              { key: "note", header: "Note", hideable: true, wrap: true, cell: (e) => e.note ?? "—" },
              {
                key: "amount",
                header: "Amount",
                align: "right",
                sortValue: (e) => e.amount,
                cell: (e) => (
                  <span className={e.type === "IN" ? "text-green-600" : "text-destructive"}>
                    {e.type === "IN" ? "+" : "−"}
                    <Money value={e.amount} />
                  </span>
                ),
              },
              ...(canManage
                ? [
                    {
                      key: "actions",
                      header: "",
                      cardFullWidth: true,
                      cell: (e: Entry) =>
                        e.fromDeposit ? (
                          <span className="text-xs text-muted-foreground">from deposit</span>
                        ) : e.fromOrder ? (
                          // The entry can't be deleted on its own — the order
                          // owns it — but the deposit that created it can be
                          // undone, which removes both. Without this the only
                          // undo was on a row that marking the deposit had
                          // just removed from the page.
                          e.orderId ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => onUnmarkDeposited(e.orderId!)}
                              disabled={depositing === e.orderId}
                            >
                              {depositing === e.orderId ? "Undoing…" : "Undo"}
                            </Button>
                          ) : (
                            <span className="text-xs text-muted-foreground">from order</span>
                          )
                        ) : e.fromPurchase ? (
                          <span className="text-xs text-muted-foreground">from purchase</span>
                        ) : e.fromDistribution ? (
                          <span className="text-xs text-muted-foreground">from distribution</span>
                        ) : e.fromBoost ? (
                          <span className="text-xs text-muted-foreground">from boosting</span>
                        ) : e.fromPayout ? (
                          <span className="text-xs text-muted-foreground">from courier payout</span>
                        ) : e.fromInvestor ? (
                          <span className="text-xs text-muted-foreground">investor</span>
                        ) : (
                          <Button variant="ghost" size="sm" onClick={() => onDelete(e.id)}>
                            Delete
                          </Button>
                        ),
                    },
                  ]
                : []),
            ] as Column<Entry>[]
          }
        />
      </div>
    </div>
  );
}
