import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { totalBusinessProfit } from "@/lib/finance";
import { POST } from "@/app/api/mutations/route";
import { createStockAdjustment } from "@/server/actions/stock-adjustments";
import { createTreasuryEntry } from "@/server/actions/treasury";
import * as batches from "@/server/actions/investment-lots";
import * as debts from "@/server/actions/debts";
import * as investors from "@/server/actions/investors";
import * as pools from "@/server/actions/investment-pools";
import * as settlements from "@/server/actions/settlements";
import * as shares from "@/server/actions/shares";
import { batchAt, loadBatches } from "@/lib/investors/batch-data";
import { openPaper } from "@/lib/investors/documents";
import { gainsDuring, ownerBook } from "@/lib/investors/owner-shares";
import { ownersDistributable } from "@/lib/investors/owner-view";
import { fromPaisa } from "@/lib/investors/paisa";
import { loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { poolTx, readPoolNow } from "@/lib/investors/pool-write";
import { buildSnapshot, restoreSnapshot, type Snapshot } from "@/lib/backup";
import { actAs, fd, resetDatabase } from "./harness";
import { READY, Shop, YES, key, must, onDay } from "./investors-kit";

/** What the second outside review found, each as somebody would run into it. */
let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  shop = new Shop("review2");
  await shop.open("2027-01-01", 100000, 200);
});
afterAll(async () => {
  await actAs(null);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const today = () => new Date(Date.now() + 6 * 3600_000).toISOString().slice(0, 10);
const signed = (day = today()) => fd({ signedDay: day, signedPlace: "ঢাকা", witnesses: "ক, খ" });
const paperOf = (contractId: string, kind: string) =>
  prisma.contractDocument.findFirstOrThrow({ where: { contractId, kind }, orderBy: { createdAt: "desc" } });
const exitOf = async (contractId: string, over: object = {}) => {
  must(await pools.giveExitNotice(shop.slug, contractId, fd({ ...over })));
  return (await prisma.investorExit.findFirstOrThrow({ where: { contractId }, orderBy: { createdAt: "desc" } })).id;
};
const leave = async (exitId: string, over: object) =>
  pools.settleExit(shop.slug, exitId, await shop.checks({ consent: "দুজনে মেনে নিলাম", ...over }));
const switchTo = async (which: "sharesEnabled" | "batchEnabled" | "debtsEnabled", on: boolean) => must(await investors.setInvestorSwitch(shop.slug, which, on));

describe("a part that is switched off", () => {
  for (const [kind, which] of [["MUSHARAKA", "sharesEnabled"], ["BATCH_MUDARABA", "batchEnabled"]] as const) {
    it(`can't be signed into: ${kind}`, async () => {
      await switchTo(which, true);
      const { id } = await shop.contract("ক", 50000, { kind, ratePercent: 20 });
      await switchTo(which, false);
      const ready = async () => investors.makeReady(shop.slug, id, await shop.checks({ ...READY, plannedDay: today() }));
      expect(await ready()).toMatchObject({ ok: false, error: expect.stringContaining("চালু") });
      await switchTo(which, true);
      must(await ready());
      await switchTo(which, false);
      expect(await investors.signContract(shop.slug, id, signed())).toMatchObject({ ok: false, error: expect.stringContaining("চালু") });
      // However it came to be signed, no money comes in or goes to work under it.
      await prisma.investmentContract.update({ where: { id }, data: { status: "SIGNED" } });
      expect(await investors.receiveMoney(shop.slug, id, fd({ amount: 100, date: today(), requestKey: key() }))).toMatchObject({ ok: false });
      expect(await prisma.investorTxn.count()).toBe(0);
    });
  }
});

describe("new terms", () => {
  const change = (id: string, over: object = {}) =>
    investors.changeTerms(shop.slug, id, fd({ settlementEveryDays: 90, lockInDays: 0, exitNoticeDays: 0, exitRoute: "FIXED_INSTALMENTS", consent: "ফোনে রাজি", ...over }));

  it("change nothing until both have signed", async () => {
    const a = await shop.join("ক", 200000);
    must(await change(a.id));
    expect(await prisma.contractTerms.count({ where: { contractId: a.id } })).toBe(1);
    const paper = await paperOf(a.id, "ADDENDUM");
    // Not signed before it was written.
    expect(await investors.signPaper(shop.slug, paper.id, signed("2026-12-30"))).toMatchObject({ ok: false, field: "signedDay" });
    must(await investors.signPaper(shop.slug, paper.id, signed()));
    expect(await prisma.contractTerms.findFirst({ where: { contractId: a.id, effectiveDay: { not: null } } })).toMatchObject({ exitRoute: "FIXED_INSTALMENTS", consent: "ফোনে রাজি" });
    expect(await investors.signPaper(shop.slug, paper.id, signed())).toMatchObject({ ok: false });
    expect(await prisma.contractTerms.count({ where: { contractId: a.id } })).toBe(2);
  });

  it("written again take the place of the ones nobody signed", async () => {
    const a = await shop.join("ক", 200000);
    must(await change(a.id));
    const first = await paperOf(a.id, "ADDENDUM");
    must(await change(a.id, { settlementEveryDays: 45 }));
    expect(await investors.signPaper(shop.slug, first.id, signed())).toMatchObject({ ok: false });
    expect((await prisma.contractDocument.findUniqueOrThrow({ where: { id: first.id } })).status).toBe("REPLACED");
  });

  it("signed too late have to be written again", async () => {
    const a = await shop.join("ক", 200000);
    must(await change(a.id));
    onDay("2027-04-05");
    const paper = await paperOf(a.id, "ADDENDUM");
    expect(await investors.signPaper(shop.slug, paper.id, signed())).toMatchObject({ ok: false });
    expect(await prisma.contractTerms.count({ where: { contractId: a.id } })).toBe(1);
  });

  it("wait for a cycle that is overdue, or nobody could ever sign them in time", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-04-05");
    expect(await change(a.id)).toMatchObject({ ok: false, error: expect.stringContaining("হিসাব") });
    expect(await prisma.contractDocument.count({ where: { contractId: a.id, kind: "ADDENDUM" } })).toBe(0);
    must(await settlements.closeCycle(shop.slug, a.id));
    must(await change(a.id));
    must(await investors.signPaper(shop.slug, (await paperOf(a.id, "ADDENDUM")).id, signed()));
  });

  it("waiting for a signature come through a backup", async () => {
    const a = await shop.join("ক", 200000);
    must(await change(a.id));
    const file = JSON.parse(JSON.stringify(await buildSnapshot(shop.ws))) as Snapshot;
    await restoreSnapshot(shop.ws, file, "OVERWRITE");
    must(await investors.signPaper(shop.slug, (await paperOf(a.id, "ADDENDUM")).id, signed()));
    expect(await prisma.contractTerms.count({ where: { contractId: a.id } })).toBe(2);
  });
});

describe("a part sold to somebody else", () => {
  it("the buyer agrees to a price that isn't the one they signed for, on paper, and no more comes in after", async () => {
    const a = await shop.join("ক", 100000);
    const b = await shop.contract("খ", 100500, { replacesId: a.id });
    await shop.sign(b.id);
    const exit = await exitOf(a.id);
    const over = { route: "TRANSFER", buyerContractId: b.id };
    expect(await leave(exit, over)).toMatchObject({ ok: false, field: "buyerConsent" });
    must(await leave(exit, { ...over, buyerConsent: "ক্রেতা ফোনে রাজি" }));
    const paper = openPaper((await paperOf(b.id, "ADDENDUM")).bodyEnc)!;
    expect(JSON.stringify(paper)).toContain("ক্রেতা ফোনে রাজি");
    expect(await investors.receiveMoney(shop.slug, b.id, fd({ amount: 1000, date: today(), requestKey: key() }))).toMatchObject({ ok: false, field: "amount" });
  });
});

describe("an objection while the money is being paid", () => {
  it("stops it", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 20000);
    onDay("2027-04-02");
    const s = await shop.close(a.id, null);
    must(await settlements.recordSent(shop.slug, s.id, fd({ sentVia: "WhatsApp", sentTo: "01700000000", sentDay: today(), sentRef: "msg-1" })));
    const now = await readPoolNow(shop.ws);
    must(await settlements.recordAnswer(shop.slug, s.id, fd({ answer: "DISPUTED", answerVia: "ফোনে", disputedAmount: 100, disputeReason: "কম" })));
    await expect(poolTx(now, async () => "paid")).rejects.toThrow();
  });
});

