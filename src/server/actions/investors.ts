"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAccess } from "@/lib/authz";
import { failed, checkboxField } from "@/lib/form";
import { recordActivity } from "@/lib/activity";
import { paidOnField } from "@/lib/investors/paid-on";
import { dhakaDayKey, dhakaToday } from "@/lib/dhaka-time";
import { runSerializable } from "@/lib/tx";
import { encrypt } from "@/lib/crypto";
import { round2 } from "@/lib/money";
import { alreadyWritten, investorGate, kindRefusal, refused, heldIn, assertFreeCash, type InvestorResult } from "@/lib/investors/gate";
import { SWITCHES, switchProblem, type Switch } from "@/lib/investors/switches";
import { switchState } from "@/lib/investors/switch-state";
import { CONTRACT_KIND_INFO } from "@/lib/investors/contract-kinds";
import { poolSettingsOf } from "@/lib/investors/pool-data";
import {
  DEFAULT_TERMS,
  addDays,
  validateContract,
  validateTerms,
  type InvestmentKind,
  type TermSettings,
} from "@/lib/investors/contract-rules";
import { toPaisa } from "@/lib/investors/paisa";
import { missingFields, signedShare } from "@/lib/investors/contract-document";
import {
  businessOf, contractDocument, contractPaper, erasePapers, nextPaperNumber, openPaper, storePaper, termSettings, type Pending,
} from "@/lib/investors/documents";
import { addendumPaper } from "@/lib/investors/papers";
import { assertOwnKey, openSecret } from "@/lib/investors/secrets";
import { ERASED } from "@/lib/investors/document";
import { PoolRefused } from "@/lib/investors/pool-change";
import { checksFrom } from "@/lib/investors/pool-checks";
import { poolTx, problemsNow, readPoolNow } from "@/lib/investors/pool-write";

const text = (max: number) => z.string().trim().max(max).optional().or(z.literal(""));
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "তারিখ দিন");
const get = (f: FormData) => Object.fromEntries([...f.entries()].filter(([, v]) => typeof v === "string"));
const refresh = (slug: string) => revalidatePath(`/${slug}/investors`, "layout");

// ── Switches and settings ───────────────────────────────────────────

export async function setInvestorSwitch(slug: string, which: Switch, on: boolean): Promise<InvestorResult> {
  const gate = await requireAccess(slug, "investors", "full");
  if (!gate.ok) return gate;
  if (!SWITCHES.includes(which)) return { ok: false, error: "Unknown switch" };
  const workspaceId = gate.access.workspaceId;
  try {
    const problem = await runSerializable(async (tx) => {
      const why = switchProblem(which, on, await switchState(workspaceId, tx));
      if (!why) await tx.workspace.update({ where: { id: workspaceId }, data: { [which]: on } });
      return why;
    });
    if (problem) return { ok: false, error: problem };
  } catch (e) {
    return refused(e);
  }
  await recordActivity(gate.access, {
    action: "UPDATE", entity: "Workspace", entityId: workspaceId,
    summary: `${which} turned ${on ? "on" : "off"}`,
  });
  revalidatePath(`/${slug}`, "layout");
  return { ok: true };
}

const SettingsSchema = z.object({
  investorCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,8}$/, "২ থেকে ৮টি ইংরেজি অক্ষর বা সংখ্যা দিন"),
  badDebtDays: z.coerce.number().int().min(15, "১৫ থেকে ৩৬৫ দিন").max(365, "১৫ থেকে ৩৬৫ দিন"),
  ownerSalaryMonthly: z.coerce.number().min(0).max(9_999_999),
  equipmentSpreadMin: z.coerce.number().min(0).max(9_999_999),
  equipmentSpreadMonths: z.coerce.number().int().min(6, "৬ থেকে ৬০ মাস").max(60, "৬ থেকে ৬০ মাস"),
});

export async function saveInvestorSettings(slug: string, form: FormData): Promise<InvestorResult> {
  const gate = await requireAccess(slug, "investors", "full");
  if (!gate.ok) return gate;
  const parsed = SettingsSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const workspaceId = gate.access.workspaceId;
  const { investorCode, ...pool } = parsed.data;
  const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { poolSettings: true } });
  // Everyone in the pool agreed to these numbers, and a document already
  // prepared quotes them.
  const locked = await prisma.investmentContract.count({
    where: { workspaceId, status: { in: ["READY", "SIGNED", "ACTIVE", "EXITING"] } },
  });
  if (locked && JSON.stringify(poolSettingsOf(ws.poolSettings)) !== JSON.stringify(pool)) {
    return { ok: false, error: "চালু বা সই হওয়া চুক্তি থাকা অবস্থায় পুলের এই নিয়মগুলো বদলানো যায় না" };
  }
  await prisma.workspace.update({ where: { id: workspaceId }, data: { investorCode, poolSettings: pool } });
  await recordActivity(gate.access, {
    action: "UPDATE", entity: "Workspace", entityId: workspaceId, summary: "Investor settings changed",
  });
  refresh(slug);
  return { ok: true };
}

