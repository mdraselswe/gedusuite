"use client";

import { useState } from "react";
import Link from "next/link";
import { changeTerms } from "@/server/actions/investors";
import {
  agreeExitRoute, cancelExitNotice, closeExit, finaliseExit, giveExitNotice, payAdvance, payExit, putMoneyToWork, reinvestProfit, settleExit, settleOverLoss,
} from "@/server/actions/investment-pools";
import { closeCycle, payProfit, recordAnswer, recordSent, resolveDispute } from "@/server/actions/settlements";
import { startBatch } from "@/server/actions/investment-lots";
import { BatchPanel, type Choice } from "@/components/investors/batch-steps";
import { ActionForm, Fold, LongBox, NumberBox, PickBox, TextBox } from "@/components/investors/bits";
import { CheckBoxes } from "@/components/investors/pool-forms";
import { ShareDeal } from "@/components/investors/share-forms";
import { MoneyBoxes, type ContractCardData } from "@/components/investors/contract-card";
import { TermsBoxes } from "@/components/investors/contract-form";
import { FigureList, FigureRow } from "@/components/ui/figure-list";
import { Money } from "@/components/ui/money";
import { ACK_LABEL, ROUTE_LABEL } from "@/lib/investors/labels";
import { bn } from "@/lib/investors/contract-kinds";
import { routeInContract } from "@/lib/investors/contract-rules";
import { formatMoney, toneForBalance } from "@/lib/money";
import type { CheckSheet, ContractState, SettlementLine } from "@/lib/investors/screen";

type Props = {
  slug: string; investorId: string; c: ContractCardData; s: ContractState; sheet: CheckSheet; today: string; canManage: boolean; statementTo: string | null;
  /** What can be bought and from whom, for a batch. */
  goods?: Choice[]; suppliers?: Choice[];
};

/** Everything that can happen to a contract once its money is in. */
export function ContractSteps(p: Props) {
  const { slug, c, s, sheet, canManage } = p;
  return (
    <div className="space-y-3">
      {s.live && <Standing s={s} />}
      {s.overLoss && canManage && (
        <Fold title="লস তাঁর মূলধনের চেয়ে বেশি: সিদ্ধান্ত লিখুন" open>
          <ActionForm
            action={(f) => settleOverLoss(slug, c.id, f)} submit="সংযোজনী বানান"
            confirm="একটা সংযোজনী তৈরি হবে। দুই পক্ষের সই লেখার পর তাঁর লস তাঁর মূলধনেই থামবে, বাকি লস ব্যবসার মালিকদের।"
          >
            <LongBox name="consent" label="সব অংশীদার কবে, কীভাবে মেনে নিলেন যে বাকি লস মালিকদের" required />
          </ActionForm>
        </Fold>
      )}
      {s.batch && <BatchPanel slug={slug} contractId={c.id} batch={s.batch} live={s.live && canManage} goods={p.goods ?? []} suppliers={p.suppliers ?? []} />}
      {canManage && c.held > 0 && c.kind === "BATCH_MUDARABA" && ["SIGNED", "ACTIVE"].includes(c.status) && (
        <Fold title={`আমানতের ${bn(c.held.toLocaleString("en-IN"))} টাকা চালানে খাটানো শুরু করুন`} open>
          <ActionForm
            action={() => startBatch(slug, c.id)} submit="চালান শুরু করুন"
            confirm="আজ থেকে এই টাকায় চালানের মাল কেনা যাবে, আর লাভ-লস শুধু সেই মালের।"
          />
        </Fold>
      )}
      {canManage && c.held > 0 && c.kind !== "BATCH_MUDARABA" && (c.status as string) !== "EXITING" && (
        <Fold title={`আমানতের ${bn(c.held.toLocaleString("en-IN"))} টাকা খাটানো শুরু করুন`} open>
          <ActionForm
            action={(f) => putMoneyToWork(slug, c.id, f)} submit="খাটানো শুরু করুন"
            confirm="আজকের মূল্যায়নে সবার অংশ ঠিক হবে। কাল থেকে এই টাকা লাভ-লসে অংশ নেবে।"
          >
            <CheckBoxes sheet={sheet} />
          </ActionForm>
        </Fold>
      )}
      {s.settlements.length > 0 && <Settlements {...p} />}
      {s.live && canManage && <LiveSteps {...p} />}
      {s.exits.filter((e) => e.status !== "CANCELLED").map((e) => <ExitSteps key={e.id} {...p} e={e} />)}
    </div>
  );
}

