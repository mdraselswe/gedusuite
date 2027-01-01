import { amountInWords } from "./amount-in-words";
import { addDays, cycleDates, type InvestmentKind, type TermSettings, type DEFAULT_POOL } from "./contract-rules";
import { CONTRACT_KIND_INFO, PAYOUT_MODE_LABEL, bn } from "./contract-kinds";
import { bnDay, pc, pc2, tk, type Block, type Business, type Doc } from "./document";
import { entitlement, type Rate } from "./entitlement";
import { LINE_LABEL } from "./labels";
import { fromPaisa, toPaisa } from "./paisa";
import { shareBps } from "./pool-valuation";

/**
 * The contract itself (৩.১৬), written from its settings and the engine.
 *
 * Nobody types a number into it. Every figure below is one the app will later
 * hold the contract to, so the paper and the books can't say different things.
 */

export type Party = {
  name: string; fatherName: string | null; address: string | null; phone: string | null; nationalId: string | null;
  statementTo: string | null; nomineeName: string | null; nomineeRelation: string | null;
};

export type ContractPaper = {
  number: string;
  version: number;
  /** The day the paper was drawn up. */
  day: string;
  /** When the money is expected; the real day goes on the receipt. */
  plannedDay: string;
  kind: InvestmentKind;
  business: Business;
  investor: Party;
  capital: bigint;
  rate: Rate;
  investorWorks: boolean;
  termDays: number;
  terms: TermSettings;
  pool: typeof DEFAULT_POOL;
  /** Capital already in: the owners', and other investors'. */
  owners: bigint;
  others: bigint;
  valuation: { key: string; amount: number }[];
  extraTerms: string | null;
  replacesNumber: string | null;
};

/** Boxes that have to be filled before anybody can be asked to sign. */
export function missingFields(p: ContractPaper): string[] {
  const need: [string, string | null | undefined][] = [
    ["Investor-এর নাম", p.investor.name],
    ["Investor-এর পিতা বা মাতার নাম", p.investor.fatherName],
    ["Investor-এর ঠিকানা", p.investor.address],
    ["Investor-এর ফোন", p.investor.phone],
    ["Investor-এর পরিচয়পত্রের নম্বর", p.investor.nationalId],
    ["হিসাব পাঠানোর নম্বর বা ইমেইল", p.investor.statementTo],
    ["মনোনীত ব্যক্তির নাম", p.investor.nomineeName],
    ["মনোনীত ব্যক্তির সম্পর্ক", p.investor.nomineeRelation],
    ["ব্যবসার নাম", p.business.name],
    ["ব্যবসার ঠিকানা", p.business.address],
    ["ব্যবসার ফোন", p.business.phone],
    ["ব্যবসার পক্ষে কে সই করবেন", p.business.signer],
    ["তাঁর পদবি", p.business.signerRole],
  ];
  return need.filter(([, v]) => !v?.trim()).map(([label]) => label);
}

const TITLE: Record<InvestmentKind, string> = {
  POOL_MUDARABA: "মুদারাবা বিনিয়োগ চুক্তিপত্র",
  BATCH_MUDARABA: "চালান মুদারাবা বিনিয়োগ চুক্তিপত্র",
  MUSHARAKA: "মুশারাকা অংশীদারি চুক্তিপত্র",
};

