import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { treasuryBalance } from "@/lib/finance";
import { runSerializable } from "@/lib/tx";
import { deletePartnerTxn } from "@/server/actions/partners";
import { createPurchase } from "@/server/actions/purchases";
import { createInternalPurchase } from "@/server/actions/internal-purchases";
import { createTreasuryEntry } from "@/server/actions/treasury";
import * as pools from "@/server/actions/investment-pools";
import * as investors from "@/server/actions/investors";
import * as settlements from "@/server/actions/settlements";
import { fixableEntries } from "@/lib/investors/pool-guards";
import { contractPaper, businessOf } from "@/lib/investors/documents";
import { readPoolNow } from "@/lib/investors/pool-write";
import { investorsDuring } from "@/lib/investors/owner-shares";
import { buildSnapshot, restoreSnapshot, type Snapshot } from "@/lib/backup";
import { poolStamp } from "@/lib/investors/owner-view";
import { actAs, fd, resetDatabase } from "./harness";
import { DETAILS, Shop, key, must, onDay } from "./investors-kit";

/** What the outside review found, each as somebody would run into it. */
let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  shop = new Shop("review");
  await shop.open("2027-01-01", 73493.79, 200);
});
afterAll(async () => {
  await actAs(null);
  vi.useRealTimers();
});

const exitOf = async (contractId: string, over: object = {}) => {
  must(await pools.giveExitNotice(shop.slug, contractId, fd({ ...over })));
  return (await prisma.investorExit.findFirstOrThrow({ where: { contractId }, orderBy: { createdAt: "desc" } })).id;
};
const leave = async (exitId: string, over: object) =>
  pools.settleExit(shop.slug, exitId, await shop.checks({ consent: "দুজনে মেনে নিলাম", ...over }));
const cash = () => treasuryBalance(shop.ws);

describe("an advance is of profit, never of capital", () => {
  const advance = (id: string, amount: number, over: object = {}) =>
    pools.payAdvance(shop.slug, id, fd({ amount, date: "2027-01-10", requestKey: key(), ...over }));

  it("nothing earned, nothing to advance", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    expect(await advance(a.id, 1)).toMatchObject({ ok: false, field: "amount" });
  });

  it("up to the running orders' estimate, and a day still to come is refused", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 10000, false);
    // 10,000 × 73.13% × 50%
    expect(await advance(a.id, 3656.4)).toMatchObject({ ok: false });
    expect(await advance(a.id, 100, { date: "2027-01-11" })).toMatchObject({ ok: false });
    must(await advance(a.id, 3656.39));
    expect(await advance(a.id, 0.01)).toMatchObject({ ok: false });
  });
});

describe("money only being held", () => {
  let id = "";
  let own = 0;
  beforeEach(async () => {
    own = await cash();
    id = (await shop.contract("ক", 200000)).id;
    await shop.sign(id);
    await shop.deposit(id, 200000);
  });
  const over = { confirmEarmark: "true" };

  it("nothing spends it, not even after a yes", async () => {
    const quantity = Math.floor(own / 100) + 1;
    const goods = { productVariantId: shop.variant, date: "2027-01-01", unitCost: 100, salePrice: 200, quantity, fundingSource: "TREASURY", ...over };
    const thing = { itemName: "Table", cost: own + 1, quantity: 1, category: "OFFICE_SUPPLIES", date: "2027-01-01", fundingSource: "TREASURY", ...over };
    for (const r of [
      await createPurchase(shop.slug, fd(goods)),
      await createInternalPurchase(shop.slug, fd(thing)),
      await createTreasuryEntry(shop.slug, fd({ type: "OUT", amount: own + 1, source: "খরচ", date: "2027-01-01", poolKind: "EXPENSE", ...over })),
    ]) {
      expect(r).toMatchObject({ ok: false });
      expect((r as { error: string }).error).toContain("আমানত");
      expect(r).not.toHaveProperty("confirm");
    }
    expect(await cash()).toBeCloseTo(own + 200000, 2);
    must(await createPurchase(shop.slug, fd({ ...goods, quantity: quantity - 1 })));
  });

  it("nor by taking the owner's deposit back out from under it", async () => {
    const t = await prisma.partnerTxn.findFirstOrThrow({ where: { workspaceId: shop.ws, type: "DEPOSIT_TO_TREASURY" } });
    expect(await deletePartnerTxn(shop.slug, t.id)).toMatchObject({ ok: false });
    expect(await prisma.partnerTxn.count({ where: { id: t.id } })).toBe(1);
  });
});

