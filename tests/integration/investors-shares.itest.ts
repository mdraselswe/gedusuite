import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { buildSnapshot, restoreSnapshot, type Snapshot } from "@/lib/backup";
import { totalBusinessProfit, treasuryBalance } from "@/lib/finance";
import { splitByShare } from "@/lib/profit-share";
import { spendingForRange } from "@/lib/spending";
import { deleteTreasuryEntry } from "@/server/actions/treasury";
import { createPartner, createPartnerTxn, deletePartner, deletePartnerTxn, updatePartner } from "@/server/actions/partners";
import { createDistribution, deleteDistribution } from "@/server/actions/distributions";
import { updateOrderStatus } from "@/server/actions/orders";
import * as investors from "@/server/actions/investors";
import * as pools from "@/server/actions/investment-pools";
import * as shares from "@/server/actions/shares";
import { ownerBook, ownerShares } from "@/lib/investors/owner-shares";
import { ownersCapital, ownersDistributable } from "@/lib/investors/owner-view";
import { investorsOverview } from "@/lib/investors/load";
import { fromPaisa } from "@/lib/investors/paisa";
import { loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { holderStatement, shareScreen } from "@/lib/investors/share-screen";
import { ownershipPaper } from "@/lib/investors/papers";
import { businessOf } from "@/lib/investors/documents";
import { actAs, createUser, fd, resetDatabase } from "./harness";
import { Shop, must, onDay } from "./investors-kit";

/** Phase 10: who owns the company, through the app's own actions. */
let shop: Shop;
let run = 0;
let other = "";
const PAPER = { docNumber: "দলিল-১", docDay: "2027-01-01" };

const start = async (cash: number, stock = 100) => {
  shop = new Shop(`shr${++run}`);
  await shop.open("2027-01-01", cash, stock);
  const kha = await createUser(`kha@${shop.slug}.test`, "খ");
  await prisma.membership.create({ data: { workspaceId: shop.ws, userId: kha.id, role: "PARTNER" } });
  must(await updatePartner(shop.slug, shop.partner, fd({ profitSharePercent: 60 })));
  must(await createPartner(shop.slug, fd({ userId: kha.id, profitSharePercent: 40 })));
  other = (await prisma.partner.findFirstOrThrow({ where: { workspaceId: shop.ws, userId: kha.id } })).id;
  must(await investors.setInvestorSwitch(shop.slug, "sharesEnabled", true));
};
const opened = async (cash: number, stock = 100) => {
  await start(cash, stock);
  must(await shares.openShares(shop.slug, fd({ reason: "সবাই বসে ঠিক করলাম" })));
};
const holder = async (name: string) => (await prisma.shareholder.findFirstOrThrow({ where: { workspaceId: shop.ws, name } })).id;
const draft = async (over: Record<string, unknown>) => must(await shares.saveShareDraft(shop.slug, fd(over))).id!;
const issue = (over: object = {}) => draft({ kind: "ISSUE", to: "new", newName: "গ", amount: 200000, companyValue: 800000, ...PAPER, ...over });
const confirm = (id: string, over: object = {}) => shares.confirmShareEvent(shop.slug, id, fd({ controlOk: "1", ...over }));
/** Everybody's part, by name. */
const cuts = async (kind: "LEFT" | "EARNED") => {
  const o = await ownersDistributable(shop.ws);
  const amount = kind === "LEFT" ? o.distributable : o.profit.netProfit - o.investorShare;
  return Object.fromEntries((await ownerShares(shop.ws, { kind, amount })).cuts.map((c) => [c.name, c.amount]));
};
const percents = async () => Object.fromEntries((await shareScreen(shop.ws)).people.map((p) => [p.name, p.percent]));

beforeEach(async () => {
  vi.useRealTimers();
  await resetDatabase();
});
afterAll(async () => {
  await actAs(null);
  vi.useRealTimers();
});

describe("company shares", () => {
  it("are the partners' percentages exactly, until somebody writes shares down", async () => {
    await start(100000);
    await shop.sell("2027-01-01", 1000.01);
    const partners = await prisma.partner.findMany({ where: { workspaceId: shop.ws }, orderBy: { createdAt: "asc" } });
    const plain = splitByShare(partners.map((p) => ({ percent: Number(p.profitSharePercent) })), 1000.01).map((c) => c.amount);
    expect((await ownerShares(shop.ws, { kind: "LEFT", amount: 1000.01 })).cuts.map((c) => c.amount)).toEqual(plain);
    must(await updatePartner(shop.slug, other, fd({ profitSharePercent: 39 })));
    expect(await shares.openShares(shop.slug, fd({ reason: "সবাই রাজি" }))).toMatchObject({ ok: false, error: expect.stringContaining("১০০") });
    must(await updatePartner(shop.slug, other, fd({ profitSharePercent: 40 })));
    must(await shares.openShares(shop.slug, fd({ reason: "সবাই রাজি" })));
    // Opening changes nobody's figure, and from here nobody can type one.
    expect(Object.values(await cuts("LEFT"))).toEqual(plain);
    expect(await updatePartner(shop.slug, other, fd({ profitSharePercent: 50 }))).toMatchObject({ ok: false });
    must(await updatePartner(shop.slug, other, fd({ profitSharePercent: 40, notes: "x" })));
    expect(await deletePartner(shop.slug, other)).toMatchObject({ ok: false });
    expect(await shares.openShares(shop.slug, fd({ reason: "আবার বসাই" }))).toMatchObject({ ok: false });
    expect(await investors.setInvestorSwitch(shop.slug, "sharesEnabled", false)).toMatchObject({ ok: false });
    await expect(prisma.shareEvent.create({ data: { workspaceId: shop.ws, kind: "ISSUE", status: "CONFIRMED", seq: 9, day: "2027-01-01", toId: await holder("খ"), shares: 1 } })).rejects.toThrow();
  });

  it("শ-১ to শ-৩: money buys a part from the next day, and none of what came before", async () => {
    await opened(100000);
    const old = await shop.sell("2027-01-01", 1000);
    const [till, profit] = [await treasuryBalance(shop.ws), (await totalBusinessProfit(shop.ws)).netProfit];
    const id = await issue({ docNumber: "", docDay: "" });
    expect(await confirm(id)).toMatchObject({ ok: false, error: expect.stringContaining("খসড়াই থাকবে") });
    expect(await percents()).toEqual({ মালিক: 60, খ: 40 });
    const both = await Promise.all([confirm(id, PAPER), confirm(id, PAPER)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(await percents()).toEqual({ মালিক: 48, খ: 32, গ: 20 });
    expect(await treasuryBalance(shop.ws)).toBe(till + 200000);
    expect((await totalBusinessProfit(shop.ws)).netProfit).toBe(profit);
    // Kept in the company as part of its price: nobody's to draw any more.
    expect(await cuts("LEFT")).toEqual({ মালিক: 0, খ: 0 });

    onDay("2027-01-02");
    await shop.sell("2027-01-02", 10000);
    expect(await cuts("LEFT")).toEqual({ মালিক: 4800, খ: 3200, গ: 2000 });
    // The order from before is undone: the old owners' loss, not the new one's.
    must(await updateOrderStatus(shop.slug, old, "CANCELLED"));
    const after = await cuts("LEFT");
    expect(after.গ).toBe(2000);
    expect(after.মালিক + after.খ).toBeCloseTo((await ownersDistributable(shop.ws)).distributable - 2000, 2);
    expect(after.মালিক).toBeLessThan(4800);
    expect((await spendingForRange(shop.ws, { from: new Date("2026-12-31"), to: new Date("2027-02-01") }, shop.slug)).rows.some((r) => /Share/.test(JSON.stringify(r)))).toBe(false);
  });

  it("an earlier loss stays with those who made it", async () => {
    await opened(100000);
    must(await createPartnerTxn(shop.slug, fd({ partnerId: shop.partner, type: "EXPENSE", amount: 1305.33, date: "2027-01-01" })));
    must(await confirm(await issue({ priorProfit: "OWED" })));
    onDay("2027-01-05");
    await shop.sell("2027-01-05", 10000);
    expect(await cuts("LEFT")).toEqual({ মালিক: 4800, খ: 3200, গ: 2000 });
    expect((await ownersDistributable(shop.ws)).distributable).toBe(10000);
  });

  it("profit owed from before, and a payout that reaches an owner without a login", async () => {
    await opened(100000);
    await shop.sell("2027-01-01", 1000);
    const paid = await issue({ priorProfit: "PAID" });
    expect(await confirm(paid)).toMatchObject({ ok: false, error: expect.stringContaining("1000.00") });
    must(await shares.cancelShareDraft(shop.slug, paid));
    expect(await prisma.shareholder.count({ where: { workspaceId: shop.ws } })).toBe(2);
    must(await confirm(await issue({ priorProfit: "OWED" })));
    onDay("2027-01-03");
    await shop.sell("2027-01-03", 10000);
    expect(await cuts("LEFT")).toEqual({ মালিক: 5400, খ: 3600, গ: 2000 });
    must(await createDistribution(shop.slug, fd({ amount: 11000, date: "2027-01-03" })));
    expect(await cuts("LEFT")).toEqual({ মালিক: 0, খ: 0, গ: 0 });
    expect(await prisma.ownerPayout.count({ where: { workspaceId: shop.ws } })).toBe(3);
    expect(await prisma.partnerTxn.count({ where: { workspaceId: shop.ws, type: "WITHDRAWAL" } })).toBe(2);
    const g = await holder("গ");
    const st = (await holderStatement(shop.ws, g))!;
    const text = JSON.stringify(ownershipPaper({ business: await businessOf(prisma, shop.ws), ...st }).blocks);
    expect(text).toContain("২০.০০%");
    expect(text).not.toMatch(/ইসলামিক|শরিয়াহ/);
    // The new owner's money is an owner's, not left unexplained in the till.
    expect((await ownersCapital(shop.ws)).netInvested).toBe(300000);
    must(await deleteDistribution(shop.slug, (await prisma.profitDistribution.findFirstOrThrow()).id));
    expect(await cuts("LEFT")).toEqual({ মালিক: 5400, খ: 3600, গ: 2000 });
  });

  it("three equal owners of 100: 33.34, 33.33, 33.33", async () => {
    await start(100000);
    const third = await createUser(`t@${shop.slug}.test`, "ত");
    await prisma.membership.create({ data: { workspaceId: shop.ws, userId: third.id, role: "PARTNER" } });
    must(await updatePartner(shop.slug, shop.partner, fd({ profitSharePercent: 33.34 })));
    must(await updatePartner(shop.slug, other, fd({ profitSharePercent: 33.33 })));
    must(await createPartner(shop.slug, fd({ userId: third.id, profitSharePercent: 33.33 })));
    must(await shares.openShares(shop.slug, fd({ reason: "সবাই রাজি" })));
    await shop.sell("2027-01-01", 100);
    expect(Object.values(await cuts("LEFT")).sort()).toEqual([33.33, 33.33, 33.34]);
  });

  it("শ-৫: a sale moves shares and no money, once, after the others were asked", async () => {
    await opened(100000);
    must(await confirm(await issue()));
    const ka = await holder("মালিক");
    const till = await treasuryBalance(shop.ws);
    const sale = (over: object = {}) => draft({ kind: "TRANSFER", fromId: ka, to: "new", newName: "ঘ", shares: 100000, amount: 90000, priorProfit: "OWED", ...PAPER, ...over });
    const first = await sale();
    expect(await confirm(first)).toMatchObject({ ok: false, error: expect.stringContaining("প্রস্তাব দিন") });
    const offer = must(await shares.makeShareOffer(shop.slug, fd({ sellerId: ka, shares: 600000, price: 90000, days: 30 }))).id!;
    expect(await confirm(first)).toMatchObject({ ok: false, error: expect.stringContaining("শেষ হয়নি") });
    for (const n of ["খ", "গ"]) must(await shares.answerShareOffer(shop.slug, offer, fd({ holderId: await holder(n), answer: "NO", how: "ফোনে" })));
    must(await confirm(first));
    expect(await percents()).toEqual({ মালিক: 40, খ: 32, গ: 20, ঘ: 8 });
    expect(await treasuryBalance(shop.ws)).toBe(till);
    // Both of these sell the same shares. Only one can.
    const all = { shares: 500000, amount: 0, reason: "উপহার" };
    const pair = [await sale({ ...all, to: await holder("খ") }), await sale({ ...all, to: await holder("গ") })];
    const done = await Promise.all(pair.map((id) => confirm(id)));
    expect(done.filter((r) => r.ok)).toHaveLength(1);
    expect((await shareScreen(shop.ws)).people.reduce((s, p) => s + p.shares, 0)).toBe(1250000);
    expect((await shareScreen(shop.ws)).people.find((p) => p.name === "মালিক")).toMatchObject({ shares: 0 });
    expect(await shares.saveShareDraft(shop.slug, fd({ kind: "TRANSFER", fromId: await holder("খ"), to: ka, shares: 1, amount: 0 }))).toMatchObject({ ok: false, field: "reason" });
  });

  it("a seller's undrawn profit goes with the shares or stays theirs, as was agreed", async () => {
    await opened(100000);
    await shop.sell("2027-01-01", 10000);
    const [ka, kha] = [await holder("মালিক"), await holder("খ")];
    const sale = (over: object) => draft({ kind: "TRANSFER", fromId: ka, to: kha, shares: 300000, amount: 50000, ...PAPER, ...over });
    expect(await shares.saveShareDraft(shop.slug, fd({ kind: "TRANSFER", fromId: ka, to: kha, shares: 1, amount: 5 }))).toMatchObject({ ok: false, field: "priorProfit" });
    expect(await cuts("LEFT")).toEqual({ মালিক: 6000, খ: 4000 });
    must(await confirm(await sale({ priorProfit: "OWED" })));
    expect(await cuts("LEFT")).toEqual({ মালিক: 6000, খ: 4000 });
    // Half of what they still hold, and half of the 6,000 with it.
    must(await confirm(await sale({ shares: 150000, priorProfit: "IN_PRICE" })));
    expect(await cuts("LEFT")).toEqual({ মালিক: 3000, খ: 7000 });
    expect((await ownersDistributable(shop.ws)).distributable).toBe(10000);
  });

  it("a buyback that pays for undrawn profit leaves none of it to draw again", async () => {
    await opened(100000);
    await shop.sell("2027-01-01", 10000);
    const kha = await holder("খ");
    const back = (over: object) => draft({ kind: "BUYBACK", fromId: kha, shares: 400000, priorProfit: "IN_PRICE", ...PAPER, ...over });
    expect(await confirm(await back({ amount: 3999 }))).toMatchObject({ ok: false, error: expect.stringContaining("4000.00") });
    must(await confirm(await back({ amount: 30000 })));
    expect((await ownersDistributable(shop.ws)).distributable).toBe(6000);
    expect(await cuts("LEFT")).toEqual({ মালিক: 6000, খ: 0 });
  });

  it("warns before control changes hands, and buys back only with money that is the owners'", async () => {
    await opened(20000);
    const big = await issue({ amount: 12500, companyValue: 50000 });
    expect(await confirm(big, { controlOk: "" })).toMatchObject({ ok: false, error: expect.stringContaining("নিয়ন্ত্রণ") });
    must(await shares.cancelShareDraft(shop.slug, big));
    await shop.buy(10, "2027-01-01", { fundingSource: "CREDIT" });
    const kha = await holder("খ");
    const back = (amount: number) => draft({ kind: "BUYBACK", fromId: kha, shares: 100000, amount, priorProfit: "OWED", ...PAPER });
    // 10,000 in the till, 1,000 of it owed to a supplier.
    expect(await confirm(await back(9500))).toMatchObject({ ok: false, error: expect.stringContaining("9000.00") });
    const bought = await back(9000);
    must(await confirm(bought));
    expect(await shares.cancelShareDraft(shop.slug, bought)).toMatchObject({ ok: false });
    expect(await treasuryBalance(shop.ws)).toBe(1000);
    expect(await percents()).toEqual({ মালিক: 66.67, খ: 33.33 });
    const entry = await prisma.treasuryEntry.findFirstOrThrow({ where: { workspaceId: shop.ws, shareEventId: { not: null } } });
    expect(await deleteTreasuryEntry(shop.slug, entry.id)).toMatchObject({ ok: false });
    expect(await deletePartnerTxn(shop.slug, entry.partnerTxnId!)).toMatchObject({ ok: false });
  });

  it("those who came later never own more than 40% together, whichever way they get it", async () => {
    await opened(400000);
    const over = { kind: "ISSUE", to: "new", newName: "ঘ", companyValue: 800000, ...PAPER };
    expect(await shares.saveShareDraft(shop.slug, fd({ ...over, amount: 540000 }))).toMatchObject({ ok: false, error: expect.stringContaining("40%") });
    must(await confirm(await issue({ amount: 400000 })));
    expect(await percents()).toMatchObject({ গ: 33.33 });
    const till = await treasuryBalance(shop.ws);
    const kha = await holder("খ");
    expect(await shares.saveShareDraft(shop.slug, fd({ kind: "BUYBACK", fromId: kha, shares: 400000, amount: 1000, priorProfit: "OWED", ...PAPER })))
      .toMatchObject({ ok: false, error: expect.stringContaining("40%") });
    expect(await treasuryBalance(shop.ws)).toBe(till);
    must(await shares.saveShareDraft(shop.slug, fd({ kind: "TRANSFER", fromId: kha, to: "new", newName: "ছেলে", shares: 400000, amount: 0, reason: "উত্তরাধিকার", priorProfit: "OWED", ...PAPER })));
  });

  it("two sales agreed apart can't pass 40% together", async () => {
    await opened(400000);
    const sell = (from: string, name: string) =>
      draft({ kind: "TRANSFER", fromId: from, to: "new", newName: name, shares: 300000, amount: 1000, priorProfit: "OWED", ...PAPER });
    const [ka, kha] = [await holder("মালিক"), await holder("খ")];
    const both = [await sell(ka, "গ"), await sell(kha, "ঘ")];
    await prisma.shareOffer.createMany({ data: [ka, kha].map((sellerId) => ({ workspaceId: shop.ws, sellerId, shares: 300000, price: 1000, day: "2026-11-01", untilDay: "2026-12-01" })) });
    must(await confirm(both[0]));
    expect(await confirm(both[1])).toMatchObject({ ok: false, error: expect.stringContaining("40%") });
    expect(await percents()).toMatchObject({ গ: 30, খ: 40 });
  });

  it("শ-৪: with a pool open the ratio moves at book value, whatever the company is worth", async () => {
    const run4 = async (companyValue: number) => {
      await opened(73493.79);
      const inv = await shop.join("আব্দুর", 200000);
      const id = await issue({ companyValue });
      expect(await confirm(id)).toMatchObject({ ok: false, error: expect.stringContaining("সম্মতি") });
      must(await shares.confirmShareEvent(shop.slug, id, await shop.checks({ controlOk: "1", consent: "সবাই রাজি" })));
      const v = (await loadPool(shop.ws))!;
      expect(fromPaisa(v.parts[0].capital)).toBe(200000);
      expect(fromPaisa(v.eras.at(-1)!.ownersCapital)).toBe(273493.79);
      onDay("2027-01-02");
      await shop.sell("2027-01-02", 30000);
      expect((await shop.at(inv.id)).total).toBe(6335.88);
      expect(reconcileNow((await loadPool(shop.ws))!).matches).toBe(true);
    };
    await run4(1600000);
    await run4(800000);
    expect(await cuts("LEFT")).toEqual({ মালিক: 11358.78, খ: 7572.52, গ: 4732.82 });
  });

  it("an investor takes shares for what they are owed: no cash, two books, two badges", async () => {
    await opened(400000);
    const c = await shop.join("আব্দুর", 100000);
    onDay("2027-02-01");
    await shop.sell("2027-02-01", 50000);
    const till = await treasuryBalance(shop.ws);
    onDay("2027-02-02");
    must(await pools.giveExitNotice(shop.slug, c.id, fd({})));
    const exit = await prisma.investorExit.findFirstOrThrow({ where: { contractId: c.id } });
    // 5,000 of profit on 1,00,000; the company said to be worth 10,00,000.
    must(await pools.settleExit(shop.slug, exit.id, await shop.checks({ consent: "দুজনে মেনে নিলাম", route: "SHARES", companyValue: 1000000, priorProfit: "OWED", controlOk: "1", ...PAPER })));
    expect(await treasuryBalance(shop.ws)).toBe(till);
    expect((await percents()).আব্দুর).toBeCloseTo((105000 / 1105000) * 100, 1);
    onDay("2027-02-03");
    must(await pools.finaliseExit(shop.slug, exit.id));
    must(await pools.closeExit(shop.slug, exit.id, fd({ releaseDay: "2027-02-03" })));
    expect((await investorsOverview(shop.ws))[0].badges.map((b) => b.text)).toEqual(["মুদারাবা · শেষ", "শেয়ারহোল্ডার ৯.৫০%"]);
    // The 45,000 made before is the old owners'; what comes now is everybody's.
    await shop.sell("2027-02-03", 1105);
    const left = await cuts("LEFT");
    expect(left.আব্দুর).toBe(105);
    expect(left.মালিক + left.খ).toBeCloseTo(46000, 2);
  });

  it("comes back from a backup exactly as it was", async () => {
    await opened(100000);
    must(await confirm(await issue()));
    onDay("2027-01-05");
    await shop.sell("2027-01-05", 10000);
    must(await createDistribution(shop.slug, fd({ amount: 5000, date: "2027-01-05" })));
    must(await shares.makeShareOffer(shop.slug, fd({ sellerId: await holder("খ"), shares: 10, price: 9, days: 30 })));
    await issue({ newName: "খসড়া", docNumber: "" });
    const seen = async () => {
      const b = (await ownerBook(shop.ws))!;
      return { holdings: [...b.holdings].sort(), accounts: [...b.accounts].sort((x, y) => (x[0] < y[0] ? -1 : 1)), screen: (await shareScreen(shop.ws)).events, till: await treasuryBalance(shop.ws) };
    };
    const before = await seen();
    const file = JSON.parse(JSON.stringify(await buildSnapshot(shop.ws))) as Snapshot;
    for (const mode of ["OVERWRITE", "MERGE"] as const) {
      await restoreSnapshot(shop.ws, file, mode);
      expect(await seen()).toEqual(before);
    }
    await prisma.workspace.delete({ where: { id: shop.ws } });
    expect(await prisma.shareEvent.count()).toBe(0);
  });
});
