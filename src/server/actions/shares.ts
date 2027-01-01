"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { WorkspaceAccess } from "@/lib/authz";
import { failed, type ActionFailure } from "@/lib/form";
import { recordActivity } from "@/lib/activity";
import { supplierDueTotal, treasuryBalance } from "@/lib/finance";
import { dhakaToday } from "@/lib/dhaka-time";
import { round2 } from "@/lib/money";
import { runSerializable } from "@/lib/tx";
import { addDays } from "@/lib/investors/contract-rules";
import { investorGate, refused, type InvestorResult } from "@/lib/investors/gate";
import { extraHoldings } from "@/lib/investors/extra-holdings";
import { investorEarmark } from "@/lib/investors/owner-view";
import { shareMoves } from "@/lib/investors/owner-shares";
import { ZERO, fromPaisa, maxPaisa, minPaisa, toPaisa } from "@/lib/investors/paisa";
import { PoolRefused, type PoolChange } from "@/lib/investors/pool-change";
import { checksFrom } from "@/lib/investors/pool-checks";
import { assertCash, planPeriod, poolTx, readPoolNow, writePeriod } from "@/lib/investors/pool-write";
import {
  SharesRefused, holdingsNow, issueQuote, offerProblem, openingShares, totalShares, type Holdings,
} from "@/lib/investors/shares";
import { PRIOR_PROFIT, assertInvestorCap, eventEffect, settlePrior, settleSold, sharesRule, writeLine } from "@/lib/investors/share-write";

/**
 * Company shares (৩.১৩). Only an owner of the workspace writes here: these
 * lines say who the business belongs to.
 */

const get = (f: FormData) => Object.fromEntries([...f.entries()].filter(([, v]) => typeof v === "string"));
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "তারিখ দিন");
const words = (max: number) => z.string().trim().max(max).optional().or(z.literal(""));
const amount = z.coerce.number().min(0).max(9_999_999_999).transform(round2);
const whole = z.coerce.number().int("পূর্ণসংখ্যা দিন").min(1, "অন্তত ১টি share").max(2_000_000_000);

async function ownerGate(slug: string): Promise<{ ok: true; access: WorkspaceAccess; workspaceId: string } | ActionFailure> {
  const gate = await investorGate(slug, "full", "sharesEnabled");
  if (gate.ok && gate.access.role !== "OWNER") return { ok: false, error: "মালিকানা শুধু OWNER বদলাতে পারেন" };
  return gate;
}
const done = (slug: string, id?: string): InvestorResult => {
  revalidatePath(`/${slug}`, "layout");
  return { ok: true, id };
};
const log = (access: WorkspaceAccess, entity: "ShareEvent" | "ShareOffer", id: string, label: string, summary: string) =>
  recordActivity(access, { action: "CREATE", entity, entityId: id, entityLabel: label, summary });

