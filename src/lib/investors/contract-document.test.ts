import { describe, expect, it } from "vitest";
import { contractDocument, guaranteeWords, missingFields, signedShare, type ContractPaper } from "./contract-document";
import { DEFAULT_POOL, DEFAULT_TERMS, addDays, cycleDates } from "./contract-rules";
import { ERASED, bnDay, pc, tk, withoutPersonal, type Block, type Doc } from "./document";
import { entitlement } from "./entitlement";
import { csvCell, historyCsv, receiptPaper, statementPaper } from "./papers";
import { toPaisa } from "./paisa";
import { seeded } from "./testkit";
import { paginate } from "@/components/investors/doc-sheets";

const paper = (over: Partial<ContractPaper> = {}): ContractPaper => ({
  number: "GS-INV-2026-001", version: 1, day: "2026-12-29", plannedDay: "2027-01-01", kind: "POOL_MUDARABA",
  business: { name: "gedushop", logoUrl: null, address: "ঢাকা", phone: "017", signer: "রাসেল", signerRole: "স্বত্বাধিকারী" },
  investor: {
    name: "আব্দুর রহমান", fatherName: "করিম", address: "মিরপুর", phone: "018", nationalId: "1990123", statementTo: "018", nomineeName: "ফাতেমা", nomineeRelation: "স্ত্রী",
  },
  capital: toPaisa(200000), rate: { of: "OWN", bps: 5000 }, investorWorks: false, termDays: 360, terms: DEFAULT_TERMS, pool: DEFAULT_POOL,
  owners: toPaisa(73493.79), others: toPaisa(0), valuation: [{ key: "treasury", amount: 80000 }, { key: "supplierDue", amount: -6506.21 }],
  extraTerms: null, replacesNumber: null, ...over,
});
const words = (d: Doc) =>
  d.blocks.map((b: Block) =>
    b.t === "table" ? [...(b.head ?? []), ...b.rows.flat()].join(" | ") : b.t === "ul" ? b.items.join("\n") : b.t === "sign" ? b.people.map((p) => p.name + p.role).join() : "text" in b ? b.text : "",
  ).join("\n");

describe("the contract", () => {
  it("carries every setting as it is", () => {
    const terms = { ...DEFAULT_TERMS, settlementEveryDays: 45, lockInDays: 33, exitNoticeDays: 21, exitPayWithinDays: 77, disputeDays: 9, shareToleranceBps: 150, payoutMode: "ACCUMULATE" as const, payoutEveryDays: 180 };
    const p = paper({ terms, pool: { badDebtDays: 47, ownerSalaryMonthly: 1234, equipmentSpreadMin: 6789, equipmentSpreadMonths: 31 }, rate: { of: "OWN", bps: 4250 } });
    const text = words(contractDocument(p));
    for (const s of ["৪৫ দিন", "৩৩ দিন", "২১ দিন", "৭৭ দিন", "৯ দিন", "১.৫০%", "১৮০ দিন", "৪৭ দিন", "৩১ মাস", "৪২.৫%", tk(1234), tk(6789), tk(200000), "দুই লক্ষ টাকা মাত্র", "৭৩.১৩%"]) {
      expect(text, s).toContain(s);
    }
    for (const d of cycleDates("2027-01-01", addDays("2027-01-01", 360), 45)) expect(text).toContain(bnDay(d));
    expect(signedShare(p)).toBe(7313);
  });

  it("says beforehand what somebody's part will cost whoever takes it over", () => {
    expect(words(contractDocument(paper({})))).toContain("অন্য কারও অংশ কিনে ঢুকলে");
    expect(words(contractDocument(paper({ kind: "BATCH_MUDARABA" })))).not.toContain("অন্য কারও অংশ কিনে ঢুকলে");
  });

  it("in instalments still lets the business pay in cash at once, and says so", () => {
    const text = (exitRoute: "CASH_OR_SELL" | "FIXED_INSTALMENTS") => words(contractDocument(paper({ terms: { ...DEFAULT_TERMS, exitRoute } })));
    expect(text("FIXED_INSTALMENTS")).toContain("একবারে নগদে");
    expect(text("CASH_OR_SELL")).not.toContain("একবারে নগদে");
  });

  it("says in the example what the engine would pay", () => {
    const p = paper();
    const text = words(contractDocument(p));
    const at = (n: number) => entitlement({ capital: p.capital, totalCapital: p.capital + p.owners, rate: p.rate }, toPaisa(n));
    for (const n of [50000, -50000]) expect(text).toContain(tk(at(n), true));
    expect(text).toContain(tk(p.capital + at(-50000)));
  });

  it("never claims what nobody has checked, for any kind", () => {
    for (const p of [paper(), paper({ kind: "MUSHARAKA", rate: { of: "TOTAL", bps: 5000 } })]) {
      const d = contractDocument(p);
      expect(d.title + words(d)).not.toMatch(/ইসলামি|শরিয়া|শরীয়া|হালাল|আইনজীবী কর্তৃক/);
      expect(words(d)).not.toMatch(/undefined|null|NaN/);
    }
  });

  it("names every empty box", () => {
    expect(missingFields(paper())).toEqual([]);
    const p = paper();
    expect(missingFields({ ...p, investor: { ...p.investor, nationalId: null, nomineeName: " " }, business: { ...p.business, signer: "" } }))
      .toEqual(["Investor-এর পরিচয়পত্রের নম্বর", "মনোনীত ব্যক্তির নাম", "ব্যবসার পক্ষে কে সই করবেন"]);
  });

  it("notices a promise in the extra terms, and rubs out only personal details", () => {
    expect(guaranteeWords("মাসে ৫% নিশ্চিত লাভ, guaranteed")).toEqual(["নিশ্চিত লাভ", "guaranteed"]);
    expect(guaranteeWords("অফিসে মাসে একবার বসা হবে")).toEqual([]);
    const clean = words(withoutPersonal(contractDocument(paper())));
    for (const s of ["1990123", "১৯৯০১২৩", "করিম", "মিরপুর"]) expect(clean).not.toContain(s);
    expect(clean).toContain(ERASED);
    expect(clean).toContain(tk(200000));
  });
});

