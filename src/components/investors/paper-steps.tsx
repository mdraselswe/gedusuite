"use client";

import Link from "next/link";
import { makeReady, signPaper } from "@/server/actions/investors";
import { ActionForm, Fold, TextBox, TickBox } from "@/components/investors/bits";
import { CheckBoxes } from "@/components/investors/pool-forms";
import { bn } from "@/lib/investors/contract-kinds";
import type { Business, DocumentKind } from "@/lib/investors/document";
import type { CheckSheet } from "@/lib/investors/screen";

export function ReadyForm({ slug, contractId, business, today, first, sheet }: {
  slug: string; contractId: string; business: Business; today: string; first: boolean;
  /** Null for goods of their own: nothing in the shop is measured then. */
  sheet: CheckSheet | null;
}) {
  return (
    <ActionForm
      action={(f) => makeReady(slug, contractId, f)} submit="সইয়ের জন্য তৈরি করুন"
      confirm="চুক্তিপত্রের লেখা তালাবদ্ধ হবে। পরে কিছু বদলাতে হলে নতুন সংস্করণে আবার সই লাগবে।"
    >
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <TextBox name="signer" label="ব্যবসার পক্ষে কে সই করবেন" defaultValue={business.signer} required />
        <TextBox name="signerRole" label="তাঁর পদবি" defaultValue={business.signerRole} required />
        <TextBox name="phone" label="ব্যবসার ফোন" defaultValue={business.phone} required />
        <TextBox name="address" label="ব্যবসার ঠিকানা" defaultValue={business.address} required />
        <TextBox name="plannedDay" type="date" min={today} label="টাকা কবে আসার কথা" defaultValue={today} required />
      </div>
      {sheet && <CheckBoxes sheet={sheet} leaving />}
      {first && (
        <div className="rounded-lg border border-destructive/40 p-3">
          <TickBox name="understood" required label="বুঝেছি: এই নমুনা এখনো আইনজীবী ও আলেমকে দেখানো হয়নি।" />
        </div>
      )}
    </ActionForm>
  );
}

export type PaperRow = { id: string; kind: DocumentKind; number: string; version: number; status: string; signedDay: string | null; personal: boolean };

const KIND: Record<DocumentKind, string> = {
  CONTRACT: "চুক্তিপত্র", ADDENDUM: "সংযোজনী", RECEIPT: "রসিদ", STATEMENT: "হিসাব", EXIT: "তোলার মূল্যায়ন", RELEASE: "দায়মুক্তিপত্র", HISTORY: "History",
};

export function PaperList({ slug, investorId, papers, today, canManage }: {
  slug: string; investorId: string; papers: PaperRow[]; today: string; canManage: boolean;
}) {
  const shown = papers.filter((p) => canManage || !p.personal);
  if (!shown.length) return null;
  return (
    <Fold title={`কাগজপত্র (${bn(shown.length)})`}>
      <ul className="space-y-2 text-sm">
        {shown.map((p) => (
          <li key={p.id} className="space-y-2">
            <span className="flex flex-wrap items-center gap-x-3">
              <Link className="font-medium underline decoration-dotted underline-offset-4" href={`/${slug}/investors/${investorId}/papers/${p.id}`}>
                {KIND[p.kind]} · {p.number}{p.version > 1 && ` · সংস্করণ ${bn(p.version)}`}
              </Link>
              <span className="text-muted-foreground">
                {p.status === "SIGNED" ? `সই হয়েছে ${p.signedDay ? bn(p.signedDay) : ""}` : p.status === "REPLACED" ? "পুরোনো সংস্করণ" : p.status === "READY" ? "সই বাকি" : "তালাবদ্ধ"}
              </span>
            </span>
            {canManage && p.status === "READY" && ["ADDENDUM", "RECEIPT", "EXIT"].includes(p.kind) && (
              <Fold title="সইয়ের তথ্য লিখুন">
                <ActionForm action={(f) => signPaper(slug, p.id, f)} submit="সেভ করুন"><SignBoxes today={today} /></ActionForm>
              </Fold>
            )}
          </li>
        ))}
      </ul>
    </Fold>
  );
}

export function SignBoxes({ today }: { today: string }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <TextBox name="signedDay" label="সইয়ের তারিখ" type="date" defaultValue={today} max={today} required />
      <TextBox name="signedPlace" label="কোথায়" required />
      <TextBox name="witnesses" label="সাক্ষীদের নাম" required />
      <TextBox name="scanUrl" label="স্ক্যান কপির লিংক (থাকলে)" />
    </div>
  );
}