// ── Investors ───────────────────────────────────────────────────────

const InvestorSchema = z.object({
  name: z.string().trim().min(1, "নাম দিন").max(120),
  phone: text(40),
  statementTo: text(120),
  nomineeName: text(120),
  nomineeRelation: text(60),
  notes: text(500),
  fatherName: text(120),
  address: text(300),
  nationalId: text(40),
});

export async function saveInvestor(slug: string, id: string | null, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const parsed = InvestorSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { fatherName, address, nationalId, ...rest } = parsed.data;
  const isNew = !id;
  const was = id ? await prisma.investor.findFirst({ where: { id, workspaceId: gate.workspaceId } }) : null;
  try {
    if (fatherName || address || nationalId) assertOwnKey();
  } catch (e) {
    return refused(e);
  }
  // Left empty because it couldn't be read is not the same as emptied.
  const secret = (v: string | undefined, old: string | null | undefined) => (v ? encrypt(v) : old && openSecret(old).lost ? old : null);
  const data = {
    ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v || null])),
    name: rest.name,
    fatherNameEnc: secret(fatherName, was?.fatherNameEnc),
    addressEnc: secret(address, was?.addressEnc),
    nationalIdEnc: secret(nationalId, was?.nationalIdEnc),
  };
  if (id) {
    const done = await prisma.investor.updateMany({ where: { id, workspaceId: gate.workspaceId }, data });
    if (!done.count) return { ok: false, error: "Investor পাওয়া যায়নি" };
  } else {
    id = (await prisma.investor.create({ data: { ...data, workspaceId: gate.workspaceId } })).id;
  }
  // The name only: who changed an ID number matters, the number doesn't.
  await recordActivity(gate.access, {
    action: isNew ? "CREATE" : "UPDATE", entity: "Investor", entityId: id, entityLabel: rest.name,
    summary: `Investor ${rest.name} saved`,
  });
  refresh(slug);
  return { ok: true, id };
}

export async function deleteInvestor(slug: string, id: string): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const row = await prisma.investor.findFirst({
    where: { id, workspaceId: gate.workspaceId },
    select: { name: true, _count: { select: { contracts: true, txns: true, debts: true } } },
  });
  if (!row) return { ok: false, error: "Investor পাওয়া যায়নি" };
  if (row._count.contracts || row._count.txns || row._count.debts) {
    return { ok: false, error: "যাঁর নামে চুক্তি বা লেনদেন আছে, তাঁকে মোছা যায় না" };
  }
  await prisma.investor.delete({ where: { id } });
  await recordActivity(gate.access, {
    action: "DELETE", entity: "Investor", entityId: id, entityLabel: row.name, summary: `Investor ${row.name} deleted`,
  });
  refresh(slug);
  return { ok: true };
}

/** Personal details only, six years after the last contract closed. The money stays. */
export async function erasePersonalDetails(slug: string, id: string): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const row = await prisma.investor.findFirst({
    where: { id, workspaceId: gate.workspaceId },
    include: { contracts: { select: { status: true, closedDay: true } }, debts: { select: { status: true, closedDay: true } } },
  });
  if (!row) return { ok: false, error: "Investor পাওয়া যায়নি" };
  const cutoff = addDays(dhakaToday(), -6 * 365);
  if ([...row.contracts, ...row.debts].some((c) => c.status !== "CANCELLED" && (!c.closedDay || c.closedDay > cutoff))) {
    return { ok: false, error: "শেষ চুক্তি বন্ধের ৬ বছর পর ব্যক্তিগত তথ্য মোছা যায়" };
  }
  // All of it or none: a paper that won't open still has the details in it.
  try {
    await prisma.$transaction(async (tx) => {
      await tx.investor.update({
        where: { id },
        data: { fatherNameEnc: null, addressEnc: null, nationalIdEnc: null, phone: null, statementTo: null, nomineeName: null, nomineeRelation: null },
      });
      // Where their statements went is a phone number or an address of theirs.
      await tx.settlementAck.updateMany({ where: { workspaceId: gate.workspaceId, atPayment: false, settlement: { contract: { investorId: id } } }, data: { sentTo: ERASED } });
      const shut = await erasePapers(tx, gate.workspaceId, id);
      if (shut) throw new PoolRefused(`${shut}টি কাগজ খোলা যায়নি, তাই কিছুই মোছা হয়নি। কাগজগুলো অন্য এনক্রিপশন key দিয়ে লেখা হয়ে থাকতে পারে।`);
    });
  } catch (e) {
    return refused(e);
  }
  await recordActivity(gate.access, {
    action: "UPDATE", entity: "Investor", entityId: id, entityLabel: row.name, summary: "Personal details erased",
  });
  refresh(slug);
  return { ok: true };
}