describe("the papers after it", () => {
  const head = { number: "GS-INV-2026-001-H1", day: "2027-04-02", business: paper().business, investor: "আব্দুর রহমান", contractNumber: "GS-INV-2026-001" };

  it("a statement's table adds up to its own total", () => {
    const d = statementPaper(head, {
      cycle: 1, asOf: "2027-04-01", poolProfit: 30000, previous: 0, entitled: 10969.17, refilled: 0, profit: 10969.17, loss: 0, taken: 0, due: 10969.17,
      value: 210969.17, mode: "PAY_EACH", payoutDay: true, disputeDays: 7,
      snapshot: {
        payable: 10969.17, capital: 200000, undrawn: 10969.17,
        periods: [{
          from: "2027-01-02", to: "2027-04-01", sales: 90000, capital: 200000, totalCapital: 273493.79, rateBps: 5000, rateOf: "OWN", profit: 30000,
          lines: [{ key: "orders", amount: 35000 }, { key: "adSpend", amount: -5000 }], orders: [], runningOrders: 2,
        }],
      },
    });
    const t = d.blocks.find((b) => b.t === "table") as Extract<Block, { t: "table" }>;
    expect(t.rows.map((r) => r[1])).toEqual([tk(90000, true), tk(-55000, true), tk(-5000, true), tk(30000, true)]);
    expect(words(d)).toContain(`${tk(30000)} × ৭৩.১৩% × ${pc(5000)}`);
    expect(words(d)).toContain(tk(10969.17));
  });

  it("a receipt says the final share beside the signed one", () => {
    const d = receiptPaper(head, {
      amount: 200000, capital: 200000, total: 275000, signedBps: 7313, received: [{ day: "2027-01-01", amount: 200000, method: "ব্যাংক" }],
      valuation: [{ key: "treasury", amount: 75000 }], startsOn: "2027-01-02", endDay: "2027-12-27", dates: ["2027-04-01"], rate: { of: "OWN", bps: 5000 },
    });
    expect(words(d)).toContain("৭২.৭৩% (সইয়ের সময় ছিল ৭৩.১৩%)");
  });

  it("a CSV can't be made to run a formula", () => {
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell(-5.5)).toBe("-5.5");
    expect(historyCsv({ opening: 0, closing: 1, rows: [], numbers: new Map() }).split("\r\n")).toHaveLength(4);
  });
});

describe("dealing blocks onto pages", () => {
  const room = 1000;
  it("loses nothing, repeats nothing and overflows nothing, whatever the sizes", () => {
    const r = seeded(77);
    for (let run = 0; run < 300; run++) {
      const blocks: Block[] = Array.from({ length: r.int(1, 25) }, () => {
        const k = r.int(0, 9);
        if (k < 2) return { t: "h", text: "x" };
        if (k < 5) return { t: "table", head: ["a"], rows: Array.from({ length: r.int(1, 60) }, () => ["x"]), total: r.chance(0.5) };
        if (k === 5) return { t: "break" };
        return { t: "p", text: "x" };
      });
      const sizes = blocks.map((b) =>
        b.t === "table" ? { rows: b.rows.map(() => r.int(20, 60)), head: 30, block: 0 } : { rows: [], head: 0, block: b.t === "break" ? 0 : r.int(20, 300) });
      sizes.forEach((s) => { if (s.rows.length) s.block = s.head + s.rows.reduce((a, b) => a + b, 0) + 12; });
      const pages = paginate(blocks, sizes, room);
      const seen: string[] = [];
      for (const page of pages) {
        let used = 0;
        for (const p of page) {
          if (blocks[p.i].t === "table") {
            for (let x = p.from!; x < p.to!; x++) seen.push(`${p.i}.${x}`);
            used += sizes[p.i].head + sizes[p.i].rows.slice(p.from, p.to).reduce((a, b) => a + b, 0);
          } else {
            seen.push(`${p.i}`);
            used += sizes[p.i].block;
          }
        }
        expect(used).toBeLessThanOrEqual(room);
        const last = blocks[page[page.length - 1].i];
        const next = blocks[page[page.length - 1].i + 1];
        if (last.t === "h" && next && next.t !== "break" && next.t !== "h") throw new Error("a heading alone at the foot");
      }
      const want = blocks.flatMap((b, i) => (b.t === "table" ? b.rows.map((_, x) => `${i}.${x}`) : b.t === "break" ? [] : [`${i}`]));
      expect(seen).toEqual(want);
    }
  });
});
