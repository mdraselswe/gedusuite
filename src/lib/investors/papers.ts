import { amountInWords } from "./amount-in-words";
import { bn, PAYOUT_MODE_LABEL } from "./contract-kinds";
import type { TermSettings } from "./contract-rules";
import { bnDay, pc, pc2, tk, type Block, type Business, type Doc, type DocumentKind } from "./document";
import type { Rate } from "./entitlement";
import { dhakaDayKey } from "@/lib/dhaka-time";
import { FILTER_LABEL, HISTORY_EVENTS, type HistoryRow } from "./history";
import { LINE_LABEL, PROFIT_LINE_LABEL, ROUTE_LABEL, SHARE_EVENT_LABEL } from "./labels";
import { shareBps } from "./pool-valuation";
import { toPaisa } from "./paisa";
import { round2 } from "@/lib/money";
import type { SettlementSnapshot } from "./pool-write";

/** The papers that follow a contract: receipt, statement, change of terms, leaving. */

export type PaperHead = { number: string; day: string; business: Business; investor: string; contractNumber: string };

const paper = (kind: DocumentKind, title: string, h: PaperHead, blocks: Block[]): Doc => ({
  v: 1, kind, title, number: h.number, version: 1, day: h.day, business: h.business, investor: h.investor, cover: false, blocks,
});
const p = (text: string, bold = false): Block => ({ t: "p", text, bold });
const both = (h: PaperHead): Block => ({
  t: "sign", people: [{ role: `ব্যবসার পক্ষে${h.business.signerRole ? `, ${h.business.signerRole}` : ""}`, name: h.business.signer }, { role: "বিনিয়োগকারী", name: h.investor }],
});

/** Given when the money starts working: the final share is only known then. */
export function receiptPaper(h: PaperHead, d: {
  amount: number; capital: number; total: number; signedBps: number | null;
  received: { day: string; amount: number; method: string | null }[];
  valuation: { key: string; amount: number }[];
  startsOn: string; endDay: string; dates: string[]; rate: Rate;
  /** Goods of their own: there is no share of the business to state. */
  batch?: boolean;
  /** Somebody's part taken over: the contract it came from. The till saw none of it. */
  boughtFrom?: string;
}): Doc {
  return paper("RECEIPT", "টাকা পাওয়ার রসিদ", h, [
    p(d.boughtFrom ? `চুক্তি ${d.boughtFrom}-এর অংশ ${tk(d.amount)} (কথায়: ${amountInWords(d.amount)}) দামে ${h.investor} কিনেছেন, আর তা চুক্তি ${h.contractNumber}-এর মূলধন হয়েছে। দাম সরাসরি বিক্রেতার পাওনা; ব্যবসা এই টাকা পায়নি। এই রসিদ চুক্তির অংশ।` : `${h.investor}-এর কাছ থেকে চুক্তি ${h.contractNumber}-এর অধীনে ${tk(d.amount)} (কথায়: ${amountInWords(d.amount)}) পাওয়া গেছে। এই রসিদ চুক্তির অংশ।`),
    { t: "table", head: ["কবে পাওয়া", "মাধ্যম", "টাকা"], right: [2], rows: d.received.map((r) => [bnDay(r.day), r.method ?? "", tk(r.amount)]) },
    {
      t: "table",
      rows: [
        ["খাটানো শুরু", d.batch ? `${bnDay(h.day)}। এই দিন থেকে এই টাকায় চালানের মাল কেনা যাবে` : `${bnDay(h.day)}। ${bnDay(d.startsOn)} থেকে লাভ-লসে অংশ নেবে`],
        ["মেয়াদ শেষ", bnDay(d.endDay)],
        ["তাঁর মূলধন এখন", tk(d.capital)],
        ...(d.batch ? [] : [
          ["ব্যবসার মোট মূলধন", tk(d.total)],
          ["চূড়ান্ত অংশ", `${pc2(shareBps(toPaisa(d.capital), toPaisa(d.total)))}${d.signedBps === null ? "" : ` (সইয়ের সময় ছিল ${pc2(d.signedBps)})`}`],
        ]),
        ["লাভের ভাগ", `${d.batch ? "এই চালানের লাভের" : d.rate.of === "TOTAL" ? "মোট লাভের" : "নিজের অংশের লাভের"} ${pc(d.rate.bps)}`],
      ],
    },
    ...(d.batch ? [] : [{ t: "h", text: "যে মূল্যায়নে অংশ ঠিক হলো" } as Block, { t: "table", head: ["খাত", "টাকা"], right: [1], total: true, rows: [
      ...d.valuation.filter((l) => l.amount !== 0).map((l) => [LINE_LABEL[l.key] ?? l.key, tk(l.amount, true)]),
      ["এই টাকা খাটার আগে মোট মূলধন", tk(d.valuation.reduce((s, l) => s + Math.round(l.amount * 100), 0) / 100)],
    ] } as Block]),
    { t: "h", text: "হিসাবের দিন" },
    p(d.dates.map(bnDay).join(" · ")),
    both(h),
  ]);
}

