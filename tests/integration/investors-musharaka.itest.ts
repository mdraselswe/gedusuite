import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import * as investors from "@/server/actions/investors";
import * as pools from "@/server/actions/investment-pools";
import * as settlements from "@/server/actions/settlements";
import { entitlement } from "@/lib/investors/entitlement";
import { fromPaisa, toPaisa } from "@/lib/investors/paisa";
import { loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { openPaper } from "@/lib/investors/documents";
import { checkSheet } from "@/lib/investors/screen";
import { readPoolNow } from "@/lib/investors/pool-write";
import { actAs, fd, resetDatabase } from "./harness";
import { READY, Shop, key, must, onDay } from "./investors-kit";

/** Phase 9: partners, who share profit by a rate of the whole and loss by capital. */
let shop: Shop;
let run = 0;
const M = { kind: "MUSHARAKA", investorWorks: "true" };
const start = async (cash: number) => {
  shop = new Shop(`mush${++run}`);
  await shop.open("2027-01-01", cash, 100);
};
beforeEach(async () => {
  vi.useRealTimers();
  await resetDatabase();
});
afterAll(async () => {
  await actAs(null);
  vi.useRealTimers();
});
const rateNow = async (id: string) => (await loadPool(shop.ws))!.parts.find((p) => p.contractId === id)!.rate;

describe("musharaka", () => {
  it("ক-৭ to ক-৯: 12% of all the profit, a fifth of all the loss", async () => {
    expect(fromPaisa(entitlement({ capital: toPaisa(100000), totalCapital: toPaisa(500000), rate: { of: "TOTAL", bps: 1200 } }, toPaisa(50000)))).toBe(6000);
    await start(400000);
    const m = await shop.join("মাহমুদ", 100000, { ...M, ratePercent: 12 });
    onDay("2027-01-10");
    must(await shop.spend("2027-01-10", 50000));
    onDay("2027-04-02");
    const one = await shop.close(m.id);
    expect([one.entitled, one.due].map(Number)).toEqual([-10000, 0]);
    onDay("2027-04-10");
    await shop.sell("2027-04-10", 80000);
    onDay("2027-07-01");
    const two = await shop.close(m.id);
    expect([two.entitled, two.refilled, two.profitPart, two.due].map(Number)).toEqual([3600, 10000, 3600, 3600]);
    expect((await shop.ownersNow()).entitled).toBe(30000 - 3600);
    must(await shop.pay(two.id, 3600));
    expect(reconcileNow((await loadPool(shop.ws))!).matches).toBe(true);
  });

  it("one who doesn't work takes no more profit than their capital's share", async () => {
    await start(400000);
    const ready = async (id: string) => investors.makeReady(shop.slug, id, await shop.checks({ ...READY, plannedDay: "2027-01-01" }));
    const over = await shop.contract("ঘুমন্ত", 100000, { kind: "MUSHARAKA", ratePercent: 25 });
    expect(await ready(over.id)).toMatchObject({ ok: false, error: expect.stringContaining("কাজ করবেন না") });
    const even = await shop.join("সমান", 100000, { kind: "MUSHARAKA", ratePercent: 20 });
    expect(await rateNow(even.id)).toEqual({ of: "TOTAL", bps: 2000 });
    // Their own withdrawal is never held back: the rate follows the share down.
    must(await pools.giveExitNotice(shop.slug, even.id, fd({ partialAmount: 50000 })));
    const exit = await prisma.investorExit.findFirstOrThrow({ where: { contractId: even.id } });
    must(await pools.settleExit(shop.slug, exit.id, await shop.checks({ consent: "দুজনে মেনে নিলাম" })));
    expect(await rateNow(even.id)).toEqual({ of: "TOTAL", bps: 1111 });
  });

  it("keeps everybody's claims under 100%, but never keeps an investor's money", async () => {
    await start(73493.79);
    const a = await shop.join("আব্দুর", 200000);
    const no = await shop.contract("বেশি", 100000, { ...M, ratePercent: 80 });
    await shop.sign(no.id);
    await shop.deposit(no.id, 100000);
    expect(await shop.work(no.id)).toMatchObject({ ok: false, error: expect.stringContaining("106.77%") });
    must(await investors.returnHeldMoney(shop.slug, no.id, fd({ amount: 100000, date: "2027-01-01", requestKey: key() })));
    const m = await shop.join("মাহমুদ", 100000, { ...M, ratePercent: 72 });

    const out = async (amount: number) =>
      pools.changeOwnersCapital(shop.slug, await shop.checks({ kind: "OUT", amount, partnerId: shop.partner, consent: "সবাই রাজি", ratesConsent: "ফোনে রাজি" }));
    const refused = await out(50000);
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/102\.91%[\s\S]*সর্বোচ্চ/) });
    const most = Number(/সর্বোচ্চ ([\d.]+)/.exec((refused as { error: string }).error)![1]);
    expect(await out(most + 0.01)).toMatchObject({ ok: false });

    must(await pools.giveExitNotice(shop.slug, m.id, fd({ partialAmount: 50000 })));
    const exit = await prisma.investorExit.findFirstOrThrow({ where: { contractId: m.id } });
    must(await pools.settleExit(shop.slug, exit.id, await shop.checks({ consent: "দুজনে মেনে নিলাম" })));
    expect(await rateNow(m.id)).toEqual({ of: "TOTAL", bps: 6786 });
    expect(await rateNow(a.id)).toEqual({ of: "OWN", bps: 5000 });
    const paper = await prisma.contractDocument.findFirstOrThrow({ where: { contractId: m.id, kind: "ADDENDUM" } });
    expect(JSON.stringify(openPaper(paper.bodyEnc)!.blocks)).toContain("৬৭.৮৬%");
  });

  it("a new ratio waits for the partners' rates to be agreed again", async () => {
    await start(400000);
    const m = await shop.join("মাহমুদ", 100000, { ...M, ratePercent: 30 });
    const add = async (over: object) =>
      pools.changeOwnersCapital(shop.slug, await shop.checks({ kind: "IN", amount: 100000, partnerId: shop.partner, consent: "সবাই রাজি", ...over }));
    expect(await add({})).toMatchObject({ ok: false, error: expect.stringContaining("সম্মতি") });
    expect((await checkSheet(await readPoolNow(shop.ws))).partners).toMatchObject([{ contractId: m.id, percent: 30 }]);
    expect(await add({ ratesConsent: "ফোনে রাজি", [`rate:${m.id}`]: 101 })).toMatchObject({ ok: false });
    must(await add({ ratesConsent: "ফোনে রাজি", [`rate:${m.id}`]: 25 }));
    expect(await rateNow(m.id)).toEqual({ of: "TOTAL", bps: 2500 });
    expect(await prisma.contractDocument.count({ where: { contractId: m.id, kind: "ADDENDUM" } })).toBe(1);
  });

  it("a loss past a partner's capital stops the books until everybody has decided", async () => {
    await start(400000);
    const m = await shop.join("মাহমুদ", 100000, { ...M, ratePercent: 12 });
    onDay("2027-01-10");
    const e = await prisma.treasuryEntry.create({ data: { workspaceId: shop.ws, type: "OUT", amount: 600000, source: "বড় লস", date: new Date(), createdAt: new Date() } });
    must(await pools.tagEntry(shop.slug, fd({ entity: "TREASURY", entityId: e.id, kind: "EXPENSE" })));
    onDay("2027-04-02");
    expect(await settlements.closeCycle(shop.slug, m.id)).toMatchObject({ ok: false, error: expect.stringContaining("মূলধনের চেয়ে বেশি") });
    must(await pools.settleOverLoss(shop.slug, m.id, fd({ consent: "সবাই বসে মেনে নিলাম" })));
    expect(await settlements.closeCycle(shop.slug, m.id)).toMatchObject({ ok: false });
    await shop.signLast(m.id);
    expect(await pools.settleOverLoss(shop.slug, m.id, fd({ consent: "সবাই বসে মেনে নিলাম" }))).toMatchObject({ ok: false });
    expect(Number((await shop.close(m.id)).entitled)).toBe(-100000);
  });

  it("the database itself won't take a rate in the wrong box", async () => {
    await start(20000);
    const c = await shop.contract("ক", 100, { ...M, ratePercent: 10 });
    const set = (data: object) => prisma.investmentContract.update({ where: { id: c.id }, data });
    await expect(set({ profitShareOfOwnBps: 1000, profitShareOfTotalBps: null })).rejects.toThrow();
    await expect(set({ kind: "POOL_MUDARABA" })).rejects.toThrow();
    await expect(set({ profitShareOfOwnBps: 1000 })).rejects.toThrow();
  });
});
