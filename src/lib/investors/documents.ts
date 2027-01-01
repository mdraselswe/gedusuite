import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt, encrypt } from "@/lib/crypto";
import { parsePrintProfile } from "@/lib/print-profile";
import { contractDocument, type ContractPaper } from "./contract-document";
import { rateOf, type TermSettings } from "./contract-rules";
import { withoutPersonal, type Business, type Doc } from "./document";
import { sumPaisa, toPaisa } from "./paisa";
import { grossValuation, poolSettingsOf, ownersThere } from "./pool-data";
import { valuationLines } from "./pool-valuation";
import type { PoolNowData } from "./pool-write";
import { assertOwnKey } from "./secrets";

/** Keeping papers: what was locked is stored whole, encrypted, and only ever read back. */

type Db = Prisma.TransactionClient | typeof prisma;

export function openPaper(bodyEnc: string): Doc | null {
  try {
    const doc = JSON.parse(decrypt(bodyEnc) ?? "null") as Doc | null;
    return doc?.v === 1 ? doc : null;
  } catch {
    return null;
  }
}

/** The business as its last contract named it, or as much as the shop's settings know. */
export async function businessOf(db: Db, workspaceId: string): Promise<Business> {
  const [last, ws] = [
    await db.contractDocument.findFirst({ where: { workspaceId, kind: "CONTRACT" }, orderBy: { createdAt: "desc" }, select: { bodyEnc: true } }),
    await db.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { name: true, logoUrl: true, printProfile: true } }),
  ];
  const was = last && openPaper(last.bodyEnc)?.business;
  return {
    name: was?.name || ws.name, logoUrl: ws.logoUrl, address: was?.address ?? "",
    phone: was?.phone || (parsePrintProfile(ws.printProfile).whatsapp ?? ""), signer: was?.signer ?? "", signerRole: was?.signerRole ?? "",
  };
}

const read = (v: string | null) => (v ? decrypt(v) : null);

/** Everything the contract's text is written from, as things stand today. */
export async function contractPaper(
  now: PoolNowData, contractId: string, o: { business: Business; plannedDay?: string },
): Promise<ContractPaper | null> {
  const c = await prisma.investmentContract.findFirst({
    where: { id: contractId, workspaceId: now.workspaceId },
    include: { investor: true, terms: { orderBy: { createdAt: "asc" }, take: 1 }, documents: { where: { kind: "CONTRACT" }, select: { version: true } } },
  });
  if (!c) return null;
  const [ws, replaces] = await Promise.all([
    prisma.workspace.findUniqueOrThrow({ where: { id: now.workspaceId }, select: { poolSettings: true } }),
    c.replacesId ? prisma.investmentContract.findFirst({ where: { id: c.replacesId, workspaceId: now.workspaceId }, select: { number: true } }) : null,
  ]);
  const input = grossValuation(now.books, now.extra);
  const view = now.view;
  if (view) {
    input.investorUndrawn = Number(sumPaisa([...view.standing.contracts.values()].map((x) => x.undrawn))) / 100;
    input.ownersUndrawn = Number(view.standing.owners.undrawn) / 100;
  }
  const { lines, total } = valuationLines(input);
  const others = view
    ? sumPaisa(view.parts.filter((p) => p.contractId !== c.replacesId && p.contractId !== c.id).map((p) => view.standing.contracts.get(p.contractId)!.capital))
    : BigInt(0);
  const inPool = view ? sumPaisa(view.parts.map((p) => view.standing.contracts.get(p.contractId)!.capital)) : BigInt(0);
  const owners = view ? ownersThere(view) : total;
  // The lines have to come to the figure under them: whatever the ledger and
  // the shelf disagree by, and the part being taken over, are lines too.
  const gaps = view ? [
    { key: "booksGap", amount: owners + inPool - total },
    { key: "replacedPart", amount: others - inPool },
  ].filter((l) => l.amount !== BigInt(0)) : [];
  const t = c.terms[0];
  const batch = c.kind === "BATCH_MUDARABA";
  const i = c.investor;
  return {
    number: c.number, version: Math.max(0, ...c.documents.map((d) => d.version)) + 1, day: now.books.today, plannedDay: o.plannedDay ?? now.books.today,
    kind: c.kind, business: o.business,
    investor: {
      name: i.name, fatherName: read(i.fatherNameEnc), address: read(i.addressEnc), nationalId: read(i.nationalIdEnc), phone: i.phone,
      statementTo: i.statementTo, nomineeName: i.nomineeName, nomineeRelation: i.nomineeRelation,
    },
    capital: toPaisa(c.capital.toString()), rate: rateOf(c), investorWorks: c.investorWorks, termDays: c.termDays,
    terms: termSettings(t), pool: poolSettingsOf(ws.poolSettings),
    // Money on goods of its own has no share of the business to be measured against.
    owners: batch ? BigInt(0) : owners, others: batch ? BigInt(0) : others,
    valuation: (batch ? [] : [...lines, ...gaps]).map((l) => ({ key: l.key, amount: Number(l.amount) / 100 })),
    extraTerms: c.extraTerms, replacesNumber: replaces?.number ?? null,
  };
}