function Standing({ s }: { s: ContractState }) {
  return (
    <FigureList className="rounded-lg border p-3">
      <FigureRow label="এখন মূলধন (লস বাদে)" value={s.capital} exact />
      <FigureRow label="না-তোলা লাভ" value={s.undrawn} exact />
      <FigureRow total label="আজ পুরো অংশের মূল্য" value={s.value} exact />
      <FigureRow
        label="চলমান অর্ডারসহ আনুমানিক লাভ-লস" hint="শুধু ধারণা। শেষ হওয়া অর্ডার ছাড়া কিছুই পাওনায় ধরা হয় না"
        value={s.estimate} exact signed tone={toneForBalance(s.estimate)}
      />
    </FigureList>
  );
}

function Settlements({ slug, investorId, s, canManage, today, statementTo }: Props) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">বন্ধ করা হিসাব</p>
      {s.settlements.map((x) => (
        <div key={x.id} className="space-y-2 rounded-lg border p-3 text-sm">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <Link href={`/${slug}/investors/${investorId}/settlements/${x.id}`} className="font-medium underline decoration-dotted underline-offset-4">
              চক্র {bn(x.cycle)} · {bn(x.day)}
            </Link>
            <span>ফল <Money value={x.change} exact signed tone={toneForBalance(x.change)} /></span>
            <span>দেওয়ার কথা <Money value={x.due} exact /></span>
            {x.paid > 0 && <span>দেওয়া হয়েছে <Money value={x.paid} exact /></span>}
            {x.late && <span className="text-muted-foreground">সময়ের পরের আপত্তি {bn(x.late.day)}: {x.late.note}</span>}
            <span className="text-muted-foreground">
              {ACK_LABEL[x.state]}
              {x.state === "WAITING" && x.silentFrom && ` (${bn(x.silentFrom)} থেকে মেনে নেওয়া ধরা হবে)`}
            </span>
          </div>
          {canManage && <SettlementSteps {...{ slug, x, today, statementTo }} />}
        </div>
      ))}
    </div>
  );
}

function SettlementSteps({ slug, x, today, statementTo }: { slug: string; x: SettlementLine; today: string; statementTo: string | null }) {
  const [answer, setAnswer] = useState("ACCEPTED");
  return (
    <div className="space-y-2">
      {x.state === "NOT_SENT" && (
        <Fold title="হিসাব পাঠিয়েছি" open={x.latest}>
          <ActionForm action={(f) => recordSent(slug, x.id, f)} submit="প্রমাণ সেভ করুন">
            <div className="grid gap-3 sm:grid-cols-2">
              <TextBox name="sentVia" label="মাধ্যম" defaultValue="WhatsApp" required />
              <TextBox name="sentTo" label="কোন নম্বর বা ইমেইলে" defaultValue={statementTo ?? ""} required />
              <TextBox name="sentDay" type="date" label="কবে" defaultValue={today} min={x.day} max={today} required />
              <TextBox name="sentRef" label="প্রমাণ (মেসেজের লিংক, রেফারেন্স, বা হাতে হাতে সই)" required />
            </div>
            <p className="text-xs text-muted-foreground">এই তথ্য না থাকলে আপত্তির দিন গোনা শুরু হয় না, টাকাও দেওয়া যায় না।</p>
          </ActionForm>
        </Fold>
      )}
      {(x.state === "WAITING" || x.state === "SILENT") && (
        <Fold title="তাঁর উত্তর লিখুন">
          <ActionForm action={(f) => recordAnswer(slug, x.id, f)} submit="উত্তর সেভ করুন">
            <div className="grid gap-3 sm:grid-cols-2">
              <PickBox
                name="answer" label="কী বললেন" value={answer} onChange={(e) => setAnswer(e.target.value)}
                options={[{ value: "ACCEPTED", label: "মেনে নিয়েছেন" }, { value: "DISPUTED", label: "আপত্তি আছে" }]}
              />
              <TextBox name="answerVia" label="কীভাবে জানালেন" required />
              <TextBox
                name="answerDay" type="date" label="কবে জানালেন" defaultValue={today} min={x.sentDay ?? undefined} max={today} required
                hint={answer === "DISPUTED" && x.silentFrom ? `${bn(x.silentFrom)} বা তার পরে জানালে শুধু নোট থাকবে, টাকা আটকাবে না` : undefined}
              />
              {answer === "DISPUTED" && (
                <>
                  <NumberBox name="disputedAmount" label="কত টাকা নিয়ে আপত্তি" required />
                  <TextBox name="disputeReason" label="কী আপত্তি" required />
                </>
              )}
            </div>
          </ActionForm>
        </Fold>
      )}
      {x.state === "DISPUTED" && (
        <Fold title="আপত্তির মীমাংসা" open>
          <ActionForm action={(f) => resolveDispute(slug, x.id, f)} submit="মীমাংসা সেভ করুন">
            <LongBox name="resolution" label="কী ঠিক হলো" required hint="বন্ধ করা হিসাব বদলায় না। সত্যিই ভুল থাকলে খাতার এন্ট্রি ঠিক করুন, পরের চক্রে সমন্বয় হবে" />
          </ActionForm>
        </Fold>
      )}
      {x.payable > 0 && (
        <Fold title={`লাভ দিন (সর্বোচ্চ ${formatMoney(x.payable, { exact: true })})`} open={x.due > x.paid}>
          <ActionForm action={(f) => payProfit(slug, x.id, f)} submit="টাকা দিন" confirm="টাকাটা ট্রেজারি থেকে বেরিয়ে যাবে।">
            <MoneyBoxes max={x.payable} defaultAmount={Math.min(x.payable, Math.max(0, Math.round((x.due - x.paid) * 100) / 100)) || undefined} />
            {x.reinvest && <LongBox name="consent" label="চুক্তিতে লাভ মূলধনে যোগ হওয়ার কথা। নগদ কবে, কীভাবে চাইলেন" required />}
          </ActionForm>
        </Fold>
      )}
    </div>
  );
}

