"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { failed } from "@/lib/form";
import { recordActivity } from "@/lib/activity";
import { dhakaDateField } from "@/lib/date-field";
import { dhakaDayKey } from "@/lib/dhaka-time";
import { refreshInventoryAlerts } from "@/lib/inventory";
import { round2 } from "@/lib/money";
import { queueResellerSync } from "@/lib/reseller-sync";
import { variantFullName } from "@/lib/variants";
import { batchAt, partOf, type Batches } from "@/lib/investors/batch-data";
import { COST_ENTITIES, batchCycle, batchProblems, costSources, freeToBuy, untouched } from "@/lib/investors/batch-cycle";
import { addDays, rateOf } from "@/lib/investors/contract-rules";
import { businessOf, nextPaperNumber, storePaper } from "@/lib/investors/documents";
import { USED_KEY, heldIn, investorGate, refused, sameAmount, type InvestorResult } from "@/lib/investors/gate";
import { ZERO, fromPaisa, minPaisa, sumPaisa, toPaisa } from "@/lib/investors/paisa";
import { exitPaper, receiptPaper } from "@/lib/investors/papers";
import { PoolRefused } from "@/lib/investors/pool-change";
import { assertCash, contractForCycle, dueCycle, poolTx, readPoolNow, writeCycle } from "@/lib/investors/pool-write";
import { schedule, termsOn, type TermsRow } from "@/lib/investors/settlement";

/**
 * Money on one batch of goods (ফেজ ১২): starting it, buying with it, what else
 * it may carry, and ending it. Its cycles close through settlements.ts and its
 * last payment through investment-pools.ts, the same as everybody's.
 */

const get = (f: FormData) => Object.fromEntries([...f.entries()].filter(([, v]) => typeof v === "string" && v !== ""));
const key = z.string().min(8).max(80);
const money = z.coerce.number().positive("টাকার অঙ্ক দিন").max(9_999_999_999).transform(round2);
const consent = z.string().trim().min(5, "কে, কবে, কীভাবে সম্মতি দিলেন লিখুন").max(500);
const gateFor = (slug: string) => investorGate(slug, "full", "batchEnabled");

const no = (message: string): never => {
  throw new PoolRefused(message);
};
function done(slug: string): InvestorResult {
  revalidatePath(`/${slug}`, "layout");
  return { ok: true };
}

const withInvestor = { include: { investor: { select: { name: true } }, terms: { orderBy: { createdAt: "asc" as const } } } };
async function batchContract(workspaceId: string, id: string, ...statuses: string[]) {
  const c = await prisma.investmentContract.findFirst({ where: { id, workspaceId, kind: "BATCH_MUDARABA" }, ...withInvestor });
  return c && statuses.includes(c.status) ? c : no("চুক্তিটি এই কাজের অবস্থায় নেই");
}
async function headFor(tx: Prisma.TransactionClient, c: Awaited<ReturnType<typeof batchContract>>, kind: string, letter: string, day: string) {
  return { number: await nextPaperNumber(tx, c.id, c.number, kind, letter), day, business: await businessOf(tx, c.workspaceId), investor: c.investor.name, contractNumber: c.number };
}

