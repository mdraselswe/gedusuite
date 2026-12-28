import { CONTRACT_KINDS, type ContractKind } from "./contract-rules";

/**
 * What each way of doing business is called, and the colour it wears.
 *
 * The one place for it. The Record is what makes a new kind without a badge a
 * type error rather than a blank chip somewhere.
 */
export const CONTRACT_KIND_INFO: Record<
  ContractKind,
  { label: string; hint: string; solid: string; line: string; ready: boolean }
> = {
  BATCH_MUDARABA: {
    label: "চালান মুদারাবা",
    hint: "নির্দিষ্ট চালানে টাকা, লাভ চুক্তির হারে, লস মূলধন থেকে",
    solid: "bg-emerald-600 text-white",
    line: "border-emerald-600/60 text-emerald-700 dark:text-emerald-400",
    ready: false,
  },
  POOL_MUDARABA: {
    label: "মুদারাবা",
    hint: "পুরো ব্যবসায় টাকা, পরিশ্রম ব্যবসার",
    solid: "bg-blue-600 text-white",
    line: "border-blue-600/60 text-blue-700 dark:text-blue-400",
    ready: true,
  },
  MUSHARAKA: {
    label: "মুশারাকা",
    hint: "অংশীদার, লস মূলধনের অনুপাতে",
    solid: "bg-violet-600 text-white",
    line: "border-violet-600/60 text-violet-700 dark:text-violet-400",
    ready: false,
  },
  MURABAHA: {
    label: "মুরাবাহা",
    hint: "বাকিতে মাল, নির্দিষ্ট দেনা",
    solid: "bg-orange-600 text-white",
    line: "border-orange-600/60 text-orange-700 dark:text-orange-400",
    ready: false,
  },
  QARD: {
    label: "কর্জে হাসানা",
    hint: "সুদমুক্ত ধার, যত নেওয়া তত ফেরত",
    solid: "bg-slate-600 text-white",
    line: "border-slate-500/60 text-slate-700 dark:text-slate-300",
    ready: false,
  },
  SHARE: {
    label: "শেয়ারহোল্ডার",
    hint: "কোম্পানির মালিক, লাভ-লস share অনুযায়ী",
    solid: "bg-amber-500 text-black",
    line: "border-amber-500/70 text-amber-700 dark:text-amber-400",
    ready: false,
  },
};

export type BadgeSource = { kind: ContractKind; ended: boolean; suffix?: string };
export type KindBadge = { kind: ContractKind; ended: boolean; count: number; text: string };

/**
 * The badges somebody wears, read off their contracts. Never stored or set by
 * hand. A kind they still have a live contract in shows solid even if an older
 * one ended.
 */
export function badgesFor(contracts: readonly BadgeSource[]): KindBadge[] {
  return CONTRACT_KINDS.flatMap((kind) => {
    const mine = contracts.filter((c) => c.kind === kind);
    if (mine.length === 0) return [];
    const live = mine.filter((c) => !c.ended);
    const shown = live.length ? live : mine;
    const suffix = shown.find((c) => c.suffix)?.suffix;
    const text =
      CONTRACT_KIND_INFO[kind].label +
      (suffix ? ` ${suffix}` : "") +
      (shown.length > 1 ? ` ×${bn(shown.length)}` : "") +
      (live.length ? "" : " · শেষ");
    return [{ kind, ended: live.length === 0, count: shown.length, text }];
  });
}

/** Bangla digits, for words on a screen or a page. */
export function bn(value: string | number): string {
  return String(value).replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[+d]);
}

export const CONTRACT_STATUS_LABEL = {
  DRAFT: "খসড়া",
  READY: "সইয়ের জন্য তৈরি",
  SIGNED: "সই হয়েছে",
  ACTIVE: "চালু",
  EXITING: "বের হচ্ছেন",
  CLOSED: "শেষ",
  CANCELLED: "বাতিল",
} as const;

export const PAYOUT_MODE_LABEL = {
  PAY_EACH: "প্রতি চক্রে লাভ দেওয়া",
  ACCUMULATE: "লাভ জমা রেখে একসাথে দেওয়া",
  REINVEST: "লাভ মূলধনে যোগ (প্রতিবার সম্মতিতে)",
} as const;