/** ৩.১৪, as it stands in every contract. */
export function profitRules(pool: typeof DEFAULT_POOL, batch = false): string[][] {
  if (batch) {
    return [
      ["বিক্রি", "পণ্য ডেলিভারি হয়ে টাকা ব্যবসার তহবিলে আসার পর বিক্রি ধরা হবে"],
      ["কোন মাল আগে বিক্রি", "একই পণ্যের যে মাল আগে কেনা, সেটাই আগে বিক্রি ধরা হবে। ব্যবসার নিজের মাল ও বিনিয়োগকারীর মালে একই নিয়ম"],
      ["পণ্যের দাম", "এই চালান যে দামে কেনা হয়েছে, ঠিক সেই দামে"],
      ["কুরিয়ার, COD, ছাড়, উপহার ও প্যাকেজিং", "প্রতি অর্ডারের খরচ ওই অর্ডারের মালে ভাগ হবে, চালানের মালের অংশ বাদ যাবে"],
      ["ফেরত বা বাতিল অর্ডার", "মাল নিজের চালানে ফিরবে, আসা-যাওয়ার খরচ ওই মালের অংশমতো বাদ যাবে"],
      ["বিজ্ঞাপন ও বিশেষ খরচ", "শুধু এই চালানের জন্য হলে, বাড়তি শর্তে লেখা অংশে। প্রতিটি আসল খরচের এন্ট্রির সাথে মেলানো থাকবে"],
      ["দোকান ভাড়া, বেতন ও ব্যবসা চালানোর সাধারণ খরচ", "বাড়তি শর্তে লেখা না থাকলে ধরা হবে না"],
      ["নষ্ট, চুরি বা হারানো মাল", "যে চালানের মাল, কেনা দামে সেই চালানের লস"],
      ["উপহারে দেওয়া বা অন্য কাজে সরানো মাল", "ব্যবসা চালানকে কেনা দাম দেবে, এতে লাভও নেই, লসও নেই"],
      ["অনাদায়ী টাকা", `ডেলিভারির ${bn(pool.badDebtDays)} দিন পরও না এলে লস; পরে এলে আবার যোগ`],
      ["মালিকের বেতন বা ব্যক্তিগত খরচ", "কখনো চালানের খরচ হিসেবে ধরা হবে না"],
      ["একই কেনায় একাধিক বিনিয়োগকারীর টাকা", "ওই কেনায় যাঁর যত টাকা, লাভ-লস সেই অনুপাতে ভাগ হবে"],
      ["হিসাব বন্ধের পর পুরোনো অর্ডারে পরিবর্তন", "পরের হিসাবে সমন্বয় হবে"],
    ];
  }
  return [
    ["বিক্রি", "পণ্য ডেলিভারি হয়ে টাকা ব্যবসার তহবিলে আসার পর বিক্রি ধরা হবে"],
    ["পণ্যের দাম", "সব কেনার গড় দামে"],
    ["কুরিয়ার, COD, প্যাকেজিং, বুস্টিং ও বিজ্ঞাপন", "খরচ হিসেবে বাদ যাবে"],
    ["দোকান ভাড়া, কর্মচারীর বেতন, বিদ্যুৎ, ইন্টারনেট, মোবাইল বিল", "খরচ হিসেবে বাদ যাবে"],
    ["ওয়েবসাইট, সফটওয়্যার, ব্যাংক ও পেমেন্ট চার্জ", "খরচ হিসেবে বাদ যাবে"],
    ["যাতায়াত, জ্বালানি, আপ্যায়ন", "শুধু ব্যবসার কাজে হলে বাদ যাবে"],
    ["অফিসের জিনিস, মেরামত, পেশাদার ফি, ব্যবসার কর ও লাইসেন্স ফি", "বাদ যাবে। কারও নিজের আয়কর নয়"],
    ["যন্ত্রপাতি", `${tk(pool.equipmentSpreadMin)} বা তার বেশি দামের হলে কয়েক মাসে ভাগ করে (সাধারণত ${bn(pool.equipmentSpreadMonths)} মাস), তার কমে একবারে`],
    ["একসাথে দেওয়া কয়েক মাসের খরচ", "মাসে মাসে ভাগ করে"],
    ["নষ্ট, চুরি বা হারানো মাল", "লস হিসেবে ধরা হবে"],
    ["অনাদায়ী টাকা", `ডেলিভারির ${bn(pool.badDebtDays)} দিন পরও না এলে লস; পরে এলে আবার যোগ`],
    ["মালিকের বেতন", pool.ownerSalaryMonthly > 0 ? `মাসে ${tk(pool.ownerSalaryMonthly)} খরচ হিসেবে বাদ যাবে` : "ধরা হবে না"],
    ["মালিকের ব্যক্তিগত খরচ", "কখনো ব্যবসার খরচ হিসেবে ধরা হবে না"],
    ["মালিক বা তাঁর আত্মীয়ের কাছ থেকে কেনা", "সেদিনের বাজারদর পর্যন্ত ধরা হবে, বেশি অংশ মালিকের নিজের"],
    ["আন্দাজে টাকা কেটে রাখা", "হবে না, শুধু আসল লস ধরা হবে"],
    ["হিসাব বন্ধের পর পুরোনো অর্ডারে পরিবর্তন", "পরের হিসাবে সমন্বয় হবে"],
    ["উপরের কোথাও না পড়লে", "অন্য খরচ হিসেবে নাম ও অঙ্কসহ আলাদা লাইনে দেখানো হবে"],
  ];
}

