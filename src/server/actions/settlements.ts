"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { failed } from "@/lib/form";
import { recordActivity } from "@/lib/activity";
import { paidOnField } from "@/lib/investors/paid-on";
import { dhakaDayKey, dhakaToday } from "@/lib/dhaka-time";
import { round2 } from "@/lib/money";
import { alreadyWritten, investorGate, refused, type InvestorResult } from "@/lib/investors/gate";
import { PoolRefused } from "@/lib/investors/pool-change";
import { fromPaisa, minPaisa, toPaisa } from "@/lib/investors/paisa";
import { poolAt } from "@/lib/investors/pool-data";
import { batchAt } from "@/lib/investors/batch-data";
import { batchCycle, batchProblems } from "@/lib/investors/batch-cycle";
import { payableNow, tooLate, type TermsRow } from "@/lib/investors/settlement";
import {
  assertCash,
  contractForCycle,
  cycleFigures,
  dueCycle,
  ledgerProblems,
  poolTx,
  readPoolNow,
  writeCycle,
} from "@/lib/investors/pool-write";

const get = (f: FormData) => Object.fromEntries([...f.entries()].filter(([, v]) => typeof v === "string"));
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "তারিখ দিন");

function done(slug: string): InvestorResult {
  revalidatePath(`/${slug}`, "layout");
  return { ok: true };
}

/** Close a contract's next cycle: its figures as of that day, locked for good. */
export async function closeCycle(slug: string, contractId: string): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  try {
    const now = await readPoolNow(workspaceId);
    const c = await contractForCycle(workspaceId, contractId);
    const batch = c?.kind === "BATCH_MUDARABA" ? now.books.batches : null;
    if (!c || c.status !== "ACTIVE" || !(batch || now.view)) return { ok: false, error: "চুক্তিটি চালু অবস্থায় নেই" };
    const { next, late } = dueCycle(c, now.books.today);
    if (!next) return { ok: false, error: "সব চক্রের হিসাব বন্ধ হয়ে গেছে" };
    if (!late) return { ok: false, error: `পরের হিসাব ${next.day} তারিখের। দিনটা শেষ হলে বন্ধ করা যাবে।` };
    const problems = batch ? await batchProblems(batch, c.id, next.day) : ledgerProblems(now.view!, now.extra);
    if (problems.length) {
      throw new PoolRefused(problems.map((p) => p.message + (p.items ? ` ${p.items.slice(0, 5).join("; ")}` : "")).join("\n"));
    }
    const o = { payoutDay: next.payout, terms: next.terms };
    const f = batch ? batchCycle(batch, c, next.day, o) : cycleFigures(await poolAt(now.books, now.view!.pool, next.day), now.view!, c, o);
    const s = await poolTx(now, (tx) => writeCycle(tx, c, next.day, f, { payoutDay: next.payout, mode: next.terms.payoutMode, userId: gate.access.userId }));
    await recordActivity(gate.access, {
      action: "CREATE", entity: "InvestmentSettlement", entityId: s.id, entityLabel: `${c.number} #${s.cycle}`,
      summary: `Closed ${c.number} up to ${next.day}: entitled ৳${fromPaisa(f.entitled)}`,
    });
    revalidatePath(`/${slug}`, "layout");
    return { ok: true, id: s.id };
  } catch (e) {
    return refused(e);
  }
}

const SentSchema = z.object({
  sentVia: z.string().trim().min(1, "কোন মাধ্যমে পাঠালেন").max(60),
  sentTo: z.string().trim().min(3, "কোন নম্বর বা ইমেইলে").max(120),
  sentDay: day,
  sentRef: z.string().trim().min(3, "মেসেজের লিংক, রেফারেন্স বা সইয়ের তারিখ দিন").max(300),
});

async function settlementOf(workspaceId: string, id: string) {
  return prisma.investmentSettlement.findFirst({
    where: { id, workspaceId },
    include: { ack: true, txns: true, contract: { include: { terms: { orderBy: { createdAt: "asc" } }, investor: { select: { name: true } } } } },
  });
}