describe("spending what investors are owed", () => {
  it("is asked about first on a purchase too, and done after a yes", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 10000);
    await exitOf(a.id);
    const quantity = Math.floor((await cash()) / 100);
    const goods = { productVariantId: shop.variant, date: "2027-01-10", unitCost: 100, salePrice: 200, quantity, fundingSource: "TREASURY" };
    expect(await createPurchase(shop.slug, fd(goods))).toMatchObject({ ok: false, confirm: true });
    must(await createPurchase(shop.slug, fd({ ...goods, confirmEarmark: "true" })));
  });
});

describe("two leaving, and not enough cash for both", () => {
  it("each gets their part of it, whoever comes first", async () => {
    const [a, b] = [await shop.join("ক", 200000), await shop.join("খ", 100000)];
    onDay("2027-01-10");
    // The till is left with 90,000 for 3,00,000 owed.
    await shop.buy(Math.round(((await cash()) - 90000) / 100), "2027-01-10", { confirmEarmark: "true" });
    const left = await cash();
    const [ea, eb] = [await exitOf(a.id), await exitOf(b.id)];
    const no = await leave(ea, { route: "CASH" });
    expect(no).toMatchObject({ ok: false });
    expect((no as { error: string }).error).toContain("আরও ১ জনের".replace("১", "1"));
    for (const id of [ea, eb]) {
      await shop.agreeRoute(id, "INSTALMENTS");
      must(await leave(id, { route: "INSTALMENTS" }));
    }
    const pay = (id: string, amount: number) => pools.payExit(shop.slug, id, fd({ amount, date: "2027-01-10", requestKey: key() }));
    const [mine, theirs] = [Math.floor((left * 200) / 3) / 100, Math.floor((left * 100) / 3) / 100];
    expect(await pay(ea, mine + 0.01)).toMatchObject({ ok: false });
    must(await pay(ea, mine));
    expect(await pay(ea, 1)).toMatchObject({ ok: false });
    must(await pay(eb, theirs));
  });
});

describe("the owners have lost all they had", () => {
  it("an investor can still leave, and the owners are told how much to bring", async () => {
    const a = await shop.join("ক", 200000);
    const b = await shop.join("খ", 100000);
    onDay("2027-01-05");
    // Costs of the owners' own: every taka of it is theirs.
    must(await shop.spend("2027-01-05", 90000, "OWNER_COST"));
    expect((await shop.ownersNow()).capital).toBeLessThan(0);
    const { value } = await shop.at(a.id);
    must(await leave(await exitOf(a.id), { route: "CASH" }));
    expect(value).toBe(200000);
    expect((await shop.at(b.id)).value).toBe(100000);
    const bring = async (amount: number) =>
      pools.changeOwnersCapital(shop.slug, await shop.checks({ kind: "IN", amount, consent: "সবাই মিলে রাজি", partnerId: shop.partner }));
    const lost = -(await shop.ownersNow()).capital;
    const little = await bring(lost - 1);
    expect(little).toMatchObject({ ok: false });
    expect((little as { error: string }).error).toContain("1.00");
    must(await bring(lost + 5000));
    expect((await shop.ownersNow()).capital).toBeCloseTo(5000, 2);
  });
});

describe("the same thing at the same moment", () => {
  it("a form sent twice is written once", async () => {
    await shop.join("ক", 200000);
    onDay("2027-01-10");
    const form = await shop.checks({ kind: "IN", amount: 10000, consent: "সবাই মিলে রাজি", partnerId: shop.partner });
    must(await pools.changeOwnersCapital(shop.slug, form));
    must(await pools.changeOwnersCapital(shop.slug, form));
    expect(await prisma.ownerCapitalEvent.count({ where: { workspaceId: shop.ws } })).toBe(1);
  });

  it("an order put right changes the stamp even though nothing was added", async () => {
    await shop.join("ক", 200000);
    const id = await shop.sell("2027-01-01", 1000, false);
    const stamp = () => runSerializable((tx) => poolStamp(tx, shop.ws));
    const before = await stamp();
    expect(await stamp()).toBe(before);
    await prisma.orderItem.updateMany({ where: { orderId: id }, data: { unitPrice: 1200 } });
    const priced = await stamp();
    expect(priced).not.toBe(before);
    await prisma.purchase.updateMany({ where: { workspaceId: shop.ws }, data: { unitCost: 90 } });
    expect(await stamp()).not.toBe(priced);
  });
});

