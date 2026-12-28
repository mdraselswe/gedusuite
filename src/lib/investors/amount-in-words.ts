import { toPaisa } from "./paisa";

/** Taka in words, as a contract or a receipt has to say it. */

// Every number to ninety-nine has its own word in Bangla; none is built up.
const SMALL = (
  "শূন্য এক দুই তিন চার পাঁচ ছয় সাত আট নয় " +
  "দশ এগারো বারো তেরো চৌদ্দ পনেরো ষোলো সতেরো আঠারো উনিশ " +
  "বিশ একুশ বাইশ তেইশ চব্বিশ পঁচিশ ছাব্বিশ সাতাশ আটাশ উনত্রিশ " +
  "ত্রিশ একত্রিশ বত্রিশ তেত্রিশ চৌত্রিশ পঁয়ত্রিশ ছত্রিশ সাঁইত্রিশ আটত্রিশ উনচল্লিশ " +
  "চল্লিশ একচল্লিশ বিয়াল্লিশ তেতাল্লিশ চুয়াল্লিশ পঁয়তাল্লিশ ছেচল্লিশ সাতচল্লিশ আটচল্লিশ উনপঞ্চাশ " +
  "পঞ্চাশ একান্ন বায়ান্ন তিপ্পান্ন চুয়ান্ন পঞ্চান্ন ছাপ্পান্ন সাতান্ন আটান্ন উনষাট " +
  "ষাট একষট্টি বাষট্টি তেষট্টি চৌষট্টি পঁয়ষট্টি ছেষট্টি সাতষট্টি আটষট্টি উনসত্তর " +
  "সত্তর একাত্তর বাহাত্তর তিয়াত্তর চুয়াত্তর পঁচাত্তর ছিয়াত্তর সাতাত্তর আটাত্তর উনআশি " +
  "আশি একাশি বিরাশি তিরাশি চুরাশি পঁচাশি ছিয়াশি সাতাশি আটাশি উননব্বই " +
  "নব্বই একানব্বই বিরানব্বই তিরানব্বই চুরানব্বই পঁচানব্বই ছিয়ানব্বই সাতানব্বই আটানব্বই নিরানব্বই"
).split(" ");

const STEPS: [number, string][] = [[10_000_000, " কোটি"], [100_000, " লক্ষ"], [1000, " হাজার"], [100, "শত"]];

export function numberInWords(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Not a whole number: ${n}`);
  if (n < 100) return SMALL[n];
  for (const [size, name] of STEPS) {
    if (n >= size) {
      const rest = n % size;
      return numberInWords(Math.floor(n / size)) + name + (rest ? ` ${numberInWords(rest)}` : "");
    }
  }
  throw new Error("unreachable");
}

export function amountInWords(taka: number): string {
  const paisa = toPaisa(taka);
  if (paisa < BigInt(0)) return `ঋণাত্মক ${amountInWords(-taka)}`;
  const whole = Number(paisa / BigInt(100));
  const part = Number(paisa % BigInt(100));
  return `${numberInWords(whole)} টাকা${part ? ` ${numberInWords(part)} পয়সা` : ""} মাত্র`;
}