// ── Contracts ───────────────────────────────────────────────────────

const TermsSchema = z.object({
  settlementEveryDays: z.coerce.number().default(DEFAULT_TERMS.settlementEveryDays),
  payoutMode: z.enum(["PAY_EACH", "ACCUMULATE", "REINVEST"]).default("PAY_EACH"),
  payoutEveryDays: z.coerce.number().default(DEFAULT_TERMS.payoutEveryDays),
  lockInDays: z.coerce.number().default(DEFAULT_TERMS.lockInDays),
  exitNoticeDays: z.coerce.number().default(DEFAULT_TERMS.exitNoticeDays),
  exitPayWithinDays: z.coerce.number().default(DEFAULT_TERMS.exitPayWithinDays),
  exitRoute: z.enum(["CASH_OR_SELL", "FIXED_INSTALMENTS"]).default("CASH_OR_SELL"),
  shareToleranceBps: z.coerce.number().default(DEFAULT_TERMS.shareToleranceBps),
  disputeDays: z.coerce.number().default(DEFAULT_TERMS.disputeDays),
});

const ContractSchema = TermsSchema.extend({
  investorId: z.string().min(1),
  kind: z.enum(["POOL_MUDARABA", "MUSHARAKA", "BATCH_MUDARABA"]),
  capital: z.coerce.number().positive("টাকার অঙ্ক দিন").max(9_999_999_999),
  /** Typed as a percentage, kept as basis points. */
  ratePercent: z.coerce.number().min(0).max(100),
  termDays: z.coerce.number().int().min(7).max(3660),
  investorWorks: checkboxField.default(false),
  extraTerms: text(2000),
  /** The contract whose part this one takes over: a buyer's, or a renewal. */
  replacesId: text(40),
});

const termsOf = (d: z.infer<typeof TermsSchema>): TermSettings => ({
  settlementEveryDays: d.settlementEveryDays, payoutMode: d.payoutMode, payoutEveryDays: d.payoutEveryDays,
  lockInDays: d.lockInDays, exitNoticeDays: d.exitNoticeDays, exitPayWithinDays: d.exitPayWithinDays,
  exitRoute: d.exitRoute, shareToleranceBps: d.shareToleranceBps, disputeDays: d.disputeDays,
});

/** A batch ends when its goods are gone, so there is no lock-in or notice to agree on. */
const batchTerms = (t: TermSettings): TermSettings => ({ ...t, lockInDays: 0, exitNoticeDays: 0, exitRoute: "CASH_OR_SELL", shareToleranceBps: DEFAULT_TERMS.shareToleranceBps });
const BATCH_REINVEST = "চালানের লাভ মূলধনে যোগ হয় না, অন্যভাবে দেওয়া বাছুন";

