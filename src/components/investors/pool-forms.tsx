"use client";

import { useState } from "react";
import { changeOwnersCapital, setDeliveredDay, tagEntry } from "@/server/actions/investment-pools";
import { ActionForm, Fold, LongBox, NumberBox, PickBox, TextBox, TickBox } from "@/components/investors/bits";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FigureList, FigureRow } from "@/components/ui/figure-list";
import { TAG_LABEL } from "@/lib/investors/labels";
import { bn } from "@/lib/investors/contract-kinds";
import { fromPaisa, toPaisa } from "@/lib/investors/paisa";
import { whatIf } from "@/lib/investors/pool-valuation";
import type { Rate } from "@/lib/investors/entitlement";
import type { CheckSheet, PoolScreen } from "@/lib/investors/screen";
import type { FixableEntry } from "@/lib/investors/pool-guards";
import { FixesPick } from "@/components/investors/fixes-pick";
import { formatMoney, toneForBalance } from "@/lib/money";

/**
 * What a person confirms with their own eyes before any new ratio. `leaving`:
 * no partner's rate is agreed again here. Money going out brings it down by the
 * contract's own rule, and a contract being signed waits for its money.
 */
export function CheckBoxes({ sheet, leaving }: { sheet: CheckSheet; leaving?: boolean }) {
  return (
    <div className="space-y-3 rounded-lg bg-muted/50 p-3">
      <p className="text-sm font-medium">আগে মিলিয়ে নিন</p>
      <NumberBox
        name="treasuryCounted" min={undefined} label="ব্যাংক, বিকাশ ও ক্যাশ গুনে আসলে মোট কত আছে" required
        hint={`অ্যাপের ট্রেজারিতে আছে ${formatMoney(sheet.treasury, { exact: true })}`}
      />
      <details className="text-sm">
        <summary className="cursor-pointer select-none">
          স্টকের তালিকা ({bn(sheet.shelf.length)}টি)। কোনোটা না মিললে গোনা সংখ্যাটা লিখুন
        </summary>
        <ul className="mt-2 max-h-72 space-y-1 overflow-y-auto pr-1">
          {sheet.shelf.map((s) => (
            <li key={s.id} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{s.name}</span>
              <span className="tabular-nums text-muted-foreground">{bn(s.count)}</span>
              <Input type="number" step="1" min="0" name={`count:${s.id}`} aria-label={`${s.name}: গোনা সংখ্যা`} className="h-8 w-24" />
            </li>
          ))}
        </ul>
      </details>
      <TickBox name="stockCounted" required label="সব মাল হাতে গুনে মিলিয়েছি" />
      {!leaving && sheet.partners.length > 0 && (
        <div className="space-y-3 border-t pt-3">
          <p className="text-sm">অনুপাত বদলাচ্ছে, তাই মুশারাকা অংশীদারের হার আবার ঠিক করতে হবে</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {sheet.partners.map((p) => (
              <NumberBox key={p.contractId} name={`rate:${p.contractId}`} label={`${p.label}: মোট লাভের কত %`} max={100} defaultValue={p.percent} required />
            ))}
          </div>
          <LongBox name="ratesConsent" label="এই হারে তাঁদের সম্মতি: কবে, কীভাবে" required />
        </div>
      )}
    </div>
  );
}