describe("a way out the contract doesn't have", () => {
  it("needs a page both have signed first", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    const exit = await exitOf(a.id);
    expect(await leave(exit, { route: "INSTALMENTS" })).toMatchObject({ ok: false, error: expect.stringContaining("সংযোজনী") });
    // Drawn up, but nobody has signed.
    must(await pools.agreeExitRoute(shop.slug, exit, fd({ route: "INSTALMENTS" })));
    expect(await leave(exit, { route: "INSTALMENTS" })).toMatchObject({ ok: false });
    expect(await pools.agreeExitRoute(shop.slug, exit, fd({ route: "CASH" }))).toMatchObject({ ok: false });
    await shop.agreeRoute(exit, "INSTALMENTS");
    must(await leave(exit, { route: "INSTALMENTS" }));
  });
});

describe("an objection", () => {
  it("after its time is kept as a note and holds nothing back", async () => {
    const a = await shop.join("ক", 200000, { settlementEveryDays: 30 });
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 10000);
    onDay("2027-02-10");
    const s = await shop.close(a.id, null);
    must(await settlements.recordSent(shop.slug, s.id, fd({ sentVia: "WhatsApp", sentTo: "01700000000", sentDay: "2027-02-10", sentRef: "msg-1" })));
    onDay("2027-03-20");
    must(await settlements.recordAnswer(shop.slug, s.id, fd({ answer: "DISPUTED", answerVia: "ফোনে", disputedAmount: 500, disputeReason: "কম মনে হচ্ছে" })));
    expect(await prisma.settlementAck.findFirstOrThrow({ where: { settlementId: s.id } }))
      .toMatchObject({ answer: null, disputedAmount: null, lateDay: "2027-03-20", lateNote: expect.stringContaining("কম মনে হচ্ছে") });
  });

  it("that came in time counts, even when it is written down late", async () => {
    const a = await shop.join("ক", 200000, { settlementEveryDays: 30 });
    onDay("2027-02-10");
    const s = await shop.close(a.id, null);
    must(await settlements.recordSent(shop.slug, s.id, fd({ sentVia: "WhatsApp", sentTo: "01700000000", sentDay: "2027-02-10", sentRef: "msg-1" })));
    onDay("2027-03-20");
    must(await settlements.recordAnswer(shop.slug, s.id, fd({ answer: "DISPUTED", answerDay: "2027-02-12", answerVia: "ফোনে", disputedAmount: 500, disputeReason: "কম মনে হচ্ছে" })));
    expect(await prisma.settlementAck.findFirstOrThrow({ where: { settlementId: s.id } })).toMatchObject({ answer: "DISPUTED", answerDay: "2027-02-12", lateDay: null });
  });
});

describe("goods bought from the owner's own side", () => {
  it("give back what was overpaid piece by piece, as they are sold", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.buy(100, "2027-01-10", { unitCost: 120, confirmEarmark: "true" });
    const p = await prisma.purchase.findFirstOrThrow({ where: { workspaceId: shop.ws, quantity: 100 } });
    const total = async () => (await shop.at(a.id)).total;
    const mark = async (kind: string) => must(await pools.tagEntry(shop.slug, fd({ entity: "PURCHASE", entityId: p.id, kind, marketPrice: 10000 })));
    const gained = async () => {
      await mark("NONE");
      const plain = await total();
      await mark("RELATED_PARTY");
      return (await total()) - plain;
    };
    // The 200 already on the shelf go first.
    await shop.sell("2027-01-10", 4000, true, 40);
    expect(await gained()).toBeCloseTo(0, 2);
    await shop.sell("2027-01-10", 20000, true, 200);
    // 40 of the 100, at 20 too much each: 800 × 200,000 ÷ 273,493.79 × 50%.
    expect(await gained()).toBeCloseTo((800 * 200000) / 273493.79 / 2, 1);
  });
});

describe("a correction", () => {
  const write = (type: string, amount: number, poolKind: string, over: object = {}) =>
    createTreasuryEntry(shop.slug, fd({ type, amount, source: "হাতে লেখা", date: "2027-01-10", poolKind, confirmEarmark: "true", ...over }));

  it("undoes one named mistake, the other way round and no more than it was", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    const start = (await shop.at(a.id)).total;
    must(await write("OUT", 5000, "EXPENSE"));
    const lost = (await shop.at(a.id)).total;
    expect(lost).toBeLessThan(start);
    expect(await write("IN", 5000, "CORRECTION")).toMatchObject({ ok: false, field: "fixesId" });
    const [wrong] = await fixableEntries(shop.ws);
    expect(wrong).toMatchObject({ kind: "EXPENSE", left: 5000 });
    expect(await write("IN", 5001, "CORRECTION", { fixesId: wrong.id })).toMatchObject({ ok: false, field: "amount" });
    expect(await write("OUT", 100, "CORRECTION", { fixesId: wrong.id })).toMatchObject({ ok: false });
    must(await write("IN", 5000, "CORRECTION", { fixesId: wrong.id }));
    expect((await shop.at(a.id)).total).toBe(start);
    expect(await fixableEntries(shop.ws)).toEqual([]);
  });

  it("and the owners can't draw capital by calling it profit", async () => {
    await shop.join("ক", 200000);
    onDay("2027-01-10");
    expect(await write("OUT", 100, "OWNER_DRAW")).toMatchObject({ ok: false, field: "amount" });
  });
});