export async function saveContract(slug: string, id: string | null, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = ContractSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  if (!CONTRACT_KIND_INFO[d.kind].ready) {
    return { ok: false, error: `${CONTRACT_KIND_INFO[d.kind].label} এখনো তৈরি হয়নি`, field: "kind" };
  }
  const batch = d.kind === "BATCH_MUDARABA";
  if (batch) {
    const on = await investorGate(slug, "full", "batchEnabled");
    if (!on.ok) return { ok: false, error: "আগে সেটিং থেকে চালান মুদারাবা চালু করুন", field: "kind" };
  }
  if (d.kind === "MUSHARAKA" && !id) {
    const on = await investorGate(slug, "full", "sharesEnabled");
    if (!on.ok) return { ok: false, error: "আগে সেটিং থেকে মুশারাকা ও share চালু করুন", field: "kind" };
  }
  const bps = Math.round(d.ratePercent * 100);
  const terms = batch ? batchTerms(termsOf(d)) : termsOf(d);
  if (batch && terms.payoutMode === "REINVEST") return { ok: false, error: BATCH_REINVEST, field: "payoutMode" };
  if (batch && d.replacesId) return { ok: false, error: "চালানের চুক্তি অন্য চুক্তির জায়গা নেয় না", field: "replacesId" };
  const start = dhakaToday();
  const broken = validateContract({
    kind: d.kind as InvestmentKind,
    capital: toPaisa(d.capital),
    profitShareOfOwnBps: d.kind === "MUSHARAKA" ? null : bps,
    profitShareOfTotalBps: d.kind === "MUSHARAKA" ? bps : null,
    investorWorks: d.investorWorks,
    startDay: start, endDay: addDays(start, d.termDays), terms,
  })[0];
  if (broken) return { ok: false, error: broken.message, field: broken.field };

  const data = {
    kind: d.kind, capital: d.capital, termDays: d.termDays, investorWorks: d.investorWorks,
    profitShareOfOwnBps: d.kind === "MUSHARAKA" ? null : bps,
    profitShareOfTotalBps: d.kind === "MUSHARAKA" ? bps : null,
    extraTerms: d.extraTerms || null,
    replacesId: d.replacesId || null,
  };
  if (d.replacesId && !(await prisma.investmentContract.count({ where: { id: d.replacesId, workspaceId, status: "ACTIVE" } }))) {
    return { ok: false, error: "যাঁর অংশ নেওয়া হবে তাঁর চালু চুক্তি বাছুন", field: "replacesId" };
  }
  try {
    const saved = await runSerializable(async (tx) => {
      const investor = await tx.investor.findFirst({ where: { id: d.investorId, workspaceId }, select: { id: true, name: true, diedDay: true } });
      if (!investor) return null;
      if (id) {
        const old = await tx.investmentContract.findFirst({ where: { id, workspaceId }, select: { status: true, investorId: true } });
        if (!old || old.investorId !== investor.id) return null;
        if (old.status !== "DRAFT") return "locked" as const;
        if ((await heldIn(tx, workspaceId, id)) > d.capital) return "held" as const;
        const row = await tx.investmentContract.update({ where: { id }, data });
        await tx.contractTerms.updateMany({ where: { contractId: id, effectiveDay: null }, data: terms });
        return { row, investor };
      }
      const ws = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { investorCode: true } });
      if (!ws.investorCode) return "code" as const;
      const year = Number(start.slice(0, 4));
      const last = await tx.investmentContract.aggregate({ where: { workspaceId, year }, _max: { serial: true } });
      const serial = (last._max.serial ?? 0) + 1;
      const row = await tx.investmentContract.create({
        data: {
          ...data, workspaceId, investorId: investor.id, year, serial,
          number: `${ws.investorCode}-INV-${year}-${String(serial).padStart(3, "0")}`,
          terms: { create: { workspaceId, ...terms } },
        },
      });
      return { row, investor };
    });
    if (saved === null) return { ok: false, error: "Investor বা চুক্তি পাওয়া যায়নি" };
    if (saved === "code") return { ok: false, error: "আগে সেটিংয়ে ব্যবসার কোড দিন" };
    if (saved === "held") return { ok: false, error: "এর চেয়ে বেশি টাকা আমানত হিসেবে জমা আছে", field: "capital" };
    if (saved === "locked") {
      return { ok: false, error: "সইয়ের জন্য তৈরি বা চালু চুক্তির শর্ত এভাবে বদলানো যায় না" };
    }
    await recordActivity(gate.access, {
      action: id ? "UPDATE" : "CREATE", entity: "InvestmentContract", entityId: saved.row.id, entityLabel: saved.row.number,
      summary: `${saved.row.number} for ${saved.investor.name} — ৳${d.capital}, ${d.ratePercent}%`,
    });
    refresh(slug);
    return { ok: true, id: saved.row.id };
  } catch (e) {
    return refused(e);
  }
}

export async function cancelContract(slug: string, id: string): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  try {
    const row = await runSerializable(async (tx) => {
      const c = await tx.investmentContract.findFirst({ where: { id, workspaceId: gate.workspaceId } });
      if (!c) return null;
      if (!["DRAFT", "READY", "SIGNED"].includes(c.status)) return "live" as const;
      if ((await heldIn(tx, gate.workspaceId, id)) > 0) return "held" as const;
      return tx.investmentContract.update({ where: { id }, data: { status: "CANCELLED", closedDay: dhakaToday() } });
    });
    if (!row) return { ok: false, error: "চুক্তি পাওয়া যায়নি" };
    if (row === "live") return { ok: false, error: "চালু চুক্তি বাতিল করা যায় না, বের হওয়ার নিয়মে শেষ করুন" };
    if (row === "held") return { ok: false, error: "আগে আমানতের টাকা ফেরত দিন" };
    await recordActivity(gate.access, {
      action: "UPDATE", entity: "InvestmentContract", entityId: id, entityLabel: row.number, summary: `${row.number} cancelled`,
    });
    refresh(slug);
    return { ok: true };
  } catch (e) {
    return refused(e);
  }
}

