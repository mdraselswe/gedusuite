import { formatMoney } from "@/lib/money";
import { bn } from "./contract-kinds";
import { fromPaisa } from "./paisa";

/**
 * A printed paper as data: what is stored, encrypted, when a document is
 * locked, and all the printer is ever given. Reprinting one never goes back to
 * a template or to today's settings.
 */
export type Block =
  | { t: "h"; text: string }
  | { t: "p"; text: string; bold?: boolean }
  | { t: "ul"; items: string[] }
  | { t: "table"; head?: string[]; rows: string[][]; /** Money columns. */ right?: number[]; /** Last row is a total. */ total?: boolean; /** Rubbed out with the rest of somebody's details. */ personal?: boolean }
  | { t: "box"; text: string }
  | { t: "sign"; people: { role: string; name: string }[] }
  | { t: "break" };

export const DOCUMENT_KINDS = ["CONTRACT", "ADDENDUM", "RECEIPT", "STATEMENT", "EXIT", "RELEASE", "HISTORY"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export type Business = { name: string; logoUrl: string | null; address: string; phone: string; signer: string; signerRole: string };

export type Doc = {
  v: 1;
  kind: DocumentKind;
  title: string;
  number: string;
  version: number;
  day: string;
  business: Business;
  investor: string;
  /** A page of its own at the front, and room for initials at every foot. */
  cover: boolean;
  blocks: Block[];
};

const MONTHS = ["জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন", "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর"];

/** ২০২৭-০১-০১ said the way people write it. */
export function bnDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${bn(d)} ${MONTHS[m - 1]} ${bn(y)}`;
}
export const tk = (v: bigint | number, signed = false) =>
  bn(formatMoney(typeof v === "bigint" ? fromPaisa(v) : v, { exact: true, signed }));
export const pc = (bps: number) => `${bn((bps / 100).toFixed(2).replace(/\.?0+$/, "") || "0")}%`;
export const pc2 = (bps: number) => `${bn((bps / 100).toFixed(2))}%`;

export const ERASED = "মুছে ফেলা হয়েছে";

/** The same paper without the details that identify somebody. */
export function withoutPersonal(doc: Doc): Doc {
  return {
    ...doc,
    blocks: doc.blocks.map((b) =>
      b.t === "table" && b.personal ? { ...b, rows: b.rows.map(([label, ...rest]) => [label, ...rest.map(() => ERASED)]) } : b,
    ),
  };
}
