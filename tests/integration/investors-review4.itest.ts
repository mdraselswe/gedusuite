import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import * as investors from "@/server/actions/investors";
import * as pools from "@/server/actions/investment-pools";
import type { Doc } from "@/lib/investors/document";
import { openPaper } from "@/lib/investors/documents";
import { tk } from "@/lib/investors/document";
import { loadPool, reconcileNow } from "@/lib/investors/pool-data";
import { actAs, fd, resetDatabase } from "./harness";
import { READY, Shop, must, onDay } from "./investors-kit";

/** What was still open after the fourth outside review. */
let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  shop = new Shop("review4");
  await shop.open("2027-01-01", 100000, 200);
});
afterAll(async () => {
  await actAs(null);
  vi.useRealTimers();
});

const last = () => prisma.poolPeriod.findFirstOrThrow({ where: { workspaceId: shop.ws }, orderBy: { seq: "desc" } });
const receiptOf = async (contractId: string) =>
  openPaper((await prisma.contractDocument.findFirstOrThrow({ where: { contractId, kind: "RECEIPT" }, orderBy: { createdAt: "desc" } })).bodyEnc)!;
const rowsOf = (doc: Doc) => doc.blocks.flatMap((b) => (b.t === "table" ? b.rows : []));
/** Money that comes in on top of what was there has to make what is there after. */
const addsUp = async (contractId: string, before: number, after: number) => {
  const rows = rowsOf(await receiptOf(contractId));
  expect(rows.find(([l]) => l === "এই টাকা খাটার আগে মোট মূলধন")?.[1]).toBe(tk(before));
  expect(rows.find(([l]) => l === "ব্যবসার মোট মূলধন")?.[1]).toBe(tk(after));
};
const courierGap = async (amount: number) => {
  const courier = await prisma.courier.create({ data: { workspaceId: shop.ws, name: "কুরিয়ার" } });
  const p = await prisma.courierPayout.create({
    data: { workspaceId: shop.ws, courierId: courier.id, externalId: "P-1", amount: 1000, deliveryBills: 0, charges: 0, total: 1000, ordersTotal: 1000, consignmentIds: [] },
  });
  await prisma.treasuryEntry.create({
    data: { workspaceId: shop.ws, type: amount < 0 ? "OUT" : "IN", amount: Math.abs(amount), source: "payout difference", date: new Date(), courierPayoutId: p.id },
  });
};

describe("goods bought at another price", () => {
  // Half of 200 at 100 are sold, then 100 more come: the shelf's average moves
  // for all that is left, while what was sold keeps what it was charged.
  for (const [price, owners] of [[200, 96666], [50, 101666]] as const) {
    it(`the next one in is measured by what the shelf says: ${price}`, async () => {
      const a = await shop.join("ক", 100000);
      onDay("2027-01-05");
      await shop.sell("2027-01-05", 0, true, 100);
      await shop.buy(100, "2027-01-05", { unitCost: price });
      const b = await shop.join("খ", 100000);
      expect(Number((await last()).ownersCapital)).toBe(owners);
      expect((await prisma.investmentContract.findUniqueOrThrow({ where: { id: b.id } })).signedShareBps).toBe(Math.round((100000 / (owners + 200000)) * 10000));
      await addsUp(b.id, owners + 100000, owners + 200000);
      // Nobody already in is moved by it, and it is counted once.
      expect((await shop.at(a.id)).value).toBe(100000);
      expect(await shop.ownersNow()).toMatchObject({ capital: 100000 });
      await shop.join("গ", 100000);
      expect(Number((await last()).ownersCapital)).toBe(owners);
      expect(reconcileNow((await loadPool(shop.ws))!).matches).toBe(true);
    });
  }
});

describe("a receipt", () => {
  it("comes to its own total when a courier paid short", async () => {
    await shop.join("ক", 100000);
    onDay("2027-01-05");
    await courierGap(-5000);
    const b = await shop.join("খ", 100000);
    await addsUp(b.id, 195000, 295000);
  });

  it("and with an order still on its way", async () => {
    await shop.join("ক", 100000);
    onDay("2027-01-05");
    await shop.sell("2027-01-05", 9000, false);
    const b = await shop.join("খ", 100000);
    await addsUp(b.id, 200000, 300000);
  });

  it("and when a part is taken over", async () => {
    const a = await shop.join("ক", 200000);
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 20000);
    const worth = (await shop.at(a.id)).value;
    const b = await shop.contract("খ", worth, { replacesId: a.id });
    await shop.sign(b.id);
    must(await pools.giveExitNotice(shop.slug, a.id, fd({})));
    const exit = await prisma.investorExit.findFirstOrThrow({ where: { contractId: a.id } });
    must(await pools.settleExit(shop.slug, exit.id, await shop.checks({ route: "TRANSFER", buyerContractId: b.id, consent: "তিনজনে মেনে নিলাম" })));
    const p = await last();
    const owners = Number(p.ownersCapital);
    await addsUp(b.id, owners, owners + worth);
  });
});

describe("rubbing out personal details", () => {
  const gone = async () => {
    const a = await shop.contract("ক", 100000);
    must(await investors.makeReady(shop.slug, a.id, await shop.checks({ ...READY, plannedDay: "2027-01-01" })));
    must(await investors.signContract(shop.slug, a.id, fd({ signedDay: "2027-01-01", signedPlace: "ঢাকা", witnesses: "সাক্ষী করিম", scanUrl: "https://example.test/scan.pdf" })));
    await prisma.investmentContract.update({ where: { id: a.id }, data: { status: "CLOSED", closedDay: "2027-01-02" } });
    onDay("2033-06-01");
    await actAs(shop.owner);
    return a;
  };

  it("takes the witnesses and the link to the scan too", async () => {
    const a = await gone();
    must(await investors.erasePersonalDetails(shop.slug, a.investorId));
    expect(await prisma.contractDocument.findFirstOrThrow({ where: { contractId: a.id } })).toMatchObject({ witnesses: null, scanUrl: null, status: "SIGNED" });
  });

  it("says so when a paper can't be opened, and rubs out nothing", async () => {
    const a = await gone();
    await prisma.contractDocument.updateMany({ where: { contractId: a.id }, data: { bodyEnc: "locked:with:another-key" } });
    const was = await prisma.investor.findUniqueOrThrow({ where: { id: a.investorId } });
    expect(was.phone).not.toBeNull();
    expect(await investors.erasePersonalDetails(shop.slug, a.investorId)).toMatchObject({ ok: false, error: expect.stringContaining("খোলা যায়নি") });
    expect(await prisma.investor.findUniqueOrThrow({ where: { id: a.investorId } })).toEqual(was);
  });
});
