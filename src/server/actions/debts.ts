"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { Debt, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto";
import { failed } from "@/lib/form";
import { recordActivity } from "@/lib/activity";
import { dhakaDateField } from "@/lib/date-field";
import { dhakaDayKey, dhakaToday } from "@/lib/dhaka-time";
import { refreshInventoryAlerts } from "@/lib/inventory";
import { round2 } from "@/lib/money";
import { queueResellerSync } from "@/lib/reseller-sync";
import { runSerializable } from "@/lib/tx";
import { variantFullName } from "@/lib/variants";
import { addDays } from "@/lib/investors/contract-rules";
import { MURABAHA_STEPS, debtLeft, installments, repayProblem, stepProblem, stockRows } from "@/lib/investors/debt";
import { debtDocument, debtReceipt, missingForDebt, type DebtPaper } from "@/lib/investors/debt-paper";
import { movesOf } from "@/lib/investors/debt-view";
import { businessOf, storePaper } from "@/lib/investors/documents";
import { askBeforeSpending, type SpendLook } from "@/lib/investors/pool-guards";
import { USED_KEY, assertFreeCash, investorGate, refused, sameAmount, type InvestorResult } from "@/lib/investors/gate";
import { ZERO, fromPaisa, toPaisa } from "@/lib/investors/paisa";
import { PoolRefused } from "@/lib/investors/pool-change";

/**
 * Money the business owes outright (৩.৭): goods bought on time for a fixed
 * price, and loans with nothing on top. Neither is ever profit or capital.
 */

const get = (f: FormData) => Object.fromEntries([...f.entries()].filter(([, v]) => typeof v === "string" && v !== ""));
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "তারিখ দিন");
const words = (max: number) => z.string().trim().max(max).optional();
const money = z.coerce.number().positive("টাকার অঙ্ক দিন").max(9_999_999_999).transform(round2);
const gateFor = (slug: string) => investorGate(slug, "full", "debtsEnabled");

function done(slug: string, id?: string): InvestorResult {
  revalidatePath(`/${slug}`, "layout");
  return { ok: true, id };
}
const no = (message: string): never => {
  throw new PoolRefused(message);
};

const DebtSchema = z.object({
  investorId: z.string().min(1),
  kind: z.enum(["MURABAHA", "QARD"]),
  amount: money.optional(), cost: money.optional(), profit: z.coerce.number().min(0).max(9_999_999_999).transform(round2).optional(),
  productVariantId: words(60), quantity: z.coerce.number().int("পূর্ণসংখ্যা দিন").min(1).max(1_000_000).optional(),
  count: z.coerce.number().int().min(1, "অন্তত ১ কিস্তি").max(120),
  firstDue: day, everyDays: z.coerce.number().int().min(1).max(365), note: words(500),
});

import { assertOwnKey } from "@/lib/investors/secrets";