function LiveSteps({ slug, c, s, sheet }: Props) {
  const [mode, setMode] = useState(c.editable.terms.payoutMode);
  return (
    <div className="space-y-2">
      {s.next && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm">
          <span>
            পরের হিসাব <strong>{bn(s.next.day)}</strong>
            {s.next.payout && " · লাভ দেওয়ার দিন"}
            {s.next.late && <span className="text-destructive"> · সময় হয়ে গেছে</span>}
          </span>
          {s.next.late && (
            <ActionForm action={() => closeCycle(slug, c.id)} submit="হিসাব বন্ধ করুন" confirm="সংখ্যাগুলো তালাবদ্ধ হবে, আর বদলানো যাবে না।" done="হিসাব বন্ধ হয়েছে" />
          )}
        </div>
      )}
      {!s.batch && s.undrawn > 0 && <Reinvest {...{ slug, c, s, sheet }} />}
      <Fold title="অগ্রিম দিন">
        <ActionForm action={(f) => payAdvance(slug, c.id, f)} submit="অগ্রিম দিন" confirm="টাকাটা ট্রেজারি থেকে বেরিয়ে যাবে।">
          <MoneyBoxes max={s.advance ?? undefined} />
          {s.keepsProfit && <LongBox name="consent" label="চুক্তিতে লাভ এখন নগদ দেওয়ার কথা নেই। তিনি কবে, কীভাবে নগদ চাইলেন" required />}
          <p className="text-xs text-muted-foreground">{s.advance === null ? "চলমান অর্ডারসহ আনুমানিক লাভ পর্যন্ত দেওয়া যায়। " : `না-তোলা আর চলমান অর্ডারের আনুমানিক লাভ মিলিয়ে সর্বোচ্চ ${formatMoney(s.advance, { exact: true })}। `}শেষ পর্যন্ত লাভ কম হলে বাড়তিটা পরের লাভ বা মূলধন থেকে কাটা হবে।</p>
        </ActionForm>
      </Fold>
      <Fold title="শর্ত বদলান (পরের চক্র থেকে)">
        {s.next?.late ? <p className="text-sm text-muted-foreground">আগে {bn(s.next.day)} তারিখের হিসাব বন্ধ করুন, তারপর শর্ত বদলানো যাবে।</p> : <ActionForm action={(f) => changeTerms(slug, c.id, f)} submit="সংযোজনী বানান">
          <p className="text-xs text-muted-foreground">নতুন শর্ত চালু হবে সংযোজনীতে দুই পক্ষের সইয়ের তথ্য লেখার পর। {s.next && `সই লাগবে ${bn(s.next.day)} তারিখের মধ্যে।`}</p>
          <TermsBoxes terms={c.editable.terms} mode={mode} setMode={setMode} fixed batch={!!s.batch} />
          <LongBox name="consent" label="দুই পক্ষের সম্মতি: কবে, কীভাবে" required />
        </ActionForm>}
      </Fold>
      {!s.batch && !s.exits.some((e) => e.status === "NOTICE" || e.status === "PAYING") && (
        <Fold title="টাকা তোলার নোটিশ">
          <ActionForm action={(f) => giveExitNotice(slug, c.id, f)} submit="নোটিশ লিখুন">
            <div className="grid gap-3 sm:grid-cols-2">
              <NumberBox name="partialAmount" label="কত তুলবেন (পুরোটা হলে ফাঁকা)" />
              <TextBox name="reason" label="কারণ" />
              <TextBox name="earlyConsent" label="সময়ের আগে হলে দুই পক্ষের সম্মতি" />
            </div>
          </ActionForm>
        </Fold>
      )}
    </div>
  );
}