describe("money ahead of a closed cycle", () => {
  it("waits until the books have no question left in them", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 10000);
    await prisma.treasuryEntry.create({ data: { workspaceId: shop.ws, type: "OUT", amount: 5000, source: "অজানা", date: new Date() } });
    const advance = () => pools.payAdvance(shop.slug, a.id, fd({ amount: 100, date: today(), requestKey: key() }));
    expect(await advance()).toMatchObject({ ok: false, error: expect.stringContaining("ধরন") });
    const e = await prisma.treasuryEntry.findFirstOrThrow({ where: { source: "অজানা" } });
    must(await pools.tagEntry(shop.slug, fd({ entity: "TREASURY", entityId: e.id, kind: "EXPENSE" })));
    must(await advance());
  });

  it("of a batch too: more out than ever came in", async () => {
    await switchTo("batchEnabled", true);
    const c = await shop.contract("ক", 30000, { kind: "BATCH_MUDARABA", ratePercent: 50 });
    await shop.sign(c.id);
    await shop.deposit(c.id, 30000);
    must(await batches.startBatch(shop.slug, c.id));
    must(await batches.buyForBatch(shop.slug, c.id, fd({ productVariantId: shop.variant, quantity: 300, unitCost: 100, date: today(), requestKey: key() })));
    await shop.sell(today(), 9000, false, 300);
    must(await createStockAdjustment(shop.slug, fd({ productVariantId: shop.variant, type: "CORRECTION", direction: "REMOVE", quantity: 300, date: today() })));
    expect(await pools.payAdvance(shop.slug, c.id, fd({ amount: 10, date: today(), requestKey: key() }))).toMatchObject({ ok: false, error: expect.stringContaining("স্টক") });
  });

  it("profit agreed to become capital is paid out only when they say so", async () => {
    const a = await shop.join("ক", 200000, { payoutMode: "REINVEST" });
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 20000);
    onDay("2027-04-02");
    const s = await shop.close(a.id);
    const pay = (over: object = {}) => settlements.payProfit(shop.slug, s.id, fd({ amount: 100, date: today(), requestKey: key(), ...over }));
    expect(await pay()).toMatchObject({ ok: false, field: "consent" });
    must(await pay({ consent: "এবার নগদ চেয়েছেন" }));
    expect((await prisma.investorTxn.findFirstOrThrow({ where: { type: "PROFIT_PAID" } })).note).toBe("এবার নগদ চেয়েছেন");
  });
});

