"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { failed } from "@/lib/form";
import { recordActivity } from "@/lib/activity";
import { paidOnField } from "@/lib/investors/paid-on";
import { dhakaDayKey, dhakaToday } from "@/lib/dhaka-time";
import { round2 } from "@/lib/money";
import type { WorkspaceAccess } from "@/lib/authz";
import { USED_KEY, alreadyWritten, investorGate, kindRefusal, refused, heldIn, sameAmount, type InvestorResult } from "@/lib/investors/gate";
import { checksFrom } from "@/lib/investors/pool-checks";
import { shareMoves } from "@/lib/investors/owner-shares";
import { PRIOR_PROFIT, eventEffect, holderOfInvestor, settlePrior, writeLine } from "@/lib/investors/share-write";
import { holdingsNow, issueQuote, totalShares, type Quote } from "@/lib/investors/shares";
import { PoolRefused, type PoolChange } from "@/lib/investors/pool-change";
import { addDays, daysBetween, rateOf, routeInContract } from "@/lib/investors/contract-rules";
import { TAG_KINDS } from "@/lib/investors/pool-profit";
import { shareBps, withinTolerance } from "@/lib/investors/pool-valuation";
import { poolEntitlements } from "@/lib/investors/entitlement";
import { fromPaisa, sumPaisa, toPaisa } from "@/lib/investors/paisa";
import {
  assertCash,
  assertExitCash,
  contractForCycle,
  interimCycle,
  ledgerProblems,
  planPeriod,
  poolTx,
  readPoolNow,
  refuseIf,
  writeCycle,
  writePeriod,
  type Checks,
  type PeriodWrite,
  type PoolNowData,
} from "@/lib/investors/pool-write";
import { advanceRoom, exitDue } from "@/lib/investors/pool-data";
import { batchAt } from "@/lib/investors/batch-data";
import { batchProblems } from "@/lib/investors/batch-cycle";
import { maxPaisa } from "@/lib/investors/paisa";
import { businessOf, nextPaperNumber, storePaper, termSettings } from "@/lib/investors/documents";
import { boughtPartPaper, exitPaper, overLossPaper, receiptPaper, releasePaper, routePaper } from "@/lib/investors/papers";
import { schedule, termsOn } from "@/lib/investors/settlement";
import { correctionProblem } from "@/lib/investors/pool-guards";
import { ROUTE_LABEL } from "@/lib/investors/labels";
import { runSerializable } from "@/lib/tx";

const get = (f: FormData) => Object.fromEntries([...f.entries()].filter(([, v]) => typeof v === "string"));
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "তারিখ দিন");
const consent = z.string().trim().min(5, "কে, কবে, কীভাবে সম্মতি দিলেন লিখুন").max(500);
const amount = z.coerce.number().positive("টাকার অঙ্ক দিন").max(9_999_999_999).transform(round2);
const key = z.string().min(8).max(80);

function done(slug: string, id?: string): InvestorResult {
  revalidatePath(`/${slug}`, "layout");
  return { ok: true, id };
}

const log = (
  access: WorkspaceAccess, entity: string, entityId: string, entityLabel: string, summary: string,
  action: "CREATE" | "UPDATE" = "UPDATE",
) => recordActivity(access, { action, entity, entityId, entityLabel, summary });

/** A line of an investor's money, with the till's side of it when cash moved. */
function moneyRow(o: {
  workspaceId: string; c: { id: string; investorId: string; number: string }; name: string;
  type: "CAPITAL_IN" | "PROFIT_ADVANCE" | "PROFIT_PAID" | "PROFIT_REINVESTED" | "CAPITAL_RETURN" | "EXIT_PAID";
  amount: number; via?: "TREASURY" | "HELD" | "CAPITALISED" | "TRANSFER" | "SHARES"; what: string;
  at?: { at: Date; hasTime: boolean }; method?: string; requestKey?: string;
  periodId?: string | null; exitId?: string; settlementId?: string;
}): Prisma.InvestorTxnUncheckedCreateInput {
  const via = o.via ?? "TREASURY";
  const at = o.at ?? { at: new Date(), hasTime: true };
  return {
    workspaceId: o.workspaceId, investorId: o.c.investorId, contractId: o.c.id, type: o.type, amount: o.amount, via,
    date: at.at, dateHasTime: at.hasTime, day: dhakaDayKey(at.at), method: o.method || null,
    periodId: o.periodId ?? null, exitId: o.exitId, settlementId: o.settlementId, requestKey: o.requestKey,
    ...(via === "TREASURY"
      ? {
          treasuryEntry: {
            create: {
              workspaceId: o.workspaceId, type: "OUT", amount: o.amount, source: `Investor — ${o.name}`,
              note: `${o.c.number} · ${o.what}`, date: at.at, dateHasTime: at.hasTime,
            },
          },
        }
      : {}),
  };
}

const withInvestor = { include: { investor: { select: { name: true, diedDay: true } }, terms: { orderBy: { createdAt: "asc" as const } } } };

type ForPaper = Prisma.InvestmentContractGetPayload<typeof withInvestor>;

async function headFor(tx: Prisma.TransactionClient, c: ForPaper, kind: string, letter: string, today: string) {
  return {
    number: await nextPaperNumber(tx, c.id, c.number, kind, letter), day: today,
    business: await businessOf(tx, c.workspaceId), investor: c.investor.name, contractNumber: c.number,
  };
}

/** The receipt, once the final share is known: the last page of the contract. */
async function writeReceipt(
  tx: Prisma.TransactionClient, c: ForPaper, plan: PeriodWrite,
  d: { amount: number; boughtFrom?: string; received: { day: string; amount: number; method: string | null }[]; valuation: { key: string; amount: number }[] },
) {
  const today = plan.now.books.today;
  const days = { startDay: c.startDay ?? today, endDay: c.endDay ?? addDays(today, c.termDays) };
  const mine = plan.next.shares.find((s) => s.contractId === c.id)!.capital;
  const total = fromPaisa(plan.next.ownersCapital + sumPaisa(plan.next.shares.map((s) => s.capital)));
  // Whoever's part this takes over was in the capital before, and isn't after.
  const replaced = round2(total - d.amount - d.valuation.reduce((n, l) => n + l.amount, 0));
  await storePaper(tx, c.workspaceId, c.id, receiptPaper(await headFor(tx, c, "RECEIPT", "R", today), {
    ...d, valuation: d.boughtFrom ? [...d.valuation, { key: "replacedPart", amount: replaced }] : d.valuation, capital: fromPaisa(mine), total,
    signedBps: c.signedShareBps, startsOn: addDays(today, 1), endDay: days.endDay, rate: plan.next.shares.find((s) => s.contractId === c.id)!.rate,
    dates: schedule(days, c.terms).map((x) => x.day).filter((x) => x > today),
  }));
}