function Reinvest({ slug, c, s, sheet }: Pick<Props, "slug" | "c" | "s" | "sheet">) {
  const [amount, setAmount] = useState(String(s.undrawn));
  const [owners, setOwners] = useState("0");
  const [a, o] = [Number(amount) || 0, Number(owners) || 0];
  const share = (mine: number, all: number) => (all > 0 ? bn(((mine / all) * 100).toFixed(2)) : "০");
  return (
    <Fold title="লাভ মূলধনে যোগ করুন">
      <ActionForm action={(f) => reinvestProfit(slug, c.id, f)} submit="মূলধনে যোগ করুন" confirm="টাকাটা আর লাভ হিসেবে তোলা যাবে না, মূলধনের মতো লসের ঝুঁকিতে থাকবে।">
        <div className="grid gap-3 sm:grid-cols-2">
          <NumberBox name="amount" label="তাঁর কত লাভ" value={amount} max={s.undrawn} onChange={(e) => setAmount(e.target.value)} required />
          <NumberBox
            name="ownersAmount" label="মালিকদের কত লাভ (না রাখলে ০)" value={owners} max={Math.max(0, s.ownersUndrawn)} onChange={(e) => setOwners(e.target.value)}
            hint={`মালিকদের না-তোলা লাভ ${formatMoney(s.ownersUndrawn, { exact: true })}`}
          />
        </div>
        <p className="text-sm">
          তাঁর অংশ {share(s.capital, s.whole)}% থেকে হবে <strong>{share(s.capital + a, s.whole + a + o)}%</strong>
        </p>
        <LongBox name="consent" label="তাঁর সম্মতি: কবে, কীভাবে দিলেন" required />
        <CheckBoxes sheet={sheet} />
      </ActionForm>
    </Fold>
  );
}

/** What there is for him, when he is not the only one leaving. */
function CashPart({ mine, others }: ContractState["exitCash"]) {
  return (
    <p className="text-xs text-muted-foreground">
      আজ তাঁকে সর্বোচ্চ {formatMoney(mine, { exact: true })} দেওয়া যায়।
      {others > 0 && ` আরও ${bn(others)} জনের পাওনা বাকি, তাই নগদ সবার পাওনার অনুপাতে ভাগ হয়।`}
    </p>
  );
}