describe("investors' money in the till", () => {
  it("is asked about before a debt is paid with it, and never drawn by the owners", async () => {
    await switchTo("debtsEnabled", true);
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 100000);
    const who = must(await investors.saveInvestor(shop.slug, null, fd({ name: "ধারদাতা", fatherName: "ক", address: "ঢাকা", nationalId: "123", phone: "01700000001" }))).id!;
    const id = must(await debts.saveDebt(shop.slug, null, fd({ investorId: who, kind: "QARD", amount: 1000, count: 1, everyDays: 30, firstDue: "2027-02-10" }))).id!;
    must(await debts.makeDebtReady(shop.slug, id, fd(READY)));
    must(await debts.signDebt(shop.slug, id, signed()));
    must(await debts.receiveLoan(shop.slug, id, fd({ date: today(), requestKey: key() })));
    // Everything but what the investor has earned is spent.
    const { undrawn } = await shop.at(a.id);
    const till = Number((await shop.checks()).get("treasuryCounted"));
    must(await createTreasuryEntry(shop.slug, fd({ type: "OUT", amount: Math.floor(till - undrawn - 500), source: "মাল", date: today(), poolKind: "OWNER_SALARY" })) as never);
    const pay = (over: object = {}) => debts.payDebt(shop.slug, id, fd({ amount: 1000, date: today(), requestKey: key(), ...over }));
    expect(await pay()).toMatchObject({ ok: false, confirm: true });
    const draw = await createTreasuryEntry(shop.slug, fd({ type: "OUT", amount: 1000, source: "তোলা", date: today(), poolKind: "OWNER_DRAW", confirmEarmark: YES }));
    expect(draw).toMatchObject({ ok: false });
    expect(draw).not.toHaveProperty("confirm");
    must(await pay({ confirmEarmark: YES }) as never);
  });
});

