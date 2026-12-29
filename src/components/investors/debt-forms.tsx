"use client";

import { useState } from "react";
import Link from "next/link";
import {
  cancelDebt, makeDebtReady, moveInstalment, payDebt, receiveLoan, reopenDebt, saveDebt, signDebt, stockDebtGoods, takeStep, waiveDebt,
} from "@/server/actions/debts";
import { ActionForm, Fold, KindBadges, LongBox, NumberBox, PickBox, TextBox, TickBox } from "@/components/investors/bits";
import { PaperList, SignBoxes } from "@/components/investors/paper-steps";
import { FigureList, FigureRow } from "@/components/ui/figure-list";
import { Money } from "@/components/ui/money";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { badgesFor, bn } from "@/lib/investors/contract-kinds";
import { STEP_LABEL, installments } from "@/lib/investors/debt";
import type { DebtRow } from "@/lib/investors/debt-screen";
import type { Business } from "@/lib/investors/document";
import { fromPaisa, toPaisa } from "@/lib/investors/paisa";

const STATUS = { DRAFT: "খসড়া", READY: "সইয়ের জন্য তৈরি", SIGNED: "সই হয়েছে", OPEN: "চালু", CLOSED: "শোধ হয়েছে", CANCELLED: "বাতিল" } as const;
const MOVE = { RECEIVED: "ধার পাওয়া", REPAID: "শোধ", WAIVED: "ছাড়" } as const;
type Option = { value: string; label: string };

export function DebtForm({ slug, investorId, goods, today, d }: { slug: string; investorId: string; goods: Option[]; today: string; d?: DebtRow }) {
  const [kind, setKind] = useState<"MURABAHA" | "QARD">(d?.kind ?? "MURABAHA");
  const [cost, setCost] = useState(String(d?.cost ?? ""));
  const [profit, setProfit] = useState(String(d?.profit ?? ""));
  const [amount, setAmount] = useState(String(d?.kind === "QARD" ? d.amount : ""));
  const [count, setCount] = useState(String(d?.plan.length ?? 1));
  const total = kind === "QARD" ? Number(amount) : Number(cost) + Number(profit);
  const n = Number(count);
  const parts = total > 0 && Number.isInteger(n) && n >= 1 && n <= 120 ? installments(toPaisa(Math.round(total * 100) / 100), n) : [];
  const every = d && d.plan.length > 1 ? Math.round((Date.parse(d.plan[1].dueDay) - Date.parse(d.plan[0].dueDay)) / 86_400_000) : 30;
  return (
    <ActionForm action={(f) => saveDebt(slug, d?.id ?? null, f)} submit={d ? "খসড়া সেভ করুন" : "খসড়া বানান"} done="খসড়া সেভ হয়েছে">
      <input type="hidden" name="investorId" value={investorId} />
      <div className="grid gap-3 sm:grid-cols-2">
        {d ? <input type="hidden" name="kind" value={kind} /> : (
          <PickBox
            name="kind" label="কীভাবে" value={kind} onChange={(e) => setKind(e.target.value as "QARD")}
            options={[{ value: "MURABAHA", label: "মুরাবাহা: তিনি মাল কিনে বাকিতে বেচবেন" }, { value: "QARD", label: "কর্জে হাসানা: সুদমুক্ত ধার" }]}
          />
        )}
        {kind === "QARD" ? (
          <NumberBox name="amount" label="কত টাকা ধার" hint="ঠিক এতটাই ফেরত যাবে" value={amount} onChange={(e) => setAmount(e.target.value)} required />
        ) : (
          <>
            <PickBox name="productVariantId" label="কোন পণ্য" options={goods} defaultValue={d?.productVariantId ?? undefined} required />
            <NumberBox name="quantity" label="কত পিস" step="1" min="1" defaultValue={d?.quantity ?? undefined} required />
            <NumberBox name="cost" label="অর্থদাতার কেনা দাম (সব মিলিয়ে)" value={cost} onChange={(e) => setCost(e.target.value)} required />
            <NumberBox name="profit" label="তাঁর লাভ (টাকায়, % নয়)" value={profit} onChange={(e) => setProfit(e.target.value)} required />
          </>
        )}
        <NumberBox name="count" label="কত কিস্তিতে শোধ" step="1" min="1" max="120" value={count} onChange={(e) => setCount(e.target.value)} required />
        <TextBox name="firstDue" type="date" label="প্রথম কিস্তির তারিখ" defaultValue={d?.plan[0]?.dueDay ?? today} required />
        <NumberBox name="everyDays" label="কত দিন পর পর" step="1" min="1" max="365" defaultValue={every} required />
        <TextBox name="note" label="নোট" defaultValue={d?.note ?? ""} />
      </div>
      {parts.length > 0 && (
        <FigureList className="rounded-lg border p-3">
          <FigureRow label="মোট দেনা" value={fromPaisa(parts.reduce((s, x) => s + x))} exact />
          <FigureRow label={`প্রতি কিস্তি (${bn(n)}টি)`} value={fromPaisa(parts[0])} exact sub hint={parts.at(-1) !== parts[0] ? "শেষ দিকের কিস্তি এক পয়সা কম" : undefined} />
        </FigureList>
      )}
    </ActionForm>
  );
}