export const signedShare = (p: Pick<ContractPaper, "capital" | "owners" | "others">) =>
  shareBps(p.capital, p.capital + p.owners + p.others);

const rateText = (r: Rate, batch: boolean) => (batch ? `এই চালানের লাভের ${pc(r.bps)}` : r.of === "TOTAL" ? `ব্যবসার মোট লাভের ${pc(r.bps)}` : `তাঁর অংশের লাভের ${pc(r.bps)}`);

function payoutText(t: TermSettings): string {
  if (t.payoutMode === "PAY_EACH") return "প্রতিবার হিসাব চূড়ান্ত হলে লাভ দেওয়া হবে।";
  if (t.payoutMode === "ACCUMULATE") {
    return `লাভ জমা থাকবে এবং ${bn(t.payoutEveryDays)} দিন পর পর একসাথে দেওয়া হবে। জমা লাভ বিনিয়োগকারীর পাওনা, মালিকরা তা নিতে পারবেন না।`;
  }
  return "বিনিয়োগকারীর লিখিত সম্মতিতে লাভ মূলধনে যোগ হবে। সম্মতি না দিলে লাভ তাঁর পাওনা হিসেবে থাকবে।";
}

export function contractDocument(p: ContractPaper): Doc {
  const total = p.capital + p.owners + p.others;
  const share = pc2(signedShare(p));
  const end = addDays(p.plannedDay, p.termDays);
  const dates = cycleDates(p.plannedDay, end, p.terms.settlementEveryDays);
  const musharaka = p.kind === "MUSHARAKA";
  const batch = p.kind === "BATCH_MUDARABA";
  const working = musharaka && p.investorWorks;
  const mine = (profit: number) => entitlement({ capital: p.capital, totalCapital: total, rate: p.rate }, toPaisa(profit));
  const [first, second] = ["প্রথম পক্ষ", "দ্বিতীয় পক্ষ"];
  const blocks: Block[] = [];
  let n = 0;
  const clause = (title: string, ...body: Block[]) => blocks.push({ t: "h", text: `ধারা ${bn(++n)}। ${title}` }, ...body);
  const para = (text: string, bold = false): Block => ({ t: "p", text, bold });
  const list = (...items: (string | false)[]): Block => ({ t: "ul", items: items.filter((x): x is string => !!x) });

  clause("এক নজরে", {
    t: "table",
    rows: [
      ["চুক্তির ধরন", CONTRACT_KIND_INFO[p.kind].label],
      ["বিনিয়োগের টাকা", tk(p.capital)],
      ["মেয়াদ", `${bn(p.termDays)} দিন, টাকা খাটানো শুরুর দিন থেকে`],
      ["লাভের ভাগ", rateText(p.rate, batch)],
      ["লসের ভাগ", batch ? "এই চালানের লস, সর্বোচ্চ তাঁর মূলধন পর্যন্ত" : "মূলধনের অনুপাতে"],
      ["হিসাব", `${bn(p.terms.settlementEveryDays)} দিন পর পর`],
      ["লাভ দেওয়া", PAYOUT_MODE_LABEL[p.terms.payoutMode]],
      ["মেয়াদের আগে টাকা তোলা", batch ? "চালানের সব অর্ডার শেষ হলে, দুই পক্ষের সম্মতিতে" : `প্রথম ${bn(p.terms.lockInDays)} দিন পর, ${bn(p.terms.exitNoticeDays)} দিন আগে জানিয়ে`],
      ["টাকা শোধের সময়", `${batch ? "শেষ হিসাবের" : "মূল্য ঠিক হওয়ার"} ${bn(p.terms.exitPayWithinDays)} দিনের মধ্যে`],
      ...(p.replacesNumber ? [["যে চুক্তির জায়গায়", p.replacesNumber]] : []),
    ],
  });
  clause(
    "দুই পক্ষ",
    para(`${first}: ব্যবসা (এই চুক্তিতে “ব্যবসা”)`, true),
    {
      t: "table",
      rows: [["নাম", p.business.name], ["ঠিকানা", p.business.address], ["ফোন", p.business.phone], ["ব্যবসার পক্ষে সই করছেন", `${p.business.signer}, ${p.business.signerRole}`]],
    },
    para(`${second}: ${musharaka ? "অংশীদার" : "বিনিয়োগকারী"} (এই চুক্তিতে “বিনিয়োগকারী”)`, true),
    {
      t: "table", personal: true,
      rows: [
        ["নাম", p.investor.name], ["পিতা বা মাতার নাম", p.investor.fatherName ?? ""], ["ঠিকানা", p.investor.address ?? ""],
        ["ফোন", p.investor.phone ?? ""], ["পরিচয়পত্রের নম্বর", p.investor.nationalId ?? ""],
        ["মনোনীত ব্যক্তি", [p.investor.nomineeName, p.investor.nomineeRelation && `(${p.investor.nomineeRelation})`].filter(Boolean).join(" ")],
      ],
    },
  );
  clause(
    "বিনিয়োগের টাকা",
    para(`বিনিয়োগকারী মোট ${tk(p.capital)} (কথায়: ${amountInWords(fromPaisa(p.capital))}) দেবেন। টাকা দেওয়ার সম্ভাব্য তারিখ ${bnDay(p.plannedDay)}।`),
    list(
      batch ? "টাকা একবারে বা কয়েক কিস্তিতে দেওয়া যাবে। প্রতি কিস্তি যেদিন খাটানো শুরু হবে, সেদিন থেকে তা দিয়ে এই চালানের মাল কেনা যাবে।" : "টাকা একবারে বা কয়েক কিস্তিতে দেওয়া যাবে। প্রতি কিস্তি যেদিন ব্যবসায় খাটানো শুরু হবে, তার পরদিন থেকে সেটি লাভ-লসে অংশ নেবে।",
      "টাকা পেলে ব্যবসা লিখিত রসিদ দেবে। রসিদ এই চুক্তির অংশ।",
      "খাটানো শুরুর আগ পর্যন্ত টাকা বিনিয়োগকারীর আমানত। ততদিন এতে লাভও নেই, লসও নেই, আর চাইলে পুরোটা ফেরত পাবেন।",
    ),
  );
  clause(
    "টাকার ব্যবহার",
    para(batch
      ? "টাকা শুধু এই চুক্তির চালানের মাল কেনায় খাটবে। কোন মাল, কতটি, কত দামে কেনা হলো তা কেনার দিনই এই চুক্তির নামে লেখা হবে। ব্যবসার বাকি মাল বা লাভ-লসের সাথে এর সম্পর্ক নেই।"
      : "টাকা ব্যবসার পুরো মূলধনের সাথে মিশে খাটবে, আলাদা কোনো চালান বা পণ্যে নয়।"),
    list(
      batch ? "যাবে: এই চালানের পণ্য কেনা। বিক্রির টাকা থেকে বাদ যাবে শুধু এই চুক্তিতে লেখা খরচ।" : "যাবে: পণ্য কেনা, প্যাকেজিং, কুরিয়ার, বিজ্ঞাপন এবং ব্যবসা চালানোর নিয়মিত খরচ।",
      "যাবে না: মালিক বা অন্য কারও ব্যক্তিগত খরচ, ব্যক্তিগত ঋণ শোধ, সুদের লেনদেন, এই ব্যবসার বাইরের কাজ।",
      "এই চুক্তির টাকা থেকে কাউকে ধার দেওয়া যাবে না।",
    ),
  );
  if (!batch) clause(
    "ব্যবসার মূল্য ও বিনিয়োগকারীর অংশ",
    para(`${bnDay(p.day)} তারিখের মূল্যায়ন:`),
    {
      t: "table", head: ["খাত", "টাকা"], right: [1], total: true,
      rows: [
        ...p.valuation.filter((l) => l.amount !== 0).map((l) => [LINE_LABEL[l.key] ?? l.key, tk(l.amount, true)]),
        ["টাকা আসার আগে সবার মূলধন", tk(p.owners + p.others)],
      ],
    },
    {
      t: "table", head: ["কার", "মূলধন", "অংশ"], right: [1, 2], total: true,
      rows: [
        ["মালিকরা", tk(p.owners), pc2(shareBps(p.owners, total))],
        ...(p.others > BigInt(0) ? [["অন্য বিনিয়োগকারী", tk(p.others), pc2(shareBps(p.others, total))]] : []),
        ["এই চুক্তির বিনিয়োগকারী", tk(p.capital), share],
        ["মোট", tk(total), pc2(10_000)],
      ],
    },
    list(
      `চূড়ান্ত অংশ ঠিক হবে টাকা খাটানোর দিনের মূল্যায়নে, আর রসিদে লেখা থাকবে।`,
      `সেদিন তাঁর অংশ ${share} থেকে ${pc2(p.terms.shareToleranceBps)}-এর বেশি কমবেশি হলে টাকা খাটানো হবে না। তখন নতুন অংশ লিখে আবার সই হবে, নয়তো পুরো টাকা ফেরত যাবে।`,
      `অন্য কারও অংশ কিনে ঢুকলে দাম হবে কেনার দিনের মূল্যায়নে সেই অংশের মূল্য, তবে ${tk(p.capital)}-এর বেশি নয়। দাম কম হলে সেই দামই তাঁর মূলধন হবে, আর সংযোজনীতে লেখা থাকবে।`,
      "পরে কেউ টাকা দিলে বা তুললে সবার অংশ নতুন করে হিসাব হবে। আগের সময়ের লাভ-লস তাতে বদলাবে না।",
    ),
  );
  clause(
    "লাভের ভাগ",
    para(
      batch
        ? `এই চালানের মাল বিক্রি করে সব খরচ বাদে যা লাভ হবে, তার ${pc(p.rate.bps)} পাবেন বিনিয়োগকারী, বাকি ${pc(10_000 - p.rate.bps)} পাবে ব্যবসা, পরিশ্রম ও পরিচালনার জন্য। সূত্র: চালানের লাভ × ${pc(p.rate.bps)}।`
        : p.rate.of === "TOTAL"
        ? `লাভ হলে বিনিয়োগকারী পাবেন ব্যবসার মোট লাভের ${pc(p.rate.bps)}। সূত্র: মোট লাভ × ${pc(p.rate.bps)}।`
        : `লাভ হলে প্রথমে মূলধনের অনুপাতে তাঁর অংশের লাভ বের হবে। তার ${pc(p.rate.bps)} পাবেন বিনিয়োগকারী, বাকি ${pc(10_000 - p.rate.bps)} পাবে ব্যবসা, পরিশ্রম ও পরিচালনার জন্য। সূত্র: মোট লাভ × তাঁর অংশ × ${pc(p.rate.bps)}।`,
    ),
    list(
      "আগে লস হয়ে থাকলে পরের লাভ দিয়ে আগে সেই লস পূরণ হবে, তারপর লাভ ভাগ হবে।",
      "কোনো নির্দিষ্ট অঙ্কের লাভ ঠিক করা নেই। লাভ না হলে লাভ দেওয়া হবে না।",
      musharaka && "মূলধনের অনুপাত বদলালে নতুন হার দুই পক্ষ লিখিতভাবে ঠিক করবেন। কোনো অংশীদার টাকা তোলায় সবার লাভের ভাগ মিলে সীমা ছাড়ালে সব অংশীদারের হার একই অনুপাতে নিজে কমবে, যাতে ব্যবসার ভাগ আগের জায়গায় থাকে।",
      musharaka && !working && "বিনিয়োগকারী ব্যবসায় কাজ করবেন না, তাই তাঁর লাভের হার কখনো তাঁর মূলধনের অংশের বেশি হবে না। অংশ কমে গেলে হারও সেই পর্যন্ত কমবে।",
    ),
  );
  clause(
    "লসের ভাগ",
    para(
      batch
        ? "চালানে লস হলে পুরো লস যাবে বিনিয়োগকারীর মূলধন থেকে, সর্বোচ্চ তাঁর দেওয়া মূলধন পর্যন্ত। এর বাইরে তাঁর কাছে কিছু চাওয়া যাবে না। ব্যবসা তার পরিশ্রমের মূল্য হারাবে। ব্যবসার অন্য মালের লস তাঁর নয়।"
        : musharaka
        ? "লস হলে প্রত্যেকে নিজের মূলধনের অনুপাতে লস বহন করবেন। লাভের ভাগ আলাদা হলেও লসের ভাগ এভাবেই হবে।"
        : "লস হলে বিনিয়োগকারী তাঁর মূলধনের অনুপাতে লস বহন করবেন, সর্বোচ্চ তাঁর দেওয়া মূলধন পর্যন্ত। এর বাইরে তাঁর কাছে কিছু চাওয়া যাবে না। ব্যবসা তার পরিশ্রমের মূল্য হারাবে।",
    ),
    list(
      "ব্যবসার অবহেলা, চুক্তির শর্ত ভাঙা বা অসততার কারণে লস হলে সেটা ব্যবসার মালিকদের, বিনিয়োগকারীর নয়।",
      musharaka && "মোট লস কারও মূলধনের চেয়ে বেশি হয়ে গেলে সব অংশীদার একসাথে বসে লিখিত সিদ্ধান্ত নেবেন।",
    ),
  );
  clause("লাভ-লস কীভাবে ধরা হবে", { t: "table", head: ["বিষয়", "নিয়ম"], rows: profitRules(p.pool, batch) });
  clause(
    "হিসাব ও টাকা দেওয়া",
    para(`প্রতি ${bn(p.terms.settlementEveryDays)} দিন পর হিসাব হবে। ${bnDay(p.plannedDay)} তারিখে টাকা খাটানো শুরু হলে হিসাবের তারিখগুলো:`),
    { t: "table", head: ["হিসাব", "তারিখ"], rows: dates.map((d, i) => [`${bn(i + 1)} নম্বর${i === dates.length - 1 ? " (শেষ)" : ""}`, bnDay(d)]) },
    list(
      "টাকা অন্য দিনে খাটানো শুরু হলে তারিখগুলো সেই অনুযায়ী বদলাবে এবং রসিদে লেখা থাকবে।",
      payoutText(p.terms),
      `হিসাব পাঠানো হবে: ${p.investor.statementTo ?? ""}।`,
      `হিসাব পাঠানোর দিন বাদে ${bn(p.terms.disputeDays)} দিনের মধ্যে আপত্তি না জানালে হিসাবটি গৃহীত বলে ধরা হবে।`,
      "আপত্তি থাকলে শুধু সেই অঙ্কটি মীমাংসা পর্যন্ত আটকে থাকবে, বাকি টাকা দেওয়া হবে।",
      "চক্রের হিসাব সাময়িক। পুরোনো অর্ডার ফেরত এলে বা লস হলে পরের হিসাবে সমন্বয় হবে।",
      "অগ্রিম নিলে তা পরের লাভ থেকে, না হলে মূলধন থেকে কাটা যাবে।",
    ),
  );
  if (batch) clause(
    "মেয়াদ ও চালান শেষ করা",
    list(
      `মেয়াদ ${bn(p.termDays)} দিন। নতুন চালানের জন্য নতুন চুক্তি লাগবে।`,
      "টাকা মালে আটকে থাকে, তাই চালানের সব অর্ডার শেষ হওয়ার আগে মূলধন তোলা যাবে না।",
      "শেষ দিনে মাল থেকে গেলে ব্যবসা সেদিনের বাজারদরে তা কিনে নেবে। দাম সেদিনই দুই পক্ষের সম্মতিতে ঠিক হবে, আগে থেকে ঠিক করা যাবে না।",
      `তিনি পাবেন তাঁর মূলধন (লস বাদ দিয়ে) ও না-তোলা লাভ, শেষ হিসাবের ${bn(p.terms.exitPayWithinDays)} দিনের মধ্যে। যত টাকা দিয়েছিলেন ঠিক তত ফেরতের কথা এতে নেই।`,
      "সব টাকা শোধ হলে দুই পক্ষ দায়মুক্তিপত্রে সই করবেন। তারপর পুরোনো অর্ডারের ফল ব্যবসার।",
    ),
  );
  else clause(
    "মেয়াদ, নবায়ন ও আগে টাকা তোলা",
    list(
      `মেয়াদ ${bn(p.termDays)} দিন। নবায়ন নিজে থেকে হবে না, নতুন চুক্তি লাগবে।`,
      p.terms.lockInDays > 0 && `প্রথম ${bn(p.terms.lockInDays)} দিন টাকা তোলা যাবে না, দুই পক্ষ লিখিতভাবে রাজি হলে যাবে।`,
      `তারপর তুলতে চাইলে ${bn(p.terms.exitNoticeDays)} দিন আগে লিখে জানাতে হবে। নোটিশের সময়ও তিনি লাভ-লসে থাকবেন।`,
      "তোলার দিন ব্যবসার মূল্যায়ন হবে। তিনি পাবেন সেদিন পর্যন্ত তাঁর মূলধন (লস বাদ দিয়ে) ও না-তোলা লাভ। যত টাকা দিয়েছিলেন ঠিক তত ফেরতের কথা এতে নেই।",
      p.terms.exitRoute === "CASH_OR_SELL"
        ? `টাকা নগদে দেওয়া হবে। নগদ না কুলালে মাল বেচে ধাপে ধাপে, ${bn(p.terms.exitPayWithinDays)} দিনের মধ্যে। বাকি অংশ ততদিন লাভ-লসে থাকবে।`
        : `দুই পক্ষের সম্মতিতে মূল্য ঠিক করে ${bn(p.terms.exitPayWithinDays)} দিনের মধ্যে কিস্তিতে দেওয়া হবে, ব্যবসা চাইলে একবারে নগদেও দিতে পারবে। মূল্য ঠিক হওয়ার পরের লাভ-লস তাঁর নয়।`,
      `আংশিক টাকা তুললে ${p.terms.exitRoute === "FIXED_INSTALMENTS" ? "তা একবারে নগদে দেওয়া হবে, " : ""}আগে না-তোলা লাভ, তারপর মূলধন থেকে যাবে।`,
      "সব শেষে পুরোনো অর্ডারের জন্য একবার শেষ সমন্বয় হবে, তারপর দুই পক্ষ দায়মুক্তিপত্রে সই করবেন।",
    ),
  );
  clause(
    "দুই পক্ষের দায়িত্ব",
    para("ব্যবসা:", true),
    list(
      "সততা ও যত্নের সাথে ব্যবসা চালাবে এবং প্রতিটি লেনদেনের হিসাব রাখবে।",
      "যুক্তিসঙ্গত সময়ে চাইলে বিনিয়োগকারীকে তাঁর হিসাবের কাগজ দেখাবে।",
      "বিনিয়োগকারীর ব্যক্তিগত তথ্য গোপন রাখবে।",
    ),
    para("বিনিয়োগকারী:", true),
    list(
      working
        ? "ব্যবসার কাজে অংশ নেবেন। কোন কাজ করবেন তা দুই পক্ষ লিখে ঠিক করবেন।"
        : "দৈনন্দিন পরিচালনায় হস্তক্ষেপ করবেন না। পরামর্শ দিতে পারবেন, সিদ্ধান্ত ব্যবসার।",
      "ব্যবসার হিসাব, সরবরাহকারী ও ক্রেতার তথ্য গোপন রাখবেন।",
      "ঠিকানা, ফোন বা মনোনীত ব্যক্তি বদলালে জানাবেন।",
    ),
  );
  clause(
    "বিশেষ পরিস্থিতি",
    list(
      `বিনিয়োগকারীর মৃত্যু হলে তাঁর পাওনার জন্য ব্যবসা মনোনীত ব্যক্তি ${p.investor.nomineeName ?? ""}-এর সাথে যোগাযোগ করবে। টাকা দেওয়া হবে আইনত উত্তরাধিকারীদের, প্রয়োজনীয় কাগজ দেখে।`,
      "ব্যবসার প্রধান পরিচালকের মৃত্যু বা দীর্ঘ অসুস্থতায় নতুন কেনাকাটা থেমে মূল্যায়ন হবে, আর এই চুক্তির নিয়মে পাওনা শোধ হবে।",
      "ব্যবসা বন্ধ হলে সব দেনা শোধের পর যা থাকবে, তা থেকে এই চুক্তির নিয়মে পাওনা দেওয়া হবে।",
      "বন্যা, আগুন, মহামারি বা সরকারি নিষেধাজ্ঞার মতো দুর্যোগে হিসাব ও শোধের সময় দুই পক্ষের আলোচনায় যুক্তিসঙ্গতভাবে বাড়বে।",
    ),
  );
  clause("বিরোধ মীমাংসা", para("মতভেদ হলে আগে দুই পক্ষ আলোচনায় বসবেন। ৩০ দিনে মীমাংসা না হলে দুই পক্ষের মানা একজন সালিশের কাছে যাবেন। তাতেও না হলে বাংলাদেশের আইন অনুযায়ী ব্যবস্থা নেওয়া যাবে।"));
  clause(
    "চুক্তি পরিবর্তন",
    para("মুখের কথায় এই চুক্তি বদলাবে না। বদলাতে হলে দুই পক্ষের সই করা সংযোজনী লাগবে। কোনো ধারা অকার্যকর হলেও বাকি ধারা বহাল থাকবে।"),
  );
  if (p.extraTerms) clause("বাড়তি শর্ত", ...p.extraTerms.split(/\n+/).filter(Boolean).map((x) => para(x)));
  clause(
    "ঝুঁকির ঘোষণা",
    { t: "box", text: "আমি বুঝেছি যে এটি ব্যবসায় বিনিয়োগ। লাভ হতে পারে, লসও হতে পারে। লাভের বা আসল টাকা ফেরতের কোনো গ্যারান্টি আমাকে দেওয়া হয়নি। চুক্তিটি পড়ে ও বুঝে, নিজের ইচ্ছায় সই করছি।" },
    { t: "sign", people: [{ role: "বিনিয়োগকারীর আলাদা সই", name: p.investor.name }] },
  );
  // Nobody should sign a page that says nothing of what they are signing.
  blocks.push({ t: "break" });
  clause(
    "সই",
    para("দুই পক্ষ চুক্তির সব ধারা পড়ে ও বুঝে দুই সাক্ষীর সামনে সই করলেন। চুক্তির দুটি মূল কপি, এক পক্ষের কাছে একটি করে থাকবে।"),
    { t: "table", rows: [["সইয়ের তারিখ", ""], ["স্থান", ""]] },
    {
      t: "sign",
      people: [
        { role: `ব্যবসার পক্ষে, ${p.business.signerRole}`, name: p.business.signer }, { role: "বিনিয়োগকারী", name: p.investor.name },
        { role: "সাক্ষী ১", name: "" }, { role: "সাক্ষী ২", name: "" },
      ],
    },
  );
  // A batch is as big as its own capital, so its example must fit inside it.
  const sample = batch ? Math.min(50_000, Math.floor(fromPaisa(p.capital) / 2)) : 50_000;
  const said = bn(sample.toLocaleString("en-IN"));
  const [win, lose] = [mine(sample), mine(-sample)];
  blocks.push(
    { t: "break" },
    { t: "h", text: "পরিশিষ্ট ক। তাঁর নিজের অঙ্কে উদাহরণ" },
    para(`${batch ? "ধরা হলো চালানের সব মাল তাঁর টাকায় কেনা" : `ধরা হলো তাঁর অংশ ${share}`}। অঙ্কগুলো শুধু হিসাব বোঝানোর জন্য, কত লাভ হবে তার আন্দাজ নয়।`),
    {
      t: "table", head: [batch ? "চালানের ফল" : "ব্যবসার ফল", "তাঁর ফল", batch ? "ব্যবসার" : "বাকি সবার", "তখন সব তুললে পাবেন"], right: [1, 2, 3],
      rows: [
        [`${said} লাভ`, tk(win, true), tk(toPaisa(sample) - win, true), tk(p.capital + win)],
        [`${said} লস`, tk(lose, true), tk(toPaisa(-sample) - lose, true), tk(p.capital + lose)],
        [`আগে ${said} লস, পরে ${said} লাভ`, tk(mine(0), true), tk(0), tk(p.capital)],
      ],
    },
    para("শেষ সারিতে পরের লাভ আগের লস পূরণ করেছে, তাই কেউ আলাদা লাভ পাননি।"),
  );
  return {
    v: 1, kind: "CONTRACT", title: TITLE[p.kind], number: p.number, version: p.version, day: p.day, business: p.business,
    investor: p.investor.name, cover: true, blocks,
  };
}

/** Words that promise what this contract may never promise. A warning, not a proof. */
export function guaranteeWords(text: string | null | undefined): string[] {
  const found = (text ?? "").match(/গ্যারান্টি|গ্যারান্টী|নিশ্চিত লাভ|নিশ্চয়তা|ফিক্সড|নির্দিষ্ট লাভ|মাসে মাসে লাভ|আসল ফেরত|guarantee\w*|fixed (?:profit|return)/gi);
  return [...new Set(found ?? [])];
}