export type StatementFigures = {
  cycle: number; asOf: string; poolProfit: number; previous: number; entitled: number;
  refilled: number; profit: number; loss: number; taken: number; due: number; value: number;
  mode: TermSettings["payoutMode"]; payoutDay: boolean; disputeDays: number; snapshot: SettlementSnapshot;
};

/** One cycle on a page: every figure with the sum behind it. */
export function statementPaper(h: PaperHead, s: StatementFigures): Doc {
  const blocks: Block[] = [
    p(`চুক্তি ${h.contractNumber} · হিসাব নম্বর ${bn(s.cycle)} · ${bnDay(s.asOf)} পর্যন্ত`),
  ];
  for (const e of s.snapshot.periods) {
    if (e.from > e.to) continue;
    const share = pc2(shareBps(toPaisa(e.capital), toPaisa(e.totalCapital)));
    const loss = e.profit < 0;
    if (e.goods?.length) {
      blocks.push(
        { t: "h", text: "চালানের মাল" },
        {
          t: "table", head: ["মাল", "কেনা", "বিক্রি", "পথে", "নষ্ট, হারানো বা সরানো", "আছে", "তাঁর টাকা"], right: [1, 2, 3, 4, 5, 6],
          rows: e.goods.map((g) => [`${g.name} (${bnDay(g.day)}, প্রতিটি ${tk(g.unitCost)})`, bn(g.bought), bn(g.sold), bn(g.onWay), bn(g.lost + g.given), bn(g.left), tk(g.amount)]),
        },
      );
    }
    blocks.push(
      { t: "h", text: `${bnDay(e.from)} থেকে ${bnDay(e.to)}` },
      {
        t: "table", head: [e.batch ? "চালানের হিসাব" : "ব্যবসার হিসাব", "টাকা"], right: [1], total: true,
        rows: [
          ...(e.sales ? [["শেষ হওয়া অর্ডারে বিক্রি (ডেলিভারি চার্জসহ)", tk(e.sales, true)], ["ওই অর্ডারগুলোর মাল ও কুরিয়ার খরচ", tk(ordersOf(e) - e.sales, true)]] : []),
          ...e.lines.filter((l) => !e.sales || l.key !== "orders").map((l) => [PROFIT_LINE_LABEL[l.key] ?? l.key, tk(l.amount, true)]),
          [loss ? "এই সময়ের লস" : "এই সময়ের লাভ", tk(e.profit, true)],
        ],
      },
      {
        t: "table",
        rows: [
          ...(e.batch ? [] : [["তাঁর অংশ", `${tk(e.capital)} ÷ ${tk(e.totalCapital)} = ${share}`]]),
          ["সূত্র", e.batch ? (loss ? `${tk(Math.abs(e.profit))} লস, তাঁর মূলধন ${tk(e.capital)} পর্যন্ত` : `${tk(e.profit)} × ${pc(e.rateBps)}`) : loss ? `${tk(Math.abs(e.profit))} লস × ${share}` : e.rateOf === "TOTAL" ? `${tk(e.profit)} × ${pc(e.rateBps)}` : `${tk(e.profit)} × ${share} × ${pc(e.rateBps)}`],
          ...(e.runningOrders ? [["এখনো চলমান অর্ডার", `${bn(e.runningOrders)}টি, শেষ হলে পরের হিসাবে আসবে`]] : []),
        ],
      },
    );
  }
  const undrawn = Math.round((s.snapshot.undrawn - s.due) * 100) / 100;
  blocks.push(
    { t: "h", text: "তাঁর হিসাব" },
    {
      t: "table", right: [1], total: true,
      rows: [
        ["আগের হিসাব পর্যন্ত মোট ফল", tk(s.previous, true)],
        ...(s.refilled > 0 ? [["এবার আগের লস পূরণ", tk(s.refilled, true)]] : []),
        ...(s.profit > 0 ? [["এবার লাভ", tk(s.profit, true)]] : []),
        ...(s.loss !== 0 ? [["এবার লস", tk(-Math.abs(s.loss), true)]] : []),
        ["এখন পর্যন্ত মোট ফল", tk(s.entitled, true)],
      ],
    },
    {
      t: "table", right: [1],
      rows: [
        ["আগে নেওয়া লাভ", tk(s.taken)],
        ["এবার দেওয়া হবে", tk(s.due)],
        ["মূলধন এখন (লস বাদে)", tk(s.snapshot.capital)],
        [s.mode === "PAY_EACH" ? "এবার দেওয়ার পর না-তোলা লাভ" : "জমা থাকা লাভ", tk(undrawn > 0 ? undrawn : 0)],
        ["সেদিন তাঁর পুরো অংশের মূল্য", tk(s.value)],
        ["লাভ দেওয়ার ধরন", PAYOUT_MODE_LABEL[s.mode]],
      ],
    },
    p(`এই হিসাব পাওয়ার দিন বাদে ${bn(s.disputeDays)} দিনের মধ্যে আপত্তি না জানালে এটি গৃহীত বলে ধরা হবে। এটি আগের সময়ের ফল, ভবিষ্যতের প্রতিশ্রুতি নয়।`),
  );
  return paper("STATEMENT", "লাভ-লসের হিসাব", h, blocks);
}
const ordersOf = (e: SettlementSnapshot["periods"][number]) =>
  e.lines.find((l) => l.key === "orders")?.amount ?? 0;

