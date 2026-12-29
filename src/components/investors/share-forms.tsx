"use client";

import { useState } from "react";
import Link from "next/link";
import {
  answerShareOffer, cancelShareDraft, closeShareOffer, confirmShareEvent, makeShareOffer, openShares, saveShareDraft, saveShareholder,
} from "@/server/actions/shares";
import { ActionForm, Fold, LongBox, NumberBox, PickBox, TextBox, TickBox } from "@/components/investors/bits";
import { CheckBoxes } from "@/components/investors/pool-forms";
import { FigureList, FigureRow } from "@/components/ui/figure-list";
import { InfoNote } from "@/components/ui/info-note";
import { Money } from "@/components/ui/money";
import { formatMoney } from "@/lib/money";
import { bn } from "@/lib/investors/contract-kinds";
import { PRIOR_LABEL, SOLD_LABEL, SHARE_EVENT_LABEL } from "@/lib/investors/labels";
import { fromPaisa, toPaisa } from "@/lib/investors/paisa";
import { SharesRefused, issueQuote } from "@/lib/investors/shares";
import type { ShareScreen } from "@/lib/investors/share-screen";
import type { CheckSheet } from "@/lib/investors/screen";

const count = (n: number) => bn(n.toLocaleString("en-IN"));
const percent = (n: number) => `${bn(n.toFixed(2))}%`;
const PRIOR = Object.entries(PRIOR_LABEL).map(([value, label]) => ({ value, label }));

/** A figure that isn't money, in the same list as those that are. */
function Line({ label, text }: { label: string; text: string }) {
  return (
    <div className="col-span-2 grid grid-cols-subgrid items-baseline">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium tabular-nums">{text}</dd>
    </div>
  );
}

/** Whole shares for some money, worked out the way the server will. */
function quoteFor(money: number, value: number, total: number) {
  try {
    const q = issueQuote(toPaisa(money), toPaisa(value), BigInt(total));
    return { shares: Number(q.shares), cost: fromPaisa(q.cost), over: fromPaisa(q.over), price: q.pricePerShare, after: Number(q.totalAfter) };
  } catch (e) {
    if (e instanceof SharesRefused) return null;
    throw e;
  }
}

function QuoteLines({ money, value, total }: { money: number; value: number; total: number }) {
  const q = money > 0 && value > 0 ? quoteFor(money, value, total) : null;
  if (!q) return null;
  return (
    <FigureList className="rounded-lg border p-3">
      <Line label="প্রতি share-এর দাম" text={bn(`৳${q.price.toFixed(4).replace(/0{1,2}$/, "")}`)} />
      <Line label="নতুন share" text={count(q.shares)} />
      <FigureRow label="এই share-গুলোর মোট দাম" value={q.cost} exact />
      {q.over > 0 && <FigureRow label="বাড়তি, এক share-এর কম" value={q.over} exact />}
      <Line label="তাঁর মালিকানা (শুধু এই share-এ)" text={percent((q.shares / q.after) * 100)} />
    </FigureList>
  );
}

function PaperBoxes({ required }: { required?: boolean }) {
  return (
    <>
      <TextBox name="docNumber" label="দলিলের নম্বর" required={required} hint={required ? undefined : "এখন না থাকলে পরে দেওয়া যাবে"} />
      <TextBox name="docDay" type="date" label="দলিলের তারিখ" required={required} />
    </>
  );
}

/** Taking shares instead of cash on the way out of a contract. */
export function ShareDeal({ value, total }: { value: number; total: number }) {
  const [worth, setWorth] = useState("");
  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <NumberBox name="companyValue" label="কোম্পানির মূল্য এখন কত ধরা হলো" value={worth} onChange={(e) => setWorth(e.target.value)} required />
        <PickBox name="priorProfit" label="পুরোনো মালিকদের আগের লাভ" options={PRIOR} />
        <PaperBoxes required />
      </div>
      <QuoteLines money={value} value={Number(worth)} total={total} />
      <TickBox name="controlOk" label="কারও মালিকানা ৫০% বা ২৫%-এর সীমা পার হলে সেটা জেনেই করছি" />
    </div>
  );
}

