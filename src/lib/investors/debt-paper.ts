import { amountInWords } from "./amount-in-words";
import { bn } from "./contract-kinds";
import { bnDay, tk, type Block, type Business, type Doc, type DocumentKind } from "./document";
import { fromPaisa, sumPaisa, toPaisa } from "./paisa";

/** The papers of a debt (৩.৭): the agreement, a receipt for every payment, and where it stands. */

export type DebtPaper = {
  number: string;
  version: number;
  day: string;
  kind: "MURABAHA" | "QARD";
  business: Business;
  person: { name: string; fatherName: string | null; address: string | null; phone: string | null; nationalId: string | null };
  /** The whole debt: the price agreed, or the sum lent. */
  total: bigint;
  cost: bigint | null;
  profit: bigint | null;
  goods: { name: string; quantity: number } | null;
  days: { requestedDay: string | null; boughtDay: string | null; possessedDay: string | null };
  plan: { dueDay: string; amount: bigint }[];
};

/** Boxes to fill before anybody can be asked to sign. */
export function missingForDebt(p: DebtPaper): string[] {
  const need: [string, string | null | undefined][] = [
    ["অর্থদাতার নাম", p.person.name], ["অর্থদাতার পিতা বা মাতার নাম", p.person.fatherName], ["অর্থদাতার ঠিকানা", p.person.address],
    ["অর্থদাতার ফোন", p.person.phone], ["অর্থদাতার পরিচয়পত্রের নম্বর", p.person.nationalId],
    ["ব্যবসার ঠিকানা", p.business.address], ["ব্যবসার ফোন", p.business.phone],
    ["ব্যবসার পক্ষে কে সই করবেন", p.business.signer], ["তাঁর পদবি", p.business.signerRole],
  ];
  return need.filter(([, v]) => !v?.trim()).map(([label]) => label);
}

const TITLE = { MURABAHA: "মুরাবাহা: বাকিতে পণ্য কেনার চুক্তিপত্র", QARD: "কর্জে হাসানা: সুদমুক্ত ধারের চুক্তিপত্র" };