describe("partnership", () => {
  it("can't start with its switch off, nor lose it while one is live", async () => {
    const investorId = must(await investors.saveInvestor(shop.slug, null, fd({ ...DETAILS, name: "শরিক" }))).id!;
    const draft = fd({ investorId, kind: "MUSHARAKA", capital: 100000, ratePercent: 20, termDays: 360, lockInDays: 0, exitNoticeDays: 0 });
    expect(await investors.saveContract(shop.slug, null, draft)).toMatchObject({ ok: false, field: "kind" });
    must(await investors.setInvestorSwitch(shop.slug, "sharesEnabled", true));
    const id = must(await investors.saveContract(shop.slug, null, draft)).id!;
    await shop.sign(id);
    expect(await investors.setInvestorSwitch(shop.slug, "sharesEnabled", false)).toMatchObject({ ok: false });
  });
});

describe("personal details", () => {
  const save = (id: string, over: object) => investors.saveInvestor(shop.slug, id, fd({ ...DETAILS, name: "ক", ...over }));
  const row = (id: string) => prisma.investor.findUniqueOrThrow({ where: { id } });

  it("that can't be read are not wiped by saving something else", async () => {
    const id = must(await investors.saveInvestor(shop.slug, null, fd({ ...DETAILS, name: "ক" }))).id!;
    await prisma.investor.update({ where: { id }, data: { nationalIdEnc: "b3Ro:ZXI=:a2V5" } });
    must(await save(id, { nationalId: "", address: "" }));
    expect(await row(id)).toMatchObject({ nationalIdEnc: "b3Ro:ZXI=:a2V5", addressEnc: null });
    must(await save(id, { nationalId: "123" }));
    expect((await row(id)).nationalIdEnc).not.toBe("b3Ro:ZXI=:a2V5");
  });

  it("are not kept on a live server without a key of their own", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BACKUP_ENCRYPTION_KEY", "");
    try {
      expect(await investors.saveInvestor(shop.slug, null, fd({ ...DETAILS, name: "খ" }))).toMatchObject({ ok: false, error: expect.stringContaining("BACKUP_ENCRYPTION_KEY") });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("the sums on paper and in reports", () => {
  it("the contract's lines come to the figure under them", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 10000, false);
    const next = await shop.contract("খ", 50000, { replacesId: a.id });
    const p = (await contractPaper(await readPoolNow(shop.ws), next.id, { business: await businessOf(prisma, shop.ws) }))!;
    const sum = p.valuation.reduce((s, l) => s + Math.round(l.amount * 100), 0);
    expect(BigInt(sum)).toBe(p.owners + p.others);
    expect(p.valuation.map((l) => l.key)).toEqual(expect.arrayContaining(["booksGap", "replacedPart"]));
  });

  it("a report takes the investors' part off for those days only", async () => {
    await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 10000);
    onDay("2027-02-10");
    await shop.sell("2027-02-10", 20000);
    expect(await investorsDuring(shop.ws, "2027-01-02", "2027-01-31")).toBeCloseTo(3656.39, 1);
    expect(await investorsDuring(shop.ws, "2027-02-01", "2027-02-28")).toBeCloseTo(7312.78, 1);
    expect(await investorsDuring(shop.ws, "", "9999-12-31")).toBeCloseTo(10969.17, 1);
  });

  it("a backup that points at somebody else's rows is refused whole", async () => {
    await shop.join("ক", 200000);
    const file = JSON.parse(JSON.stringify(await buildSnapshot(shop.ws))) as Snapshot;
    file.tables.investmentContracts[0].investorId = "somebody-else";
    await expect(restoreSnapshot(shop.ws, file, "OVERWRITE")).rejects.toThrow("অন্য ওয়ার্কস্পেসের");
    expect(await prisma.investor.count({ where: { workspaceId: shop.ws } })).toBe(1);
  });
});