export function OpenSharesForm({ slug, people }: { slug: string; people: ShareScreen["opening"] }) {
  const sum = people.reduce((s, p) => s + p.percent, 0);
  return (
    <div className="space-y-3 rounded-xl border p-4">
      <p className="font-medium">শুরু: বর্তমান মালিকদের share বসান</p>
      <FigureList>
        {people.map((p) => <Line key={p.name} label={p.name} text={percent(p.percent)} />)}
        <Line label="মোট" text={percent(sum)} />
      </FigureList>
      {Math.round(sum * 100) !== 10_000 ? (
        <InfoNote tone="warn" title="সবার % মিলে ঠিক ১০০ হতে হবে">
          আগে <Link href={`/${slug}/partners`} className="underline">পার্টনারের পাতায়</Link> ঠিক করে আসুন।
        </InfoNote>
      ) : (
        <ActionForm
          action={(f) => openShares(slug, f)} submit="১০,০০,০০০ share বসান"
          confirm="এরপর পার্টনারের % হাতে বদলানো যাবে না, আর এই অংশটা বন্ধও করা যাবে না। মালিকানা বদলাবে শুধু share দিয়ে।"
        >
          <LongBox name="reason" label="সব মালিকের সম্মতি: কবে, কীভাবে" required />
        </ActionForm>
      )}
    </div>
  );
}

const SOLD = Object.entries(SOLD_LABEL).map(([value, label]) => ({ value, label }));

type Kind = "ISSUE" | "TRANSFER" | "BUYBACK";
const KINDS: { value: Kind; label: string }[] = [
  { value: "ISSUE", label: "নতুন share দেওয়া (টাকা ব্যবসায় আসবে)" },
  { value: "TRANSFER", label: "এক মালিকের share আরেকজনকে (টাকা বিক্রেতার)" },
  { value: "BUYBACK", label: "ব্যবসা নিজে share ফেরত কিনবে" },
];

export function DraftForm({ slug, s }: { slug: string; s: ShareScreen }) {
  const [kind, setKind] = useState<Kind>("ISSUE");
  const [to, setTo] = useState("new");
  const [money, setMoney] = useState("");
  const [value, setValue] = useState("");
  const owners = s.people.filter((p) => p.shares > 0).map((p) => ({ value: p.id, label: `${p.name} · ${count(p.shares)}টি` }));
  const receivers = [{ value: "new", label: "নতুন কেউ" }, ...s.people.map((p) => ({ value: p.id, label: p.name })), ...s.others];
  return (
    <ActionForm action={(f) => saveShareDraft(slug, f)} submit="খসড়া বানান" done="খসড়া তৈরি। নিচে দেখে নিশ্চিত করুন।">
      <div className="grid gap-3 sm:grid-cols-2">
        <PickBox name="kind" label="কী হচ্ছে" value={kind} onChange={(e) => setKind(e.target.value as Kind)} options={KINDS} />
        {kind !== "ISSUE" && <PickBox name="fromId" label="কার share" options={owners} required />}
        {kind !== "BUYBACK" && <PickBox name="to" label="কে পাচ্ছেন" value={to} onChange={(e) => setTo(e.target.value)} options={receivers} />}
        {kind !== "BUYBACK" && to === "new" && (
          <>
            <TextBox name="newName" label="নতুন মালিকের নাম" required />
            <TextBox name="newPhone" label="ফোন" />
          </>
        )}
        {kind === "ISSUE" ? (
          <NumberBox name="companyValue" label="টাকা আসার আগে কোম্পানির মূল্য" hint="ব্র্যান্ড, গ্রাহকসহ, দুই পক্ষের সম্মতিতে" value={value} onChange={(e) => setValue(e.target.value)} required />
        ) : (
          <NumberBox name="shares" label="কতটি share" step="1" min="1" required />
        )}
        <NumberBox
          name="amount" value={money} onChange={(e) => setMoney(e.target.value)} required
          label={kind === "ISSUE" ? "এখন কত টাকা এসেছে" : "মোট দাম"} hint={kind === "TRANSFER" ? "উপহার বা উত্তরাধিকার হলে ০" : undefined}
        />
        {kind === "ISSUE" && <NumberBox name="promised" label="মোট কত দেওয়ার কথা" hint="কিস্তিতে হলে। যত টাকা এসেছে শুধু তত share হয়" />}
        {kind === "ISSUE" && <PickBox name="priorProfit" label="আগের না-তোলা লাভের কী হবে" options={PRIOR} hint={`এখন না-তোলা আছে ${formatMoney(s.prior, { exact: true })}`} />}
        {kind !== "ISSUE" && (
          <PickBox
            name="priorProfit" label="বিক্রেতার না-তোলা লাভের কী হবে" required defaultValue=""
            options={[{ value: "", label: "বাছুন", disabled: true }, ...SOLD]} hint="লস থাকলে সেটা সব সময় share-এর সাথে যায়"
          />
        )}
        <PaperBoxes />
        <TextBox name="reason" label={kind === "TRANSFER" && Number(money) === 0 ? "কারণ (উত্তরাধিকার, উপহার)" : "নোট"} required={kind === "TRANSFER" && Number(money) === 0} />
      </div>
      {kind === "ISSUE" && <QuoteLines money={Number(money)} value={Number(value)} total={s.total} />}
    </ActionForm>
  );
}