/** ৩.১০'s "নিলে কী হবে": tries any amount, saves nothing. */
export function WhatIf({ ownersCapital, others }: {
  ownersCapital: number; others: { contractId: string; capital: number; rate: Rate }[];
}) {
  const [amount, setAmount] = useState("200000");
  const [rate, setRate] = useState("50");
  const [profit, setProfit] = useState("10000");
  const [a, r, p] = [Number(amount), Number(rate), Number(profit)];
  const ok = ownersCapital > 0 && a > 0 && r >= 0 && r <= 100 && Number.isFinite(p);
  const out = ok
    ? whatIf({
        ownersCapital: toPaisa(ownersCapital), amount: toPaisa(a), monthlyProfit: toPaisa(p),
        rate: { of: "OWN", bps: Math.round(r * 100) },
        others: others.map((o) => ({ ...o, capital: toPaisa(o.capital) })),
      })
    : null;
  const box = (id: string, label: string, value: string, set: (v: string) => void, min?: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="number" min={min} step="0.01" value={value} onChange={(e) => set(e.target.value)} />
    </div>
  );
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        {box("wi-amount", "কত টাকা নেবেন", amount, setAmount, "0")}
        {box("wi-rate", "তাঁর অংশের লাভের কত %", rate, setRate, "0")}
        {box("wi-profit", "মাসে কত লাভ হতে পারে (লস হলে -)", profit, setProfit)}
      </div>
      {out ? (
        <FigureList>
          <FigureRow label={`তিনি পাবেন (ব্যবসার ${bn((out.shareBps / 100).toFixed(2))}% তাঁর টাকায়)`} value={fromPaisa(out.investor)} exact tone={toneForBalance(fromPaisa(out.investor))} />
          <FigureRow label="মালিকরা পাবেন" value={fromPaisa(out.owners)} exact tone={toneForBalance(fromPaisa(out.owners))} />
          <FigureRow label="টাকা না নিলে, একই লাভে মালিকরা পেতেন" value={fromPaisa(out.ownersBefore)} exact />
          {out.breakEven > BigInt(0) && (
            <FigureRow total label="মালিকদের আগের সমান পেতে মাসে লাভ লাগবে" value={fromPaisa(out.breakEven)} exact />
          )}
        </FigureList>
      ) : (
        <p className="text-sm text-muted-foreground">
          {ownersCapital > 0 ? "অঙ্কগুলো ঠিক করে দিন।" : "মালিকদের মূলধন শূন্য বা কম, তাই হিসাব করা যাচ্ছে না।"}
        </p>
      )}
      <p className="text-xs text-muted-foreground">এটা শুধু হিসাব করে দেখা, কিছু সেভ হয় না। লাভ হবেই এমন কথা নয়।</p>
    </div>
  );
}

export function OwnersCapitalForm({ slug, sheet, partners, undrawn }: {
  slug: string; sheet: CheckSheet; undrawn: number; partners: { id: string; name: string; due: number }[];
}) {
  const [kind, setKind] = useState("IN");
  return (
    <ActionForm action={(f) => changeOwnersCapital(slug, f)} submit="নতুন অনুপাত চালু করুন" confirm="আজ থেকে সবার অংশের অনুপাত বদলাবে। আগের হিসাব যেমন আছে তেমনই থাকবে।">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <PickBox
          name="kind" label="কী করবেন" value={kind} onChange={(e) => setKind(e.target.value)}
          options={[
            { value: "IN", label: "পার্টনার নতুন মূলধন দিচ্ছেন" },
            { value: "OUT", label: "পার্টনার মূলধন তুলছেন" },
            { value: "DUE_TO_CAPITAL", label: "পার্টনারের পাওনা মূলধন হবে" },
            { value: "CAPITALISE", label: "মালিকদের না-তোলা লাভ মূলধন হবে" },
          ]}
        />
        {kind !== "CAPITALISE" && (
          <PickBox
            name="partnerId" label="পার্টনার" required
            options={partners.map((p) => ({ value: p.id, label: p.due > 0 ? `${p.name} (পাওনা ${formatMoney(p.due)})` : p.name }))}
          />
        )}
        <NumberBox name="amount" label="কত টাকা" required hint={kind === "CAPITALISE" ? `না-তোলা লাভ ${formatMoney(undrawn, { exact: true })}` : undefined} />
      </div>
      <LongBox name="consent" label="সবার সম্মতি: কে, কবে, কীভাবে দিলেন" required />
      <CheckBoxes sheet={sheet} />
    </ActionForm>
  );
}

export function TagForms({ slug, entries, fixable }: {
  slug: string; fixable: FixableEntry[]; entries: { id: string; day: string; type: "IN" | "OUT"; amount: number; source: string }[];
}) {
  return (
    <ul className="divide-y">
      {entries.map((e) => <li key={e.id} className="py-3"><TagForm slug={slug} e={e} fixable={fixable} /></li>)}
    </ul>
  );
}