/** Write down who owns the company today, from the percentages in use. */
export async function openShares(slug: string, form: FormData): Promise<InvestorResult> {
  const gate = await ownerGate(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = z.object({ reason: z.string().trim().min(5, "সবাই কবে, কীভাবে মেনে নিলেন লিখুন").max(500) }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  try {
    const now = await readPoolNow(workspaceId);
    await poolTx(now, async (tx) => {
      if (await tx.shareEvent.count({ where: { workspaceId, status: "CONFIRMED" } })) throw new SharesRefused("শুরুর share আগেই বসানো হয়েছে");
      const partners = await tx.partner.findMany({
        where: { workspaceId, profitSharePercent: { gt: 0 } }, include: { user: { select: { name: true, email: true } } }, orderBy: { createdAt: "asc" },
      });
      const split = openingShares(partners.map((p) => ({ id: p.id, percent: Number(p.profitSharePercent) })));
      for (const p of partners) {
        const has = await tx.shareholder.findUnique({ where: { partnerId: p.id } });
        const holder = has ?? (await tx.shareholder.create({ data: { workspaceId, partnerId: p.id, name: p.user.name ?? p.user.email } }));
        await writeLine(tx, workspaceId, {
          kind: "OPENING", day: now.books.today, userId: gate.access.userId, toId: holder.id, shares: Number(split.get(p.id)!), amount: 0, reason: parsed.data.reason,
        });
      }
    });
    await log(gate.access, "ShareEvent", workspaceId, "শুরু", "Ownership written down as company shares");
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

const DraftSchema = z.object({
  kind: z.enum(["ISSUE", "TRANSFER", "BUYBACK"]),
  /** A shareholder's id, or partner:… / investor:… / new. */
  to: words(80), newName: words(120), newPhone: words(40),
  fromId: words(60), shares: whole.optional(), amount,
  companyValue: amount.optional(), promised: amount.optional(),
  priorProfit: z.enum(PRIOR_PROFIT).optional(),
  docNumber: words(80), docDay: day.optional().or(z.literal("")), reason: words(500),
});

/** Who is getting the shares: somebody already in the ledger, or a new line in it. */
async function receiver(tx: Prisma.TransactionClient, workspaceId: string, to: string, name: string, phone: string): Promise<string> {
  const [kind, id] = to.split(":");
  if (kind === "partner" && id) {
    const p = await tx.partner.findFirst({ where: { id, workspaceId }, include: { user: { select: { name: true, email: true } }, shareholder: true } });
    if (!p) throw new SharesRefused("পার্টনার পাওয়া যায়নি");
    return (p.shareholder ?? (await tx.shareholder.create({ data: { workspaceId, partnerId: p.id, name: p.user.name ?? p.user.email } }))).id;
  }
  if (kind === "investor" && id) {
    const x = await tx.investor.findFirst({ where: { id, workspaceId }, include: { shareholder: true } });
    if (!x) throw new SharesRefused("Investor পাওয়া যায়নি");
    return (x.shareholder ?? (await tx.shareholder.create({ data: { workspaceId, investorId: x.id, name: x.name, phone: x.phone } }))).id;
  }
  if (to === "new") {
    if (!name) throw new SharesRefused("নতুন মালিকের নাম দিন");
    return (await tx.shareholder.create({ data: { workspaceId, name, phone: phone || null } })).id;
  }
  const h = await tx.shareholder.findFirst({ where: { id: to || "-", workspaceId }, select: { id: true } });
  if (!h) throw new SharesRefused("কে পাবেন, বাছুন");
  return h.id;
}

/** A draft changes nobody's ownership; it only holds the figures to be agreed. */
export async function saveShareDraft(slug: string, form: FormData): Promise<InvestorResult> {
  const gate = await ownerGate(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = DraftSchema.safeParse(Object.fromEntries(Object.entries(get(form)).filter(([, v]) => v !== "")));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  try {
    const moves = await shareMoves(prisma, workspaceId);
    const held = holdingsNow(moves);
    let shares = d.shares ?? 0;
    let cost = d.amount;
    if (d.kind === "ISSUE") {
      if (!d.companyValue) return { ok: false, error: "টাকা আসার আগে কোম্পানির মূল্য কত, লিখুন", field: "companyValue" };
      const q = issueQuote(toPaisa(d.amount), toPaisa(d.companyValue), totalShares(held));
      shares = Number(q.shares);
      cost = fromPaisa(q.cost);
    } else {
      if (!shares) return { ok: false, error: "কতটি share", field: "shares" };
      const has = held.get(d.fromId ?? "") ?? ZERO;
      if (has < BigInt(shares)) return { ok: false, error: `তাঁর আছে ${has}টি share`, field: "shares" };
      if (d.kind === "BUYBACK" && !(cost > 0)) return { ok: false, error: "কত টাকায় কিনছেন, লিখুন", field: "amount" };
      if (cost === 0 && !d.reason) return { ok: false, error: "টাকা ছাড়া দিলে কারণ লিখুন, যেমন \"উত্তরাধিকার\" বা \"উপহার\"", field: "reason" };
      if (d.priorProfit !== "IN_PRICE" && d.priorProfit !== "OWED") {
        return { ok: false, error: "বিক্রেতার না-তোলা লাভ দামের ভেতরে, নাকি আলাদা পাবেন, বাছুন", field: "priorProfit" };
      }
    }
    const id = await prisma.$transaction(async (tx) => {
      const toId = d.kind === "BUYBACK" ? null : await receiver(tx, workspaceId, d.to ?? "", d.newName ?? "", d.newPhone ?? "");
      if (toId && toId === d.fromId) throw new SharesRefused("নিজেকে share দেওয়া যায় না");
      assertInvestorCap(moves, { kind: d.kind, fromId: d.kind === "ISSUE" ? null : (d.fromId ?? null), toId, shares: BigInt(shares) }, cost);
      const row = await tx.shareEvent.create({
        data: {
          workspaceId, kind: d.kind, shares, amount: cost, toId, fromId: d.kind === "ISSUE" ? null : d.fromId,
          companyValue: d.kind === "ISSUE" ? d.companyValue : null, promised: d.kind === "ISSUE" ? (d.promised ?? null) : null,
          priorProfit: d.priorProfit ?? "IN_PRICE",
          docNumber: d.docNumber || null, docDay: d.docDay || null, reason: d.reason || null,
        },
      });
      return row.id;
    });
    return done(slug, id);
  } catch (e) {
    return refused(e);
  }
}

export async function cancelShareDraft(slug: string, id: string): Promise<InvestorResult> {
  const gate = await ownerGate(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  try {
    // A draft was never in the ledger, and nor was somebody only it had named.
    await runSerializable(async (tx) => {
      const ev = await tx.shareEvent.findFirst({ where: { id, workspaceId, status: "DRAFT" } });
      if (!ev) throw new SharesRefused("নিশ্চিত হওয়া ঘটনা বাতিল হয় না। ভুল হলে উল্টো ঘটনা লিখুন।");
      await tx.shareEvent.delete({ where: { id } });
      await tx.shareholder.deleteMany({
        where: {
          id: ev.toId ?? "-", workspaceId, partnerId: null, investorId: null,
          given: { none: {} }, received: { none: {} }, payouts: { none: {} }, offers: { none: {} },
        },
      });
    });
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

/**
 * The money and the shares, together and once. With a pool open, money coming
 * in or going out also means a new ratio, at book value and never at what the
 * company was said to be worth.
 */
export async function confirmShareEvent(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  const gate = await ownerGate(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = z.object({ docNumber: words(80), docDay: day.optional().or(z.literal("")), controlOk: z.string().optional(), consent: words(500) }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  try {
    const ev = await prisma.shareEvent.findFirst({ where: { id, workspaceId, status: "DRAFT" }, include: { from: true, to: true } });
    if (!ev) return { ok: false, error: "খসড়াটি আর নেই, হয়তো আগেই নিশ্চিত হয়েছে" };
    const docNumber = parsed.data.docNumber || ev.docNumber;
    const docDay = parsed.data.docDay || ev.docDay;
    if (!docNumber || !docDay) return { ok: false, error: "দলিলের নম্বর ও তারিখ ছাড়া এটা খসড়াই থাকবে, মালিকানায় ধরা হবে না" };
    const today = dhakaToday();
    if (docDay > today) return { ok: false, error: "দলিলের তারিখ সামনের দিনের হতে পারে না", field: "docDay" };

    const cost = Number(ev.amount);
    const { before } = await eventEffect(
      workspaceId, { kind: ev.kind, fromId: ev.fromId, toId: ev.toId, shares: BigInt(ev.shares) }, !!parsed.data.controlOk,
    );
    if (ev.kind === "ISSUE") {
      const q = issueQuote(toPaisa(cost), toPaisa(ev.companyValue!.toString()), totalShares(before));
      if (Number(q.shares) !== ev.shares) return { ok: false, error: "খসড়ার পর মোট share বদলে গেছে। খসড়াটি বাতিল করে নতুন করে বানান।" };
    }
    if (ev.kind === "TRANSFER") await assertOffered(workspaceId, ev, before, today);
    const way = (ev.priorProfit ?? "OWED") as "IN_PRICE" | "OWED";
    const sold = ev.kind === "TRANSFER" || ev.kind === "BUYBACK"
      ? await settleSold(workspaceId, { kind: ev.kind, fromId: ev.fromId!, toId: ev.toId, shares: ev.shares }, way) : null;
    if (ev.kind === "BUYBACK" && sold!.total > cost) {
      return { ok: false, error: `তাঁর না-তোলা লাভই ${sold!.total.toFixed(2)}, আর দাম ${cost.toFixed(2)}। লাভ দামের ভেতরে হলে দাম এর কম হয় না।` };
    }
    const prior = { way, ...(sold ? { settled: sold.settled, total: sold.total } : await settlePrior(workspaceId, way)) };

    const pays = ev.kind !== "TRANSFER";
    let now = await readPoolNow(workspaceId);
    let plan: Awaited<ReturnType<typeof planPeriod>> | null = null;
    let asCapital = 0;
    if (pays && now.view) {
      if (!parsed.data.consent) return { ok: false, error: "পুলে investor আছেন। নতুন অনুপাতে সবার সম্মতি লিখুন।", field: "consent" };
      plan = await planPeriod(workspaceId, checksFrom(form), ev.kind === "ISSUE" ? "নতুন share দেওয়া" : "Share ফেরত কেনা", (x): PoolChange[] => {
        // The part of the price that was undrawn profit was never capital.
        const profit = minPaisa(toPaisa(sold?.total ?? 0), maxPaisa(x.view!.standing.owners.undrawn, ZERO));
        asCapital = fromPaisa(profit);
        return [
          ...(profit > ZERO ? [{ kind: "OWNERS_CAPITALISE" as const, amount: profit }] : []),
          { kind: ev.kind === "ISSUE" ? "OWNERS_IN" : "OWNERS_OUT", amount: toPaisa(cost) },
        ];
      });
      now = plan.now;
    }
    if (ev.kind === "BUYBACK") await assertMayBuyBack(workspaceId, cost, way === "OWED" ? Math.max(0, sold!.undrawn) : 0);

    await poolTx(now, async (tx) => {
      const line = await writeLine(tx, workspaceId, {
        kind: ev.kind, day: today, userId: gate.access.userId, fromId: ev.fromId, toId: ev.toId, shares: ev.shares, amount: cost,
        companyValue: ev.companyValue === null ? null : Number(ev.companyValue), docNumber, docDay, reason: ev.reason, prior,
      }, ev.id);
      if (!pays) return;
      const holder = (ev.to ?? ev.from)!;
      const partnerTxnId = await moveMoney(tx, workspaceId, holder, ev.kind === "ISSUE" ? "IN" : "OUT", cost, line);
      if (!plan) return;
      if (ev.kind === "BUYBACK") await assertCash(tx, plan.now, cost);
      const { poolId, periodId } = await writePeriod(tx, plan);
      if (asCapital > 0) {
        await tx.ownerCapitalEvent.create({
          data: { workspaceId, poolId, periodId, kind: "CAPITALISE", amount: asCapital, day: today, consent: parsed.data.consent! },
        });
      }
      await tx.ownerCapitalEvent.create({
        data: {
          workspaceId, poolId, periodId, kind: ev.kind === "ISSUE" ? "IN" : "OUT", amount: cost, day: today,
          consent: parsed.data.consent!, partnerId: holder.partnerId, partnerTxnId,
        },
      });
    });
    const who = [ev.from?.name, ev.to?.name].filter(Boolean).join(" → ");
    await log(gate.access, "ShareEvent", ev.id, who, `${ev.kind}: ${ev.shares} shares, ৳${cost} (${who})`);
    return done(slug);
  } catch (e) {
    return refused(e);
  }
}

/** Money for shares, in the partner's own ledger too when they have one. */
async function moveMoney(
  tx: Prisma.TransactionClient, workspaceId: string, holder: { name: string; partnerId: string | null }, way: "IN" | "OUT", sum: number, shareEventId: string,
): Promise<string | null> {
  const at = new Date();
  const entry = {
    workspaceId, type: way, amount: sum, partnerId: holder.partnerId, shareEventId, date: at, dateHasTime: true,
    source: way === "IN" ? `Share — ${holder.name}` : `Share buyback — ${holder.name}`, note: way === "IN" ? "নতুন share-এর টাকা" : "Share ফেরত কেনা",
  };
  if (!holder.partnerId) {
    await tx.treasuryEntry.create({ data: entry });
    return null;
  }
  const txn = await tx.partnerTxn.create({
    data: {
      workspaceId, partnerId: holder.partnerId, amount: sum, date: at, dateHasTime: true,
      type: way === "IN" ? "DEPOSIT_TO_TREASURY" : "WITHDRAWAL", purpose: entry.note,
    },
  });
  await tx.treasuryEntry.create({ data: { ...entry, partnerTxnId: txn.id } });
  return txn.id;
}

/** Never with an investor's money, nor with what a supplier or lender is owed. */
async function assertMayBuyBack(workspaceId: string, cost: number, sellerProfit: number) {
  const [treasury, earmark, suppliers, extra] = await Promise.all([
    treasuryBalance(workspaceId), investorEarmark(workspaceId), supplierDueTotal(workspaceId), extraHoldings(workspaceId),
  ]);
  const free = round2(treasury - earmark.total - suppliers - (extra.debts ?? 0) - Math.max(0, (extra.batchInvestors ?? 0) - earmark.batch) - sellerProfit);
  if (free < cost) {
    throw new PoolRefused(`দেনা, বিক্রেতার না-তোলা লাভ আর investor-দের টাকা বাদে ট্রেজারিতে আছে ${Math.max(0, free).toFixed(2)}। এর বেশি দামে share ফেরত কেনা যাবে না।`);
  }
}

async function assertOffered(workspaceId: string, ev: { fromId: string | null; toId: string | null; shares: number; amount: unknown }, held: Holdings, today: string) {
  const offers = await prisma.shareOffer.findMany({ where: { workspaceId, sellerId: ev.fromId!, closed: false } });
  const problem = offerProblem({
    holders: [...held].filter(([, n]) => n > ZERO).map(([id]) => id), sellerId: ev.fromId!, toId: ev.toId!, shares: ev.shares, price: Number(ev.amount), today,
    offers: offers.map((o) => ({ ...o, answers: o.answers as Record<string, { yes: boolean }> })),
  });
  if (problem) throw new SharesRefused(problem);
}

// ── Offering shares to the other owners first ───────────────────────

export async function makeShareOffer(slug: string, form: FormData): Promise<InvestorResult> {
  const gate = await ownerGate(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = z.object({ sellerId: z.string().min(1, "কে বেচবেন"), shares: whole, price: amount, days: z.coerce.number().int().min(7, "অন্তত ৭ দিন").max(180) }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const d = parsed.data;
  const has = holdingsNow(await shareMoves(prisma, workspaceId)).get(d.sellerId) ?? ZERO;
  if (has < BigInt(d.shares)) return { ok: false, error: `তাঁর আছে ${has}টি share`, field: "shares" };
  const today = dhakaToday();
  const o = await prisma.shareOffer.create({ data: { workspaceId, sellerId: d.sellerId, shares: d.shares, price: d.price, day: today, untilDay: addDays(today, d.days) } });
  await log(gate.access, "ShareOffer", o.id, `${d.shares}`, `${d.shares} shares offered to the other owners at ৳${d.price}`);
  return done(slug, o.id);
}

export async function answerShareOffer(slug: string, offerId: string, form: FormData): Promise<InvestorResult> {
  const gate = await ownerGate(slug);
  if (!gate.ok) return gate;
  const parsed = z.object({ holderId: z.string().min(1, "কে উত্তর দিলেন"), answer: z.enum(["YES", "NO"]), how: z.string().trim().min(3, "কীভাবে জানালেন").max(200) }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { holderId, answer, how } = parsed.data;
  const o = await prisma.shareOffer.findFirst({ where: { id: offerId, workspaceId: gate.workspaceId, closed: false } });
  if (!o || holderId === o.sellerId) return { ok: false, error: "প্রস্তাবটি পাওয়া যায়নি" };
  if (!(await prisma.shareholder.count({ where: { id: holderId, workspaceId: gate.workspaceId } }))) return { ok: false, error: "মালিক পাওয়া যায়নি" };
  await prisma.shareOffer.update({
    where: { id: o.id }, data: { answers: { ...(o.answers as object), [holderId]: { yes: answer === "YES", how, day: dhakaToday() } } },
  });
  return done(slug);
}

export async function closeShareOffer(slug: string, offerId: string): Promise<InvestorResult> {
  const gate = await ownerGate(slug);
  if (!gate.ok) return gate;
  await prisma.shareOffer.updateMany({ where: { id: offerId, workspaceId: gate.workspaceId }, data: { closed: true } });
  return done(slug);
}

/** A name, a phone, or the login they have since been given. */
export async function saveShareholder(slug: string, id: string, form: FormData): Promise<InvestorResult> {
  const gate = await ownerGate(slug);
  if (!gate.ok) return gate;
  const { workspaceId } = gate;
  const parsed = z.object({ name: z.string().trim().min(1, "নাম দিন").max(120), phone: words(40), partnerId: words(60) }).safeParse(get(form));
  if (!parsed.success) return failed(parsed.error);
  const { name, phone, partnerId } = parsed.data;
  if (partnerId && !(await prisma.partner.count({ where: { id: partnerId, workspaceId, shareholder: null } }))) {
    return { ok: false, error: "এই পার্টনার অন্য মালিকের সাথে যুক্ত", field: "partnerId" };
  }
  try {
    const n = await prisma.shareholder.updateMany({ where: { id, workspaceId }, data: { name, phone: phone || null, ...(partnerId ? { partnerId } : {}) } });
    if (!n.count) return { ok: false, error: "মালিক পাওয়া যায়নি" };
  } catch (e) {
    return refused(e);
  }
  if (await sharesRule(workspaceId)) await recordActivity(gate.access, { action: "UPDATE", entity: "ShareEvent", entityId: id, entityLabel: name, summary: `Shareholder ${name} edited` });
  return done(slug);
}