export function DraftCard({ slug, d, sheet, poolOpen }: { slug: string; d: ShareScreen["drafts"][number]; sheet: CheckSheet; poolOpen: boolean }) {
  const pays = d.kind !== "TRANSFER";
  return (
    <div className="space-y-3 rounded-xl border border-dashed p-4 text-sm">
      <p className="font-medium">
        খসড়া · {SHARE_EVENT_LABEL[d.kind]} · {[d.from, d.to].filter(Boolean).join(" → ")} · {count(d.shares)}টি share · <Money value={d.amount} exact />
      </p>
      {d.promised !== null && d.promised > d.amount && <p className="text-muted-foreground">আরও <Money value={d.promised - d.amount} exact /> দেওয়ার কথা আছে, এলে আলাদা share হবে।</p>}
      {d.problem ? <p className="text-destructive">{d.problem}</p> : (
        <FigureList>
          {d.sides.map((x) => (
            <Line key={x.id} label={`${x.name} · ${count(x.shares)}টি`} text={x.before === x.after ? percent(x.after) : `${percent(x.before)} → ${percent(x.after)}`} />
          ))}
        </FigureList>
      )}
      {d.prior && d.kind === "ISSUE" && <p className="text-muted-foreground">আগের লাভ: {PRIOR_LABEL[d.prior as "PAID"]}। আগের লস থাকলে সব সময় পুরোনো মালিকদের।</p>}
      {d.prior && d.kind !== "ISSUE" && <p className="text-muted-foreground">বিক্রেতার না-তোলা লাভ: {SOLD_LABEL[d.prior as "OWED"]}। লস থাকলে share-এর সাথে যাবে।</p>}
      {!d.problem && (
        <ActionForm
          action={(f) => confirmShareEvent(slug, d.id, f)} submit="নিশ্চিত করুন"
          confirm={`${count(d.shares)}টি share খাতায় বসবে${pays ? `, আর ${formatMoney(d.amount, { exact: true })} ট্রেজারি${d.kind === "ISSUE" ? "তে জমা হবে" : " থেকে যাবে"}` : ""}। এটা আর মোছা বা বদলানো যাবে না।`}
        >
          {d.control.length > 0 && (
            <InfoNote tone="warn" title="নিয়ন্ত্রণ বদলে যাচ্ছে">
              <p>সীমা পার হচ্ছেন {bn(d.control.join(", "))}</p>
              <TickBox name="controlOk" label="জেনে-বুঝে করছি" required />
            </InfoNote>
          )}
          {!(d.docNumber && d.docDay) && <div className="grid gap-3 sm:grid-cols-2"><PaperBoxes required /></div>}
          {pays && poolOpen && (
            <>
              <p className="text-muted-foreground">পুলে investor আছেন, তাই বইয়ের মূল্যায়নে নতুন অনুপাত হবে। কোম্পানির মূল্য এখানে ধরা হয় না।</p>
              <LongBox name="consent" label="Investor-দের জানানো ও সম্মতি: কবে, কীভাবে" required />
              <CheckBoxes sheet={sheet} />
            </>
          )}
        </ActionForm>
      )}
      <ActionForm action={() => cancelShareDraft(slug, d.id)} submit="খসড়া বাতিল" variant="outline" done="বাতিল হয়েছে" />
    </div>
  );
}