/** Proof that the statement was sent. Until it is here no days are counted. */
export async function recordSent(slug: string, settlementId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const parsed = SentSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const s = await settlementOf(gate.workspaceId, settlementId);
  if (!s) return { ok: false, error: "হিসাবটি পাওয়া যায়নি" };
  if (s.ack) return { ok: false, error: "পাঠানোর তথ্য আগেই লেখা হয়েছে" };
  if (parsed.data.sentDay > dhakaToday() || parsed.data.sentDay < s.asOfDay) {
    return { ok: false, error: "হিসাবের দিন থেকে আজ পর্যন্ত একটি তারিখ দিন", field: "sentDay" };
  }
  const { termsOn } = await import("@/lib/investors/settlement");
  try {
    await prisma.settlementAck.create({
      data: {
        ...parsed.data, workspaceId: gate.workspaceId, settlementId, recordedById: gate.access.userId,
        disputeDays: termsOn(s.contract.terms as TermsRow[], s.asOfDay).disputeDays,
      },
    });
  } catch (e) {
    return refused(e);
  }
  await recordActivity(gate.access, {
    action: "UPDATE", entity: "InvestmentSettlement", entityId: s.id, entityLabel: `${s.contract.number} #${s.cycle}`,
    summary: `Statement sent by ${parsed.data.sentVia} on ${parsed.data.sentDay}`,
  });
  return done(slug);
}

const AnswerSchema = z.object({
  answer: z.enum(["ACCEPTED", "DISPUTED"]), answerVia: z.string().trim().min(3, "কীভাবে জানালেন লিখুন").max(300),
  /** The day he said it, not the day it was typed in. */
  answerDay: day.optional(),
  disputedAmount: z.string().trim().optional(), disputeReason: z.string().trim().max(500).optional(),
});

export async function recordAnswer(slug: string, settlementId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const parsed = AnswerSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  const s = await settlementOf(gate.workspaceId, settlementId);
  if (!s?.ack) return { ok: false, error: "আগে হিসাব পাঠানোর তথ্য লিখুন" };
  const on = d.answerDay ?? dhakaToday();
  if (on < s.ack.sentDay || on > dhakaToday()) return { ok: false, error: "হিসাব পাঠানোর দিন থেকে আজ পর্যন্ত একটি তারিখ দিন", field: "answerDay" };
  if (d.answer === "DISPUTED" && !s.ack.answer && tooLate(s.ack, on)) return lateObjection(slug, gate.access, s.ack.id, s, on, d);
  if (s.ack.answer) return { ok: false, error: "উত্তর আগেই লেখা হয়েছে" };
  const disputed = d.answer === "DISPUTED" ? Number(d.disputedAmount) : null;
  if (disputed !== null && (!(disputed > 0) || !d.disputeReason)) return { ok: false, error: "কত টাকা নিয়ে, কী আপত্তি লিখুন", field: "disputedAmount" };
  await prisma.settlementAck.update({
    where: { id: s.ack.id },
    data: { answer: d.answer, answerDay: on, answerVia: d.answerVia, disputedAmount: disputed, disputeReason: disputed ? d.disputeReason : null },
  });
  await recordActivity(gate.access, {
    action: "UPDATE", entity: "InvestmentSettlement", entityId: s.id, entityLabel: `${s.contract.number} #${s.cycle}`,
    summary: disputed ? `Investor disputes ৳${disputed}` : "Investor accepted the statement",
  });
  return done(slug);
}

/**
 * After its time an objection holds nothing back: the figures already counted
 * as agreed. It is written down all the same, and a real mistake goes into the
 * next cycle like any other.
 */
async function lateObjection(
  slug: string, access: Parameters<typeof recordActivity>[0], ackId: string, s: { id: string; cycle: number; contract: { number: string } }, on: string,
  d: { answerVia: string; disputedAmount?: string; disputeReason?: string },
): Promise<InvestorResult> {
  if (!d.disputeReason) return { ok: false, error: "কী আপত্তি লিখুন", field: "disputeReason" };
  const about = Number(d.disputedAmount) > 0 ? `${Number(d.disputedAmount).toFixed(2)} টাকা নিয়ে: ` : "";
  await prisma.settlementAck.update({ where: { id: ackId }, data: { lateDay: on, lateNote: `${about}${d.disputeReason} (${d.answerVia})` } });
  await recordActivity(access, {
    action: "UPDATE", entity: "InvestmentSettlement", entityId: s.id, entityLabel: `${s.contract.number} #${s.cycle}`, summary: "Objection after its time noted",
  });
  return { ...done(slug), message: "সময় পার হওয়ার পরের আপত্তি, তাই নোট হিসেবে রাখা হলো। টাকা আটকাবে না। সত্যিই ভুল থাকলে খাতা ঠিক করুন, পরের চক্রে সমন্বয় হবে।" } as InvestorResult;
}