/** A debt being talked about. Nothing is owed yet, so everything can change. */
export async function saveDebt(slug: string, id: string | null, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = DebtSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  const goods = d.kind === "MURABAHA";
  if (!goods && !d.amount) return { ok: false, error: "কত টাকা ধার, লিখুন", field: "amount" };
  if (goods && !d.cost) return { ok: false, error: "অর্থদাতা কত টাকায় কিনবেন বা কিনেছেন, লিখুন", field: "cost" };
  if (goods && d.profit === undefined) return { ok: false, error: "অর্থদাতার লাভ কত, লিখুন", field: "profit" };
  if (goods && !d.quantity) return { ok: false, error: "কত পিস", field: "quantity" };
  const amount = goods ? round2(d.cost! + d.profit!) : d.amount!;
  try {
    const row = await runSerializable(async (tx) => {
      const [ws, person, variant, was] = [
        await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { investorCode: true } }),
        await tx.investor.findFirst({ where: { id: d.investorId, workspaceId }, select: { id: true } }),
        goods ? await tx.productVariant.findFirst({ where: { id: d.productVariantId ?? "-", product: { workspaceId } }, select: { id: true } }) : null,
        id ? await tx.debt.findFirst({ where: { id, workspaceId, investorId: d.investorId } }) : null,
      ];
      if (!ws.investorCode) return no("আগে সেটিং থেকে ব্যবসার কোড দিন");
      if (!person) return no("অর্থদাতা পাওয়া যায়নি");
      if (goods && !variant) return no("কোন পণ্য, বাছুন");
      if (id && (!was || was.status !== "DRAFT")) return no("শুধু খসড়া বদলানো যায়");
      if (was && was.kind !== d.kind) return no("ধরন বদলাতে হলে নতুন খসড়া বানান");
      if (was?.boughtDay && (Number(was.cost) !== d.cost || was.productVariantId !== variant?.id || was.quantity !== d.quantity)) {
        return no("অর্থদাতা মাল কিনে ফেলেছেন। কোন মাল, কত পিস আর তাঁর কেনা দাম আর বদলায় না।");
      }
      const data = {
        kind: d.kind, amount, cost: goods ? d.cost! : null, profit: goods ? d.profit! : null,
        productVariantId: variant?.id ?? null, quantity: goods ? d.quantity! : null, note: d.note ?? null,
      };
      const plan = installments(toPaisa(amount), d.count).map((x, i) => ({
        workspaceId, seq: i + 1, dueDay: addDays(d.firstDue, i * d.everyDays), amount: fromPaisa(x),
      }));
      if (plan.some((x) => !(x.amount > 0))) return no("কিস্তির সংখ্যা কমান");
      if (was) {
        await tx.debtInstallment.deleteMany({ where: { debtId: was.id } });
        return tx.debt.update({ where: { id: was.id }, data: { ...data, installments: { create: plan } } });
      }
      const year = Number(dhakaToday().slice(0, 4));
      const serial = ((await tx.debt.aggregate({ where: { workspaceId, year }, _max: { serial: true } }))._max.serial ?? 0) + 1;
      return tx.debt.create({
        data: {
          ...data, workspaceId, investorId: person.id, year, serial,
          number: `${ws.investorCode}-DEBT-${year}-${String(serial).padStart(3, "0")}`, installments: { create: plan },
        },
      });
    });
    await log(gate.access, row, id ? "UPDATE" : "CREATE", id ? "draft changed" : "draft written");
    return done(slug, row.id);
  } catch (e) {
    return refused(e);
  }
}

const log = (access: Parameters<typeof recordActivity>[0], d: Pick<Debt, "id" | "number">, action: "CREATE" | "UPDATE", what: string) =>
  recordActivity(access, { action, entity: "Debt", entityId: d.id, entityLabel: d.number, summary: `${d.number}: ${what}` });