export function Offers({ slug, s, canManage }: { slug: string; s: ShareScreen; canManage: boolean }) {
  const owners = s.people.filter((p) => p.shares > 0);
  return (
    <Fold title={`বেচার প্রস্তাব${s.offers.length ? ` (${bn(s.offers.length)})` : ""}`} open={s.offers.length > 0}>
      <div className="space-y-4 text-sm">
        <p className="text-muted-foreground">বাইরের কাউকে বেচার আগে বর্তমান মালিকদের কেনার সুযোগ দিতে হয়।</p>
        {s.offers.map((o) => (
          <div key={o.id} className="space-y-2 rounded-lg border p-3">
            <p>{o.seller} · {count(o.shares)}টি · <Money value={o.price} exact /> · {bn(o.untilDay)} পর্যন্ত</p>
            {o.answers.map((a) => <p key={a.name} className="text-muted-foreground">{a.name}: {a.yes ? "কিনতে চান" : "না"} ({a.how}, {bn(a.day)})</p>)}
            {canManage && (
              <>
                <ActionForm action={(f) => answerShareOffer(slug, o.id, f)} submit="উত্তর লিখুন" variant="outline">
                  <div className="grid gap-3 sm:grid-cols-3">
                    <PickBox name="holderId" label="কে" options={owners.filter((p) => p.id !== o.sellerId).map((p) => ({ value: p.id, label: p.name }))} />
                    <PickBox name="answer" label="উত্তর" options={[{ value: "NO", label: "কিনবেন না" }, { value: "YES", label: "কিনতে চান" }]} />
                    <TextBox name="how" label="কীভাবে জানালেন" required />
                  </div>
                </ActionForm>
                <ActionForm action={() => closeShareOffer(slug, o.id)} submit="প্রস্তাব বন্ধ করুন" variant="outline" />
              </>
            )}
          </div>
        ))}
        {canManage && (
          <ActionForm action={(f) => makeShareOffer(slug, f)} submit="প্রস্তাব দিন">
            <div className="grid gap-3 sm:grid-cols-4">
              <PickBox name="sellerId" label="কে বেচবেন" options={owners.map((p) => ({ value: p.id, label: p.name }))} />
              <NumberBox name="shares" label="কতটি" step="1" min="1" required />
              <NumberBox name="price" label="মোট দাম" required />
              <NumberBox name="days" label="কত দিন সময়" step="1" min="7" max="180" defaultValue={30} required />
            </div>
          </ActionForm>
        )}
      </div>
    </Fold>
  );
}

export function HolderForm({ slug, p, partners }: { slug: string; p: ShareScreen["people"][number]; partners: ShareScreen["freePartners"] }) {
  return (
    <ActionForm action={(f) => saveShareholder(slug, p.id, f)} submit="সেভ করুন" variant="outline">
      <div className="grid gap-3 sm:grid-cols-3">
        <TextBox name="name" label="নাম" defaultValue={p.name} required />
        <TextBox name="phone" label="ফোন" defaultValue={p.phone ?? ""} />
        {!p.login && partners.length > 0 && <PickBox name="partnerId" label="পার্টনার হিসেবে লগইন" options={[{ value: "", label: "নেই" }, ...partners]} />}
      </div>
    </ActionForm>
  );
}
