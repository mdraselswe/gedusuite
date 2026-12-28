import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { businessCapitalSummary, partnerBalances, totalBusinessProfit, treasuryBalance } from "@/lib/finance";
import { dhakaToday } from "@/lib/dhaka-time";
import {
  balancesWithInvestors,
  investorEarmark,
  ownersCapital,
  ownersDistributable,
} from "@/lib/investors/owner-view";
import { createDistribution } from "@/server/actions/distributions";
import { actAs, createUser, createWorkspaceWithOwner, fd, resetDatabase } from "./harness";

/** Phase 5: the owners' screens once somebody else's money is in the till. */
const S = "owners";
const at = (d: string) => new Date(`${d}T06:00:00Z`);

describe("what the owners may call theirs", () => {
  let ws: string;
  let partner: string;
  let contract: string;
  let investor: string;
  let product: string;
  let variant: string;

  beforeAll(async () => {
    await resetDatabase();
    const owner = (await createUser("o@o.test", "Owner")).id;
    ws = (await createWorkspaceWithOwner("Owners", S, owner)).id;
    await actAs(owner);
    await prisma.workspace.update({ where: { id: ws }, data: { investorsEnabled: true, investorCode: "OW" } });
    partner = (await prisma.partner.create({ data: { workspaceId: ws, userId: owner, profitSharePercent: 100 } })).id;
    await prisma.partnerTxn.create({
      data: {
        workspaceId: ws, partnerId: partner, type: "DEPOSIT_TO_TREASURY", amount: 100000, date: at("2026-01-01"),
        treasuryEntry: { create: { workspaceId: ws, type: "IN", amount: 100000, source: "Partner deposit", date: at("2026-01-01") } },
      },
    });
    const p = await prisma.product.create({ data: { workspaceId: ws, name: "Toy", variants: { create: { sku: "T1" } } }, include: { variants: true } });
    product = p.id;
    variant = p.variants[0].id;
    await buy(30, "2026-01-05");
    investor = (await prisma.investor.create({ data: { workspaceId: ws, name: "রহিম" } })).id;
    contract = (
      await prisma.investmentContract.create({
        data: {
          workspaceId: ws, investorId: investor, number: "OW-INV-2026-001", year: 2026, serial: 1, kind: "POOL_MUDARABA",
          status: "SIGNED", capital: 200000, profitShareOfOwnBps: 5000, termDays: 365,
        },
      })
    ).id;
  });
  afterAll(() => actAs(null));

  async function buy(quantity: number, day: string) {
    await prisma.purchase.create({
      data: {
        workspaceId: ws, productVariantId: variant, quantity, unitCost: 1000, date: at(day), paidFromTreasury: true,
        treasuryEntry: { create: { workspaceId: ws, type: "OUT", amount: quantity * 1000, source: "Stock", date: at(day) } },
      },
    });
  }
  const investorMoney = (type: "HELD_IN" | "CAPITAL_IN", amount: number, day: string) =>
    prisma.investorTxn.create({
      data: {
        workspaceId: ws, investorId: investor, contractId: contract, type, amount, date: at(day), day,
        via: type === "CAPITAL_IN" ? "HELD" : "TREASURY",
        ...(type === "HELD_IN"
          ? { treasuryEntry: { create: { workspaceId: ws, type: "IN" as const, amount, source: "Investor", date: at(day) } } }
          : {}),
      },
    });

  it("gives back the old figures untouched while there is no investor", async () => {
    expect(product).toBeTruthy();
    const old = await Promise.all([partnerBalances(ws), businessCapitalSummary(ws), totalBusinessProfit(ws)]);
    expect((await balancesWithInvestors(ws)).partners).toEqual(old[0]);
    // The ledger read again here is the one finance.ts reads.
    expect((await balancesWithInvestors(ws, true)).partners).toEqual(old[0]);
    expect(await ownersCapital(ws)).toMatchObject(old[1]);
    const o = await ownersDistributable(ws);
    expect(o).toMatchObject({ investorShare: 0, limit: null, distributable: old[2].distributableProfit });
    expect(await investorEarmark(ws)).toEqual({ undrawn: 0, exitDue: 0, held: 0, batch: 0, total: 0 });
  });

  it("money only being held changes the till and nothing else", async () => {
    const seen = async () => [
      [...(await balancesWithInvestors(ws)).partners], await ownersDistributable(ws), (await ownersCapital(ws)).totalRemaining,
    ];
    const before = await seen();
    const till = await treasuryBalance(ws);
    await investorMoney("HELD_IN", 200000, "2026-01-10");
    expect(await treasuryBalance(ws)).toBe(till + 200000);
    expect(await seen()).toEqual(before);
    expect((await investorEarmark(ws)).total).toBe(200000);
  });

  it("won't pay the owners out of money that is being held", async () => {
    const pay = (amount: number) =>
      createDistribution(S, fd({ amount, date: `${dhakaToday()}T10:00`, confirmBeyondProfit: "true" }));
    expect(await pay(70001)).toMatchObject({ ok: false, error: expect.stringContaining("investor") });
    expect(await prisma.profitDistribution.count()).toBe(0);
    expect(await pay(5000)).toEqual({ ok: true });
    await prisma.partnerTxn.deleteMany({ where: { distributionId: { not: null } } });
    await prisma.treasuryEntry.deleteMany({ where: { distributionId: { not: null } } });
    await prisma.profitDistribution.deleteMany();
  });

  it("once it is working, what the treasury buys comes out of everybody's deposit", async () => {
    await investorMoney("CAPITAL_IN", 200000, "2026-01-11");
    // In the pot: 70,000 of the partner's and 200,000 of the investor's.
    await buy(27, "2026-01-12");
    const { partners, investors } = await balancesWithInvestors(ws);
    expect(partners.get(partner)!.treasuryCapitalSpend).toBe(37000);
    expect(investors[0].treasuryCapitalSpend).toBe(20000);
    const c = await ownersCapital(ws);
    expect(c).toMatchObject({ investorInvested: 200000, investorSpend: 20000, totalInvested: 100000, totalRemaining: 63000, salesFundedSpend: 0 });
  });
});