export function debtDocument(p: DebtPaper): Doc {
  const goods = p.kind === "MURABAHA";
  const lender = goods ? "বিক্রেতা" : "ধারদাতা";
  const blocks: Block[] = [];
  let n = 0;
  const clause = (title: string, ...body: Block[]) => blocks.push({ t: "h", text: `ধারা ${bn(++n)}। ${title}` }, ...body);
  const para = (text: string, bold = false): Block => ({ t: "p", text, bold });
  const list = (...items: string[]): Block => ({ t: "ul", items });
  const words = `${tk(p.total)} (কথায়: ${amountInWords(fromPaisa(p.total))})`;

  clause("এক নজরে", {
    t: "table",
    rows: goods
      ? [
          ["পণ্য", `${p.goods!.name}, ${bn(p.goods!.quantity)} পিস`], ["বিক্রেতার কেনা দাম", tk(p.cost!)], ["বিক্রেতার লাভ", tk(p.profit!)],
          ["মোট বিক্রয়মূল্য", tk(p.total)], ["শোধ", `${bn(p.plan.length)} কিস্তিতে, শেষ তারিখ ${bnDay(p.plan.at(-1)!.dueDay)}`],
        ]
      : [
          ["ধারের টাকা", tk(p.total)], ["ফেরত দেওয়ার টাকা", `${tk(p.total)}, এর বেশি কিছু নয়`],
          ["শোধ", `${bn(p.plan.length)} কিস্তিতে, শেষ তারিখ ${bnDay(p.plan.at(-1)!.dueDay)}`],
        ],
  });
  clause(
    "দুই পক্ষ",
    para("প্রথম পক্ষ: ব্যবসা", true),
    { t: "table", rows: [["নাম", p.business.name], ["ঠিকানা", p.business.address], ["ফোন", p.business.phone], ["ব্যবসার পক্ষে সই করছেন", `${p.business.signer}, ${p.business.signerRole}`]] },
    para(`দ্বিতীয় পক্ষ: ${lender}`, true),
    {
      t: "table", personal: true,
      rows: [
        ["নাম", p.person.name], ["পিতা বা মাতার নাম", p.person.fatherName ?? ""], ["ঠিকানা", p.person.address ?? ""],
        ["ফোন", p.person.phone ?? ""], ["পরিচয়পত্রের নম্বর", p.person.nationalId ?? ""],
      ],
    },
  );
  if (goods) {
    clause(
      "পণ্য কেনা ও দখল",
      { t: "table", head: ["ধাপ", "তারিখ"], rows: [
        ["ব্যবসা পণ্য কেনার ইচ্ছা জানিয়েছে", bnDay(p.days.requestedDay!)], ["বিক্রেতা পণ্য নিজে কিনেছেন", bnDay(p.days.boughtDay!)],
        ["বিক্রেতা পণ্য নিজের দখলে নিয়েছেন", bnDay(p.days.possessedDay!)],
      ] },
      para("বিক্রির মুহূর্ত পর্যন্ত পণ্যের মালিক বিক্রেতা। ততক্ষণ পণ্য নষ্ট বা হারালে সেই ক্ষতি তাঁর। এই চুক্তিতে সই হলে মালিকানা ব্যবসার হবে।"),
    );
    clause(
      "দাম",
      para(`বিক্রেতা পণ্যটি ${tk(p.cost!)} টাকায় কিনেছেন এবং ${tk(p.profit!)} লাভ যোগ করে মোট ${words} দামে ব্যবসার কাছে বাকিতে বিক্রি করলেন।`),
      para("দুই পক্ষ কেনা দাম ও লাভ দুটোই জানেন। এই দাম চূড়ান্ত, পরে বাড়বে না।"),
    );
  } else {
    clause(
      "ধারের টাকা",
      para(`ধারদাতা ব্যবসাকে ${words} ধার দিচ্ছেন। টাকা হাতে পাওয়ার দিন থেকে এটি ব্যবসার দেনা, আর টাকা পেলে ব্যবসা রসিদ দেবে।`),
      para("ব্যবসা ঠিক এই টাকাটাই ফেরত দেবে। এর ওপর সুদ, লাভ, উপহার বা অন্য কোনো বাড়তি সুবিধার শর্ত নেই।"),
    );
  }
  clause(
    "শোধের সূচি",
    { t: "table", head: ["কিস্তি", "তারিখ", "টাকা"], right: [2], total: true, rows: [
      ...p.plan.map((x, i) => [bn(i + 1), bnDay(x.dueDay), tk(x.amount)]), ["মোট", "", tk(sumPaisa(p.plan.map((x) => x.amount)))],
    ] },
    para("প্রতিবার টাকা দেওয়ার পর লিখিত রসিদ হবে, তাতে বাকি কত তা লেখা থাকবে।"),
  );
  clause(
    "দেরি হলে",
    list(
      "দেরির জন্য জরিমানা বা বাড়তি টাকা যোগ হবে না। দেনার অঙ্ক একই থাকবে।",
      "সময়মতো দিতে না পারলে ব্যবসা আগেই জানাবে, আর দুই পক্ষ নতুন তারিখ ঠিক করবে।",
      "সত্যিকারের অসুবিধা থাকলে সময় দেওয়া হবে।",
    ),
  );
  clause(
    "আগে শোধ ও ছাড়",
    para(`ব্যবসা যেকোনো সময় পুরো বা আংশিক টাকা আগে দিতে পারবে। ${lender} চাইলে নিজের ইচ্ছায় কিছু ছাড় দিতে পারেন, কিন্তু ছাড় এই চুক্তির শর্ত নয় এবং দাবি করা যাবে না।`),
  );
  clause(
    "লাভ-লসের সাথে সম্পর্ক",
    para(`এটি দেনা, ব্যবসায় বিনিয়োগ নয়। ব্যবসায় লাভ হলে ${lender} বাড়তি কিছু পাবেন না, লস হলেও তাঁর পাওনা কমবে না।`),
    para("ব্যবসা বন্ধ হলে মালিক ও বিনিয়োগকারীদের টাকা দেওয়ার আগে এই দেনা শোধ হবে।"),
  );
  clause(
    "মৃত্যু হলে",
    para(`${lender} মারা গেলে বাকি টাকা তাঁর উত্তরাধিকারীরা পাবেন। ব্যবসার মালিক মারা গেলে ব্যবসা ও তাঁর উত্তরাধিকার থেকে আগে এই দেনা শোধ হবে।`),
  );
  clause(
    "বিরোধ হলে",
    para("আগে দুই পক্ষ বসে মেটানোর চেষ্টা করবেন। না হলে দুই পক্ষের মানা একজন সালিশ ঠিক করবেন, তাতেও না হলে বাংলাদেশের আইন অনুযায়ী মীমাংসা হবে।"),
  );
  clause(
    "সই",
    para("দুই পক্ষ চুক্তির সব ধারা পড়ে ও বুঝে দুই সাক্ষীর সামনে সই করলেন। চুক্তির দুটি মূল কপি, এক পক্ষের কাছে একটি করে থাকবে।"),
    { t: "table", rows: [["সইয়ের তারিখ", ""], ["স্থান", ""]] },
    { t: "sign", people: [
      { role: `ব্যবসার পক্ষে, ${p.business.signerRole}`, name: p.business.signer }, { role: lender, name: p.person.name },
      { role: "সাক্ষী ১", name: "" }, { role: "সাক্ষী ২", name: "" },
    ] },
  );
  return { v: 1, kind: "CONTRACT", title: TITLE[p.kind], number: p.number, version: p.version, day: p.day, business: p.business, investor: p.person.name, cover: true, blocks };
}