/** Held money becomes capital. Goods can be bought with it from this day. */
export async function startBatch(slug: string, contractId: string): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  try {
    const c = await batchContract(workspaceId, contractId, "SIGNED", "ACTIVE");
    const now = await readPoolNow(workspaceId);
    const today = now.books.today;
    if (c.endDay && today >= c.endDay) return no("চুক্তির মেয়াদ শেষ, নতুন টাকা খাটানো যাবে না");
    // Their loss stopped at the capital that was in, and the owners bore the rest.
    // More capital on the same contract would be handed that rest as well.
    const was = now.books.batches?.contracts.some((x) => x.id === contractId) ? batchAt(now.books.batches, contractId) : null;
    if (was && minPaisa(was.profit, was.accruedProfit) < -was.capital) {
      return no("এই চালানে লস তাঁর মূলধনের চেয়ে বেশি হয়ে গেছে, বাড়তি লস মালিকদের। এখানে নতুন টাকা নিলে সেই লস তাঁর ঘাড়ে পড়বে। আমানত ফেরত দিয়ে নতুন চুক্তি করুন।");
    }
    const held = await poolTx(now, async (tx) => {
      const amount = await heldIn(tx, workspaceId, contractId);
      if (amount <= 0) return no("খাটানোর মতো আমানত নেই");
      const before = await tx.investorTxn.findMany({ where: { contractId, type: "CAPITAL_IN" }, orderBy: { createdAt: "desc" } });
      const came = await tx.investorTxn.findMany({
        where: { contractId, type: { in: ["HELD_IN", "HELD_RETURNED"] }, ...(before.length ? { createdAt: { gt: before[0].createdAt } } : {}) }, orderBy: { createdAt: "asc" },
      });
      const dates = { startDay: c.startDay ?? today, endDay: c.endDay ?? addDays(today, c.termDays) };
      const capital = round2(before.reduce((s, t) => s + Number(t.amount), 0) + amount);
      await storePaper(tx, workspaceId, contractId, receiptPaper(await headFor(tx, c, "RECEIPT", "R", today), {
        batch: true, amount, capital, total: capital, signedBps: null, startsOn: today, endDay: dates.endDay, rate: rateOf(c), valuation: [],
        received: came.map((t) => ({ day: t.day, amount: t.type === "HELD_IN" ? Number(t.amount) : -Number(t.amount), method: t.type === "HELD_IN" ? t.method : "ফেরত দেওয়া" })),
        dates: schedule(dates, c.terms as TermsRow[]).map((x) => x.day).filter((x) => x > today),
      }));
      const at = new Date();
      await tx.investorTxn.create({
        data: { workspaceId, investorId: c.investorId, contractId, type: "CAPITAL_IN", amount, via: "HELD", date: at, dateHasTime: true, day: dhakaDayKey(at) },
      });
      await tx.investmentContract.update({ where: { id: contractId }, data: { status: "ACTIVE", ...dates } });
      return amount;
    });
    await recordActivity(gate.access, {
      action: "CREATE", entity: "InvestmentContract", entityId: contractId, entityLabel: c.number, summary: `৳${held} of ${c.investor.name} ready to buy goods under ${c.number}`,
    });
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

const BuySchema = z.object({
  productVariantId: z.string().min(1, "পণ্য বাছুন"), quantity: z.coerce.number().int("পূর্ণসংখ্যা দিন").min(1).max(1_000_000), unitCost: money,
  salePrice: money.optional(), supplierId: z.string().optional(), date: dhakaDateField, requestKey: key,
  expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "তারিখ দিন").optional(),
});