/** The steps before the sale. Selling is signing the paper, and stocking has its own action. */
export async function takeStep(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const parsed = z.object({ step: z.enum(MURABAHA_STEPS), day }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { step, day: on } = parsed.data;
  if (step === "soldDay" || step === "stockedDay") return { ok: false, error: "বিক্রি হয় চুক্তিপত্রে সই হলে" };
  try {
    const row = await runSerializable(async (tx) => {
      const d = await tx.debt.findFirst({ where: { id, workspaceId: gate.workspaceId, kind: "MURABAHA", status: "DRAFT" } });
      if (!d) return no("এই খসড়া পাওয়া যায়নি");
      const problem = stepProblem(d, step, on, dhakaToday());
      if (problem) return no(problem);
      return tx.debt.update({ where: { id }, data: { [step]: on } });
    });
    await log(gate.access, row, "UPDATE", `${step.replace("Day", "")} on ${on}`);
    return done(slug, id);
  } catch (e) {
    return refused(e);
  }
}

const ReadySchema = z.object({
  address: z.string().trim().min(3, "ব্যবসার ঠিকানা দিন").max(300), phone: z.string().trim().min(5, "ব্যবসার ফোন দিন").max(40),
  signer: z.string().trim().min(2, "কে সই করবেন লিখুন").max(120), signerRole: z.string().trim().min(2, "তাঁর পদবি লিখুন").max(80),
  understood: z.string().optional(),
});

/** Lock the agreement's words for signing. Goods have to be in the lender's hands first. */
export async function makeDebtReady(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = ReadySchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { understood, ...by } = parsed.data;
  if (understood !== "1" && (await prisma.contractDocument.count({ where: { workspaceId, kind: "CONTRACT" } })) === 0) {
    return { ok: false, error: "চুক্তিপত্রের নমুনা নিয়ে সতর্কতাটা পড়ে টিক দিন", field: "understood" };
  }
  try {
    assertOwnKey();
    const row = await runSerializable(async (tx) => {
      const d = await tx.debt.findFirst({
        where: { id, workspaceId, status: "DRAFT" },
        include: { investor: true, installments: { orderBy: { seq: "asc" } }, documents: { select: { version: true } }, productVariant: { include: { product: { select: { name: true } } } } },
      });
      if (!d) return no("শুধু খসড়া চুক্তি তৈরি করা যায়");
      if (d.kind === "MURABAHA" && !d.possessedDay) return no("অর্থদাতা মাল নিজের দখলে না নেওয়া পর্যন্ত বিক্রি হয় না। আগে সেই তারিখ লিখুন।");
      if (d.kind === "MURABAHA" && !d.productVariant) return no("পণ্যটি আর নেই, খসড়ায় আবার বাছুন");
      const read = (v: string | null) => (v ? decrypt(v) : null);
      const paper: DebtPaper = {
        number: d.number, version: Math.max(0, ...d.documents.map((x) => x.version)) + 1, day: dhakaToday(), kind: d.kind,
        business: { ...(await businessOf(tx, workspaceId)), ...by },
        person: {
          name: d.investor.name, phone: d.investor.phone, fatherName: read(d.investor.fatherNameEnc), address: read(d.investor.addressEnc),
          nationalId: read(d.investor.nationalIdEnc),
        },
        total: toPaisa(d.amount.toString()), cost: d.cost && toPaisa(d.cost.toString()), profit: d.profit && toPaisa(d.profit.toString()),
        goods: d.productVariant && { name: variantFullName(d.productVariant.product.name, d.productVariant.attributes), quantity: d.quantity! },
        days: d, plan: d.installments.map((x) => ({ dueDay: x.dueDay, amount: toPaisa(x.amount.toString()) })),
      };
      const missing = missingForDebt(paper);
      if (missing.length) return no(`এই ঘরগুলো বাকি: ${missing.join(", ")}`);
      await storePaper(tx, workspaceId, { debtId: id }, debtDocument(paper));
      return tx.debt.update({ where: { id }, data: { status: "READY" } });
    });
    await log(gate.access, row, "UPDATE", "paper ready to sign");
    return done(slug, id);
  } catch (e) {
    return refused(e);
  }
}

export async function reopenDebt(slug: string, id: string): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  try {
    const row = await runSerializable(async (tx) => {
      const d = await tx.debt.findFirst({ where: { id, workspaceId: gate.workspaceId, status: { in: ["READY", "SIGNED"] } } });
      if (!d) return no("এই চুক্তি আবার খসড়া করা যায় না");
      // Signing was the sale: the goods are ours and the price is owed.
      if (d.kind === "MURABAHA" && d.status === "SIGNED") return no("সই মানেই মাল কেনা হয়ে গেছে, তাই এটা আর খসড়া হয় না। মাল স্টকে তুলুন।");
      await tx.contractDocument.updateMany({ where: { debtId: id, kind: "CONTRACT" }, data: { status: "REPLACED" } });
      return tx.debt.update({ where: { id }, data: { status: "DRAFT", soldDay: null } });
    });
    await log(gate.access, row, "UPDATE", "back to draft; it needs new signatures");
    return done(slug, id);
  } catch (e) {
    return refused(e);
  }
}