/** Whether the ratio on the day is still the one that was signed (৩.১৬). */
function checkShare(
  c: { signedShareBps: number | null; terms: { shareToleranceBps: number }[]; number: string },
  capital: bigint, total: bigint,
) {
  if (c.signedShareBps === null) throw new PoolRefused(`${c.number}-এ সই করা অংশ লেখা নেই। আবার সই লাগবে।`);
  if (!withinTolerance(c.signedShareBps, capital, total, c.terms[0].shareToleranceBps)) {
    throw new PoolRefused(
      `আজকের মূল্যায়নে তাঁর অংশ ${(shareBps(capital, total) / 100).toFixed(2)}%, সই হয়েছিল ${(c.signedShareBps / 100).toFixed(2)}%-এ। ` +
        `সীমার বেশি বদলেছে: নতুন অংশে আবার সই নিন, নয়তো টাকা ফেরত দিন। ততদিন টাকাটা আমানত।`,
    );
  }
}

// ── Money going to work ─────────────────────────────────────────────

/**
 * Put a contract's held money to work: today's valuation, a new ratio, and the
 * contract's clock, all in one transaction or not at all.
 */
export async function putMoneyToWork(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  try {
    const c = await prisma.investmentContract.findFirst({ where: { id: contractId, workspaceId }, ...withInvestor });
    if (!c || !["SIGNED", "ACTIVE"].includes(c.status)) return { ok: false, error: "চুক্তিটি টাকা খাটানোর অবস্থায় নেই" };
    if (c.kind === "BATCH_MUDARABA") return { ok: false, error: "চালানের টাকা চালানের পাতা থেকে খাটে" };
    const off = await kindRefusal(prisma, workspaceId, c.kind);
    if (off) return off;
    const held = await prisma.$transaction((tx) => heldIn(tx, workspaceId, contractId));
    if (held <= 0) return { ok: false, error: "খাটানোর মতো আমানত নেই" };
    const first = c.status === "SIGNED";
    const capital = toPaisa(held);
    const plan = await planPeriod(workspaceId, checksFrom(form), first ? `${c.number} শুরু` : `${c.number} কিস্তি`, () => [
      first
        ? { kind: "JOIN", contractId, capital, rate: rateOf(c), stopsAtCapital: c.kind !== "MUSHARAKA" }
        : { kind: "ADD", contractId, amount: capital },
    ]);
    // Signed for the whole promise, so an instalment is measured as if it had all come.
    const got = await prisma.investorTxn.aggregate({ where: { contractId, type: "CAPITAL_IN" }, _sum: { amount: true } });
    const toCome = toPaisa(round2(Number(c.capital) - Number(got._sum.amount ?? 0) - held));
    const mine = plan.next.shares.find((s) => s.contractId === contractId)!.capital + toCome;
    const total = plan.next.ownersCapital + sumPaisa(plan.next.shares.map((s) => s.capital)) + toCome;
    checkShare(c, mine, total);

    await poolTx(plan.now, async (tx) => {
      const { poolId, periodId, lines } = await writePeriod(tx, plan);
      const before = await tx.investorTxn.findFirst({ where: { contractId, type: "CAPITAL_IN" }, orderBy: { createdAt: "desc" } });
      const came = await tx.investorTxn.findMany({
        where: { contractId, type: { in: ["HELD_IN", "HELD_RETURNED"] }, ...(before ? { createdAt: { gt: before.createdAt } } : {}) }, orderBy: { createdAt: "asc" },
      });
      await writeReceipt(tx, c, plan, {
        amount: held, valuation: lines,
        received: came.map((t) => t.type === "HELD_IN"
          ? { day: t.day, amount: Number(t.amount), method: t.method }
          : { day: t.day, amount: -Number(t.amount), method: "ফেরত দেওয়া" }),
      });
      await tx.investorTxn.create({
        data: moneyRow({ workspaceId, c, name: c.investor.name, type: "CAPITAL_IN", amount: held, via: "HELD", what: "মূলধন", periodId }),
      });
      if (first) {
        const start = plan.now.books.today;
        await tx.investmentContract.update({
          where: { id: contractId },
          data: { status: "ACTIVE", poolId, startDay: start, endDay: addDays(start, c.termDays) },
        });
      }
    });
    await log(gate.access, "InvestmentPool", contractId, c.number, `৳${held} of ${c.investor.name} put to work under ${c.number}`, "CREATE");
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

// ── The owners' own capital ─────────────────────────────────────────

const OwnersSchema = z.object({
  kind: z.enum(["IN", "OUT", "CAPITALISE", "DUE_TO_CAPITAL"]),
  amount, consent, partnerId: z.string().optional().or(z.literal("")), requestKey: key,
});

/** Owners' capital moves only with a new ratio, and only with consent on record. */
export async function changeOwnersCapital(slug: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = OwnersSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    const again = await prisma.ownerCapitalEvent.findUnique({ where: { requestKey: d.requestKey } });
    if (again) {
      if (again.workspaceId !== workspaceId || again.kind !== d.kind) return { ok: false, error: USED_KEY };
      sameAmount(again.amount, d.amount);
      return done(slug);
    }
    const partner = d.kind === "CAPITALISE" ? null : await prisma.partner.findFirst({ where: { id: d.partnerId || "-", workspaceId } });
    if (d.kind !== "CAPITALISE" && !partner) return { ok: false, error: "কোন পার্টনার, বাছুন", field: "partnerId" };
    const plan = await planPeriod(workspaceId, checksFrom(form), "মালিকদের মূলধন", (now) => {
      if (!now.view) throw new PoolRefused("পুল চালু নেই, তাই আলাদা করে কিছু করতে হবে না");
      if (d.kind === "DUE_TO_CAPITAL" && d.amount > (now.books.partnerDue.get(partner!.id) ?? 0)) {
        throw new PoolRefused(`তাঁর পাওনা আছে ${(now.books.partnerDue.get(partner!.id) ?? 0).toFixed(2)}`);
      }
      const change: PoolChange = {
        kind: d.kind === "OUT" ? "OWNERS_OUT" : d.kind === "CAPITALISE" ? "OWNERS_CAPITALISE" : "OWNERS_IN",
        amount: toPaisa(d.amount),
      };
      return [change];
    });
    await poolTx(plan.now, async (tx) => {
      if (d.kind === "OUT") {
        const undrawn = fromPaisa(sumPaisa([...plan.now.view!.standing.contracts.values()].map((x) => x.undrawn)));
        await assertCash(tx, plan.now, round2(d.amount + undrawn));
      }
      const { poolId, periodId } = await writePeriod(tx, plan);
      let partnerTxnId: string | null = null;
      if (d.kind === "IN" || d.kind === "OUT") {
        const at = new Date();
        const txn = await tx.partnerTxn.create({
          data: {
            workspaceId, partnerId: partner!.id, amount: d.amount, date: at, dateHasTime: true,
            type: d.kind === "IN" ? "DEPOSIT_TO_TREASURY" : "WITHDRAWAL", purpose: "পুলের মূলধন",
            treasuryEntry: {
              create: {
                workspaceId, type: d.kind === "IN" ? "IN" : "OUT", amount: d.amount, partnerId: partner!.id,
                source: d.kind === "IN" ? "Partner deposit" : "Partner withdrawal", note: "পুলের মূলধন", date: at, dateHasTime: true,
              },
            },
          },
        });
        partnerTxnId = txn.id;
      }
      await tx.ownerCapitalEvent.create({
        data: { workspaceId, poolId, periodId, kind: d.kind, amount: d.amount, day: plan.now.books.today, consent: d.consent, partnerId: partner?.id, partnerTxnId, requestKey: d.requestKey },
      });
    });
    await log(gate.access, "InvestmentPool", workspaceId, "মালিকদের মূলধন", `Owners' capital ${d.kind} ৳${d.amount}`);
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

// ── Profit turned into capital ──────────────────────────────────────

const ReinvestSchema = z.object({ amount, consent, ownersAmount: z.coerce.number().min(0).default(0).transform(round2), requestKey: key });

/** An investor's undrawn profit becomes capital, with the owners' beside it if both agreed. */
export async function reinvestProfit(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = ReinvestSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  const ownersKey = `${d.requestKey}:owners`;
  try {
    if (await alreadyWritten(prisma, d.requestKey, { workspaceId, contractId, type: "PROFIT_REINVESTED", amount: d.amount })) {
      sameAmount((await prisma.ownerCapitalEvent.findUnique({ where: { requestKey: ownersKey } }))?.amount ?? 0, d.ownersAmount);
      return done(slug);
    }
    const c = await activeContract(workspaceId, contractId);
    if (c.kind === "BATCH_MUDARABA") return { ok: false, error: "চালানের লাভ চালানের মূলধনে যোগ হয় না। নতুন চালানের জন্য নতুন চুক্তি করুন।" };
    const forCycle = (await contractForCycle(workspaceId, contractId))!;
    const plan = await planPeriod(workspaceId, checksFrom(form), `${c.number}: লাভ মূলধনে`, () => [
      { kind: "REINVEST", contractId, amount: toPaisa(d.amount) },
      ...(d.ownersAmount > 0 ? [{ kind: "OWNERS_CAPITALISE" as const, amount: toPaisa(d.ownersAmount) }] : []),
    ]);
    const interim = interimCycle(plan.now, forCycle);
    await poolTx(plan.now, async (tx) => {
      if (interim.needed) await writeCycle(tx, forCycle, plan.now.books.today, interim.figures, { payoutDay: true, mode: "REINVEST", userId: gate.access.userId });
      const { poolId, periodId } = await writePeriod(tx, plan);
      await tx.investorTxn.create({
        data: {
          ...moneyRow({ workspaceId, c, name: c.investor.name, type: "PROFIT_REINVESTED", amount: d.amount, via: "CAPITALISED", what: "লাভ মূলধনে", requestKey: d.requestKey }),
          periodId: plan.now.view!.periods.at(-1)!.row.id, note: d.consent,
        },
      });
      if (d.ownersAmount > 0) {
        await tx.ownerCapitalEvent.create({
          data: { workspaceId, poolId, periodId, kind: "CAPITALISE", amount: d.ownersAmount, day: plan.now.books.today, consent: d.consent, requestKey: ownersKey },
        });
      }
    });
    await log(gate.access, "InvestorTxn", contractId, c.number, `৳${d.amount} of ${c.investor.name}'s profit turned into capital`);
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

/**
 * A partner's loss has gone past their capital, and everybody has agreed the
 * owners carry what is over: on paper here, in force once it is signed
 * (signPaper). Until then nothing can be settled.
 */
export async function settleOverLoss(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = z.object({ consent }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  try {
    const now = await readPoolNow(workspaceId);
    const at = now.view?.standing.contracts.get(contractId);
    if (!at?.overLoss) return { ok: false, error: "এই চুক্তিতে মূলধনের বেশি লস নেই" };
    const capital = now.view!.money.find((m) => m.contractId === contractId)!.capital;
    const c = await activeContract(workspaceId, contractId);
    const id = await poolTx(now, async (tx) => (await storePaper(tx, workspaceId, contractId, overLossPaper(
      await headFor(tx, c, "ADDENDUM", "A", now.books.today), { capital: fromPaisa(capital), loss: fromPaisa(-at.total), consent: parsed.data.consent },
    ), "READY", { do: "OVER_LOSS", consent: parsed.data.consent })).id);
    await log(gate.access, "InvestmentContract", contractId, c.number, `Loss past the capital under ${c.number} to go to the owners, put on paper`);
    return { ...done(slug, id), message: "সংযোজনী তৈরি হয়েছে। দুই পক্ষের সই লিখলে তবেই সিদ্ধান্তটা কার্যকর হবে।" } as InvestorResult;
  } catch (e) {
    return refused(e);
  }
}

async function activeContract(workspaceId: string, id: string) {
  const c = await prisma.investmentContract.findFirst({ where: { id, workspaceId }, ...withInvestor });
  if (!c || c.status !== "ACTIVE") throw new PoolRefused("চুক্তিটি চালু অবস্থায় নেই");
  return c;
}

const AdvanceSchema = z.object({ amount, date: paidOnField, method: z.string().trim().max(60).optional(), consent: z.string().trim().max(500).optional(), requestKey: key });

/** Money ahead of a settled profit. It comes off what they earn next, or off their capital. */
export async function payAdvance(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = AdvanceSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    if (await alreadyWritten(prisma, d.requestKey, { workspaceId, contractId, type: "PROFIT_ADVANCE", amount: d.amount })) return done(slug);
    const c = await activeContract(workspaceId, contractId);
    const now = await readPoolNow(workspaceId);
    const batch = c.kind === "BATCH_MUDARABA" && now.books.batches ? batchAt(now.books.batches, contractId) : null;
    const at = batch ?? now.view?.standing.contracts.get(contractId);
    if (!at) return { ok: false, error: "চুক্তিটি পুলে নেই" };
    // Their contract keeps profit back, so cash before its time is theirs to ask for.
    const instead = termsOn(c.terms, now.books.today).payoutMode === "PAY_EACH" ? null : (d.consent ?? "");
    if (instead !== null && instead.length < 5) {
      return { ok: false, field: "consent", error: "চুক্তিতে লাভ জমা থাকার বা মূলধনে যোগ হওয়ার কথা। আগেই নগদ দিতে হলে তিনি কবে, কীভাবে চাইলেন লিখুন।" };
    }
    // What stops a cycle from being closed makes a guess at its profit worse still.
    refuseIf(batch ? await batchProblems(now.books.batches!, contractId) : ledgerProblems(now.view!, now.extra));
    if (batch) {
      // Their capital is in goods: ahead of time there is only the profit that looks to be coming.
      const most = maxPaisa(maxPaisa(batch.total, batch.accrued) - batch.taken, toPaisa(0));
      if (toPaisa(d.amount) > most) return { ok: false, error: `চলমান অর্ডারসহ তাঁর আনুমানিক লাভ থেকে এখন সর্বোচ্চ ${fromPaisa(most).toFixed(2)} অগ্রিম দেওয়া যায়`, field: "amount" };
    } else {
      const most = advanceRoom(now.view!, contractId);
      if (toPaisa(d.amount) > most) {
        return { ok: false, error: `না-তোলা আর চলমান অর্ডারের আনুমানিক লাভ মিলিয়ে এখন সর্বোচ্চ ${fromPaisa(most).toFixed(2)} অগ্রিম দেওয়া যায়। মূলধন তুলতে নোটিশ দিন।`, field: "amount" };
      }
    }
    await poolTx(now, async (tx) => {
      await assertCash(tx, now, d.amount, 0, batch ? [contractId] : []);
      await tx.investorTxn.create({
        data: {
          ...moneyRow({
            workspaceId, c, name: c.investor.name, type: "PROFIT_ADVANCE", amount: d.amount, what: "অগ্রিম", at: d.date, method: d.method,
            requestKey: d.requestKey, periodId: batch ? null : now.view!.periods.at(-1)!.row.id,
          }),
          note: instead,
        },
      });
    });
    await log(gate.access, "InvestorTxn", contractId, c.number, `Advance of ৳${d.amount} to ${c.investor.name}`, "CREATE");
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

// ── Leaving ─────────────────────────────────────────────────────────

const NoticeSchema = z.object({
  partialAmount: z.string().trim().optional(),
  reason: z.string().trim().max(300).optional(),
  earlyConsent: z.string().trim().max(500).optional(),
});

export async function giveExitNotice(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = NoticeSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const partial = parsed.data.partialAmount ? Number(parsed.data.partialAmount) : null;
  if (partial !== null && !(partial > 0)) return { ok: false, error: "অঙ্ক ঠিক নয়", field: "partialAmount" };
  try {
    const c = await activeContract(workspaceId, contractId);
    if (c.kind === "BATCH_MUDARABA") return { ok: false, error: "চালানের চুক্তি শেষ হয় “চালান শেষ করুন” দিয়ে" };
    const today = dhakaToday();
    // The terms in force now; changing them needs both sides anyway.
    const t = c.terms.filter((x) => !x.effectiveDay || x.effectiveDay <= today).at(-1)!;
    const early = parsed.data.earlyConsent && parsed.data.earlyConsent.length >= 5 ? parsed.data.earlyConsent : null;
    const free = addDays(c.startDay!, t.lockInDays);
    if (today < free && today < c.endDay! && !early && !c.investor.diedDay) {
      return { ok: false, error: `${free} পর্যন্ত টাকা তোলা বন্ধ। তার আগে হলে দুই পক্ষের সম্মতি লিখুন।`, field: "earlyConsent" };
    }
    if (await prisma.investorExit.count({ where: { contractId, status: { in: ["NOTICE", "PAYING"] } } })) {
      return { ok: false, error: "এই চুক্তিতে আগের একটি নোটিশ চলছে" };
    }
    const waited = addDays(today, t.exitNoticeDays);
    const readyDay = early || c.investor.diedDay || today >= c.endDay! ? today : waited < c.endDay! ? waited : c.endDay!;
    await prisma.investorExit.create({
      data: { workspaceId, contractId, partialAmount: partial, noticeDay: today, readyDay, reason: parsed.data.reason || null, earlyConsent: early },
    });
    await log(gate.access, "InvestorExit", contractId, c.number, `${c.investor.name} gave notice${partial ? ` for ৳${partial}` : ""}; ready on ${readyDay}`, "CREATE");
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

export async function cancelExitNotice(slug: string, exitId: string): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const n = await prisma.investorExit.updateMany({
    where: { id: exitId, workspaceId: gate.workspaceId, status: "NOTICE", value: null }, data: { status: "CANCELLED" },
  });
  if (!n.count) return { ok: false, error: "মূল্যায়নের পর নোটিশ ফেরানো যায় না" };
  await log(gate.access, "InvestorExit", exitId, "নোটিশ", "Exit notice withdrawn");
  return done(slug);
}

const ExitSchema = z.object({
  route: z.enum(["CASH", "INSTALMENTS", "SELL_DOWN", "TRANSFER", "SHARES"]).default("CASH"),
  consent, amount: z.string().optional(), buyerContractId: z.string().optional(), buyerConsent: z.string().trim().max(500).optional(), requestKey: key,
});

const SharesSchema = z.object({
  companyValue: amount, docNumber: z.string().trim().min(1, "দলিলের নম্বর দিন").max(80), docDay: day,
  priorProfit: z.enum(PRIOR_PROFIT).default("IN_PRICE"), controlOk: z.string().optional(),
});

/**
 * Take money out at today's value: some of it, or all of it by one of five ways.
 *
 * For selling down, each call is one payment and the rest keeps sharing in
 * profit and loss; the last one, for all that is left, ends it.
 */
/** Leaving another way than the contract says takes a page both have signed. */
async function assertRoute(exit: { agreedRoute: string | null; routePaperId: string | null }, route: string, inContract: string) {
  if (routeInContract(inContract, route)) return;
  const signed = exit.agreedRoute === route && exit.routePaperId
    ? await prisma.contractDocument.count({ where: { id: exit.routePaperId, status: "SIGNED" } })
    : 0;
  if (!signed) throw new PoolRefused(`চুক্তিতে "${ROUTE_LABEL[route as keyof typeof ROUTE_LABEL]}" পথ নেই। আগে নিচ থেকে সংযোজনী বানিয়ে দুই পক্ষের সই নিন।`);
}

/** The page that lets somebody leave another way. It counts once it is signed. */
export async function agreeExitRoute(slug: string, exitId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = z.object({ route: z.enum(["CASH", "INSTALMENTS", "SELL_DOWN"]) }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { route } = parsed.data;
  try {
    const id = await runSerializable(async (tx) => {
      const exit = await tx.investorExit.findFirst({ where: { id: exitId, workspaceId, value: null, partialAmount: null, status: { in: ["NOTICE", "PAYING"] } } });
      if (!exit) throw new PoolRefused("এই নোটিশের মূল্যায়ন হয়ে গেছে");
      const c = await tx.investmentContract.findFirstOrThrow({ where: { id: exit.contractId, workspaceId }, ...withInvestor });
      const today = dhakaToday();
      const terms = termsOn(c.terms, today);
      if (routeInContract(terms.exitRoute, route)) throw new PoolRefused("এই পথ চুক্তিতেই আছে, আলাদা সংযোজনী লাগবে না");
      if (exit.routePaperId) await tx.contractDocument.updateMany({ where: { id: exit.routePaperId, status: "READY" }, data: { status: "REPLACED" } });
      const paper = await storePaper(tx, workspaceId, c.id, routePaper(await headFor(tx, c, "ADDENDUM", "A", today), {
        from: termSettings(terms).exitRoute, to: route, noticeDay: exit.noticeDay, payWithin: terms.exitPayWithinDays,
      }));
      await tx.investorExit.update({ where: { id: exitId }, data: { agreedRoute: route, routePaperId: paper.id } });
      return paper.id;
    });
    await log(gate.access, "InvestorExit", exitId, "তোলার পথ", `Another way out put on paper: ${route}`);
    return done(slug, id);
  } catch (e) {
    return refused(e);
  }
}

export async function settleExit(slug: string, exitId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = ExitSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    const exit = await prisma.investorExit.findFirst({ where: { id: exitId, workspaceId } });
    if (!exit || !["NOTICE", "PAYING"].includes(exit.status) || exit.value !== null) return { ok: false, error: "এই নোটিশের মূল্যায়ন হয়ে গেছে" };
    const today = dhakaToday();
    if (today < exit.readyDay) return { ok: false, error: `নোটিশের সময় শেষ হবে ${exit.readyDay}` };
    const route = exit.route ?? d.route;
    const c = await prisma.investmentContract.findFirstOrThrow({ where: { id: exit.contractId, workspaceId }, ...withInvestor });
    const forCycle = (await contractForCycle(workspaceId, c.id))!;
    if (exit.partialAmount === null) await assertRoute(exit, route, termsOn(c.terms, today).exitRoute);
    let buyer: Awaited<ReturnType<typeof buyerFor>> | null = null;
    // Shares for what they are owed: priced at what the company is worth, while
    // what they are owed is worked out at book value like any other exit.
    let deal: z.infer<typeof SharesSchema> | null = null;
    let quote: Quote | null = null;
    const held = route === "SHARES" ? holdingsNow(await shareMoves(prisma, workspaceId)) : null;
    if (route === "SHARES") {
      const on = await investorGate(slug, "full", "sharesEnabled");
      if (!on.ok) return on;
      if (gate.access.role !== "OWNER") return { ok: false, error: "মালিকানা শুধু OWNER বদলাতে পারেন" };
      const given = SharesSchema.safeParse(get(form));
      if (!given.success) return failed(given.error);
      deal = given.data;
      if (deal.docDay > today) return { ok: false, error: "দলিলের তারিখ সামনের দিনের হতে পারে না", field: "docDay" };
    }
    if (route === "TRANSFER") buyer = await buyerFor(workspaceId, d.buyerContractId, c.id);

    const stepAmount = exit.partialAmount !== null ? Number(exit.partialAmount) : route === "SELL_DOWN" ? Number(d.amount) : null;
    if (stepAmount !== null && !(stepAmount > 0)) return { ok: false, error: "এবার কত দেবেন লিখুন", field: "amount" };

    let part = false;
    const plan = await planPeriod(workspaceId, checksFrom(form), `${c.number}: টাকা তোলা`, (now) => {
      const at = now.view?.standing.contracts.get(c.id);
      if (!at) throw new PoolRefused("চুক্তিটি পুলে নেই");
      if (stepAmount !== null && toPaisa(round2(stepAmount)) < at.value) {
        part = true;
        return [{ kind: "WITHDRAW", contractId: c.id, amount: toPaisa(round2(stepAmount)) }];
      }
      if (exit.partialAmount !== null) throw new PoolRefused(`তাঁর মোট মূল্য ${fromPaisa(at.value).toFixed(2)}। পুরোটা তুললে পুরো বের হওয়ার নোটিশ দিন।`);
      const out: PoolChange[] = [{ kind: "LEAVE", contractId: c.id }];
      if (deal) {
        quote = issueQuote(at.value, toPaisa(deal.companyValue), totalShares(held!));
        out.push({ kind: "OWNERS_IN", amount: quote.cost });
      }
      if (buyer) out.push({ kind: "JOIN", contractId: buyer.id, capital: at.value, rate: rateOf(buyer), stopsAtCapital: buyer.kind !== "MUSHARAKA" });
      return out;
    });
    const at = plan.now.view!.standing.contracts.get(c.id)!;
    const oldPeriod = plan.now.view!.periods.at(-1)!.row.id;
    const interim = interimCycle(plan.now, forCycle);
    const value = fromPaisa(at.value);
    if (buyer) {
      if (value > Number(buyer.capital)) return { ok: false, error: `এই অংশের দাম ${value.toFixed(2)}, ক্রেতার চুক্তি তার চেয়ে কম টাকার` };
      // They signed for one figure and this is another: the capital they will have is asked of them, not assumed.
      if (value !== Number(buyer.capital) && (d.buyerConsent ?? "").length < 5) {
        return {
          ok: false, field: "buyerConsent",
          error: `আজকের দাম ${value.toFixed(2)}, ক্রেতার চুক্তিতে লেখা ${Number(buyer.capital).toFixed(2)}। তাঁর মূলধন হবে ${value.toFixed(2)}: এতে তিনি কবে, কীভাবে রাজি হলেন লিখুন।`,
        };
      }
      checkShare(buyer, at.value, plan.next.ownersCapital + sumPaisa(plan.next.shares.map((s) => s.capital)));
    }

    const bought = quote as Quote | null;
    if (bought) {
      const has = await prisma.shareholder.findUnique({ where: { investorId: c.investorId }, select: { id: true } });
      await eventEffect(workspaceId, { kind: "CONVERT", fromId: null, toId: has?.id ?? "new", shares: bought.shares }, !!deal!.controlOk);
    }
    const prior = deal ? { way: deal.priorProfit, ...(await settlePrior(workspaceId, deal.priorProfit)) } : null;

    await poolTx(plan.now, async (tx) => {
      const row = { workspaceId, c, name: c.investor.name, exitId };
      const before = await soFar(tx, c.id);
      const payWithin = termsOn(c.terms, today).exitPayWithinDays;
      if (interim.needed) {
        const s = await writeCycle(tx, forCycle, today, interim.figures, { payoutDay: true, mode: interim.terms.payoutMode, userId: gate.access.userId });
        // Taking the money is agreeing to the figures it was paid on.
        await tx.settlementAck.create({
          data: {
            workspaceId, settlementId: s.id, atPayment: true, sentVia: "", sentTo: c.investor.name, sentDay: today, sentRef: "",
            disputeDays: interim.terms.disputeDays, answer: "ACCEPTED", answerDay: today, answerVia: d.consent, recordedById: gate.access.userId,
          },
        });
      }
      if (part) {
        const w = plan.next.withdrawals.get(c.id)!;
        const total = round2(fromPaisa(w.profitPart) + fromPaisa(w.capitalPart));
        assertExitCash(plan.now, c.id, total);
        await writePeriod(tx, plan);
        const parts = [["PROFIT_PAID", w.profitPart, "লাভ"], ["CAPITAL_RETURN", w.capitalPart, "মূলধন ফেরত"]] as const;
        for (const [type, paisa, what] of parts) {
          if (paisa > toPaisa(0)) {
            await tx.investorTxn.create({
              data: { ...moneyRow({ ...row, type, amount: fromPaisa(paisa), what, periodId: oldPeriod, requestKey: `${d.requestKey}:${type}` }) },
            });
          }
        }
        const once = exit.partialAmount !== null;
        await storePaper(tx, workspaceId, c.id, exitPaper(await headFor(tx, c, "EXIT", "E", today), {
          value: total, profitPart: fromPaisa(w.profitPart), capitalPart: fromPaisa(w.capitalPart), ...before, worth: value,
          result: fromPaisa(at.total), route: "CASH", payWithin, partial: true,
        }));
        await tx.investorExit.update({
          where: { id: exitId },
          data: once
            ? { status: "DONE", route: "CASH", valueDay: today, value: total, profitPart: fromPaisa(w.profitPart), capitalPart: fromPaisa(w.capitalPart), finalisedDay: today }
            : { status: "PAYING", route: "SELL_DOWN" },
        });
        return;
      }

      if (route === "CASH" || route === "SELL_DOWN") assertExitCash(plan.now, c.id, value, "\"মাল বেচে ধাপে ধাপে\" বাছলে তাঁর ভাগটা আজই দেওয়া যায়, বাকিটা খাটতে থাকবে।");
      if (bought) assertExitCash(plan.now, c.id, fromPaisa(bought.over));
      const { poolId, periodId, lines } = await writePeriod(tx, plan);
      await storePaper(tx, workspaceId, c.id, exitPaper(await headFor(tx, c, "EXIT", "E", today), {
        value, profitPart: fromPaisa(at.undrawn), capitalPart: fromPaisa(at.capital), ...before, worth: value, result: fromPaisa(at.total),
        route: route === "SELL_DOWN" ? "CASH" : route, payWithin, partial: false,
      }));
      if (buyer) {
        await writeReceipt(tx, buyer, plan, { amount: value, boughtFrom: c.number, valuation: lines, received: [{ day: today, amount: value, method: `${c.number}-এর অংশ কেনা` }] });
        if (value !== Number(buyer.capital)) {
          await storePaper(tx, workspaceId, buyer.id, boughtPartPaper(await headFor(tx, buyer, "ADDENDUM", "A", today), {
            signed: Number(buyer.capital), capital: value, from: c.number, consent: d.buyerConsent!,
          }));
        }
      }
      await tx.investorExit.update({
        where: { id: exitId },
        data: {
          status: "PAYING", route: route === "SELL_DOWN" ? "CASH" : route, valueDay: today, value,
          profitPart: fromPaisa(at.undrawn), capitalPart: fromPaisa(at.capital), entitledAtValue: fromPaisa(at.total), buyerContractId: buyer?.id,
        },
      });
      await tx.investmentContract.update({ where: { id: c.id }, data: { status: "EXITING", frozenEntitled: fromPaisa(at.total) } });
      if (bought && deal) {
        const cost = fromPaisa(bought.cost);
        await tx.investorTxn.create({ data: moneyRow({ ...row, type: "EXIT_PAID", amount: cost, via: "SHARES", what: "share নিলেন", requestKey: d.requestKey }) });
        // Shares are whole; what is left over is less than one of them.
        const over = fromPaisa(bought.over);
        if (over > 0) await tx.investorTxn.create({ data: moneyRow({ ...row, type: "EXIT_PAID", amount: over, what: "এক share-এর কম বাকিটা", requestKey: `${d.requestKey}:over` }) });
        await tx.ownerCapitalEvent.create({ data: { workspaceId, poolId, periodId, kind: "IN", amount: cost, day: today, consent: d.consent } });
        await writeLine(tx, workspaceId, {
          kind: "CONVERT", day: today, userId: gate.access.userId, toId: await holderOfInvestor(tx, workspaceId, { id: c.investorId, name: c.investor.name }),
          shares: Number(bought.shares), amount: cost, companyValue: deal.companyValue, docNumber: deal.docNumber, docDay: deal.docDay,
          reason: `${c.number} থেকে`, prior, contractId: c.id,
        });
      } else if (route !== "INSTALMENTS" && value > 0) {
        await tx.investorTxn.create({
          data: moneyRow({ ...row, type: "EXIT_PAID", amount: value, via: buyer ? "TRANSFER" : "TREASURY", what: "পাওনা শোধ", requestKey: d.requestKey }),
        });
      }
      if (buyer) {
        await tx.investorTxn.create({
          data: moneyRow({ workspaceId, c: buyer, name: buyer.investor.name, type: "CAPITAL_IN", amount: value, via: "TRANSFER", what: "অংশ কেনা", periodId }),
        });
        await tx.investmentContract.update({
          where: { id: buyer.id }, data: { status: "ACTIVE", poolId, startDay: today, endDay: addDays(today, buyer.termDays), capital: value },
        });
      }
    });
    await log(gate.access, "InvestorExit", exitId, c.number, `${c.investor.name}: ${part ? `৳${stepAmount} taken out` : `left at ৳${value} (${route})`}`);
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

/** Capital they have put in with money of their own, and everything they have had back. */
async function soFar(tx: Prisma.TransactionClient, contractId: string) {
  const got = await tx.investorTxn.groupBy({ by: ["type"], where: { contractId }, _sum: { amount: true } });
  const sum = (...types: string[]) => round2(got.filter((g) => types.includes(g.type)).reduce((n, g) => n + Number(g._sum.amount ?? 0), 0));
  return { put: sum("CAPITAL_IN"), received: sum("PROFIT_PAID", "PROFIT_ADVANCE", "CAPITAL_RETURN", "EXIT_PAID") };
}

async function buyerFor(workspaceId: string, id: string | undefined, sellerId: string) {
  const b = id && id !== sellerId ? await prisma.investmentContract.findFirst({ where: { id, workspaceId, status: "SIGNED" }, ...withInvestor }) : null;
  if (!b || b.kind === "BATCH_MUDARABA") throw new PoolRefused("ক্রেতার সই হওয়া নতুন চুক্তি বাছুন");
  if (await prisma.investorTxn.count({ where: { contractId: b.id } })) throw new PoolRefused("ক্রেতার চুক্তিতে আগেই টাকা ঢুকেছে");
  return b;
}

/** Pay some of a price that was already fixed. */
export async function payExit(slug: string, exitId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = AdvanceSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    const whose = await prisma.investorExit.findFirst({ where: { id: exitId, workspaceId }, select: { contractId: true } });
    if (!whose) return { ok: false, error: "শোধ করার মতো পাওনা নেই" };
    if (await alreadyWritten(prisma, d.requestKey, { workspaceId, contractId: whose.contractId, type: "EXIT_PAID", amount: d.amount })) return done(slug);
    const exit = await prisma.investorExit.findFirst({ where: { id: exitId, workspaceId, status: "PAYING", value: { not: null } } });
    if (!exit) return { ok: false, error: "শোধ করার মতো পাওনা নেই" };
    const c = await prisma.investmentContract.findFirstOrThrow({ where: { id: exit.contractId }, ...withInvestor });
    const now = await readPoolNow(workspaceId);
    const due = exitDue(now.books, c.id);
    if (d.amount > due) return { ok: false, error: `বাকি আছে ${due.toFixed(2)}`, field: "amount" };
    await poolTx(now, async (tx) => {
      assertExitCash(now, c.id, d.amount);
      await tx.investorTxn.create({
        data: moneyRow({ workspaceId, c, name: c.investor.name, type: "EXIT_PAID", amount: d.amount, what: "পাওনা শোধ", at: d.date, method: d.method, exitId, requestKey: d.requestKey }),
      });
    });
    await log(gate.access, "InvestorExit", exitId, c.number, `Paid ৳${d.amount} to ${c.investor.name}, ৳${round2(due - d.amount)} left`);
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

/** How far the old orders have moved the price since it was fixed. Once, and then never again. */
function adjustmentNow(now: PoolNowData, contractId: string, atValue: bigint) {
  if (!now.view) return toPaisa(0);
  const open = now.view.money.map((m) => (m.contractId === contractId ? { ...m, frozen: undefined } : m));
  // A batch ends only once every order is settled, so nothing is left to correct.
  const fresh = poolEntitlements(now.view.eras, open).contracts.get(contractId);
  return fresh ? fresh.total - atValue : toPaisa(0);
}

/** The last correction, thirty days on or when nothing is still on its way. */
export async function finaliseExit(slug: string, exitId: string): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  try {
    const exit = await prisma.investorExit.findFirst({ where: { id: exitId, workspaceId, status: "PAYING", value: { not: null }, finalisedDay: null } });
    if (!exit) return { ok: false, error: "শেষ সমন্বয় হয়ে গেছে" };
    const c = await prisma.investmentContract.findFirstOrThrow({ where: { id: exit.contractId }, ...withInvestor });
    const now = await readPoolNow(workspaceId);
    const waiting = now.view?.periods.filter((p) => p.row.shares.some((s) => s.contractId === c.id)).reduce((s, p) => s + p.profit.runningOrders, 0) ?? 0;
    if (waiting > 0 && daysBetween(exit.valueDay!, now.books.today) < 30) {
      return { ok: false, error: `তাঁর সময়ের ${waiting}টি অর্ডার এখনো পথে। মীমাংসা হলে বা ৩০ দিন পর শেষ সমন্বয় করা যাবে।` };
    }
    let adj = fromPaisa(adjustmentNow(now, c.id, toPaisa(exit.entitledAtValue!.toString())));
    // What has been handed over is never asked for back.
    const due = exitDue(now.books, c.id);
    if (adj < 0) adj = -Math.min(-adj, due);
    // The buyer, or the price of the shares, took the part as it stood.
    if (exit.route === "TRANSFER" || exit.route === "SHARES") adj = 0;
    await poolTx(now, async (tx) => {
      await tx.investorExit.update({ where: { id: exitId }, data: { finalAdjustment: adj, finalisedDay: now.books.today } });
      await tx.investmentContract.update({ where: { id: c.id }, data: { frozenEntitled: round2(Number(c.frozenEntitled) + adj) } });
      await storePaper(tx, workspaceId, c.id, releasePaper(await headFor(tx, c, "RELEASE", "L", now.books.today), {
        value: Number(exit.value), adjustment: adj, paid: round2(Number(exit.value) - due), startDay: c.startDay!, ...(await soFar(tx, c.id)),
      }));
    });
    await log(gate.access, "InvestorExit", exitId, c.number, `Last correction for ${c.number}: ৳${adj}`);
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

/** Both sides have signed that nothing is left between them. */
export async function closeExit(slug: string, exitId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const signed = day.safeParse(form.get("releaseDay"));
  if (!signed.success || signed.data > dhakaToday()) return { ok: false, error: "সইয়ের তারিখ দিন", field: "releaseDay" };
  try {
    const now = await readPoolNow(workspaceId);
    const row = await poolTx(now, async (tx) => {
      const exit = await tx.investorExit.findFirst({ where: { id: exitId, workspaceId, status: "PAYING", finalisedDay: { not: null } } });
      if (!exit) return "আগে শেষ সমন্বয় করুন";
      const due = exitDue(now.books, exit.contractId);
      if (due !== 0) return `এখনো ${due.toFixed(2)} বাকি`;
      await tx.investorExit.update({ where: { id: exitId }, data: { status: "DONE", releaseDay: signed.data } });
      const c = await tx.investmentContract.update({ where: { id: exit.contractId }, data: { status: "CLOSED", closedDay: signed.data } });
      await tx.contractDocument.updateMany({ where: { contractId: c.id, kind: "RELEASE" }, data: { status: "SIGNED", signedDay: signed.data } });
      // Nobody else in it: the pool is over, and everything is the owners' again.
      const others = await tx.investmentContract.count({ where: { poolId: c.poolId, status: { in: ["ACTIVE", "EXITING"] } } });
      if (!others && c.poolId) await tx.investmentPool.update({ where: { id: c.poolId }, data: { openKey: null, closedDay: now.books.today } });
      return c;
    });
    if (typeof row === "string") return { ok: false, error: row };
    await log(gate.access, "InvestmentContract", row.id, row.number, `${row.number} closed, nothing owed either way`);
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

// ── What the pool needs told ────────────────────────────────────────

const TagSchema = z.object({
  entity: z.enum(["TREASURY", "PURCHASE", "INTERNAL_PURCHASE", "BOOST", "PARTNER_TXN", "STOCK_ADJUSTMENT"]),
  entityId: z.string().min(1), kind: z.enum([...TAG_KINDS, "NONE"]),
  marketPrice: z.string().trim().optional(), note: z.string().trim().max(300).optional(), fixesId: z.string().trim().max(60).optional(),
});

/** Which kind of money an entry was, or whose cost it really is. */
export async function tagEntry(slug: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = TagSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  const where = { id: d.entityId, workspaceId };
  const found = await {
    TREASURY: () => prisma.treasuryEntry.count({ where }),
    PURCHASE: () => prisma.purchase.count({ where }),
    INTERNAL_PURCHASE: () => prisma.internalPurchase.count({ where }),
    BOOST: () => prisma.boostDailySpend.count({ where }),
    PARTNER_TXN: () => prisma.partnerTxn.count({ where: { ...where, type: "EXPENSE" } }),
    STOCK_ADJUSTMENT: () => prisma.stockAdjustment.count({ where }),
  }[d.entity]();
  if (!found) return { ok: false, error: "এন্ট্রিটি পাওয়া যায়নি" };
  const market = d.marketPrice ? Number(d.marketPrice) : null;
  if (d.kind === "RELATED_PARTY" && !(market !== null && market >= 0)) return { ok: false, error: "সেদিনের বাজারদর লিখুন", field: "marketPrice" };
  if (d.entity !== "TREASURY" && !["OWNER_COST", "RELATED_PARTY", "NONE"].includes(d.kind)) return { ok: false, error: "এই ধরন শুধু ট্রেজারির হাতে লেখা এন্ট্রির জন্য" };
  if (d.entity === "TREASURY" && d.kind === "CORRECTION") {
    const e = await prisma.treasuryEntry.findFirstOrThrow({ where, select: { type: true, amount: true } });
    if (await prisma.poolEntryTag.count({ where: { workspaceId, fixesId: d.entityId } })) return { ok: false, error: "এই এন্ট্রিরই একটা সংশোধন আছে, এটা নিজে সংশোধন হতে পারে না" };
    const problem = await correctionProblem(workspaceId, { fixesId: d.fixesId ?? "", direction: e.type, amount: Number(e.amount), entryId: d.entityId });
    if (problem) return problem;
  }
  const id = { workspaceId_entity_entityId: { workspaceId, entity: d.entity, entityId: d.entityId } };
  if (d.kind === "NONE") {
    if (d.entity === "TREASURY") return { ok: false, error: "ট্রেজারি এন্ট্রির ধরন ফাঁকা রাখা যায় না" };
    await prisma.poolEntryTag.deleteMany({ where: { workspaceId, entity: d.entity, entityId: d.entityId } });
  } else {
    const data = { kind: d.kind, marketPrice: d.kind === "RELATED_PARTY" ? market : null, fixesId: d.kind === "CORRECTION" ? d.fixesId! : null, note: d.note || null };
    await prisma.poolEntryTag.upsert({ where: id, create: { workspaceId, entity: d.entity, entityId: d.entityId, ...data }, update: data });
  }
  await log(gate.access, "InvestmentPool", d.entityId, d.entity, `Entry marked ${d.kind}`);
  return done(slug);
}

/** The day an old unpaid order was delivered, typed by somebody who knows. */
export async function setDeliveredDay(slug: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const parsed = z.object({ orderId: z.string().min(1), day }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const order = await prisma.order.findFirst({ where: { id: parsed.data.orderId, workspaceId: gate.workspaceId }, select: { id: true, date: true } });
  if (!order) return { ok: false, error: "অর্ডার পাওয়া যায়নি" };
  if (parsed.data.day > dhakaToday() || parsed.data.day < dhakaDayKey(order.date)) return { ok: false, error: "অর্ডারের দিন থেকে আজ পর্যন্ত একটি তারিখ দিন", field: "day" };
  await prisma.badDebtDate.upsert({
    where: { orderId: order.id }, create: { workspaceId: gate.workspaceId, orderId: order.id, day: parsed.data.day }, update: { day: parsed.data.day },
  });
  await log(gate.access, "Order", order.id, "ডেলিভারির দিন", `Delivery day set to ${parsed.data.day}`);
  return done(slug);
}