export type DebtHead = { number: string; day: string; business: Business; investor: string; contractNumber: string };
const paper = (kind: DocumentKind, title: string, h: DebtHead, blocks: Block[]): Doc => ({
  v: 1, kind, title, number: h.number, version: 1, day: h.day, business: h.business, investor: h.investor, cover: false, blocks,
});
const both = (h: DebtHead): Block => ({
  t: "sign", people: [{ role: `ব্যবসার পক্ষে${h.business.signerRole ? `, ${h.business.signerRole}` : ""}`, name: h.business.signer }, { role: "অর্থদাতা", name: h.investor }],
});

/** Money lent, paid back or let go, each with what is left after it. */
export function debtReceipt(h: DebtHead, d: { type: "RECEIVED" | "REPAID" | "WAIVED"; amount: bigint; total: bigint; left: bigint; method: string | null }): Doc {
  const sum = `${tk(d.amount)} (কথায়: ${amountInWords(fromPaisa(d.amount))})`;
  const title = { RECEIVED: "ধারের টাকা পাওয়ার রসিদ", REPAID: "শোধের রসিদ", WAIVED: "ছাড়ের স্বীকৃতি" }[d.type];
  const text = {
    RECEIVED: `${h.investor}-এর কাছ থেকে চুক্তি ${h.contractNumber} অনুযায়ী ${sum} ধার হিসেবে পাওয়া গেল।`,
    REPAID: `চুক্তি ${h.contractNumber}-এর দেনা থেকে ${h.investor}-কে ${sum} দেওয়া হলো।`,
    WAIVED: `${h.investor} নিজের ইচ্ছায় চুক্তি ${h.contractNumber}-এর দেনা থেকে ${sum} ছেড়ে দিলেন। এটি কোনো শর্ত বা দাবি থেকে নয়।`,
  }[d.type];
  return paper("RECEIPT", title, h, [
    { t: "p", text },
    { t: "table", rows: [
      ...(d.method ? [["মাধ্যম", d.method]] : []), ["মোট দেনা", tk(d.total)], ["এ পর্যন্ত শোধ ও ছাড়", tk(d.total - d.left)], ["বাকি", tk(d.left)],
    ] },
    ...(d.left === BigInt(0) ? [{ t: "box", text: "দেনা পুরো শেষ। এই চুক্তিতে কারও কাছে কারও আর কোনো পাওনা নেই।" } as Block] : []),
    both(h),
  ]);
}

/** The whole debt, its instalments, what was paid and what is left (৩.১৬). */
export function debtStatement(h: DebtHead, d: {
  kind: "MURABAHA" | "QARD"; total: bigint; left: bigint; plan: { dueDay: string; amount: bigint; paid: bigint; left: bigint }[];
  moves: { day: string; type: "RECEIVED" | "REPAID" | "WAIVED"; amount: { toString(): string }; method: string | null }[];
}): Doc {
  const of = (type: string) => sumPaisa(d.moves.filter((m) => m.type === type).map((m) => toPaisa(m.amount.toString())));
  return paper("STATEMENT", "দেনার হিসাব", h, [
    { t: "p", text: `চুক্তি ${h.contractNumber}, ${bnDay(h.day)} পর্যন্ত।` },
    { t: "table", right: [1], total: true, rows: [
      [d.kind === "QARD" ? "ধার নেওয়া হয়েছে" : "বাকিতে কেনা পণ্যের দাম", tk(d.total)], ["শোধ হয়েছে", tk(-of("REPAID"), true)],
      ["অর্থদাতা ছাড় দিয়েছেন", tk(-of("WAIVED"), true)], ["বাকি", tk(d.left)],
    ] },
    { t: "h", text: "কিস্তি" },
    { t: "table", head: ["কিস্তি", "তারিখ", "টাকা", "মিটেছে", "বাকি"], right: [2, 3, 4], rows: d.plan.map((x, i) => [bn(i + 1), bnDay(x.dueDay), tk(x.amount), tk(x.paid), tk(x.left)]) },
    ...(d.moves.length ? [
      { t: "h", text: "লেনদেন" } as Block,
      { t: "table", head: ["তারিখ", "কী", "মাধ্যম", "টাকা"], right: [3], rows: d.moves.map((m) => [bnDay(m.day), DEBT_TXN_LABEL[m.type], m.method ?? "", tk(toPaisa(m.amount.toString()))]) } as Block,
    ] : []),
    { t: "p", text: "দেরি হলেও দেনার সাথে বাড়তি কিছু যোগ হয় না।" },
  ]);
}

export const DEBT_TXN_LABEL = { RECEIVED: "ধার পাওয়া", REPAID: "শোধ", WAIVED: "ছাড়" } as const;