const ChangeSchema = TermsSchema.extend({ consent: z.string().trim().min(5, "কে, কবে, কীভাবে সম্মতি দিলেন লিখুন").max(500) });

/**
 * New terms from the next cycle, on paper. They are in force once both have
 * signed it (signPaper); the old row stays, so closed cycles keep their dates.
 */
export async function changeTerms(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const parsed = ChangeSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { consent, ...rest } = parsed.data;
  const next = termsOf(rest);
  const broken = validateTerms(next)[0];
  if (broken) return { ok: false, error: broken.message, field: broken.field };
  const c = await prisma.investmentContract.findFirst({
    where: { id: contractId, workspaceId: gate.workspaceId },
    include: { terms: { orderBy: { createdAt: "asc" } }, settlements: { orderBy: { cycle: "desc" }, take: 1 }, investor: { select: { name: true } } },
  });
  if (!c || c.status !== "ACTIVE") return { ok: false, error: "শুধু চালু চুক্তির শর্ত বদলানো যায়" };
  const { nextCycle } = await import("@/lib/investors/settlement");
  const effectiveDay = nextCycle(c, c.terms, c.settlements[0]?.asOfDay ?? null)?.day ?? null;
  if (!effectiveDay) return { ok: false, error: "এই চুক্তির আর কোনো চক্র বাকি নেই" };
  // Its day has gone by, so no signature could be in time.
  if (effectiveDay < dhakaToday()) return { ok: false, error: `${effectiveDay} তারিখের হিসাব এখনো বন্ধ হয়নি। আগে সেটা বন্ধ করুন, তারপর শর্ত বদলান।` };
  // Fixed for the life of the contract (৩.১৫).
  const batch = c.kind === "BATCH_MUDARABA";
  if (batch && next.payoutMode === "REINVEST") return { ok: false, error: BATCH_REINVEST, field: "payoutMode" };
  const terms = { ...(batch ? batchTerms(next) : next), shareToleranceBps: c.terms[0].shareToleranceBps };
  try {
  await prisma.$transaction(async (tx) => {
    const number = await nextPaperNumber(tx, contractId, c.number, "ADDENDUM", "A");
    const head = { number, day: dhakaToday(), business: await businessOf(tx, gate.workspaceId), investor: c.investor.name, contractNumber: c.number };
    await storePaper(tx, gate.workspaceId, contractId, addendumPaper(head, { from: termSettings(c.terms.at(-1)!), to: terms, effectiveDay }), "READY", {
      do: "TERMS", terms, effectiveDay, consent,
    });
  });
  } catch (e) {
    return refused(e);
  }
  await recordActivity(gate.access, {
    action: "UPDATE", entity: "InvestmentContract", entityId: contractId, entityLabel: c.number,
    summary: `${c.number}: new terms after ${effectiveDay} put on paper`,
  });
  refresh(slug);
  return { ok: true, message: `সংযোজনী তৈরি হয়েছে। ${effectiveDay} তারিখের মধ্যে দুই পক্ষের সই হলে তবেই নতুন শর্ত চালু হবে।` };
}

// ── The paper ───────────────────────────────────────────────────────

const ReadySchema = z.object({
  address: z.string().trim().min(3, "ব্যবসার ঠিকানা দিন").max(300),
  phone: z.string().trim().min(5, "ব্যবসার ফোন দিন").max(40),
  signer: z.string().trim().min(2, "কে সই করবেন লিখুন").max(120),
  signerRole: z.string().trim().min(2, "তাঁর পদবি লিখুন").max(80),
  plannedDay: day,
  understood: z.string().optional(),
});

/**
 * Lock the contract's text for signing. From here the words can't change: a
 * change means going back to a draft, and a new version with new signatures.
 */
