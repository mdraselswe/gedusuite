"use client";

import { useState } from "react";
import Link from "next/link";
import { cancelContract, receiveMoney, reopenContract, returnHeldMoney, signContract } from "@/server/actions/investors";
import { ActionForm, Fold, KindBadges, NumberBox, TextBox } from "@/components/investors/bits";
import { ContractForm, type EditableContract } from "@/components/investors/contract-form";
import { PaperList, SignBoxes, type PaperRow } from "@/components/investors/paper-steps";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Money } from "@/components/ui/money";
import { toDhakaInputValue } from "@/lib/dhaka-time";
import { CONTRACT_STATUS_LABEL, PAYOUT_MODE_LABEL, badgesFor, bn } from "@/lib/investors/contract-kinds";
import type { ContractRow } from "@/lib/investors/load";

export type ContractCardData = ContractRow & {
  held: number;
  /** Promised and not yet received. */
  left: number;
  editable: EditableContract;
  papers: PaperRow[];
};

export function MoneyBoxes({ max, label = "কত টাকা", defaultAmount }: { max?: number; label?: string; defaultAmount?: number }) {
  const [now] = useState(() => toDhakaInputValue(new Date()));
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <NumberBox name="amount" label={label} max={max} defaultValue={defaultAmount} required />
      <TextBox name="date" label="কবে" type="datetime-local" defaultValue={now} required />
      <TextBox name="method" label="কীভাবে (ব্যাংক, বিকাশ, নগদ)" />
      <TextBox name="note" label="নোট" />
    </div>
  );
}

export function ContractCard({ slug, investorId, c, canManage, today, ownersCapital, others, children }: {
  slug: string; investorId: string; c: ContractCardData; canManage: boolean; today: string;
  ownersCapital: number | null; others: number; children?: React.ReactNode;
}) {
  const facts: [string, React.ReactNode][] = [
    ["টাকা", <Money key="m" value={c.capital} />],
    [c.kind === "BATCH_MUDARABA" ? "চালানের লাভের ভাগ" : c.rate.of === "TOTAL" ? "মোট লাভের ভাগ" : "নিজের অংশের লাভের ভাগ", `${bn(c.rate.bps / 100)}%`],
    ["মেয়াদ", c.startDay && c.endDay ? `${bn(c.startDay)} থেকে ${bn(c.endDay)}` : `${bn(c.termDays)} দিন`],
    ["হিসাব", `${bn(c.editable.terms.settlementEveryDays)} দিন পর পর`],
    ["লাভ", PAYOUT_MODE_LABEL[c.editable.terms.payoutMode]],
    ["আগে তোলা", c.kind === "BATCH_MUDARABA" ? "চালানের সব অর্ডার শেষ হলে" : `${bn(c.editable.terms.lockInDays)} দিন পর, ${bn(c.editable.terms.exitNoticeDays)} দিন আগে জানিয়ে`],
  ];
  if (c.held > 0) facts.push(["আমানত, এখনো খাটছে না", <Money key="h" value={c.held} />]);

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center gap-2 space-y-0">
        <CardTitle className="text-base">{c.number}</CardTitle>
        <KindBadges badges={badgesFor([{ kind: c.kind, ended: c.status === "CLOSED" as string || c.status === "CANCELLED" as string }])} />
        <Badge variant="outline">{CONTRACT_STATUS_LABEL[c.status]}</Badge>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt className="text-xs text-muted-foreground">{k}</dt>
              <dd className="font-medium">{v}</dd>
            </div>
          ))}
        </dl>
        {children}
        <PaperList slug={slug} investorId={investorId} papers={c.papers} today={today} canManage={canManage} />
        {canManage && <Steps {...{ slug, investorId, c, today, ownersCapital, others }} />}
      </CardContent>
    </Card>
  );
}

function Steps({ slug, investorId, c, today, ownersCapital, others }: {
  slug: string; investorId: string; c: ContractCardData; today: string; ownersCapital: number | null; others: number;
}) {
  const status = c.status as string;
  return (
    <div className="space-y-2">
      {status === "DRAFT" && (
        <Link href={`/${slug}/investors/${investorId}/contract/${c.id}`} className={buttonVariants({ size: "sm" })}>
          চুক্তিপত্র দেখুন ও সইয়ের জন্য তৈরি করুন
        </Link>
      )}
      {status === "DRAFT" && (
        <Fold title="খসড়া বদলান">
          <ContractForm slug={slug} investorId={investorId} today={today} ownersCapital={ownersCapital} others={others} contract={c.editable} />
        </Fold>
      )}
      {status === "READY" && (
        <Fold title="সই হয়েছে" open>
          <ActionForm action={(f) => signContract(slug, c.id, f)} submit="সইয়ের তথ্য সেভ করুন">
            <SignBoxes today={today} />
          </ActionForm>
        </Fold>
      )}
      {(status === "SIGNED" || status === "ACTIVE") && c.left > 0 && (
        <Fold title={`টাকা জমা নিন (বাকি ${bn(c.left.toLocaleString("en-IN"))})`} open={status === "SIGNED" && c.held === 0}>
          <ActionForm action={(f) => receiveMoney(slug, c.id, f)} submit="জমা নিন" done="টাকা আমানত হিসেবে জমা হয়েছে">
            <MoneyBoxes max={c.left} defaultAmount={c.left} />
            <p className="text-xs text-muted-foreground">
              টাকাটা আগে আমানত হিসেবে ঢুকবে। খাটানো শুরুর আগে লাভ-লসে ধরা হবে না।
            </p>
          </ActionForm>
        </Fold>
      )}
      {c.held > 0 && (
        <Fold title="আমানত ফেরত দিন">
          <ActionForm action={(f) => returnHeldMoney(slug, c.id, f)} submit="ফেরত দিন" variant="outline" confirm="এই টাকা ট্রেজারি থেকে বেরিয়ে যাবে।">
            <MoneyBoxes max={c.held} defaultAmount={c.held} />
          </ActionForm>
        </Fold>
      )}
      {(status === "READY" || status === "SIGNED") && (
        <ActionForm
          action={() => reopenContract(slug, c.id)} submit="আবার খসড়া করুন" variant="outline"
          confirm="এখনকার চুক্তিপত্র আর কার্যকর থাকবে না। নতুন সংস্করণে আবার সই লাগবে।"
        />
      )}
      {["DRAFT", "READY", "SIGNED"].includes(status) && (
        <ActionForm action={() => cancelContract(slug, c.id)} submit="চুক্তি বাতিল" variant="outline" confirm={`${c.number} বাতিল হবে, আর চালু করা যাবে না।`} />
      )}
    </div>
  );
}
