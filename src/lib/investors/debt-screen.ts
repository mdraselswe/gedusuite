import { prisma } from "@/lib/prisma";
import { variantFullName } from "@/lib/variants";
import { MURABAHA_STEPS, debtLeft, installmentState, nextStep } from "./debt";
import { movesOf } from "./debt-view";
import type { DocumentKind } from "./document";
import { fromPaisa, toPaisa } from "./paisa";

/** Debts as plain numbers for the screens. */
export async function debtRows(workspaceId: string, investorId?: string) {
  const rows = await prisma.debt.findMany({
    where: { workspaceId, ...(investorId ? { investorId } : {}) }, orderBy: { createdAt: "desc" },
    include: {
      investor: { select: { name: true } }, txns: { orderBy: [{ date: "asc" }, { createdAt: "asc" }] }, installments: { orderBy: { seq: "asc" } },
      productVariant: { select: { attributes: true, product: { select: { name: true } } } },
      documents: { orderBy: { createdAt: "desc" }, select: { id: true, kind: true, number: true, version: true, status: true, signedDay: true } },
    },
  });
  return rows.map((d) => {
    const total = toPaisa(d.amount.toString());
    const moves = movesOf(d.txns);
    const running = d.status === "OPEN" || d.status === "CLOSED";
    const plan = installmentState(d.installments.map((x) => ({ id: x.id, dueDay: x.dueDay, amount: toPaisa(x.amount.toString()) })), moves);
    return {
      id: d.id, number: d.number, kind: d.kind, status: d.status, investorId: d.investorId, lender: d.investor.name, note: d.note, reason: d.reason,
      amount: Number(d.amount), cost: d.cost === null ? null : Number(d.cost), profit: d.profit === null ? null : Number(d.profit),
      goods: d.productVariant ? variantFullName(d.productVariant.product.name, d.productVariant.attributes) : null,
      productVariantId: d.productVariantId, quantity: d.quantity,
      steps: MURABAHA_STEPS.map((step) => ({ step, day: d[step] })), next: d.kind === "MURABAHA" ? nextStep(d) : null,
      left: running ? fromPaisa(debtLeft(total, moves)) : 0,
      plan: plan.map((x) => ({ id: (x as { id?: string }).id!, dueDay: x.dueDay, amount: fromPaisa(x.amount), paid: fromPaisa(x.paid), left: fromPaisa(x.left) })),
      moves: d.txns.map((t) => ({ id: t.id, day: t.day, type: t.type, amount: Number(t.amount), method: t.method, note: t.note })),
      papers: d.documents.map((x) => ({ ...x, kind: x.kind as DocumentKind, personal: x.kind === "CONTRACT" })),
    };
  });
}
export type DebtRow = Awaited<ReturnType<typeof debtRows>>[number];

/** What goods can be bought on time: everything the shop stocks. */
export async function goodsList(workspaceId: string) {
  const rows = await prisma.productVariant.findMany({
    where: { product: { workspaceId } }, select: { id: true, attributes: true, product: { select: { name: true } } }, orderBy: { product: { name: "asc" } },
  });
  return rows.map((v) => ({ value: v.id, label: variantFullName(v.product.name, v.attributes) }));
}