describe("one form's key", () => {
  it("used somewhere else is refused, not called done", async () => {
    const a = await shop.join("ক", 200000);
    const { requestKey } = await prisma.investorTxn.findFirstOrThrow({ where: { type: "HELD_IN" } });
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 20000);
    expect(await pools.payAdvance(shop.slug, a.id, fd({ amount: 100, date: today(), requestKey }))).toMatchObject({ ok: false });
    const b = await shop.contract("খ", 1000);
    await shop.sign(b.id);
    expect(await investors.receiveMoney(shop.slug, b.id, fd({ amount: 1000, date: today(), requestKey }))).toMatchObject({ ok: false });
    // Pressed twice in its own place, it is still done once.
    must(await investors.receiveMoney(shop.slug, a.id, fd({ amount: 200000, date: today(), requestKey })));
    expect(await prisma.investorTxn.count({ where: { type: "HELD_IN" } })).toBe(1);
  });
});

describe("stock put right by hand", () => {
  const adjust = async (over: object) => must(await createStockAdjustment(shop.slug, fd({ productVariantId: shop.variant, date: today(), reason: "গোনা", ...over })));
  const books = async () => {
    const v = (await loadPool(shop.ws))!;
    const r = reconcileNow(v);
    return { stockGap: fromPaisa(r.causes.find((c) => c.key === "stock")?.amount ?? BigInt(0)), matches: r.matches };
  };

  it("found goods are the owners' capital, so the next one in pays a fair price", async () => {
    await shop.join("ক", 100000);
    onDay("2027-01-05");
    await adjust({ type: "CORRECTION", direction: "ADD", quantity: 100 });
    // 1,00,000 of the owners' and 10,000 found.
    expect(await shop.ownersNow()).toMatchObject({ capital: 110000, undrawn: 0 });
    expect(await books()).toEqual({ stockGap: 0, matches: true });
    const b = await shop.join("খ", 100000);
    const p = await prisma.poolPeriod.findFirstOrThrow({ where: { workspaceId: shop.ws }, orderBy: { seq: "desc" }, include: { shares: true } });
    expect(Number(p.ownersCapital)).toBe(110000);
    expect((await prisma.investmentContract.findUniqueOrThrow({ where: { id: b.id } })).signedShareBps).toBe(3226);
    await adjust({ type: "CORRECTION", direction: "REMOVE", quantity: 100 });
    expect(await shop.ownersNow()).toMatchObject({ capital: 100000 });
    expect(await books()).toEqual({ stockGap: 0, matches: true });
  });

  it("goods lost and found again give everybody their loss back, and no more", async () => {
    const a = await shop.join("ক", 100000);
    onDay("2027-01-05");
    await adjust({ type: "LOST", quantity: 50 });
    expect((await shop.at(a.id)).total).toBe(-2500);
    onDay("2027-01-06");
    await adjust({ type: "CORRECTION", direction: "ADD", quantity: 80 });
    expect((await shop.at(a.id)).total).toBe(0);
    expect(await shop.ownersNow()).toMatchObject({ capital: 103000, entitled: 0 });
    expect(await books()).toEqual({ stockGap: 0, matches: true });
    const o = await ownersDistributable(shop.ws);
    expect(o).toMatchObject({ investorShare: 0, distributable: 0 });
    expect((await totalBusinessProfit(shop.ws)).netProfit).toBe(-5000);
    // The owners' own accounts say the same once the company has shares.
    await switchTo("sharesEnabled", true);
    must(await shares.openShares(shop.slug, fd({ reason: "সবাই বসে ঠিক করলাম" })));
    expect((await ownerBook(shop.ws))!.eras.map((e) => fromPaisa(e.result))).toEqual([0]);
    // The loss in one day's report, what undid it in the next.
    expect(await gainsDuring(shop.ws, "2027-01-05", "2027-01-05")).toBe(0);
    expect(await gainsDuring(shop.ws, "2027-01-06", "2027-01-31")).toBe(5000);
    expect(await gainsDuring(shop.ws, "", "9999-12-31")).toBe(5000);
  });
});