const EXIT_ROUTE = { CASH_OR_SELL: "নগদে, না কুলালে মাল বেচে ধাপে ধাপে", FIXED_INSTALMENTS: "ঠিক করা মূল্যে কিস্তিতে, বা একবারে নগদে" };
const termRows = (t: TermSettings): [string, string][] => [
  ["কত দিন পর পর হিসাব", `${bn(t.settlementEveryDays)} দিন`],
  ["লাভ দেওয়া", PAYOUT_MODE_LABEL[t.payoutMode]],
  ["জমা লাভ দেওয়ার সময়", t.payoutMode === "ACCUMULATE" ? `${bn(t.payoutEveryDays)} দিন` : "প্রযোজ্য নয়"],
  ["যত দিন টাকা তোলা যাবে না", `${bn(t.lockInDays)} দিন`],
  ["তোলার আগে জানানো", `${bn(t.exitNoticeDays)} দিন`],
  ["শোধের সময়", `${bn(t.exitPayWithinDays)} দিন`],
  ["তোলার পথ", EXIT_ROUTE[t.exitRoute]],
  ["আপত্তির সময়", `${bn(t.disputeDays)} দিন`],
];

export function addendumPaper(h: PaperHead, d: { from: TermSettings; to: TermSettings; effectiveDay: string }): Doc {
  const after = termRows(d.to);
  const rows = termRows(d.from).map(([k, v], i) => [k, v, after[i][1]]).filter(([, a, b]) => a !== b);
  return paper("ADDENDUM", "চুক্তির সংযোজনী", h, [
    p(`চুক্তি ${h.contractNumber}-এর নিচের শর্তগুলো ${bnDay(d.effectiveDay)} তারিখের হিসাবের পর থেকে বদলাবে। ওই দিন পর্যন্ত আগের শর্ত চলবে।`),
    rows.length
      ? { t: "table", head: ["শর্ত", "আগে", "এখন থেকে"], rows }
      : p("কোনো শর্ত বদলায়নি।"),
    p("চুক্তির বাকি সব ধারা আগের মতোই থাকবে। এই সংযোজনী মূল চুক্তির অংশ।"),
    { t: "table", rows: [["সইয়ের তারিখ", ""], ["স্থান", ""]] },
    both(h),
    { t: "sign", people: [{ role: "সাক্ষী ১", name: "" }, { role: "সাক্ষী ২", name: "" }] },
  ]);
}