export async function makeReady(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = ReadySchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { plannedDay, understood, ...by } = parsed.data;
  if (plannedDay < dhakaToday()) return { ok: false, error: "আজ বা সামনের তারিখ দিন", field: "plannedDay" };
  try {
    assertOwnKey();
    const first = (await prisma.contractDocument.count({ where: { workspaceId, kind: "CONTRACT" } })) === 0;
    if (first && understood !== "1") {
      return { ok: false, error: "চুক্তিপত্রের নমুনা নিয়ে সতর্কতাটা পড়ে টিক দিন", field: "understood" };
    }
    const now = await readPoolNow(workspaceId);
    const paper = await contractPaper(now, id, { business: { ...(await businessOf(prisma, workspaceId)), ...by }, plannedDay });
    if (!paper) return { ok: false, error: "চুক্তি পাওয়া যায়নি" };
    const off = await kindRefusal(prisma, workspaceId, paper.kind);
    if (off) return off;
    const missing = missingFields(paper);
    if (missing.length) return { ok: false, error: `এই ঘরগুলো বাকি: ${missing.join(", ")}` };
    // Its figures come from its own goods, not from the state of the whole shop.
    const problems = paper.kind === "BATCH_MUDARABA" ? [] : await problemsNow(now, checksFrom(form));
    if (problems.length) return { ok: false, error: problems.map((p) => p.message).join("\n") };
    const broken = validateContract({
      kind: paper.kind, capital: paper.capital, totalCapital: paper.capital + paper.owners + paper.others,
      profitShareOfOwnBps: paper.rate.of === "OWN" ? paper.rate.bps : null, profitShareOfTotalBps: paper.rate.of === "TOTAL" ? paper.rate.bps : null,
      investorWorks: paper.investorWorks, startDay: plannedDay, endDay: addDays(plannedDay, paper.termDays), terms: paper.terms,
    })[0];
    if (broken) return { ok: false, error: broken.message };
    const doc = contractDocument(paper);
    const row = await poolTx(now, async (tx) => {
      const c = await tx.investmentContract.findFirst({ where: { id, workspaceId } });
      if (!c || c.status !== "DRAFT") return null;
      await tx.contractDocument.updateMany({ where: { contractId: id, kind: "CONTRACT" }, data: { status: "REPLACED" } });
      await storePaper(tx, workspaceId, id, doc);
      return tx.investmentContract.update({ where: { id }, data: { status: "READY", signedShareBps: signedShare(paper) } });
    });
    if (!row) return { ok: false, error: "শুধু খসড়া চুক্তি তৈরি করা যায়" };
    await recordActivity(gate.access, {
      action: "UPDATE", entity: "InvestmentContract", entityId: id, entityLabel: row.number,
      summary: `${row.number} version ${doc.version} ready to sign${first ? "; the note that a lawyer and a scholar have not seen the template was acknowledged" : ""}`,
    });
    refresh(slug);
    return { ok: true };
  } catch (e) {
    return refused(e);
  }
}

/** Back to a draft, to change the text or because the share has moved too far. */
export async function reopenContract(slug: string, id: string): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const row = await prisma.$transaction(async (tx) => {
    const n = await tx.investmentContract.updateMany({
      where: { id, workspaceId: gate.workspaceId, status: { in: ["READY", "SIGNED"] } }, data: { status: "DRAFT", signedShareBps: null },
    });
    if (!n.count) return null;
    await tx.contractDocument.updateMany({ where: { contractId: id, kind: "CONTRACT" }, data: { status: "REPLACED" } });
    return tx.investmentContract.findUniqueOrThrow({ where: { id } });
  });
  if (!row) return { ok: false, error: "এই চুক্তি আবার খসড়া করা যায় না" };
  await recordActivity(gate.access, {
    action: "UPDATE", entity: "InvestmentContract", entityId: id, entityLabel: row.number, summary: `${row.number} back to draft; it needs new signatures`,
  });
  refresh(slug);
  return { ok: true };
}

const SignSchema = z.object({
  signedDay: day,
  signedPlace: z.string().trim().min(1, "কোথায় সই হলো লিখুন").max(120),
  witnesses: z.string().trim().min(1, "সাক্ষীদের নাম লিখুন").max(300),
  scanUrl: z.string().trim().url("লিংকটি ঠিক নয়").regex(/^https?:/i, "লিংকটি ঠিক নয়").max(500).optional().or(z.literal("")),
});

