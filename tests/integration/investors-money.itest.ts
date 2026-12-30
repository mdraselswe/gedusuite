import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { businessCapitalSummary, partnerBalances, totalBusinessProfit, treasuryBalance } from "@/lib/finance";
import { dhakaToday } from "@/lib/dhaka-time";
import { moduleForSegment } from "@/lib/rbac";
import * as act from "@/server/actions/investors";
import { ownersCapitalNow } from "@/lib/investors/pool-now";
import { investorsOverview } from "@/lib/investors/load";
import { actAs, addMember, createUser, createWorkspaceWithOwner, fd, resetDatabase } from "./harness";

/** Phase 4: investors, contracts, and money coming in. */
const S = "money";
const terms = { kind: "POOL_MUDARABA", capital: 200000, ratePercent: 50, termDays: 365 };
let key = 0;
const money = (amount: number, over: object = {}) =>
  fd({ amount, date: `${dhakaToday()}T10:00`, requestKey: `test-key-${++key}`, ...over });
const signing = () => fd({ signedDay: dhakaToday(), signedPlace: "ঢাকা", witnesses: "ক, খ" });

describe("investors and their money", () => {
  let ws: string;
  let owner: string;
  let investor: string;
  let contract: string;
  const others: Record<string, string> = {};

  beforeAll(async () => {
    await resetDatabase();
    owner = (await createUser("o@m.test", "Owner")).id;
    ws = (await createWorkspaceWithOwner("Money", S, owner)).id;
    for (const role of ["PARTNER", "MANAGER", "STAFF"] as const) {
      others[role] = (await createUser(`${role}@m.test`, role)).id;
      await addMember(ws, others[role], role);
    }
    await actAs(owner);
    await prisma.treasuryEntry.create({ data: { workspaceId: ws, type: "IN", amount: 73493.79, source: "start" } });
  });
  afterAll(() => actAs(null));

  it("does nothing at all until it is switched on", async () => {
    const no = { ok: false, error: expect.stringContaining("চালু") };
    expect(await act.saveInvestor(S, null, fd({ name: "A" }))).toMatchObject(no);
    expect(await act.saveContract(S, null, fd({ ...terms, investorId: "x" }))).toMatchObject(no);
    expect(await act.receiveMoney(S, "x", money(1))).toMatchObject(no);
    expect(await act.returnHeldMoney(S, "x", money(1))).toMatchObject(no);
    expect(await act.signContract(S, "x", signing())).toMatchObject(no);
    expect(await act.cancelContract(S, "x")).toMatchObject(no);
    expect(await act.changeTerms(S, "x", fd({}))).toMatchObject(no);
    expect(await prisma.investor.count()).toBe(0);
    expect(await act.saveInvestorSettings(S, fd({ investorCode: "mn", badDebtDays: 60, ownerSalaryMonthly: 0, equipmentSpreadMin: 5000, equipmentSpreadMonths: 24 }))).toMatchObject({ ok: true });
    expect(await act.setInvestorSwitch(S, "investorsEnabled", true)).toMatchObject({ ok: true });
  });

  it("only an owner changes anything; a partner may look; nobody else gets in", async () => {
    expect(moduleForSegment("investors")).toBe("investors");
    for (const role of ["PARTNER", "MANAGER", "STAFF"]) {
      await actAs(others[role]);
      expect(await act.saveInvestor(S, null, fd({ name: "A" }))).toMatchObject({ ok: false });
      expect(await act.setInvestorSwitch(S, "investorsEnabled", false)).toMatchObject({ ok: false });
    }
    await actAs(owner);
  });

  it("keeps personal details out of sight in the database and the history", async () => {
    const r = await act.saveInvestor(S, null, fd({ name: "আব্দুর রহমান", phone: "01700000000", nationalId: "1990123456789", address: "মিরপুর ১০", fatherName: "করিম", statementTo: "01700000000", nomineeName: "ফাতেমা", nomineeRelation: "স্ত্রী" }));
    expect(r).toMatchObject({ ok: true });
    investor = (r as { id: string }).id;
    const raw = JSON.stringify([await prisma.investor.findMany(), await prisma.activityLog.findMany()]);
    for (const secret of ["1990123456789", "মিরপুর", "করিম"]) expect(raw).not.toContain(secret);
  });

  it("numbers contracts by the shop's own code, once each", async () => {
    const both = await Promise.all([
      act.saveContract(S, null, fd({ ...terms, investorId: investor })),
      act.saveContract(S, null, fd({ ...terms, investorId: investor })),
    ]);
    expect(both.some((r) => r.ok)).toBe(true);
    const numbers = (await prisma.investmentContract.findMany()).map((c) => c.number);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers[0]).toMatch(/^MN-INV-\d{4}-001$/);
    contract = (both.find((r) => r.ok) as { id: string }).id;
  });

  it("refuses a kind that isn't built, and an impossible rate", async () => {
    expect(await act.saveContract(S, null, fd({ ...terms, kind: "BATCH_MUDARABA", investorId: investor }))).toMatchObject({ ok: false, field: "kind" });
    expect(await act.saveContract(S, null, fd({ ...terms, ratePercent: 101, investorId: investor }))).toMatchObject({ ok: false });
    expect(await act.saveContract(S, null, fd({ ...terms, settlementEveryDays: 3, investorId: investor }))).toMatchObject({ ok: false, field: "settlementEveryDays" });
  });

  it("takes no money before the signatures, and no change to the terms after", async () => {
    expect(await act.receiveMoney(S, contract, money(1000))).toMatchObject({ ok: false });
    expect(await act.signContract(S, contract, signing())).toMatchObject({ ok: false });
    expect(await act.makeReady(S, contract, fd({ address: "ঢাকা", phone: "01711111111", signer: "মালিক", signerRole: "স্বত্বাধিকারী", plannedDay: dhakaToday(), understood: "1", stockCounted: "1", treasuryCounted: await treasuryBalance(ws) }))).toMatchObject({ ok: true });
    expect(await act.receiveMoney(S, contract, money(1000))).toMatchObject({ ok: false });
    expect(await act.signContract(S, contract, signing())).toMatchObject({ ok: true });
    expect(await act.saveContract(S, contract, fd({ ...terms, ratePercent: 60, investorId: investor }))).toMatchObject({ ok: false });
    expect((await prisma.investmentContract.findUniqueOrThrow({ where: { id: contract } })).profitShareOfOwnBps).toBe(5000);
  });

  it("puts the money in the till once, and touches nothing else", async () => {
    const before = await Promise.all([businessCapitalSummary(ws), partnerBalances(ws), totalBusinessProfit(ws), ownersCapitalNow(ws)]);
    const form = money(100000);
    const [a, b] = await Promise.all([act.receiveMoney(S, contract, form), act.receiveMoney(S, contract, form)]);
    const c = await act.receiveMoney(S, contract, form);
    expect([a, b, c].filter((r) => r.ok).length).toBeGreaterThanOrEqual(2);
    expect(await prisma.investorTxn.count()).toBe(1);
    expect(await treasuryBalance(ws)).toBe(173493.79);
    const after = await Promise.all([businessCapitalSummary(ws), partnerBalances(ws), totalBusinessProfit(ws), ownersCapitalNow(ws)]);
    expect([...after[1]]).toEqual([...before[1]]);
    expect(after[2]).toEqual(before[2]);
    expect(after[3]).toEqual(before[3]);
    expect(after[0].netInvested).toBe(before[0].netInvested);
    expect(after[0].totalRemaining).toBe(before[0].totalRemaining);
  });

  it("takes no more than was promised, and gives back no more than is held", async () => {
    expect(await act.receiveMoney(S, contract, money(100000.01))).toMatchObject({ ok: false, field: "amount" });
    expect(await act.returnHeldMoney(S, contract, money(100000.01))).toMatchObject({ ok: false, field: "amount" });
    expect(await act.cancelContract(S, contract)).toMatchObject({ ok: false });
    expect(await act.setInvestorSwitch(S, "investorsEnabled", false)).toMatchObject({ ok: false });
    const profit = await totalBusinessProfit(ws);
    expect(await act.returnHeldMoney(S, contract, money(100000))).toMatchObject({ ok: true });
    expect(await treasuryBalance(ws)).toBe(73493.79);
    expect(await totalBusinessProfit(ws)).toEqual(profit);
    const [seen] = await investorsOverview(ws);
    expect(seen).toMatchObject({ owed: 0, net: 0, working: 0 });
    expect(seen.badges.map((b) => b.kind)).toEqual(["POOL_MUDARABA"]);
  });

  it("can't be reached from another workspace", async () => {
    const stranger = (await createUser("s@m.test", "Stranger")).id;
    const other = await createWorkspaceWithOwner("Other", "other-m", stranger);
    await prisma.workspace.update({ where: { id: other.id }, data: { investorsEnabled: true, investorCode: "OT" } });
    await actAs(stranger);
    expect(await act.saveInvestor("other-m", investor, fd({ name: "stolen" }))).toMatchObject({ ok: false });
    expect(await act.saveContract("other-m", null, fd({ ...terms, investorId: investor }))).toMatchObject({ ok: false });
    expect(await act.receiveMoney("other-m", contract, money(5))).toMatchObject({ ok: false });
    expect(await act.receiveMoney(S, contract, money(5))).toMatchObject({ ok: false });
    await actAs(owner);
    expect(await act.deleteInvestor(S, investor)).toMatchObject({ ok: false });
  });

  it("goes off again once nothing is live", async () => {
    for (const c of await prisma.investmentContract.findMany()) {
      expect(await act.cancelContract(S, c.id)).toMatchObject({ ok: true });
    }
    expect(await act.setInvestorSwitch(S, "investorsEnabled", false)).toMatchObject({ ok: true });
  });
});
