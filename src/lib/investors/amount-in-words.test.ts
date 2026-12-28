import { describe, expect, it } from "vitest";
import { amountInWords, numberInWords } from "./amount-in-words";

describe("amount in words", () => {
  it.each([
    [0, "শূন্য টাকা মাত্র"],
    [1, "এক টাকা মাত্র"],
    [99, "নিরানব্বই টাকা মাত্র"],
    [100, "একশত টাকা মাত্র"],
    [100000, "এক লক্ষ টাকা মাত্র"],
    [200000, "দুই লক্ষ টাকা মাত্র"],
    [12345678.5, "এক কোটি তেইশ লক্ষ পঁয়তাল্লিশ হাজার ছয়শত আটাত্তর টাকা পঞ্চাশ পয়সা মাত্র"],
    [1234567890, "একশত তেইশ কোটি পঁয়তাল্লিশ লক্ষ সাতষট্টি হাজার আটশত নব্বই টাকা মাত্র"],
    [0.05, "শূন্য টাকা পাঁচ পয়সা মাত্র"],
  ])("%s", (n, words) => expect(amountInWords(n)).toBe(words));

  it("has a word of its own for every number to ninety-nine", () => {
    const all = Array.from({ length: 100 }, (_, i) => numberInWords(i));
    expect(new Set(all).size).toBe(100);
    expect(all.every(Boolean)).toBe(true);
    expect([20, 29, 39, 49, 59, 69, 79, 89].map((n) => all[n])).toEqual(
      ["বিশ", "উনত্রিশ", "উনচল্লিশ", "উনপঞ্চাশ", "উনষাট", "উনসত্তর", "উনআশি", "উননব্বই"],
    );
  });
});