const SignSchema = z.object({
  signedDay: day, signedPlace: z.string().trim().min(1, "কোথায় সই হলো লিখুন").max(120), witnesses: z.string().trim().min(1, "সাক্ষীদের নাম লিখুন").max(300),
  scanUrl: z.string().trim().url("লিংকটি ঠিক নয়").regex(/^https?:/i, "লিংকটি ঠিক নয়").max(500).optional(),
});

/** Both have signed. For goods this is the sale itself. */
export async function signDebt(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const parsed = SignSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { scanUrl, ...by } = parsed.data;
  if (by.signedDay > dhakaToday()) return { ok: false, error: "সামনের তারিখ দেওয়া যায় না", field: "signedDay" };
  try {
    const row = await runSerializable(async (tx) => {
      const d = await tx.debt.findFirst({ where: { id, workspaceId: gate.workspaceId, status: "READY" } });
      const paper = d && (await tx.contractDocument.findFirst({ where: { debtId: id, kind: "CONTRACT", status: "READY" } }));
      if (!d || !paper) return no("আগে চুক্তিপত্র সইয়ের জন্য তৈরি করুন");
      if (by.signedDay < dhakaDayKey(paper.lockedAt)) return no("চুক্তিপত্র তৈরির আগের তারিখে সই হতে পারে না");
      if (d.kind === "MURABAHA") {
        const problem = stepProblem(d, "soldDay", by.signedDay, dhakaToday());
        if (problem) return no(problem);
      }
      await tx.contractDocument.update({ where: { id: paper.id }, data: { status: "SIGNED", ...by, scanUrl: scanUrl ?? null } });
      return tx.debt.update({ where: { id }, data: { status: "SIGNED", soldDay: d.kind === "MURABAHA" ? by.signedDay : null } });
    });
    await log(gate.access, row, "UPDATE", `signed on ${by.signedDay}`);
    return done(slug, id);
  } catch (e) {
    return refused(e);
  }
}

/** The goods go on the shelf at the whole price, and the price becomes owed. */
export async function stockDebtGoods(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = z.object({ day, salePrice: money.optional() }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    const row = await runSerializable(async (tx) => {
      const debt = await tx.debt.findFirst({ where: { id, workspaceId, kind: "MURABAHA", status: "SIGNED" }, include: { investor: { select: { name: true, phone: true } } } });
      if (!debt) return no("চুক্তিতে সই না হলে মাল স্টকে তোলা যায় না");
      const problem = stepProblem(debt, "stockedDay", d.day, dhakaToday());
      if (problem) return no(problem);
      if (!debt.productVariantId) return no("পণ্যটি আর নেই");
      // One supplier per lender, so "owed to whom" names them.
      const before = await tx.debt.findFirst({ where: { workspaceId, investorId: debt.investorId, supplierId: { not: null } }, select: { supplierId: true } });
      const supplierId = before?.supplierId ?? (await tx.supplier.create({ data: { workspaceId, name: debt.investor.name, phone: debt.investor.phone, notes: "অর্থদাতা (মুরাবাহা)" } })).id;
      const rows = stockRows(toPaisa(debt.amount.toString()), debt.quantity!);
      for (const r of rows) {
        await tx.purchase.create({
          data: {
            workspaceId, supplierId, productVariantId: debt.productVariantId, debtId: id, onCredit: true, quantity: r.quantity,
            unitCost: fromPaisa(r.unitCost), salePrice: d.salePrice ?? null, date: new Date(`${d.day}T00:00:00.000Z`),
          },
        });
      }
      return tx.debt.update({ where: { id }, data: { status: "OPEN", stockedDay: d.day, supplierId } });
    });
    await refreshInventoryAlerts(workspaceId);
    queueResellerSync(workspaceId);
    await log(gate.access, row, "UPDATE", `${row.quantity} pieces in stock on credit, ৳${row.amount} owed`);
    return done(slug, id);
  } catch (e) {
    return refused(e);
  }
}

const PaySchema = z.object({
  amount: money.optional(), date: dhakaDateField, method: words(60), note: words(300), requestKey: z.string().min(8).max(80),
  /** What the page said was left. If it no longer is, somebody else got there first. */
  seen: z.coerce.number().optional(),
});

