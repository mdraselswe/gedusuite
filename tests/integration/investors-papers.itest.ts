import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { treasuryBalance } from "@/lib/finance";
import * as investors from "@/server/actions/investors";
import * as pools from "@/server/actions/investment-pools";
import { openPaper } from "@/lib/investors/documents";
import { tk, type Doc } from "@/lib/investors/document";
import { historySlice } from "@/lib/investors/history-slice";
import { historyCsv, historyPaper } from "@/lib/investors/papers";
import { investorsOverview } from "@/lib/investors/load";
import { GET } from "@/app/[workspace]/investors/[id]/history/csv/route";
import { actAs, addMember, createUser, createWorkspaceWithOwner, fd, resetDatabase } from "./harness";
import { DETAILS, READY, Shop, key, must, onDay } from "./investors-kit";

/** Phase 7: the papers say what the books say, and go on saying it. */
const shop = new Shop("paper");
const words = (d: Doc) => JSON.stringify(d.blocks);
const papers = async (contractId: string, kind: string) =>
  (await prisma.contractDocument.findMany({ where: { contractId, kind }, orderBy: { createdAt: "asc" } })).map((r) => ({ ...r, doc: openPaper(r.bodyEnc)! }));

describe("contracts and papers", () => {
  let a: { id: string; investorId: string };
  beforeAll(async () => {
    await resetDatabase();
    await shop.open("2027-01-01", 73493.79, 200);
  });
  afterAll(async () => {
    await actAs(null);
    vi.useRealTimers();
  });

  it("isn't ready to sign with a box empty, or the first time without the warning read", async () => {
    a = await shop.contract("আব্দুর রহমান", 200000);
    await prisma.investor.update({ where: { id: a.investorId }, data: { nationalIdEnc: null } });
    const go = async (over: object = {}) => investors.makeReady(shop.slug, a.id, await shop.checks({ ...READY, plannedDay: "2027-01-01", ...over }));
    expect(await go()).toMatchObject({ ok: false, error: expect.stringContaining("পরিচয়পত্র") });
    must(await investors.saveInvestor(shop.slug, a.investorId, fd({ ...DETAILS, name: "আব্দুর রহমান" })));
    expect(await go({ understood: "" })).toMatchObject({ ok: false, field: "understood" });
    expect(await investors.signContract(shop.slug, a.id, fd({ signedDay: "2027-01-01", signedPlace: "ঢাকা", witnesses: "ক, খ" }))).toMatchObject({ ok: false });
    must(await go());
    expect(await prisma.investmentContract.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "READY", signedShareBps: 7313 });
    expect(await prisma.activityLog.count({ where: { summary: { contains: "acknowledged" } } })).toBe(1);
  });

  it("keeps the locked text whatever changes after, and a change needs a new version", async () => {
    const [v1] = await papers(a.id, "CONTRACT");
    must(await investors.saveInvestor(shop.slug, a.investorId, fd({ ...DETAILS, name: "অন্য নাম" })));
    await prisma.workspace.update({ where: { id: shop.ws }, data: { name: "Renamed" } });
    expect((await papers(a.id, "CONTRACT"))[0].doc).toEqual(v1.doc);
    expect(v1.doc.investor).toBe("আব্দুর রহমান");
    const terms = { investorId: a.investorId, kind: "POOL_MUDARABA", capital: 200000, ratePercent: 40, termDays: 360, lockInDays: 0, exitNoticeDays: 0 };
    expect(await investors.saveContract(shop.slug, a.id, fd(terms))).toMatchObject({ ok: false });
    must(await investors.reopenContract(shop.slug, a.id));
    must(await investors.saveContract(shop.slug, a.id, fd({ ...terms, ratePercent: 50 })));
    must(await investors.saveInvestor(shop.slug, a.investorId, fd({ ...DETAILS, name: "আব্দুর রহমান" })));
    await shop.sign(a.id);
    const all = await papers(a.id, "CONTRACT");
    expect(all.map((d) => [d.version, d.status])).toEqual([[1, "REPLACED"], [2, "SIGNED"]]);
    expect(all[0].doc).toEqual(v1.doc);
  });

  it("nobody's details are readable in the database, the log or a backup", async () => {
    const raw = JSON.stringify([
      await prisma.contractDocument.findMany(), await prisma.investor.findMany(), await prisma.activityLog.findMany(), await prisma.notification.findMany(),
    ]);
    for (const secret of ["1990123456789", "১৯৯০১২৩৪৫৬৭৮৯", "মিরপুর", "করিম উদ্দিন"]) expect(raw).not.toContain(secret);
    expect(decrypt((await prisma.contractDocument.findFirstOrThrow()).bodyEnc)).toContain("1990123456789");
  });

  it("one point's drift passes, a hair more needs new signatures, and giving it back changes nothing", async () => {
    // 7313 signed. Owners' capital that makes the share exactly 7213, and just past it.
    await shop.deposit(a.id, 200000);
    const till = await treasuryBalance(shop.ws);
    const setOwners = async (n: number) => {
      const row = await prisma.treasuryEntry.findFirst({ where: { workspaceId: shop.ws, source: "drift" } });
      if (row) await prisma.treasuryEntry.delete({ where: { id: row.id } });
      await prisma.treasuryEntry.create({ data: { workspaceId: shop.ws, type: "IN", amount: Math.round((n - 73493.79) * 100) / 100, source: "drift" } });
    };
    await setOwners((200000 * 10000) / 7212 - 200000);
    expect(await shop.work(a.id)).toMatchObject({ ok: false, error: expect.stringContaining("আবার সই") });
    await prisma.treasuryEntry.deleteMany({ where: { source: "drift" } });
    must(await investors.returnHeldMoney(shop.slug, a.id, fd({ amount: 200000, date: "2027-01-01", requestKey: key() })));
    expect(await treasuryBalance(shop.ws)).toBeCloseTo(till - 200000, 2);
    await shop.deposit(a.id, 200000);
    await setOwners((200000 * 10000) / 7213 - 200000);
    must(await shop.work(a.id));
    const [r] = await papers(a.id, "RECEIPT");
    expect(words(r.doc)).toContain("৭২.১৩% (সইয়ের সময় ছিল ৭৩.১৩%)");
    expect(words(r.doc)).toContain("দুই লক্ষ টাকা মাত্র");
  });

  it("each cycle leaves a page that agrees with the settlement and never changes", async () => {
    onDay("2027-01-10");
    await shop.sell("2027-01-10", 30000);
    onDay("2027-04-02");
    const s = await shop.close(a.id);
    const [p] = await papers(a.id, "STATEMENT");
    expect(p.status).toBe("LOCKED");
    for (const v of [s.entitled, s.due, s.value, s.poolProfit]) expect(words(p.doc)).toContain(tk(Number(v)));
    must(await shop.pay(s.id, 5000));
    must(await shop.spend("2027-04-02", 700));
    expect((await papers(a.id, "STATEMENT"))[0].doc).toEqual(p.doc);
  });

  it("new terms make an addendum with only what changed", async () => {
    must(await investors.changeTerms(shop.slug, a.id, fd({ settlementEveryDays: 45, lockInDays: 0, exitNoticeDays: 0, consent: "লিখিত সম্মতি" })));
    const [p] = await papers(a.id, "ADDENDUM");
    expect(p.number).toMatch(/-A1$/);
    const table = p.doc.blocks.find((b) => b.t === "table")!;
    expect(table).toMatchObject({ rows: [["কত দিন পর পর হিসাব", "৯০ দিন", "৪৫ দিন"]] });
    must(await investors.signPaper(shop.slug, p.id, fd({ signedDay: "2027-04-02", signedPlace: "ঢাকা", witnesses: "ক, খ" })));
  });

  it("the PDF, the CSV and the screen are the same history", async () => {
    const [person] = await investorsOverview(shop.ws, a.investorId);
    const d = (await historySlice(shop.ws, a.investorId, {}))!;
    expect(d.closing).toBe(person.owed);
    const csv = historyCsv(d).trim().split("\r\n");
    expect(csv).toHaveLength(person.history.length + 3);
    expect(csv.at(-1)).toContain(String(person.owed));
    const pdf = historyPaper({ number: "", day: "2027-04-02", business: { name: "", logoUrl: null, address: "", phone: "", signer: "", signerRole: "" }, investor: person.name, contractNumber: "" }, { ...d, badges: [] });
    for (const r of person.history) if (r.amount !== null) expect(words(pdf)).toContain(tk(r.amount, true));
    const cut = (await historySlice(shop.ws, a.investorId, { from: "2027-04-02", only: "money", contract: "nonsense" }))!;
    expect(cut.opening + cut.rows.reduce((n, r) => n + r.change, 0)).toBeCloseTo(cut.closing, 2);
  });

  it("nobody without the right, and no other shop, can fetch it", async () => {
    const get = (slug: string) => GET(new Request("http://x/csv"), { params: Promise.resolve({ workspace: slug, id: a.investorId }) });
    expect((await get(shop.slug)).status).toBe(200);
    const staff = (await createUser("staff@paper.test", "S")).id;
    await addMember(shop.ws, staff, "STAFF");
    await actAs(staff);
    expect((await get(shop.slug)).status).toBe(404);
    const stranger = (await createUser("x@paper.test", "X")).id;
    const other = await createWorkspaceWithOwner("Other", "other-p", stranger);
    await prisma.workspace.update({ where: { id: other.id }, data: { investorsEnabled: true } });
    await actAs(stranger);
    expect((await get("other-p")).status).toBe(404);
    expect((await get(shop.slug)).status).toBe(404);
    expect(await investors.makeReady("other-p", a.id, fd({ ...READY, plannedDay: "2027-04-02" }))).toMatchObject({ ok: false });
    await actAs(shop.owner);
  });

  it("leaving is written down twice: what it was worth, and that nothing is owed", async () => {
    must(await pools.giveExitNotice(shop.slug, a.id, fd({})));
    const exit = await prisma.investorExit.findFirstOrThrow();
    must(await pools.settleExit(shop.slug, exit.id, await shop.checks({ route: "CASH", consent: "দুজনে মেনে নিলাম" })));
    const value = Number((await prisma.investorExit.findUniqueOrThrow({ where: { id: exit.id } })).value);
    expect(words((await papers(a.id, "EXIT"))[0].doc)).toContain(tk(value));
    must(await pools.finaliseExit(shop.slug, exit.id));
    must(await pools.closeExit(shop.slug, exit.id, fd({ releaseDay: "2027-04-02" })));
    expect((await papers(a.id, "RELEASE"))[0]).toMatchObject({ status: "SIGNED", signedDay: "2027-04-02" });
  });

  it("six years on the details can go, from the papers too; the money stays", async () => {
    expect(await investors.erasePersonalDetails(shop.slug, a.investorId)).toMatchObject({ ok: false });
    onDay("2033-06-01");
    await actAs(shop.owner);
    must(await investors.erasePersonalDetails(shop.slug, a.investorId));
    for (const d of await papers(a.id, "CONTRACT")) {
      expect(words(d.doc)).not.toContain("1990123456789");
      expect(words(d.doc)).toContain(tk(200000));
    }
    expect((await investorsOverview(shop.ws, a.investorId))[0].history.length).toBeGreaterThan(5);
  });
});
