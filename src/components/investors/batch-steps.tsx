"use client";

import { useState } from "react";
import { addBatchCost, buyForBatch, coverNegligence, endBatch, removeBatchCost, removeLot } from "@/server/actions/investment-lots";
import { ActionForm, Fold, LongBox, NumberBox, PickBox, TextBox } from "@/components/investors/bits";
import { FigureList, FigureRow } from "@/components/ui/figure-list";
import { Money } from "@/components/ui/money";
import { toDhakaInputValue } from "@/lib/dhaka-time";
import { formatMoney, toneForBalance } from "@/lib/money";
import { bn } from "@/lib/investors/contract-kinds";
import { PROFIT_LINE_LABEL } from "@/lib/investors/labels";
import type { BatchScreen } from "@/lib/investors/batch-cycle";

export type Choice = { value: string; label: string };
type Goods = { purchaseId: string; name: string; day: string; unitCost: number; amount: number; bought: number; sold: number; onWay: number; lost: number; given: number; left: number };

/** Where every piece of a batch has gone. */
export function GoodsTable({ goods, action }: { goods: Goods[]; action?: (g: Goods) => React.ReactNode }) {
  if (!goods.length) return <p className="text-sm text-muted-foreground">এখনো কোনো মাল কেনা হয়নি।</p>;
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-xs text-muted-foreground">
            {["মাল", "কেনা", "বিক্রি", "পথে", "নষ্ট/হারানো", "সরানো", "আছে", "তাঁর টাকা"].map((h, i) => (
              <th key={h} className={`px-3 py-2 font-medium ${i ? "text-right" : "text-left"}`}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {goods.map((g) => (
            <tr key={g.purchaseId} className="border-b last:border-0">
              <td className="px-3 py-2">
                {g.name}
                <span className="block text-xs text-muted-foreground">{bn(g.day)} · প্রতিটি <Money value={g.unitCost} exact /></span>
                {action?.(g)}
              </td>
              {[g.bought, g.sold, g.onWay, g.lost, g.given, g.left].map((n, i) => <td key={i} className="px-3 py-2 text-right tabular-nums">{bn(n)}</td>)}
              <td className="px-3 py-2 text-right"><Money value={g.amount} exact /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A batch contract's goods, costs and result, and what can be done with them. */
export function BatchPanel({ slug, contractId, batch, live, goods, suppliers }: {
  slug: string; contractId: string; batch: BatchScreen; live: boolean; goods: Choice[]; suppliers: Choice[];
}) {
  const removable = new Set(batch.goods.filter((g) => g.removable).map((g) => g.purchaseId));
  const left = batch.goods.filter((g) => g.left > 0);
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">চালানের মাল</p>
      <GoodsTable
        goods={batch.goods}
        action={live ? (g) => removable.has(g.purchaseId) && (
          <ActionForm
            action={() => removeLot(slug, contractId, g.purchaseId)} submit="ভুল হয়েছে, সরান" variant="outline" className="mt-1"
            confirm={`${g.name}, ${bn(g.bought)}টি কেনার এন্ট্রি মুছে যাবে, আর টাকা ট্রেজারিতে ফিরবে।`}
          />
        ) : undefined}
      />
      <FigureList className="rounded-lg border p-3">
        <FigureRow label="মাল কেনার বাকি টাকা" value={batch.free} exact />
        {batch.lines.map((l) => <FigureRow key={l.key} label={PROFIT_LINE_LABEL[l.key] ?? l.key} value={l.amount} exact signed />)}
        <FigureRow
          total label="চালানের লাভ-লস, শেষ হওয়া অর্ডারে" value={batch.profit} exact signed tone={toneForBalance(batch.profit)}
          hint={batch.running ? `${bn(batch.running)}টি অর্ডার এখনো চলছে, এখানে ধরা হয়নি` : undefined}
        />
      </FigureList>
      {batch.problems.map((x) => <p key={x} className="rounded-lg border border-destructive/40 p-3 text-sm">{x}</p>)}
      {batch.costs.length > 0 && (
        <ul className="space-y-2 rounded-lg border p-3 text-sm">
          {batch.costs.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-3">
              <span>{bn(c.day)} · {c.kind === "COST" ? "চালানে ধরা খরচ" : "ব্যবসার অবহেলা, পুষিয়ে দেওয়া"}: {c.note} · <Money value={c.amount} exact /></span>
              {live && c.removable && <ActionForm action={() => removeBatchCost(slug, contractId, c.id)} submit="সরান" variant="outline" confirm="এই অঙ্ক আর চালানের হিসাবে থাকবে না।" />}
            </li>
          ))}
        </ul>
      )}
      {live && (
        <div className="space-y-2">
          {batch.free > 0 && <Fold title="চালানের মাল কিনুন" open={batch.goods.length === 0}><BuyForm {...{ slug, contractId, batch, goods, suppliers }} /></Fold>}
          {batch.sources.length > 0 && (
            <Fold title="চালানে বিজ্ঞাপন বা বিশেষ খরচ ধরুন">
              <ActionForm action={(f) => addBatchCost(slug, contractId, f)} submit="খরচ ধরুন">
                <div className="grid gap-3 sm:grid-cols-2">
                  <PickBox
                    name="source" label="খাতার কোন খরচ" required
                    options={[{ value: "", label: "বাছুন" }, ...batch.sources.map((s) => ({ value: `${s.entity}:${s.id}`, label: `${bn(s.day)} · ${s.label} · ${formatMoney(s.left)}` }))]}
                  />
                  <NumberBox name="amount" label="কত টাকা এই চালানে" required />
                  <TextBox name="note" label="চুক্তির কোন শর্তে" required />
                </div>
                <p className="text-xs text-muted-foreground">নতুন টাকা যায় না। আগে লেখা খরচের কতটুকু এই চালান বহন করবে, শুধু সেটা। চুক্তিতে লেখা না থাকলে ধরবেন না।</p>
              </ActionForm>
            </Fold>
          )}
          <Fold title="ব্যবসার অবহেলার লস পুষিয়ে দিন">
            <ActionForm action={(f) => coverNegligence(slug, contractId, f)} submit="পুষিয়ে দিন" confirm="এই লস মালিকদের হবে, investor-এর নয়।">
              <div className="grid gap-3 sm:grid-cols-2">
                <NumberBox name="amount" label="কত টাকার লস" required />
                <TextBox name="note" label="কী হয়েছিল" required />
              </div>
            </ActionForm>
          </Fold>
          {batch.running === 0 && (
            <Fold title="চালান শেষ করুন">
              <ActionForm action={(f) => endBatch(slug, contractId, f)} submit="শেষ হিসাব করুন" confirm="শেষ হিসাব তালাবদ্ধ হবে। বাকি মাল ব্যবসার হবে, আর তাঁর পাওনা ঠিক হয়ে যাবে।">
                {left.length > 0 && (
                  <>
                    <p className="text-sm">যে মাল রয়ে গেছে, ব্যবসা আজকের বাজারদরে কিনে নেবে। দাম আজই দুই পক্ষ মিলে ঠিক করুন।</p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {left.map((g) => (
                        <NumberBox
                          key={g.purchaseId} name={`price:${g.purchaseId}`} required
                          label={`${g.name}: ${bn(g.left)}টি, প্রতিটির দাম`} hint={`কেনা ছিল ${formatMoney(g.unitCost, { exact: true })}`}
                        />
                      ))}
                    </div>
                  </>
                )}
                <LongBox name="consent" label="শেষ হিসাব ও দামে দুই পক্ষের সম্মতি: কবে, কীভাবে" required />
              </ActionForm>
            </Fold>
          )}
        </div>
      )}
    </div>
  );
}

function BuyForm({ slug, contractId, batch, goods, suppliers }: { slug: string; contractId: string; batch: BatchScreen; goods: Choice[]; suppliers: Choice[] }) {
  const [now] = useState(() => toDhakaInputValue(new Date()));
  const [quantity, setQuantity] = useState("");
  const [cost, setCost] = useState("");
  const total = Math.round(Number(quantity) * Number(cost) * 100) / 100 || 0;
  return (
    <ActionForm
      action={(f) => buyForBatch(slug, contractId, f)} submit="মাল কিনুন" confirm="মাল স্টকে উঠবে আর টাকা ট্রেজারি থেকে বেরিয়ে যাবে।"
      done={() => { setQuantity(""); setCost(""); }}
    >
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <PickBox name="productVariantId" label="পণ্য" required options={[{ value: "", label: "বাছুন" }, ...goods]} />
        <NumberBox name="quantity" label="কতটি" step="1" min="1" value={quantity} onChange={(e) => setQuantity(e.target.value)} required />
        <NumberBox name="unitCost" label="প্রতিটির কেনা দাম" value={cost} onChange={(e) => setCost(e.target.value)} required />
        <NumberBox name="salePrice" label="বিক্রির দাম (না দিলেও হবে)" />
        <PickBox name="supplierId" label="সরবরাহকারী" options={[{ value: "", label: "লেখা নেই" }, ...suppliers]} />
        <TextBox name="date" label="কবে" type="datetime-local" defaultValue={now} required />
        <TextBox name="expiryDate" label="মেয়াদ শেষের তারিখ (থাকলে)" type="date" />
        {batch.others.map((o) => (
          <NumberBox key={o.id} name={`with:${o.id}`} label={`${o.label}-এর টাকা (না থাকলে ফাঁকা)`} max={o.free} hint={`কেনার বাকি টাকা ${formatMoney(o.free, { exact: true })}`} />
        ))}
      </div>
      <p className="text-sm">মোট {formatMoney(total, { exact: true })}, এই চুক্তিতে কেনার বাকি টাকা {formatMoney(batch.free, { exact: true })}</p>
    </ActionForm>
  );
}