type Paid = { row: Debt; again?: boolean };

/** One line in a debt's own ledger, its receipt, and the till if cash moved. */
async function move(
  tx: Prisma.TransactionClient, workspaceId: string, id: string, type: "RECEIVED" | "REPAID" | "WAIVED",
  d: z.output<typeof PaySchema>, look?: SpendLook,
): Promise<Paid> {
  const debt = await tx.debt.findFirst({ where: { id, workspaceId }, include: { txns: true, investor: { select: { name: true } } } });
  if (!debt) return no("দেনা পাওয়া যায়নি");
  const again = debt.txns.find((t) => t.requestKey === d.requestKey);
  if (again) {
    if (again.type !== type) return no(USED_KEY);
    if (type !== "RECEIVED") sameAmount(again.amount, d.amount ?? 0);
    return { row: debt, again: true };
  }
  const total = toPaisa(debt.amount.toString());
  let amount = total;
  if (type === "RECEIVED") {
    if (debt.kind !== "QARD" || debt.status !== "SIGNED") return no("চুক্তিতে সই না হলে ধারের টাকা নেওয়া যায় না");
  } else {
    if (debt.status !== "OPEN") return no(debt.status === "CLOSED" ? "এই দেনা শেষ হয়ে গেছে" : "এই দেনা এখনো শুরু হয়নি");
    const left = debtLeft(total, movesOf(debt.txns));
    if (d.seen !== undefined && toPaisa(d.seen) !== left) return no("এর মধ্যে এই দেনায় আরেকটা লেনদেন হয়েছে। পাতাটা আবার খুলে দেখুন।");
    amount = toPaisa(d.amount ?? 0);
    const problem = repayProblem(left, amount);
    if (problem) return no(problem);
  }
  const taka = fromPaisa(amount);
  if (type === "REPAID") {
    await assertFreeCash(tx, workspaceId, taka);
    await look?.again(tx);
  }
  const left = type === "RECEIVED" ? total : debtLeft(total, movesOf(debt.txns)) - amount;
  await tx.debtTxn.create({
    data: {
      workspaceId, debtId: id, type, amount: taka, date: d.date.at, dateHasTime: d.date.hasTime, day: dhakaDayKey(d.date.at),
      method: d.method ?? null, note: d.note ?? null, requestKey: d.requestKey,
      ...(type === "WAIVED" ? {} : {
        treasuryEntry: {
          create: {
            workspaceId, type: type === "RECEIVED" ? ("IN" as const) : ("OUT" as const), amount: taka, source: `${type === "RECEIVED" ? "ধার" : "দেনা শোধ"} — ${debt.investor.name}`,
            note: debt.number, date: d.date.at, dateHasTime: d.date.hasTime,
          },
        },
      }),
    },
  });
  const count = await tx.contractDocument.count({ where: { debtId: id, kind: "RECEIPT" } });
  await storePaper(tx, workspaceId, { debtId: id }, debtReceipt(
    { number: `${debt.number}-R${count + 1}`, day: dhakaDayKey(d.date.at), business: await businessOf(tx, workspaceId), investor: debt.investor.name, contractNumber: debt.number },
    { type, amount, total, left, method: d.method ?? null },
  ));
  const closing = type !== "RECEIVED" && left === ZERO;
  if (closing) {
    // The instalments were the payment. Marked as paid from the treasury, with
    // no entry of its own: one would take the money out a second time.
    await tx.purchase.updateMany({ where: { debtId: id }, data: { onCredit: false, paidFromTreasury: true } });
  }
  const status = type === "RECEIVED" ? ("OPEN" as const) : closing ? ("CLOSED" as const) : debt.status;
  return { row: await tx.debt.update({ where: { id }, data: { status, closedDay: closing ? dhakaToday() : null } }) };
}