const BEFORE_SALE = ["requestedDay", "boughtDay", "possessedDay"];

export function DebtCard({ slug, d, goods, business, today, canManage, first, named }: {
  slug: string; d: DebtRow; goods: Option[]; business: Business; today: string; canManage: boolean; first: boolean; named?: boolean;
}) {
  const ended = d.status === "CLOSED" || d.status === "CANCELLED";
  const waiting = d.kind === "MURABAHA" && d.status === "DRAFT" && !!d.next && BEFORE_SALE.includes(d.next);
  return (
    <div className="space-y-3 rounded-xl border p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex flex-wrap items-center gap-2">
          {named && <Link href={`/${slug}/investors/${d.investorId}`} className="font-medium underline">{d.lender}</Link>}
          <span className="font-medium">{d.number}</span>
          <KindBadges badges={badgesFor([{ kind: d.kind, ended }])} />
          <span className="text-muted-foreground">{STATUS[d.status]}</span>
        </span>
        <Link href={`/${slug}/investors/debts/${d.id}`} className="underline">হিসাবের কাগজ</Link>
      </div>
      <FigureList>
        {d.kind === "MURABAHA" && <FigureRow label="অর্থদাতার কেনা দাম" value={d.cost!} exact sub hint={d.goods ? `${d.goods} · ${bn(d.quantity ?? 0)} পিস` : undefined} />}
        {d.kind === "MURABAHA" && <FigureRow label="তাঁর লাভ" value={d.profit!} exact sub />}
        <FigureRow label="মোট দেনা" value={d.amount} exact />
        {(d.status === "OPEN" || d.status === "CLOSED") && <FigureRow label="বাকি" value={d.left} exact total tone={d.left > 0 ? "negative" : "neutral"} />}
      </FigureList>
      {d.kind === "MURABAHA" && d.status !== "CANCELLED" && (
        <ol className="space-y-1">
          {d.steps.map((s, i) => (
            <li key={s.step} className={s.day ? "" : "text-muted-foreground"}>
              {bn(i + 1)}. {STEP_LABEL[s.step]}{s.day ? ` · ${bn(s.day)}` : s.step === d.next ? " · এখন এই ধাপ" : ""}
            </li>
          ))}
        </ol>
      )}
      {d.reason && <p className="text-muted-foreground">বাতিলের কারণ: {d.reason}</p>}

      {canManage && waiting && (
        <ActionForm action={(f) => takeStep(slug, d.id, f)} submit="তারিখ লিখুন">
          <input type="hidden" name="step" value={d.next!} />
          <TextBox name="day" type="date" label={`${STEP_LABEL[d.next!]}: কবে`} defaultValue={today} max={today} required />
        </ActionForm>
      )}
      {canManage && d.status === "DRAFT" && !waiting && (
        <ActionForm action={(f) => makeDebtReady(slug, d.id, f)} submit="চুক্তিপত্র তৈরি করুন" confirm="চুক্তিপত্রের লেখা তালাবদ্ধ হবে। পরে কিছু বদলাতে হলে আবার সই লাগবে।">
          <div className="grid gap-3 sm:grid-cols-2">
            <TextBox name="signer" label="ব্যবসার পক্ষে কে সই করবেন" defaultValue={business.signer} required />
            <TextBox name="signerRole" label="তাঁর পদবি" defaultValue={business.signerRole} required />
            <TextBox name="phone" label="ব্যবসার ফোন" defaultValue={business.phone} required />
            <TextBox name="address" label="ব্যবসার ঠিকানা" defaultValue={business.address} required />
          </div>
          {first && <TickBox name="understood" required label="বুঝেছি: এই নমুনা এখনো আইনজীবী ও আলেমকে দেখানো হয়নি।" />}
        </ActionForm>
      )}
      {canManage && d.status === "DRAFT" && <Fold title="খসড়া বদলান"><DebtForm slug={slug} investorId={d.investorId} goods={goods} today={today} d={d} /></Fold>}
      {canManage && d.status === "READY" && (
        <ActionForm action={(f) => signDebt(slug, d.id, f)} submit={d.kind === "MURABAHA" ? "সই হয়েছে, মাল কেনা হলো" : "সই হয়েছে"}><SignBoxes today={today} /></ActionForm>
      )}
      {canManage && d.status === "SIGNED" && d.kind === "MURABAHA" && (
        <ActionForm action={(f) => stockDebtGoods(slug, d.id, f)} submit="স্টকে তুলুন" confirm="মাল পুরো বাকির দামে স্টকে উঠবে আর দেনা শুরু হবে। অর্থদাতার লাভ মালের দামেই আছে, আলাদা খরচ লিখবেন না।">
          <div className="grid gap-3 sm:grid-cols-2">
            <TextBox name="day" type="date" label="কবে স্টকে উঠল" defaultValue={today} max={today} required />
            <NumberBox name="salePrice" label="প্রতি পিস বেচার দাম (ঐচ্ছিক)" />
          </div>
        </ActionForm>
      )}
      {canManage && d.status === "SIGNED" && d.kind === "QARD" && (
        <ActionForm action={(f) => receiveLoan(slug, d.id, f)} submit="টাকা পেয়েছি" confirm="টাকা ট্রেজারিতে জমা হবে, আর সমান দেনা লেখা হবে।">
          <div className="grid gap-3 sm:grid-cols-2">
            <TextBox name="date" type="date" label="কবে" defaultValue={today} max={today} required />
            <TextBox name="method" label="কীভাবে (নগদ, ব্যাংক)" />
          </div>
        </ActionForm>
      )}

      {(d.status === "OPEN" || d.status === "CLOSED") && (
        <Table>
          <TableHeader><TableRow><TableHead>কিস্তি</TableHead><TableHead className="text-right">টাকা</TableHead><TableHead className="text-right">মিটেছে</TableHead><TableHead className="text-right">বাকি</TableHead></TableRow></TableHeader>
          <TableBody>
            {d.plan.map((x, i) => (
              <TableRow key={x.id}>
                <TableCell>{bn(i + 1)} · {bn(x.dueDay)}{x.left > 0 && x.dueDay < today && <span className="ml-1 text-destructive">দেরি</span>}</TableCell>
                <TableCell className="text-right"><Money value={x.amount} exact /></TableCell>
                <TableCell className="text-right"><Money value={x.paid} exact /></TableCell>
                <TableCell className="text-right"><Money value={x.left} exact /></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {canManage && d.status === "OPEN" && (
        <>
          <ActionForm action={(f) => payDebt(slug, d.id, f)} submit="শোধ করুন" confirm="টাকা ট্রেজারি থেকে যাবে, দেনা সমান কমবে।" key={`pay-${d.left}`}>
            <input type="hidden" name="seen" value={d.left} />
            <div className="grid gap-3 sm:grid-cols-3">
              <NumberBox name="amount" label="কত টাকা" max={d.left} defaultValue={d.plan.find((x) => x.left > 0)?.left} required />
              <TextBox name="date" type="date" label="কবে" defaultValue={today} max={today} required />
              <TextBox name="method" label="কীভাবে" />
            </div>
          </ActionForm>
          <Fold title="অর্থদাতা নিজে ছাড় দিলে">
            <ActionForm action={(f) => waiveDebt(slug, d.id, f)} submit="ছাড় লিখুন" key={`waive-${d.left}`}>
              <input type="hidden" name="seen" value={d.left} />
              <NumberBox name="amount" label="কত টাকা ছাড়" max={d.left} required />
              <LongBox name="note" label="কবে, কীভাবে জানালেন" required />
            </ActionForm>
          </Fold>
          <Fold title="কিস্তির তারিখ বদলান">
            <div className="space-y-3">
              {d.plan.filter((x) => x.left > 0).map((x) => (
                <ActionForm key={x.id} action={(f) => moveInstalment(slug, x.id, f)} submit="তারিখ বদলান" variant="outline">
                  <TextBox name="dueDay" type="date" min={today} defaultValue={x.dueDay} label={`${bn(x.dueDay)}-এর কিস্তি, নতুন তারিখ`} hint="টাকার অঙ্ক একই থাকবে" required />
                </ActionForm>
              ))}
            </div>
          </Fold>
        </>
      )}
      {d.moves.length > 0 && (
        <ul className="space-y-1">
          {d.moves.map((m) => <li key={m.id}>{bn(m.day)} · {MOVE[m.type]} · <Money value={m.amount} exact />{m.note && <span className="text-muted-foreground"> · {m.note}</span>}</li>)}
        </ul>
      )}
      <PaperList slug={slug} investorId={d.investorId} papers={d.papers} today={today} canManage={canManage} />
      {canManage && ["DRAFT", "READY", "SIGNED"].includes(d.status) && (
        <Fold title="আরও">
          <div className="space-y-3">
            {d.status !== "DRAFT" && !(d.kind === "MURABAHA" && d.status === "SIGNED") && <ActionForm action={() => reopenDebt(slug, d.id)} submit="আবার খসড়া করুন" variant="outline" confirm="সই বাতিল হবে, নতুন করে সই লাগবে।" />}
            <ActionForm action={(f) => cancelDebt(slug, d.id, f)} submit="বাতিল করুন" variant="outline"><TextBox name="reason" label="কেন বাতিল" required /></ActionForm>
          </div>
        </Fold>
      )}
    </div>
  );
}