export function termSettings(t: {
  settlementEveryDays: number; payoutMode: TermSettings["payoutMode"]; payoutEveryDays: number; lockInDays: number; exitNoticeDays: number;
  exitPayWithinDays: number; exitRoute: string; shareToleranceBps: number; disputeDays: number;
}): TermSettings {
  return {
    settlementEveryDays: t.settlementEveryDays, payoutMode: t.payoutMode, payoutEveryDays: t.payoutEveryDays, lockInDays: t.lockInDays,
    exitNoticeDays: t.exitNoticeDays, exitPayWithinDays: t.exitPayWithinDays, exitRoute: t.exitRoute as TermSettings["exitRoute"],
    shareToleranceBps: t.shareToleranceBps, disputeDays: t.disputeDays,
  };
}

/** The next number in a contract's own series of one kind: GS-INV-2026-001-R2. */
export async function nextPaperNumber(db: Db, contractId: string, contractNumber: string, kind: string, letter: string): Promise<string> {
  return `${contractNumber}-${letter}${(await db.contractDocument.count({ where: { contractId, kind } })) + 1}`;
}

/** What a signature puts into force. Kept with the paper that says it, and nowhere else until then. */
export type Pending =
  | { do: "TERMS"; terms: TermSettings; effectiveDay: string; consent: string }
  | { do: "OVER_LOSS"; consent: string };

export async function storePaper(
  db: Db, workspaceId: string, of: string | { debtId: string }, doc: Doc, status = "READY", pending: Pending | null = null,
) {
  assertOwnKey();
  if (pending) {
    // Written again: the one nobody signed is no longer on offer.
    await db.contractDocument.updateMany({
      where: { workspaceId, contractId: of as string, status: "READY", pending: { startsWith: `{"do":"${pending.do}"` } }, data: { status: "REPLACED" },
    });
  }
  return db.contractDocument.create({
    data: { workspaceId, ...(typeof of === "string" ? { contractId: of } : of), kind: doc.kind, number: doc.number, version: doc.version, status, lockedAt: new Date(), bodyEnc: encrypt(JSON.stringify(doc)), pending: pending && JSON.stringify(pending) },
  });
}

/** Rub personal details out of the papers already locked. The figures stay. Answers how many could not be opened: nothing was rubbed out of those. */
export async function erasePapers(db: Db, workspaceId: string, investorId: string): Promise<number> {
  const rows = await db.contractDocument.findMany({ where: { workspaceId, OR: [{ contract: { investorId } }, { debt: { investorId } }] }, select: { id: true, bodyEnc: true } });
  let shut = 0;
  for (const r of rows) {
    const doc = openPaper(r.bodyEnc);
    if (!doc) {
      shut++;
      continue;
    }
    await db.contractDocument.update({ where: { id: r.id }, data: { bodyEnc: encrypt(JSON.stringify(withoutPersonal(doc))), witnesses: null, scanUrl: null } });
  }
  return shut;
}

export { contractDocument };