describe("papers", () => {
  it("none is kept on a live server without a key of its own", async () => {
    const a = await shop.join("ক", 200000);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BACKUP_ENCRYPTION_KEY", "");
    try {
      const r = await investors.changeTerms(shop.slug, a.id, fd({ settlementEveryDays: 45, lockInDays: 0, exitNoticeDays: 0, consent: "লিখিত সম্মতি" }));
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining("BACKUP_ENCRYPTION_KEY") });
      expect(await prisma.contractDocument.count({ where: { kind: "ADDENDUM" } })).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /** A column with a total under it has to come to that total. */
  const adds = (kind: string, blocks: { t: string; total?: boolean; rows?: string[][] }[]) => {
    const n = (s: string) => {
      const x = s.replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d)));
      return Math.round(Number(x.replace(/[^\d.]/g, "")) * 100) * (/[−-]/.test(x) ? -1 : 1);
    };
    const tables = blocks.filter((b) => b.t === "table" && b.total);
    expect(tables.length, kind).toBeGreaterThan(0);
    for (const t of tables) {
      const col = t.rows!.map((r) => n(r.at(-1)!));
      expect(col.slice(0, -1).reduce((a, b) => a + b, 0), `${kind}: ${JSON.stringify(t.rows)}`).toBe(col.at(-1));
    }
  };
  it("leaving, in part and whole: every column adds up", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 20000);
    must(await pools.payAdvance(shop.slug, a.id, fd({ amount: 1000, date: today(), requestKey: key() })));
    must(await leave(await exitOf(a.id, { partialAmount: 30000 }), {}));
    adds("part", openPaper((await paperOf(a.id, "EXIT")).bodyEnc)!.blocks as never);
    onDay("2027-01-20");
    await shop.sell("2027-01-20", 5000);
    const exit = await exitOf(a.id);
    must(await leave(exit, { route: "CASH" }));
    adds("whole", openPaper((await paperOf(a.id, "EXIT")).bodyEnc)!.blocks as never);
    must(await pools.finaliseExit(shop.slug, exit));
    adds("release", openPaper((await paperOf(a.id, "RELEASE")).bodyEnc)!.blocks as never);
  });
});

