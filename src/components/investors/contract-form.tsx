"use client";

import { useState } from "react";
import { saveContract } from "@/server/actions/investors";
import { ActionForm, LongBox, NumberBox, PickBox, TextBox, TickBox } from "@/components/investors/bits";
import { CONTRACT_KIND_INFO, PAYOUT_MODE_LABEL, bn } from "@/lib/investors/contract-kinds";
import { DEFAULT_TERMS, addDays, cycleDates, type PayoutMode, type TermSettings } from "@/lib/investors/contract-rules";
import { entitlement } from "@/lib/investors/entitlement";
import { fromPaisa, toPaisa } from "@/lib/investors/paisa";
import { formatMoney } from "@/lib/money";

export type EditableContract = {
  id: string; kind: string; capital: number; ratePercent: number; termDays: number;
  investorWorks: boolean; extraTerms: string | null; terms: TermSettings;
};

/** The boxes in ৩.১৫, with their defaults filled in. */
export function TermsBoxes({ terms, mode, setMode, fixed, batch }: {
  terms: TermSettings; mode: PayoutMode; setMode: (m: PayoutMode) => void; fixed?: boolean;
  /** A batch ends when its goods are sold: nothing about leaving early to set. */
  batch?: boolean;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <NumberBox name="settlementEveryDays" label="কত দিন পর পর হিসাব" step="1" min="7" max="366" defaultValue={terms.settlementEveryDays} required />
      <PickBox
        name="payoutMode" label="হিসাবের পর লাভ" value={mode} onChange={(e) => setMode(e.target.value as PayoutMode)}
        options={Object.entries(PAYOUT_MODE_LABEL).filter(([v]) => !batch || v !== "REINVEST").map(([value, label]) => ({ value, label }))}
      />
      {mode === "ACCUMULATE" && (
        <NumberBox name="payoutEveryDays" label="জমা লাভ কত দিন পর দেওয়া" step="1" defaultValue={terms.payoutEveryDays} required />
      )}
      {!batch && <NumberBox name="lockInDays" label="কত দিন টাকা তোলা যাবে না" step="1" defaultValue={terms.lockInDays} required />}
      {!batch && <NumberBox name="exitNoticeDays" label="তোলার কত দিন আগে জানাতে হবে" step="1" defaultValue={terms.exitNoticeDays} required />}
      <NumberBox name="exitPayWithinDays" label="কত দিনের মধ্যে শোধ" step="1" min="1" defaultValue={terms.exitPayWithinDays} required />
      {!batch && <PickBox
        name="exitRoute" label="টাকা তোলার পথ" defaultValue={terms.exitRoute}
        options={[
          { value: "CASH_OR_SELL", label: "নগদে, না কুলালে মাল বেচে ধাপে ধাপে" },
          { value: "FIXED_INSTALMENTS", label: "ঠিক করা মূল্যে কিস্তিতে" },
        ]}
      />}
      <NumberBox name="disputeDays" label="আপত্তির সময় (দিন)" step="1" min="1" max="30" defaultValue={terms.disputeDays} required />
      {!fixed && !batch && (
        <NumberBox
          name="shareToleranceBps" label="অংশ বদলের সীমা (১০০ = ১%)" step="1" max="500" defaultValue={terms.shareToleranceBps} required
          hint="সই করা অংশ থেকে এর বেশি নড়লে আবার সই লাগবে"
        />
      )}
    </div>
  );
}