function TagForm({ slug, e, fixable }: { slug: string; fixable: FixableEntry[]; e: { id: string; day: string; type: "IN" | "OUT"; amount: number; source: string } }) {
  const [kind, setKind] = useState("");
  const kinds = e.type === "IN"
    ? ["OTHER_INCOME", "CORRECTION"]
    : ["EXPENSE", "OWNER_DRAW", "OWNER_SALARY", "OWNER_COST", "RELATED_PARTY", "CORRECTION"];
  return (
    <ActionForm action={(f) => tagEntry(slug, f)} submit="ধরন সেভ করুন" variant="outline">
      <input type="hidden" name="entity" value="TREASURY" />
      <input type="hidden" name="entityId" value={e.id} />
      <p className="text-sm">
        {bn(e.day)} · {e.source} · <span className="font-medium">{e.type === "IN" ? "ঢুকেছে" : "বেরিয়েছে"} {formatMoney(e.amount, { exact: true })}</span>
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <PickBox
          name="kind" label="এটা কী ছিল" required value={kind} onChange={(x) => setKind(x.target.value)}
          options={[{ value: "", label: "বাছুন", disabled: true }, ...kinds.map((k) => ({ value: k, label: TAG_LABEL[k] }))]}
        />
        {kind === "RELATED_PARTY" && <NumberBox name="marketPrice" label="সেদিনের বাজারদর" required />}
      </div>
      {kind === "CORRECTION" && <FixesPick entries={fixable} type={e.type} />}
    </ActionForm>
  );
}

type Marks = NonNullable<PoolScreen["marks"]>;

/** Goods or services bought from the owner's own side, or for the owner alone. */
export function MarkForms({ slug, marks }: { slug: string; marks: Marks }) {
  const [kind, setKind] = useState("RELATED_PARTY");
  const [picked, setPicked] = useState("");
  const [entity, id] = picked.split(":");
  const text = (r: Marks["rows"][number]) => `${bn(r.day)} · ${r.name} · ${formatMoney(r.amount, { exact: true })}`;
  return (
    <div className="space-y-3">
      {marks.marked.map((m) => (
        <div key={m.id} className="flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm">
          <span>
            {text(m)} · {TAG_LABEL[m.kind]}
            {m.marketPrice !== null && ` · বাজারদর ${formatMoney(m.marketPrice, { exact: true })}`}
          </span>
          <ActionForm action={(f) => tagEntry(slug, f)} submit="চিহ্ন তুলে নিন" variant="outline">
            <input type="hidden" name="entity" value={m.entity} />
            <input type="hidden" name="entityId" value={m.id} />
            <input type="hidden" name="kind" value="NONE" />
          </ActionForm>
        </div>
      ))}
      {marks.rows.length > 0 && (
        <ActionForm action={(f) => tagEntry(slug, f)} submit="চিহ্নিত করুন" variant="outline" done={() => setPicked("")}>
          <input type="hidden" name="entity" value={entity} />
          <input type="hidden" name="entityId" value={id ?? ""} />
          <div className="grid gap-3 sm:grid-cols-3">
            <PickBox
              name="entry" label="কোন কেনা বা খরচ" required value={picked} onChange={(x) => setPicked(x.target.value)}
              options={[{ value: "", label: "বাছুন", disabled: true }, ...marks.rows.map((r) => ({ value: `${r.entity}:${r.id}`, label: text(r) }))]}
            />
            <PickBox
              name="kind" label="এটা কী ছিল" value={kind} onChange={(x) => setKind(x.target.value)}
              options={["RELATED_PARTY", "OWNER_COST"].map((k) => ({ value: k, label: TAG_LABEL[k] }))}
            />
            {kind === "RELATED_PARTY" && <NumberBox name="marketPrice" label="পুরোটার সেদিনের বাজারদর" required />}
          </div>
          <p className="text-xs text-muted-foreground">
            বাজারদরের বেশি যা দেওয়া হয়েছে তা মালিকের, investor-দের লাভ থেকে কাটা যাবে না। মালের বেলায় যত পিস বিক্রি হবে, তত অংশ ফেরত আসবে।
          </p>
        </ActionForm>
      )}
    </div>
  );
}

export function DeliveryDays({ slug, orders, today }: { slug: string; orders: { id: string; label: string }[]; today: string }) {
  return (
    <div className="space-y-2">
      {orders.map((o) => (
        <Fold key={o.id} title={`অর্ডার ${o.label}`}>
          <ActionForm action={(f) => setDeliveredDay(slug, f)} submit="তারিখ সেভ করুন" variant="outline">
            <input type="hidden" name="orderId" value={o.id} />
            <TextBox name="day" type="date" max={today} label="কবে ডেলিভারি হয়েছে" required />
          </ActionForm>
        </Fold>
      ))}
    </div>
  );
}