function ExitSteps({ slug, s, sheet, today, canManage, e }: Props & { e: ContractState["exits"][number] }) {
  const [route, setRoute] = useState<string>(e.route ?? "CASH");
  const allowed = e.partial !== null || routeInContract(s.exitRoute, route) || (e.agreedRoute === route && e.routeSigned);
  const waitingValue = e.value === null;
  return (
    <div className="space-y-2 rounded-lg border p-3 text-sm">
      <p className="font-medium">
        {e.partial !== null ? `${formatMoney(e.partial)} তোলার নোটিশ` : "পুরো বের হওয়ার নোটিশ"} · {bn(e.noticeDay)}
        {e.status === "DONE" && " · শেষ"}
      </p>
      {e.value !== null && (
        <FigureList>
          <FigureRow label={`মূল্য ঠিক হয়েছে ${bn(e.valueDay ?? "")}${e.route ? ` · ${ROUTE_LABEL[e.route]}` : ""}`} value={e.value} exact />
          {e.adjustment !== null && <FigureRow label="শেষ সমন্বয়" value={e.adjustment} exact signed />}
          {e.partial === null && <FigureRow total label="এখনো বাকি" value={e.left} exact />}
        </FigureList>
      )}
      {waitingValue && !e.ready && <p>মূল্যায়ন করা যাবে {bn(e.readyDay)} থেকে। ততদিন আগের মতোই লাভ-লসে আছেন।</p>}
      {canManage && waitingValue && e.ready && !allowed && (
        <div className="space-y-2 rounded-lg border border-destructive/40 p-3">
          <p>
            চুক্তিতে &quot;{ROUTE_LABEL[route as keyof typeof ROUTE_LABEL]}&quot; পথ নেই।{" "}
            {e.agreedRoute === route ? "সংযোজনী তৈরি আছে। উপরে কাগজপত্র থেকে দুই পক্ষের সইয়ের তথ্য লিখলে এগোনো যাবে।" : "এভাবে দিতে হলে আগে একটা সংযোজনীতে দুই পক্ষের সই লাগবে।"}
          </p>
          {e.agreedRoute !== route && (
            <ActionForm action={(f) => agreeExitRoute(slug, e.id, f)} submit="সংযোজনী বানান" variant="outline">
              <input type="hidden" name="route" value={route} />
            </ActionForm>
          )}
        </div>
      )}
      {canManage && waitingValue && e.ready && (
        <ActionForm action={(f) => settleExit(slug, e.id, f)} submit="আজকের মূল্যে হিসাব করুন" confirm="আজকের মূল্যে হিসাব তালাবদ্ধ হবে।">
          {e.partial === null && (
            <div className="grid gap-3 sm:grid-cols-2">
              {e.route === "SELL_DOWN" ? <input type="hidden" name="route" value="SELL_DOWN" /> : (
                <PickBox
                  name="route" label="কোন পথে" value={route} onChange={(x) => setRoute(x.target.value)}
                  options={Object.entries(ROUTE_LABEL).filter(([v]) => v !== "SHARES" || s.companyShares > 0).map(([value, label]) => ({ value, label }))}
                />
              )}
              {route === "SELL_DOWN" && <NumberBox name="amount" label="এবার কত দেবেন" hint={`আজ পুরো মূল্য ${formatMoney(s.value, { exact: true })}`} required />}
              {route === "TRANSFER" && (
                <>
                  <PickBox name="buyerContractId" label="ক্রেতার সই হওয়া চুক্তি" required options={s.buyers.map((b) => ({ value: b.id, label: b.label }))} />
                  <TextBox name="buyerConsent" label="আজকের দামে ক্রেতার সম্মতি: কবে, কীভাবে" hint={`আজকের দাম ${formatMoney(s.value, { exact: true })}, এটাই তাঁর মূলধন হবে। তাঁর চুক্তির অঙ্ক এর সমান হলে ফাঁকা রাখা যায়।`} />
                </>
              )}
            </div>
          )}
          {route === "SHARES" && e.partial === null && <ShareDeal value={s.value} total={s.companyShares} />}
          {(route === "CASH" || route === "SELL_DOWN") && <CashPart {...s.exitCash} />}
          <LongBox name="consent" label="মূল্যে দুই পক্ষের সম্মতি: কবে, কীভাবে" required />
          <CheckBoxes sheet={sheet} leaving={route !== "TRANSFER" && route !== "SHARES"} />
        </ActionForm>
      )}
      {canManage && e.status === "NOTICE" && waitingValue && (
        <ActionForm action={() => cancelExitNotice(slug, e.id)} submit="নোটিশ ফিরিয়ে নিন" variant="outline" />
      )}
      {canManage && e.status === "PAYING" && !waitingValue && (
        <>
          {e.left > 0 && (
            <Fold title="কিস্তি বা বাকি টাকা দিন" open>
              <ActionForm action={(f) => payExit(slug, e.id, f)} submit="টাকা দিন" confirm="টাকাটা ট্রেজারি থেকে বেরিয়ে যাবে।">
                <MoneyBoxes max={Math.min(e.left, s.exitCash.mine)} />
                <CashPart {...s.exitCash} />
              </ActionForm>
            </Fold>
          )}
          {!e.finalised && (
            <ActionForm action={() => finaliseExit(slug, e.id)} submit="শেষ সমন্বয় করুন" variant="outline" confirm="তাঁর সময়ের পুরোনো অর্ডারের ফল একবারই ধরা হবে, এরপর আর বদলাবে না।" />
          )}
          {e.finalised && e.left === 0 && (
            <ActionForm action={(f) => closeExit(slug, e.id, f)} submit="চুক্তি শেষ করুন" confirm="দুই পক্ষের কারও আর কোনো পাওনা থাকবে না।">
              <TextBox name="releaseDay" type="date" label="দায়মুক্তিতে সইয়ের তারিখ" defaultValue={today} max={today} required />
            </ActionForm>
          )}
        </>
      )}
    </div>
  );
}