export function ContractForm({ slug, investorId, today, ownersCapital, others, contract, onDone, batchOn, musharakaOn }: {
  /** Whether contracts on a single batch are switched on. */
  batchOn?: boolean;
  /** Whether partnership and shares are switched on. */
  musharakaOn?: boolean;
  slug: string; investorId: string; today: string;
  /** What the owners have in the business, for the example. Null if unknown. */
  ownersCapital: number | null;
  /** Capital of the investors already in. */
  others: number;
  contract?: EditableContract;
  onDone?: () => void;
}) {
  const t = contract?.terms ?? DEFAULT_TERMS;
  const [kind, setKind] = useState(contract?.kind ?? "POOL_MUDARABA");
  const [capital, setCapital] = useState(String(contract?.capital ?? ""));
  const [rate, setRate] = useState(String(contract?.ratePercent ?? 50));
  const [term, setTerm] = useState(String(contract?.termDays ?? 365));
  const [every, setEvery] = useState(t.settlementEveryDays);
  const [mode, setMode] = useState<PayoutMode>(t.payoutMode);

  const batch = kind === "BATCH_MUDARABA";
  const off = (k: string) => k !== contract?.kind && ((k === "BATCH_MUDARABA" && !batchOn) || (k === "MUSHARAKA" && !musharakaOn));
  const amount = Number(capital);
  // Goods of their own: nobody else's capital comes into it.
  const total = batch ? amount : ownersCapital === null ? null : ownersCapital + others + amount;
  const example = (profit: number) => {
    if (!total || !(amount > 0) || !(Number(rate) >= 0) || Number(rate) > 100) return null;
    const mine = fromPaisa(
      entitlement(
        {
          capital: toPaisa(amount), totalCapital: toPaisa(total),
          rate: { of: kind === "MUSHARAKA" ? "TOTAL" : "OWN", bps: Math.round(Number(rate) * 100) },
        },
        toPaisa(profit),
      ),
    );
    return { mine, rest: profit - mine };
  };
  const sample = batch ? Math.min(50000, Math.floor(amount / 2)) : 50000;
  const said = bn(sample.toLocaleString("en-IN"));
  const [win, lose] = [example(sample), example(-sample)];
  const days = Number(term);
  const dates =
    Number.isInteger(days) && days >= 7 && Number.isInteger(every) && every >= 7
      ? cycleDates(today, addDays(today, days), every)
      : [];

  return (
    <ActionForm
      action={(f) => saveContract(slug, contract?.id ?? null, f)}
      submit={contract ? "খসড়া সেভ করুন" : "খসড়া চুক্তি তৈরি করুন"}
      done={() => onDone?.()}
    >
      <input type="hidden" name="investorId" value={investorId} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <PickBox
          name="kind" label="ধরন" value={kind} onChange={(e) => setKind(e.target.value)}
          hint={CONTRACT_KIND_INFO[kind as "POOL_MUDARABA"].hint}
          options={(["POOL_MUDARABA", "MUSHARAKA", "BATCH_MUDARABA"] as const).map((k) => ({
            value: k, disabled: off(k),
            label: CONTRACT_KIND_INFO[k].label + (off(k) ? " (সেটিং থেকে চালু করুন)" : ""),
          }))}
        />
        <NumberBox name="capital" label="কত টাকা" value={capital} onChange={(e) => setCapital(e.target.value)} required />
        <NumberBox
          name="ratePercent" value={rate} onChange={(e) => setRate(e.target.value)} max="100" required
          label={kind === "MUSHARAKA" ? "ব্যবসার মোট লাভের কত %" : batch ? "চালানের লাভের কত %" : "তাঁর অংশের লাভের কত %"}
        />
        <NumberBox name="termDays" label="মেয়াদ (দিন)" step="1" min="7" value={term} onChange={(e) => setTerm(e.target.value)} required />
        {kind === "MUSHARAKA" && <TickBox name="investorWorks" label="তিনি নিজেও ব্যবসায় কাজ করবেন" defaultChecked={contract?.investorWorks} />}
      </div>
      <div onChange={(e) => {
        const el = e.target as unknown as HTMLInputElement;
        if (el.name === "settlementEveryDays") setEvery(Number(el.value));
      }}>
        <TermsBoxes terms={t} mode={batch && mode === "REINVEST" ? "PAY_EACH" : mode} setMode={setMode} batch={batch} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-lg bg-muted/50 p-3 text-sm">
          <p className="font-medium">উদাহরণ</p>
          {win && lose && total ? (
            <ul className="mt-1 space-y-1 text-muted-foreground">
              {!batch && <li>তাঁর অংশ {bn(((amount / total) * 100).toFixed(2))}%</li>}
              <li>{batch && "চালানে "}{said} লাভ হলে: তিনি {formatMoney(win.mine)}, {batch ? "ব্যবসা" : "বাকি সবাই"} {formatMoney(win.rest)}</li>
              <li>{batch && "চালানে "}{said} লস হলে: তাঁর {formatMoney(lose.mine)}, {batch ? "ব্যবসার" : "বাকি সবার"} {formatMoney(lose.rest)}</li>
            </ul>
          ) : (
            <p className="mt-1 text-muted-foreground">টাকার অঙ্ক দিলে এখানে লাভ-লসের উদাহরণ দেখাবে।</p>
          )}
        </div>
        <div className="rounded-lg bg-muted/50 p-3 text-sm">
          <p className="font-medium">আজ টাকা এলে হিসাবের দিনগুলো</p>
          <p className="mt-1 text-muted-foreground">
            {dates.slice(0, 12).map(bn).join(" · ")}
            {dates.length > 12 && ` … মোট ${bn(dates.length)}টি`}
          </p>
        </div>
      </div>
      <LongBox
        name="extraTerms" label="বাড়তি শর্ত (না থাকলে ফাঁকা)" defaultValue={contract?.extraTerms ?? ""}
        hint="লাভ বা আসল টাকা ফেরতের নিশ্চয়তা লেখা যাবে না"
      />
    </ActionForm>
  );
}

export type InvestorDetails = {
  name: string; phone: string | null; statementTo: string | null; nomineeName: string | null;
  nomineeRelation: string | null; notes: string | null;
  fatherName: string | null; address: string | null; nationalId: string | null;
  /** Stored, but today's key can't open it. */
  lost?: { fatherName: boolean; address: boolean; nationalId: boolean };
};

const LOST = "আগের লেখা পড়া যাচ্ছে না (চাবি বদলেছে)। খালি রাখলে আগেরটাই থাকবে, নতুন লিখলে বদলাবে।";

export function InvestorBoxes({ v }: { v?: InvestorDetails }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <TextBox name="name" label="নাম" defaultValue={v?.name} required />
      <TextBox name="phone" label="ফোন" defaultValue={v?.phone ?? ""} />
      <TextBox name="statementTo" label="হিসাব পাঠানোর নম্বর বা ইমেইল" defaultValue={v?.statementTo ?? ""} />
      <TextBox name="fatherName" label="পিতা বা মাতার নাম" defaultValue={v?.fatherName ?? ""} hint={v?.lost?.fatherName ? LOST : undefined} />
      <TextBox name="nationalId" label="পরিচয়পত্রের নম্বর" defaultValue={v?.nationalId ?? ""} autoComplete="off" hint={v?.lost?.nationalId ? LOST : undefined} />
      <TextBox name="address" label="ঠিকানা" defaultValue={v?.address ?? ""} hint={v?.lost?.address ? LOST : undefined} />
      <TextBox name="nomineeName" label="মনোনীত ব্যক্তি" defaultValue={v?.nomineeName ?? ""} />
      <TextBox name="nomineeRelation" label="সম্পর্ক" defaultValue={v?.nomineeRelation ?? ""} />
      <LongBox name="notes" label="নোট" defaultValue={v?.notes ?? ""} />
    </div>
  );
}