describe("goods of their own", () => {
  const start = async (capital: number, first = capital) => {
    await switchTo("batchEnabled", true);
    const c = await shop.contract("ক", capital, { kind: "BATCH_MUDARABA", ratePercent: 50 });
    await shop.sign(c.id);
    await shop.deposit(c.id, first);
    must(await batches.startBatch(shop.slug, c.id));
    return c.id;
  };
  const cost = async (id: string, amount: number, date = today()) => {
    must(await shop.spend(date, amount));
    const e = await prisma.treasuryEntry.findFirstOrThrow({ where: { workspaceId: shop.ws, amount, source: "খরচ" }, orderBy: { createdAt: "desc" } });
    return batches.addBatchCost(shop.slug, id, fd({ source: `TREASURY:${e.id}`, amount, note: "শর্ত ১", requestKey: key() }));
  };

  it("new money never pays for a loss the owners have already borne", async () => {
    const id = await start(30000, 15000);
    must(await cost(id, 20000));
    const total = async () => fromPaisa(batchAt((await loadBatches(shop.ws))!, id).total);
    expect(await total()).toBe(-15000);
    await shop.deposit(id, 15000);
    expect(await batches.startBatch(shop.slug, id)).toMatchObject({ ok: false, error: expect.stringContaining("লস") });
    expect(await total()).toBe(-15000);
  });

  it("a cost from a closed cycle goes into the open one, and can still be taken back", async () => {
    const id = await start(30000);
    onDay("2027-04-02");
    await shop.close(id);
    must(await cost(id, 500, "2027-02-01"));
    const link = await prisma.investmentCostLink.findFirstOrThrow();
    expect(link.day).toBe("2027-04-02");
    must(await batches.removeBatchCost(shop.slug, id, link.id));
  });
});

describe("a partner's loss past their capital", () => {
  it("goes to the owners only once it is signed", async () => {
    const m = await shop.join("মাহমুদ", 50000, { kind: "MUSHARAKA", ratePercent: 12, investorWorks: "true" });
    onDay("2027-01-10");
    const e = await prisma.treasuryEntry.create({ data: { workspaceId: shop.ws, type: "OUT", amount: 300000, source: "বড় লস", date: new Date() } });
    must(await pools.tagEntry(shop.slug, fd({ entity: "TREASURY", entityId: e.id, kind: "EXPENSE" })));
    must(await pools.settleOverLoss(shop.slug, m.id, fd({ consent: "সবাই বসে মেনে নিলাম" })));
    expect((await prisma.investmentContract.findUniqueOrThrow({ where: { id: m.id } })).overLossConsent).toBeNull();
    must(await investors.signPaper(shop.slug, (await paperOf(m.id, "ADDENDUM")).id, signed()));
    expect((await prisma.investmentContract.findUniqueOrThrow({ where: { id: m.id } })).overLossConsent).toBe("সবাই বসে মেনে নিলাম");
    expect((await shop.at(m.id)).total).toBe(-50000);
  });
});

describe("a purchase written offline", () => {
  it("that has a question to answer isn't used up by asking it", async () => {
    await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 100000);
    const { undrawn } = (await shop.at((await prisma.investmentContract.findFirstOrThrow()).id));
    const till = Number((await shop.checks()).get("treasuryCounted"));
    const payload = { productVariantId: shop.variant, date: today(), unitCost: Math.floor(till - undrawn + 10), salePrice: 500000, quantity: 1, fundingSource: "TREASURY" };
    const send = async (over: object = {}) =>
      (await POST(new Request("http://x/api/mutations", { method: "POST", body: JSON.stringify({ actionType: "purchase.create", slug: shop.slug, requestId: "off-1", payload: { ...payload, ...over } }) }) as never)).json();
    const before = await prisma.purchase.count();
    expect(await send()).toMatchObject({ ok: false, confirm: true });
    expect(await send()).toMatchObject({ ok: false, confirm: true });
    expect(await send({ confirmEarmark: YES })).toMatchObject({ ok: true });
    expect(await send({ confirmEarmark: YES })).toMatchObject({ ok: true });
    expect(await prisma.purchase.count()).toBe(before + 1);
  });
});