/** Goods, whose money they are, and the cash that left: all three or none. */
export async function buyForBatch(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = BuySchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    const again = await prisma.investmentLot.findUnique({ where: { requestKey: d.requestKey } });
    if (again) {
      const p = await prisma.purchase.findUniqueOrThrow({ where: { id: again.purchaseId }, select: { productVariantId: true, unitCost: true, quantity: true } });
      if (again.contractId !== contractId || p.productVariantId !== d.productVariantId) return { ok: false, error: USED_KEY };
      sameAmount(round2(Number(p.unitCost) * p.quantity), round2(d.unitCost * d.quantity));
      return done(slug);
    }
    const c = await batchContract(workspaceId, contractId, "ACTIVE");
    const variant = await prisma.productVariant.findFirst({
      where: { id: d.productVariantId, product: { workspaceId } }, select: { id: true, attributes: true, product: { select: { name: true } } },
    });
    if (!variant) return { ok: false, error: "পণ্যটি পাওয়া যায়নি", field: "productVariantId" };
    if (d.supplierId && !(await prisma.supplier.count({ where: { id: d.supplierId, workspaceId } }))) return { ok: false, error: "সরবরাহকারী পাওয়া যায়নি", field: "supplierId" };
    const now = await readPoolNow(workspaceId);
    const b = now.books.batches!;
    const cost = toPaisa(round2(d.unitCost * d.quantity));
    // Somebody else's batch money in the same purchase: each says how much.
    const others = [...form.entries()].flatMap(([k, v]) => (k.startsWith("with:") && Number(v) > 0 ? [{ id: k.slice(5), amount: toPaisa(round2(Number(v))) }] : []));
    const parts = [{ id: contractId, amount: cost - sumPaisa(others.map((o) => o.amount)) }, ...others];
    const day = dhakaDayKey(d.date.at);
    if (day > now.books.today) return { ok: false, error: "সামনের তারিখ দেওয়া যায় না", field: "date" };
    for (const p of parts) {
      const of = b.contracts.find((x) => x.id === p.id);
      if (!of || of.status !== "ACTIVE") return { ok: false, error: "সাথের চুক্তিটি চালু নেই" };
      if (day < of.startDay! || day > of.endDay!) return { ok: false, error: `${of.number}-এর টাকায় কেনা যায় ${of.startDay} থেকে ${of.endDay} পর্যন্ত`, field: "date" };
      if (p.amount <= ZERO) return { ok: false, error: "সাথের চুক্তির টাকা মোট দামের চেয়ে কম হতে হবে" };
      const free = freeToBuy(b, p.id);
      if (p.amount > free) return { ok: false, error: `${of.number}-এর কেনার মতো টাকা বাকি আছে ${fromPaisa(free).toFixed(2)}, লাগবে ${fromPaisa(p.amount).toFixed(2)}`, field: "quantity" };
    }
    const name = variantFullName(variant.product.name, variant.attributes);
    const purchaseId = await poolTx(now, async (tx) => {
      await assertCash(tx, now, fromPaisa(cost), 0, parts.map((p) => p.id));
      const p = await tx.purchase.create({
        data: {
          workspaceId, productVariantId: variant.id, supplierId: d.supplierId ?? null, quantity: d.quantity, unitCost: d.unitCost, salePrice: d.salePrice ?? null,
          date: d.date.at, dateHasTime: d.date.hasTime, expiryDate: d.expiryDate ? new Date(d.expiryDate) : null,
          lots: { create: parts.map((x, i) => ({ workspaceId, contractId: x.id, amount: fromPaisa(x.amount), requestKey: i ? null : d.requestKey })) },
          treasuryEntry: {
            create: { workspaceId, type: "OUT", amount: fromPaisa(cost), source: `Product purchase: ${name}`, note: `${c.number} · চালানের মাল`, date: d.date.at, dateHasTime: d.date.hasTime },
          },
        },
      });
      return p.id;
    });
    await refreshInventoryAlerts(workspaceId);
    queueResellerSync(workspaceId);
    await recordActivity(gate.access, {
      action: "CREATE", entity: "InvestmentLot", entityId: purchaseId, entityLabel: name, summary: `Bought ${d.quantity} × ${name} at ৳${d.unitCost} each with ${c.number}'s money`,
    });
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

/** Undo goods typed in by mistake, while not one piece of them has moved. */
export async function removeLot(slug: string, contractId: string, purchaseId: string): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  try {
    const c = await batchContract(workspaceId, contractId, "ACTIVE");
    const now = await readPoolNow(workspaceId);
    const b = now.books.batches!;
    if (!b.lots.some((l) => l.contractId === contractId && l.purchaseId === purchaseId)) return { ok: false, error: "এই চালানে মালটি নেই" };
    if (!(await untouched(b, purchaseId))) return { ok: false, error: "এই মাল থেকে বের হয়েছে, বা এর হিসাব বন্ধ হয়েছে। আর সরানো যায় না।" };
    await poolTx(now, async (tx) => {
      await tx.investmentLot.deleteMany({ where: { workspaceId, purchaseId } });
      await tx.treasuryEntry.deleteMany({ where: { workspaceId, purchaseId } });
      await tx.purchase.delete({ where: { id: purchaseId } });
    });
    await refreshInventoryAlerts(workspaceId);
    queueResellerSync(workspaceId);
    await recordActivity(gate.access, {
      action: "DELETE", entity: "InvestmentLot", entityId: purchaseId, entityLabel: b.names.get(purchaseId) ?? "", summary: `Purchase under ${c.number} removed, its cash back in the treasury`,
    });
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

const CostSchema = z.object({ source: z.string().min(3, "কোন খরচ বাছুন"), amount: money, note: z.string().trim().min(3, "চুক্তির কোন শর্তে ধরা হলো লিখুন").max(300), requestKey: key });

/** Part of a cost already in the books, carried by this batch because its contract says so. */
export async function addBatchCost(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = CostSchema.safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  const [entity, entityId] = d.source.split(":");
  if (!COST_ENTITIES.includes(entity as "BOOST") || !entityId) return { ok: false, error: "খরচটি পাওয়া যায়নি", field: "source" };
  try {
    const again = await prisma.investmentCostLink.findUnique({ where: { requestKey: d.requestKey } });
    if (again) {
      if (again.contractId !== contractId || again.kind !== "COST") return { ok: false, error: USED_KEY };
      sameAmount(again.amount, d.amount);
      return done(slug);
    }
    const c = await batchContract(workspaceId, contractId, "ACTIVE");
    const now = await readPoolNow(workspaceId);
    const source = (await costSources(workspaceId, c.startDay)).find((s) => s.entity === entity && s.id === entityId);
    if (!source) return { ok: false, error: "চালান শুরুর পরের কোনো খরচ বাছুন", field: "source" };
    if (d.amount > source.left) return { ok: false, error: `এই খরচের ${source.left.toFixed(2)} এখনো কোনো চালানে ধরা হয়নি, এর বেশি নয়`, field: "amount" };
    // A closed cycle keeps its figures, so what comes late is the open one's.
    const closed = await prisma.investmentSettlement.count({ where: { contractId, asOfDay: { gte: source.day } } });
    // The stamp covers these rows, so two of them can't both take the last of it.
    const row = await poolTx(now, (tx) => tx.investmentCostLink.create({
      data: { workspaceId, contractId, kind: "COST", day: closed ? now.books.today : source.day, amount: d.amount, entity, entityId, note: d.note, requestKey: d.requestKey },
    }));
    await recordActivity(gate.access, { action: "CREATE", entity: "InvestmentCostLink", entityId: row.id, entityLabel: c.number, summary: `৳${d.amount} of "${source.label}" charged to ${c.number}` });
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

/** A loss that was the business's own fault: the batch is made whole, the owners bear it. */
export async function coverNegligence(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = z.object({ amount: money, note: z.string().trim().min(5, "কী হয়েছিল লিখুন").max(300), requestKey: key }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    const again = await prisma.investmentCostLink.findUnique({ where: { requestKey: d.requestKey } });
    if (again) {
      if (again.contractId !== contractId || again.kind !== "NEGLIGENCE") return { ok: false, error: USED_KEY };
      sameAmount(again.amount, d.amount);
      return done(slug);
    }
    const c = await batchContract(workspaceId, contractId, "ACTIVE");
    const now = await readPoolNow(workspaceId);
    const lines = batchAt(now.books.batches!, contractId).lines;
    // Sold goods' own price is no loss; everything else that came off could be.
    const lost = -sumPaisa(lines.filter((l) => !["batchSales", "batchGoods", "batchLeftover"].includes(l.key)).map((l) => l.amount));
    const most = lost > ZERO ? fromPaisa(lost) : 0;
    if (d.amount > most) return { ok: false, error: `এই চালানে পুষিয়ে দেওয়ার মতো লস বা খরচ আছে ${most.toFixed(2)}`, field: "amount" };
    const row = await poolTx(now, (tx) => tx.investmentCostLink.create({
      data: { workspaceId, contractId, kind: "NEGLIGENCE", day: now.books.today, amount: d.amount, note: d.note, requestKey: d.requestKey },
    }));
    await recordActivity(gate.access, { action: "CREATE", entity: "InvestmentCostLink", entityId: row.id, entityLabel: c.number, summary: `৳${d.amount} of loss under ${c.number} borne by the owners` });
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

export async function removeBatchCost(slug: string, contractId: string, id: string): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  try {
    const c = await batchContract(workspaceId, contractId, "ACTIVE");
    const now = await readPoolNow(workspaceId);
    const row = now.books.batches!.costs.find((x) => x.id === id && x.contractId === contractId);
    if (!row) return { ok: false, error: "খরচটি পাওয়া যায়নি" };
    if (await prisma.investmentSettlement.count({ where: { contractId, asOfDay: { gte: row.day } } })) return { ok: false, error: "এই খরচসহ হিসাব বন্ধ হয়ে গেছে, আর সরানো যায় না" };
    await poolTx(now, (tx) => tx.investmentCostLink.delete({ where: { id } }));
    await recordActivity(gate.access, { action: "DELETE", entity: "InvestmentCostLink", entityId: id, entityLabel: c.number, summary: `৳${Number(row.amount)} no longer charged to ${c.number}` });
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

/** What the business pays over cost for goods still there. Every one needs a price agreed that day. */
function leftoverGain(b: Batches, contractId: string, form: FormData): bigint {
  let gain = ZERO;
  for (const g of batchAt(b, contractId).goods) {
    if (!g.result.left) continue;
    const typed = Number(form.get(`price:${g.purchaseId}`));
    if (!(typed > 0)) return no(`${b.names.get(g.purchaseId)}: ${g.result.left}টি রয়ে গেছে। ব্যবসা প্রতিটি আজ কত দামে কিনে নিচ্ছে লিখুন।`);
    const unit = toPaisa(b.purchases.find((p) => p.id === g.purchaseId)!.unitCost.toString());
    gain += partOf(b, contractId, g.purchaseId, BigInt(g.result.left) * (toPaisa(round2(typed)) - unit));
  }
  return gain;
}

/** The last statement, the price of what is left, and what they are owed: fixed together. */
export async function endBatch(slug: string, contractId: string, form: FormData): Promise<InvestorResult> {
  const gate = await gateFor(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = z.object({ consent, requestKey: key }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  try {
    const c = await batchContract(workspaceId, contractId, "ACTIVE");
    const now = await readPoolNow(workspaceId);
    const b = now.books.batches!;
    const today = now.books.today;
    if ((await prisma.$transaction((tx) => heldIn(tx, workspaceId, contractId))) > 0) return no("আগে আমানতের টাকা ফেরত দিন বা খাটান");
    const problems = await batchProblems(b, contractId);
    if (problems.length) return no(problems.map((p) => p.message + (p.items ? ` ${p.items.slice(0, 5).join("; ")}` : "")).join("\n"));
    const { running } = batchAt(b, contractId);
    if (running.size) return no(`এই চালানের ${running.size}টি অর্ডার এখনো শেষ হয়নি। সব মীমাংসা হলে চালান শেষ করা যাবে।`);
    const forCycle = (await contractForCycle(workspaceId, contractId))!;
    const { next, last, late } = dueCycle(forCycle, today);
    if (late) return no(`আগে ${next!.day} তারিখের হিসাব বন্ধ করুন`);
    const extra = leftoverGain(b, contractId, form);
    const terms = next?.terms ?? (forCycle.terms.at(-1) as TermsRow);
    const f = batchCycle(b, forCycle, today, { payoutDay: true, terms, extra });
    const at = batchAt(b, contractId, today, today, { extra });
    const value = fromPaisa(at.value);
    await poolTx(now, async (tx) => {
      if (!last || last.asOfDay !== today || toPaisa(last.entitled.toString()) !== f.entitled) {
        const s = await writeCycle(tx, forCycle, today, f, { payoutDay: true, mode: terms.payoutMode, userId: gate.access.userId });
        // They have agreed to the price of what was left, and with it to the figures.
        await tx.settlementAck.create({
          data: {
            workspaceId, settlementId: s.id, atPayment: true, sentVia: "", sentTo: c.investor.name, sentDay: today, sentRef: "",
            disputeDays: terms.disputeDays, answer: "ACCEPTED", answerDay: today, answerVia: parsed.data.consent, recordedById: gate.access.userId,
          },
        });
      }
      const parts = { value, profitPart: fromPaisa(at.undrawn), capitalPart: fromPaisa(at.left) };
      await storePaper(tx, workspaceId, contractId, exitPaper(await headFor(tx, c, "EXIT", "E", today), {
        ...parts, put: fromPaisa(at.capital), received: fromPaisa(at.taken), worth: value, result: fromPaisa(at.total), route: "CASH", payWithin: termsOn(c.terms, today).exitPayWithinDays, partial: false, batch: true,
      }));
      await tx.investorExit.create({
        data: { workspaceId, contractId, status: "PAYING", route: "CASH", noticeDay: today, readyDay: today, valueDay: today, reason: parsed.data.consent, ...parts, entitledAtValue: fromPaisa(at.total) },
      });
      await tx.investmentContract.update({ where: { id: contractId }, data: { status: "EXITING", frozenEntitled: fromPaisa(at.total) } });
    });
    await recordActivity(gate.access, { action: "UPDATE", entity: "InvestmentContract", entityId: contractId, entityLabel: c.number, summary: `${c.number}: batch ended, ৳${value} owed to ${c.investor.name}` });
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}