/** Leaving another way than the contract says, this once. */
export function routePaper(h: PaperHead, d: { from: TermSettings["exitRoute"]; to: "CASH" | "INSTALMENTS" | "SELL_DOWN"; noticeDay: string; payWithin: number }): Doc {
  return paper("ADDENDUM", "চুক্তির সংযোজনী: টাকা তোলার পথ", h, [
    p(`চুক্তি ${h.contractNumber}-এ ${bnDay(d.noticeDay)} তারিখের নোটিশে টাকা তোলার পথ শুধু এইবারের জন্য বদলানো হলো।`),
    { t: "table", head: ["শর্ত", "চুক্তিতে", "এবার"], rows: [["তোলার পথ", EXIT_ROUTE[d.from], ROUTE_LABEL[d.to]]] },
    p({
      CASH: `মূল্যায়নের দিন ঠিক হওয়া পুরো টাকা ${bn(d.payWithin)} দিনের মধ্যে নগদে দেওয়া হবে।`,
      INSTALMENTS: `মূল্যায়নের দিন মূল্য ঠিক হয়ে যাবে, আর তা ${bn(d.payWithin)} দিনের মধ্যে কিস্তিতে দেওয়া হবে। মূল্য ঠিক হওয়ার পরের লাভ-লস তাঁর নয়, আর দেরির জন্য কোনো বাড়তি টাকা নেই।`,
      SELL_DOWN: `মাল বেচে ধাপে ধাপে টাকা দেওয়া হবে, ${bn(d.payWithin)} দিনের মধ্যে। যেটুকু বাকি থাকবে তা ততদিন লাভ-লসে থাকবে।`,
    }[d.to]),
    p("চুক্তির বাকি সব ধারা আগের মতোই থাকবে। এই সংযোজনী মূল চুক্তির অংশ।"),
    { t: "table", rows: [["সইয়ের তারিখ", ""], ["স্থান", ""]] },
    both(h),
    { t: "sign", people: [{ role: "সাক্ষী ১", name: "" }, { role: "সাক্ষী ২", name: "" }] },
  ]);
}

/** A musharaka partner's new rate, from the next ratio on. */
export function ratePaper(h: PaperHead, d: { from: number; to: number; startsOn: string; why: string | null }): Doc {
  return paper("ADDENDUM", "চুক্তির সংযোজনী: লাভের হার", h, [
    p(`চুক্তি ${h.contractNumber}-এ লাভের হার ${bnDay(d.startsOn)} থেকে বদলাচ্ছে। ওই দিনের আগের লাভ-লস আগের হারেই থাকবে।`),
    { t: "table", head: ["শর্ত", "আগে", "এখন থেকে"], rows: [["ব্যবসার মোট লাভের কত ভাগ", pc2(d.from), pc2(d.to)]] },
    p(d.why ? `সম্মতি: ${d.why}` : "একজন অংশীদার টাকা তোলায় অনুপাত বদলেছে। মূল চুক্তিতে লেখা নিয়মে হার নিজে কমেছে।"),
    p("লস আগের মতোই মূলধনের অনুপাতে। চুক্তির বাকি সব ধারা একই থাকবে।"),
    both(h),
  ]);
}