async function moneyMove(slug: string, id: string, type: "RECEIVED" | "REPAID" | "WAIVED", form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  // A discount is agreed today: one put into a closed cycle would change it.
  if (type === "WAIVED") form.set("date", dhakaToday());
  const parsed = PaySchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  if (dhakaDayKey(parsed.data.date.at) > dhakaToday()) return { ok: false, error: "সামনের তারিখ দেওয়া যায় না", field: "date" };
  if (type === "WAIVED" && !parsed.data.note) return { ok: false, error: "কবে, কীভাবে ছাড় দিলেন লিখুন", field: "note" };
  let look: SpendLook | undefined;
  try {
    if (type === "REPAID" && !(await prisma.debtTxn.count({ where: { workspaceId: gate.workspaceId, debtId: id, requestKey: parsed.data.requestKey } }))) {
      look = await askBeforeSpending(gate.workspaceId, form, parsed.data.amount ?? 0);
      if (look.ask) return look.ask;
    }
    const { row, again } = await runSerializable((tx) => move(tx, gate.workspaceId, id, type, parsed.data, look));
    if (!again) await log(gate.access, row, "UPDATE", { RECEIVED: "loan received", REPAID: `৳${parsed.data.amount} paid`, WAIVED: `৳${parsed.data.amount} let go by the lender` }[type]);
    return done(slug, id);
  } catch (e) {
    return refused(e);
  }
}

export async function receiveLoan(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  return moneyMove(slug, id, "RECEIVED", form);
}
export async function payDebt(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  return moneyMove(slug, id, "REPAID", form);
}
export async function waiveDebt(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  return moneyMove(slug, id, "WAIVED", form);
}

/** New dates for what is still to be paid. The amounts stay: time never adds to a debt. */
export async function moveInstalment(slug: string, instalmentId: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const parsed = z.object({ dueDay: day }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { dueDay } = parsed.data;
  if (dueDay < dhakaToday()) return { ok: false, error: "আজ বা সামনের তারিখ দিন", field: "dueDay" };
  try {
    const row = await runSerializable(async (tx) => {
      const x = await tx.debtInstallment.findFirst({ where: { id: instalmentId, workspaceId: gate.workspaceId, debt: { status: "OPEN" } }, include: { debt: { include: { installments: true } } } });
      if (!x) return no("কিস্তি পাওয়া যায়নি");
      const out = x.debt.installments.some((o) => (o.seq < x.seq && o.dueDay > dueDay) || (o.seq > x.seq && o.dueDay < dueDay));
      if (out) return no("কিস্তির তারিখগুলো পরপর থাকতে হবে। আগে পরের কিস্তির তারিখ সরান।");
      await tx.debtInstallment.update({ where: { id: x.id }, data: { dueDay } });
      return x.debt;
    });
    await log(gate.access, row, "UPDATE", `an instalment moved to ${dueDay}; the debt is the same`);
    return done(slug, row.id);
  } catch (e) {
    return refused(e);
  }
}

/** Before anything is owed. Afterwards only paying ends a debt. */
export async function cancelDebt(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const reason = z.string().trim().min(3).max(300).safeParse(form.get("reason"));
  if (!reason.success) return { ok: false, error: "কেন বাতিল, লিখুন", field: "reason" };
  try {
    const row = await runSerializable(async (tx) => {
      const n = await tx.debt.updateMany({ where: { id, workspaceId: gate.workspaceId, status: { in: ["DRAFT", "READY", "SIGNED"] } }, data: { status: "CANCELLED", closedDay: dhakaToday(), reason: reason.data } });
      if (!n.count) return no("চালু দেনা বাতিল হয় না, শোধ করতে হয়");
      await tx.contractDocument.updateMany({ where: { debtId: id, kind: "CONTRACT", status: { not: "SIGNED" } }, data: { status: "REPLACED" } });
      return tx.debt.findUniqueOrThrow({ where: { id } });
    });
    await log(gate.access, row, "UPDATE", `cancelled: ${reason.data}`);
    return done(slug, id);
  } catch (e) {
    return refused(e);
  }
}