/** Both sides have signed the paper: who, where and when, copied in. */
export async function signContract(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = SignSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  if (d.signedDay > dhakaToday()) return { ok: false, error: "সামনের তারিখ দেওয়া যায় না", field: "signedDay" };
  try {
    const row = await runSerializable(async (tx) => {
      const c = await tx.investmentContract.findFirst({ where: { id, workspaceId, status: "READY" } });
      const paper = c && (await tx.contractDocument.findFirst({ where: { contractId: id, kind: "CONTRACT", status: "READY" } }));
      if (!paper) return null;
      const off = await kindRefusal(tx, workspaceId, c.kind);
      if (off) return off;
      if (d.signedDay < dhakaDayKey(paper.lockedAt)) return "early" as const;
      await tx.contractDocument.update({ where: { id: paper.id }, data: { status: "SIGNED", ...d, scanUrl: d.scanUrl || null } });
      return tx.investmentContract.update({ where: { id }, data: { status: "SIGNED" } });
    });
    if (row && row !== "early" && "error" in row) return row;
    if (row === "early") return { ok: false, error: "চুক্তিপত্র তৈরির আগের তারিখে সই হতে পারে না", field: "signedDay" };
    if (!row) return { ok: false, error: "আগে চুক্তিপত্র সইয়ের জন্য তৈরি করুন" };
    await recordActivity(gate.access, {
      action: "UPDATE", entity: "InvestmentContract", entityId: id, entityLabel: row.number, summary: `${row.number} signed on ${d.signedDay}`,
    });
    refresh(slug);
    return { ok: true };
  } catch (e) {
    return refused(e);
  }
}

/** What a paper promised, done now that it is signed. Throws when it is too late for it. */
async function putIntoForce(tx: Prisma.TransactionClient, workspaceId: string, contractId: string, signedDay: string, p: Pending) {
  const c = await tx.investmentContract.findFirst({ where: { id: contractId, workspaceId }, include: { settlements: { orderBy: { cycle: "desc" }, take: 1 } } });
  if (c?.status !== "ACTIVE") throw new PoolRefused("চুক্তিটি আর চালু নেই, তাই এই সংযোজনী কার্যকর হবে না");
  if (p.do === "OVER_LOSS") {
    await tx.investmentContract.update({ where: { id: contractId }, data: { overLossConsent: p.consent } });
    return;
  }
  // A cycle that has begun runs on what was agreed when it began.
  if (signedDay > p.effectiveDay || (c.settlements[0] && c.settlements[0].asOfDay > p.effectiveDay)) {
    throw new PoolRefused(`এই শর্ত ${p.effectiveDay} থেকে চালু হওয়ার কথা ছিল, তার আগে সই হয়নি। শর্ত বদলের সংযোজনী আবার বানান।`);
  }
  await tx.contractTerms.create({ data: { ...p.terms, workspaceId, contractId, effectiveDay: p.effectiveDay, consent: p.consent } });
}

/**
 * The signatures on an addendum, or on any other paper that followed the
 * contract. Whatever the paper changes, it changes here and not before.
 */
export async function signPaper(slug: string, documentId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const parsed = SignSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  if (d.signedDay > dhakaToday()) return { ok: false, error: "সামনের তারিখ দেওয়া যায় না", field: "signedDay" };
  try {
    const problem = await runSerializable(async (tx) => {
      const doc = await tx.contractDocument.findFirst({
        where: { id: documentId, workspaceId: gate.workspaceId, status: "READY", kind: { in: ["ADDENDUM", "RECEIPT", "EXIT"] } },
      });
      if (!doc) return { error: "এই কাগজে সই লেখার কিছু নেই" };
      if (d.signedDay < (openPaper(doc.bodyEnc)?.day ?? dhakaDayKey(doc.lockedAt))) return { error: "কাগজ তৈরির আগের তারিখে সই হতে পারে না", field: "signedDay" };
      if (doc.pending) await putIntoForce(tx, gate.workspaceId, doc.contractId!, d.signedDay, JSON.parse(doc.pending) as Pending);
      await tx.contractDocument.update({ where: { id: documentId }, data: { status: "SIGNED", ...d, scanUrl: d.scanUrl || null } });
      return null;
    });
    if (problem) return { ok: false, ...problem };
  } catch (e) {
    return refused(e);
  }
  await recordActivity(gate.access, { action: "UPDATE", entity: "ContractDocument", entityId: documentId, summary: `Paper signed on ${d.signedDay}` });
  revalidatePath(`/${slug}`, "layout");
  return { ok: true };
}

// ── Money that isn't working yet ────────────────────────────────────

const MoneySchema = z.object({
  amount: z.coerce.number().positive("টাকার অঙ্ক দিন").max(9_999_999_999),
  date: paidOnField,
  method: text(60),
  note: text(300),
  requestKey: z.string().min(8).max(80),
});

/**
 * Take an investor's money in. It lands in the till as money held for them:
 * no ratio, profit or limit moves until it is put to work.
 */