/** A loss past a partner's capital: once signed, theirs stops there and the rest is the owners'. */
export function overLossPaper(h: PaperHead, d: { capital: number; loss: number; consent: string }): Doc {
  return paper("ADDENDUM", "চুক্তির সংযোজনী: মূলধনের বেশি লস", h, [
    p(`চুক্তি ${h.contractNumber}-এ ${bnDay(h.day)} পর্যন্ত ${h.investor}-এর ভাগের লস তাঁর মূলধনের চেয়ে বেশি হয়েছে।`),
    { t: "table", right: [1], total: true, rows: [
      ["তাঁর ভাগের লস", tk(d.loss)], ["এর মধ্যে তাঁর মূলধন থেকে যাবে", tk(-d.capital, true)], ["বাকিটা ব্যবসার মালিকরা বহন করবেন", tk(Math.round((d.loss - d.capital) * 100) / 100)],
    ] },
    p("এই চুক্তিতে তাঁর লস তাঁর মূলধনেই থামবে। পুরোনো অর্ডারের ফলে অঙ্ক বদলালেও একই নিয়ম চলবে। তাঁকে বাড়তি কোনো টাকা দিতে হবে না।"),
    p(`সবার সম্মতি: ${d.consent}`),
    p("চুক্তির বাকি সব ধারা আগের মতোই থাকবে। এই সংযোজনী মূল চুক্তির অংশ, দুই পক্ষের সইয়ের পর কার্যকর।"),
    { t: "table", rows: [["সইয়ের তারিখ", ""], ["স্থান", ""]] },
    both(h),
    { t: "sign", people: [{ role: "সাক্ষী ১", name: "" }, { role: "সাক্ষী ২", name: "" }] },
  ]);
}

/** Somebody's part bought at the day's price, which wasn't the figure signed for. */
export function boughtPartPaper(h: PaperHead, d: { signed: number; capital: number; from: string; consent: string }): Doc {
  return paper("ADDENDUM", "চুক্তির সংযোজনী: চূড়ান্ত মূলধন", h, [
    p(`${bnDay(h.day)} তারিখের মূল্যায়নে চুক্তি ${d.from}-এর অংশের দাম হয়েছে ${tk(d.capital)}। ${h.investor} এই দামে অংশটি কিনেছেন।`),
    { t: "table", head: ["শর্ত", "সইয়ের সময়", "চূড়ান্ত"], right: [1, 2], rows: [["মূলধন", tk(d.signed), tk(d.capital)]] },
    p(`কথায়: ${amountInWords(d.capital)}`),
    p(`ক্রেতার সম্মতি: ${d.consent}`),
    p("এই চুক্তিতে আর কোনো টাকা দেওয়ার কথা বাকি নেই। বাকি সব ধারা আগের মতোই থাকবে। এই সংযোজনী মূল চুক্তির অংশ।"),
    both(h),
  ]);
}

/**
 * What their part was worth on the way out, and how it will be paid.
 *
 * Two sums, each with its own total: how the worth came about, and what of it
 * is being taken now.
 */
export function exitPaper(h: PaperHead, d: {
  value: number; profitPart: number; capitalPart: number; put: number; /** Everything already had, profit and capital. */ received: number; /** All of their part that day. */ worth: number; result: number; route: keyof typeof ROUTE_LABEL; payWithin: number; partial: boolean; batch?: boolean;
}): Doc {
  const whole = d.worth;
  // More was advanced than there turned out to be: what they have had is theirs.
  const waived = round2(whole - (d.put + d.result - d.received));
  return paper("EXIT", d.partial ? "আংশিক টাকা তোলার হিসাব" : d.batch ? "চালান শেষের হিসাব" : "বের হওয়ার মূল্যায়ন", h, [
    p(`চুক্তি ${h.contractNumber} · মূল্যায়নের দিন ${bnDay(h.day)}`),
    { t: "table", right: [1], total: true, rows: [
      ["মোট দেওয়া মূলধন", tk(d.put)],
      ["এই দিন পর্যন্ত লাভ-লসের মোট ফল", tk(d.result, true)],
      ...(d.received ? [["আগে নেওয়া লাভ, অগ্রিম ও মূলধন", tk(-d.received, true)]] : []),
      ...(waived ? [["আগে বেশি দেওয়া হয়েছে, ফেরত চাওয়া হবে না", tk(waived, true)]] : []),
      ["এই দিনে তাঁর পুরো অংশের মূল্য", tk(whole)],
    ] },
    { t: "table", right: [1], total: true, rows: [
      ["না-তোলা লাভ থেকে", tk(d.profitPart)],
      ["মূলধন থেকে (লস বাদে)", tk(d.capitalPart)],
      [d.partial ? "এবার তোলা" : "মোট পাওনা", tk(d.value)],
    ] },
    p(`কথায়: ${amountInWords(d.value)}`),
    p(d.partial
      ? `বাকি ${tk(round2(whole - d.value))} আগের মতোই লাভ-লসে থাকবে, নতুন অনুপাতে।`
      : `শোধের পথ: ${ROUTE_LABEL[d.route]}। সময়: ${bn(d.payWithin)} দিনের মধ্যে। ${d.batch ? "চালানের সব অর্ডার শেষ হওয়ার পর এই হিসাব, তাই পরে আর সমন্বয় হবে না।" : "তাঁর সময়ের পুরোনো অর্ডারের জন্য একবার শেষ সমন্বয় হবে, এরপর আর নয়।"}`),
    both(h),
  ]);
}