/** How an objection ended. The locked figures stay; a real mistake is put right in the books. */
export async function resolveDispute(slug: string, settlementId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const parsed = z.object({ resolution: z.string().trim().min(5, "কী ঠিক হলো লিখুন").max(500) }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const s = await settlementOf(gate.workspaceId, settlementId);
  if (s?.ack?.answer !== "DISPUTED" || s.ack.resolvedDay) return { ok: false, error: "মীমাংসার মতো আপত্তি নেই" };
  await prisma.settlementAck.update({ where: { id: s.ack.id }, data: { resolvedDay: dhakaToday(), resolution: parsed.data.resolution } });
  await recordActivity(gate.access, {
    action: "UPDATE", entity: "InvestmentSettlement", entityId: s.id, entityLabel: `${s.contract.number} #${s.cycle}`, summary: "Objection settled",
  });
  return done(slug);
}

const PaySchema = z.object({
  amount: z.coerce.number().positive("টাকার অঙ্ক দিন").max(9_999_999_999).transform(round2),
  date: paidOnField, method: z.string().trim().max(60).optional(), requestKey: z.string().min(8).max(80),
  consent: z.string().trim().max(500).optional(),
});

/** Hand over settled profit: only from the latest cycle, and only what may go today. */
export async function payProfit(slug: string, settlementId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = PaySchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    // The stamp comes first: an objection written down after it stops the payment.
    const now = await readPoolNow(workspaceId);
    const s = await settlementOf(workspaceId, settlementId);
    if (s && (await alreadyWritten(prisma, d.requestKey, { workspaceId, contractId: s.contractId, type: "PROFIT_PAID", amount: d.amount }))) return { ok: true };
    const batch = s?.contract.kind === "BATCH_MUDARABA" ? now.books.batches : null;
    if (!s || !(batch || now.view)) return { ok: false, error: "হিসাবটি পাওয়া যায়নি" };
    const later = await prisma.investmentSettlement.count({ where: { contractId: s.contractId, cycle: { gt: s.cycle } } });
    if (later) return { ok: false, error: "পরের চক্রের হিসাব হয়ে গেছে, টাকা সেখান থেকে দিন" };
    const at = batch ? batchAt(batch, s.contractId) : now.view!.standing.contracts.get(s.contractId);
    const c = s.contract;
    if (!at || c.status !== "ACTIVE") return { ok: false, error: "চুক্তিটি চালু অবস্থায় নেই" };
    // Their contract says it becomes capital, so cash instead is theirs to ask for.
    const instead = s.payoutMode === "REINVEST" ? (d.consent ?? "") : null;
    if (instead !== null && instead.length < 5) {
      return { ok: false, field: "consent", error: "চুক্তিতে লাভ মূলধনে যোগ হওয়ার কথা। নগদ দিতে হলে তিনি কবে, কীভাবে চাইলেন লিখুন।" };
    }
    const allowed = payableNow({
      payable: toPaisa((s.snapshot as { payable: number }).payable),
      paid: toPaisa(round2(s.txns.filter((t) => t.type === "PROFIT_PAID").reduce((n, t) => n + Number(t.amount), 0))),
      ack: s.ack && { ...s.ack, disputedAmount: s.ack.disputedAmount === null ? null : toPaisa(s.ack.disputedAmount.toString()) },
      today: now.books.today,
    });
    const most = fromPaisa(minPaisa(allowed, at.undrawn));
    if (d.amount > most) {
      return {
        ok: false, field: "amount",
        error: most > 0 ? `এখন সর্বোচ্চ ${most.toFixed(2)} দেওয়া যাবে` : "হিসাব পাঠানোর প্রমাণ, আর তাঁর সম্মতি বা আপত্তির সময় পার না হলে টাকা দেওয়া যায় না",
      };
    }
    const id = await poolTx(now, async (tx) => {
      await assertCash(tx, now, d.amount, 0, batch ? [c.id] : []);
      const t = await tx.investorTxn.create({
        data: {
          workspaceId, investorId: c.investorId, contractId: c.id, type: "PROFIT_PAID", amount: d.amount,
          date: d.date.at, dateHasTime: d.date.hasTime, day: dhakaDayKey(d.date.at), method: d.method || null, note: instead,
          periodId: batch ? null : now.view!.periods.at(-1)!.row.id, settlementId, requestKey: d.requestKey,
          treasuryEntry: {
            create: {
              workspaceId, type: "OUT", amount: d.amount, source: `Investor — ${c.investor.name}`, note: `${c.number} · লাভ, চক্র ${s.cycle}`,
              date: d.date.at, dateHasTime: d.date.hasTime,
            },
          },
        },
      });
      return t.id;
    });
    await recordActivity(gate.access, {
      action: "CREATE", entity: "InvestorTxn", entityId: id, entityLabel: c.investor.name, summary: `Paid ৳${d.amount} profit to ${c.investor.name} (${c.number} #${s.cycle})`,
    });
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}