export async function receiveMoney(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = MoneySchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    const done = await runSerializable(async (tx) => {
      const again = await alreadyWritten(tx, d.requestKey, { workspaceId, contractId, type: "HELD_IN", amount: d.amount });
      if (again) return { id: again.id, c: null };
      const c = await tx.investmentContract.findFirst({
        where: { id: contractId, workspaceId }, include: { investor: { select: { name: true } } },
      });
      if (!c) return { error: "চুক্তি পাওয়া যায়নি" };
      if (c.status !== "SIGNED" && c.status !== "ACTIVE") return { error: "চুক্তিতে সই না হলে টাকা জমা নেওয়া যায় না" };
      const off = await kindRefusal(tx, workspaceId, c.kind);
      if (off) return { error: off.error };
      // A part bought from somebody else is capital the till never saw.
      const got = await tx.investorTxn.groupBy({
        by: ["type"], where: { contractId, OR: [{ type: { in: ["HELD_IN", "HELD_RETURNED"] } }, { type: "CAPITAL_IN", via: "TRANSFER" }] }, _sum: { amount: true },
      });
      const sum = (t: string) => Number(got.find((g) => g.type === t)?._sum.amount ?? 0);
      const left = round2(Number(c.capital) - sum("HELD_IN") + sum("HELD_RETURNED") - sum("CAPITAL_IN"));
      if (d.amount > left) return { error: `এই চুক্তিতে আর ${left.toFixed(2)} টাকা জমা নেওয়া যাবে`, field: "amount" };
      const txn = await tx.investorTxn.create({
        data: {
          workspaceId, investorId: c.investorId, contractId, type: "HELD_IN", amount: d.amount,
          date: d.date.at, dateHasTime: d.date.hasTime, day: dhakaDayKey(d.date.at),
          method: d.method || null, note: d.note || null, requestKey: d.requestKey,
          treasuryEntry: {
            create: {
              workspaceId, type: "IN", amount: d.amount, source: `Investor — ${c.investor.name}`,
              note: `${c.number} · আমানত`, date: d.date.at, dateHasTime: d.date.hasTime,
            },
          },
        },
      });
      return { id: txn.id, c };
    });
    if ("error" in done) return { ok: false, error: done.error!, field: done.field };
    if (done.c) {
      await recordActivity(gate.access, {
        action: "CREATE", entity: "InvestorTxn", entityId: done.id, entityLabel: done.c.investor.name,
        summary: `Received ৳${d.amount} from ${done.c.investor.name} for ${done.c.number}`,
      });
    }
    refresh(slug);
    revalidatePath(`/${slug}/treasury`);
    return { ok: true, id: done.id };
  } catch (e) {
    return refused(e);
  }
}

/** Give held money back. Not an expense, and nothing else moves. */
export async function returnHeldMoney(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await investorGate(slug, "full");
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = MoneySchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    const done = await runSerializable(async (tx) => {
      const again = await alreadyWritten(tx, d.requestKey, { workspaceId, contractId, type: "HELD_RETURNED", amount: d.amount });
      if (again) return { id: again.id, c: null };
      const c = await tx.investmentContract.findFirst({
        where: { id: contractId, workspaceId }, include: { investor: { select: { name: true } } },
      });
      if (!c) return { error: "চুক্তি পাওয়া যায়নি" };
      const held = await heldIn(tx, workspaceId, contractId);
      if (d.amount > held) return { error: `আমানত আছে ${held.toFixed(2)}`, field: "amount" };
      // Free cash counts this contract's own held money as its own.
      await assertFreeCash(tx, workspaceId, round2(d.amount - held));
      const txn = await tx.investorTxn.create({
        data: {
          workspaceId, investorId: c.investorId, contractId, type: "HELD_RETURNED", amount: d.amount,
          date: d.date.at, dateHasTime: d.date.hasTime, day: dhakaDayKey(d.date.at),
          method: d.method || null, note: d.note || null, requestKey: d.requestKey,
          treasuryEntry: {
            create: {
              workspaceId, type: "OUT", amount: d.amount, source: `Investor — ${c.investor.name}`,
              note: `${c.number} · আমানত ফেরত`, date: d.date.at, dateHasTime: d.date.hasTime,
            },
          },
        },
      });
      return { id: txn.id, c };
    });
    if ("error" in done) return { ok: false, error: done.error!, field: done.field };
    if (done.c) {
      await recordActivity(gate.access, {
        action: "CREATE", entity: "InvestorTxn", entityId: done.id, entityLabel: done.c.investor.name,
        summary: `Returned ৳${d.amount} held for ${done.c.investor.name}`,
      });
    }
    refresh(slug);
    revalidatePath(`/${slug}/treasury`);
    return { ok: true, id: done.id };
  } catch (e) {
    return refused(e);
  }
}