/** Nothing left between them. Signed once everything is paid. */
export function releasePaper(h: PaperHead, d: { value: number; adjustment: number; paid: number; startDay: string; put: number; received: number }): Doc {
  const left = Math.round((d.value + d.adjustment - d.paid) * 100) / 100;
  return paper("RELEASE", "চূড়ান্ত নিষ্পত্তি ও দায়মুক্তিপত্র", h, [
    p(`চুক্তি ${h.contractNumber} · শুরু ${bnDay(d.startDay)}`),
    { t: "table", right: [1], total: true, rows: [
      ["বের হওয়ার দিনের মূল্য", tk(d.value)],
      ["পুরোনো অর্ডারের শেষ সমন্বয়", tk(d.adjustment, true)],
      ["এই মূল্য থেকে দেওয়া হয়েছে", tk(-d.paid, true)],
      ["সইয়ের আগে দিতে হবে", tk(left)],
    ] },
    { t: "table", right: [1], rows: [["পুরো মেয়াদে মূলধন হিসেবে দিয়েছেন", tk(d.put)], ["বাকি অঙ্কসহ মোট ফেরত ও লাভ পেয়েছেন", tk(d.received + left)]] },
    { t: "box", text: "উপরের সব টাকা বুঝে পাওয়ার পর এই চুক্তি থেকে দুই পক্ষের কারও কাছে কারও আর কোনো পাওনা বা দাবি রইল না। পরে পুরোনো কোনো অর্ডারে লাভ বা লস হলে তা ব্যবসার।" },
    { t: "table", rows: [["সইয়ের তারিখ", ""], ["স্থান", ""]] },
    both(h),
    { t: "sign", people: [{ role: "সাক্ষী ১", name: "" }, { role: "সাক্ষী ২", name: "" }] },
  ]);
}

/** Any filtered piece of the history, exactly the rows on the screen. */
export function historyPaper(h: PaperHead, d: {
  badges: string[]; from: string | null; to: string; opening: number; closing: number; rows: HistoryRow[]; numbers: Map<string, string>; filter?: string;
}): Doc {
  return paper("HISTORY", "বিনিয়োগের history", h, [
    p(`${h.investor} · ${d.badges.join(", ")}`, true),
    p(`সময়: ${d.from ? bnDay(d.from) : "শুরু"} থেকে ${bnDay(d.to)}${d.filter && d.filter !== "all" ? ` · ${FILTER_LABEL[d.filter]}` : ""}`),
    {
      t: "table", head: ["তারিখ", "ঘটনা", "চুক্তি", "অঙ্ক", "তাঁর পাওনা"], right: [3, 4], total: true,
      rows: [
        ["", "শুরুর জের", "", "", tk(d.opening)],
        ...d.rows.map((r) => [bnDay(r.day), HISTORY_EVENTS[r.event], d.numbers.get(r.contractId) ?? "", r.amount === null ? "" : tk(r.amount, true), tk(r.owed)]),
        ["", "শেষের জের", "", "", tk(d.closing)],
      ],
    },
    p("পাওনা শেষ বন্ধ করা হিসাব পর্যন্ত। চলমান সময়ের আনুমানিক লাভ-লস এতে নেই। এটি আগের ফল, ভবিষ্যতের প্রতিশ্রুতি নয়।"),
  ]);
}

/** One cell of a CSV. Text a spreadsheet would run as a formula is defused. */
export function csvCell(v: string | number | null): string {
  if (v === null) return "";
  if (typeof v === "number") return String(v);
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function historyCsv(d: { opening: number; closing: number; rows: HistoryRow[]; numbers: Map<string, string> }): string {
  const lines: (string | number | null)[][] = [
    ["তারিখ", "ঘটনা", "চুক্তি", "অঙ্ক", "তাঁর পাওনা", "নোট"],
    ["", "শুরুর জের", "", null, d.opening, ""],
    ...d.rows.map((r) => [r.day, HISTORY_EVENTS[r.event], d.numbers.get(r.contractId) ?? "", r.amount, r.owed, r.note ?? ""]),
    ["", "শেষের জের", "", null, d.closing, ""],
  ];
  return "\uFEFF" + lines.map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** An owner's holding, their part of the profit, and what they have had of it. */
export function ownershipPaper(d: {
  business: Business; today: string; person: { id: string; name: string }; shares: number; total: number; percent: number;
  account: { entitled: bigint; paid: bigint; left: bigint };
  events: { kind: keyof typeof SHARE_EVENT_LABEL; day: string | null; fromId: string | null; shares: number; amount: { toString(): string }; docNumber: string | null; settled: unknown }[];
  payouts: { amount: { toString(): string }; distribution: { date: Date } }[];
}): Doc {
  const n = (x: number) => bn(x.toLocaleString("en-IN"));
  const h: PaperHead = { number: "মালিকানা", day: d.today, business: d.business, investor: d.person.name, contractNumber: "" };
  const settled = d.events.length ? d.account.paid - d.payouts.reduce((s, x) => s + toPaisa(x.amount.toString()), toPaisa(0)) : toPaisa(0);
  return paper("HISTORY", "মালিকানার বিবরণ", h, [
    p(`${bnDay(d.today)} পর্যন্ত ${d.business.name}-এর খাতায় ${d.person.name}-এর মালিকানা ও লাভ-লসের হিসাব।`),
    { t: "table", rows: [
      ["তাঁর share", n(d.shares)], ["কোম্পানির মোট share", n(d.total)], ["মালিকানা", `${bn(d.percent.toFixed(2))}% (${n(d.shares)} ÷ ${n(d.total)})`],
    ] },
    { t: "h", text: "Share কীভাবে এল" },
    { t: "table", head: ["তারিখ", "ঘটনা", "দলিল", "Share", "টাকা"], right: [3, 4], rows: d.events.map((e) => [
      bnDay(e.day!), SHARE_EVENT_LABEL[e.kind], e.docNumber ?? "", `${e.fromId === d.person.id ? "−" : "+"}${n(e.shares)}`, tk(Number(e.amount)),
    ]) },
    { t: "h", text: "লাভ-লসের ভাগ" },
    p("প্রতিটি সময়ের লাভ বা লস সেই সময়কার share অনুপাতে ভাগ হয়। investor-দের অংশ আগে বাদ যায়।"),
    { t: "table", right: [1], total: true, rows: [
      ["এ পর্যন্ত তাঁর ভাগের লাভ-লস", tk(d.account.entitled, true)],
      ["লাভ হিসেবে পেয়েছেন", tk(-d.payouts.reduce((s, x) => s + toPaisa(x.amount.toString()), toPaisa(0)), true)],
      ["Share বসানোর আগের বণ্টন, আর নতুন মালিক আসার দিন মেটানো আগের হিসাব", tk(-settled, true)],
      ["এখন জের", tk(d.account.left, true)],
    ] },
    ...(d.payouts.length ? [
      { t: "h", text: "কবে কত পেয়েছেন" } as Block,
      { t: "table", head: ["তারিখ", "টাকা"], right: [1], rows: d.payouts.map((x) => [bnDay(dhakaDayKey(x.distribution.date)), tk(Number(x.amount))]) } as Block,
    ] : []),
    { t: "box", text: "এটা হিসাবের বিবরণ, শেয়ার সার্টিফিকেট বা আইনি দলিল নয়। মালিকানা প্রমাণ হয় উপরে লেখা দলিলে।" },
  ]);
}
