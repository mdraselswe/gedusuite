import { InfoNote } from "@/components/ui/info-note";
import { Money } from "@/components/ui/money";
import { prisma } from "@/lib/prisma";
import { treasuryBalance } from "@/lib/finance";
import { totalDebt } from "@/lib/investors/debt-view";
import { investorEarmark } from "@/lib/investors/owner-view";

/**
 * How much of the till is investors' own. Nothing at all where there are none.
 * On the pages that only spend, it speaks up once the rest has run out.
 */
export async function EarmarkNotice({ workspaceId, always }: { workspaceId: string; always?: boolean }) {
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { investorsEnabled: true } });
  if (!ws?.investorsEnabled) return null;
  const [mark, till, debt] = await Promise.all([investorEarmark(workspaceId), treasuryBalance(workspaceId), totalDebt(workspaceId)]);
  const free = till - mark.total;
  const loan = always && debt.qard > 0 && (
    <InfoNote title="এর মধ্যে ধারের টাকা">
      <p>সুদমুক্ত ধারের <Money value={debt.qard} exact /> এখনো ফেরত দেওয়া বাকি। ট্রেজারির টাকা থেকে এটা বাদ দিলে থাকে <Money value={till - debt.qard} exact />।</p>
    </InfoNote>
  );
  if (mark.total <= 0 || (!always && free > 0)) return loan || null;
  return (
    <>
    {loan}
    <InfoNote tone={free < 0 ? "warn" : undefined} title="ট্রেজারির এই টাকা investor-দের">
      <p>
        ট্রেজারির <Money value={till} />-এর মধ্যে <Money value={mark.total} /> তাঁদের: না-তোলা লাভ{" "}
        <Money value={mark.undrawn} />, বের হওয়ার পাওনা <Money value={mark.exitDue} />, আমানত <Money value={mark.held} />
        {mark.batch > 0 && <>, চালানের টাকা <Money value={mark.batch} /></>}।{" "}
        {free < 0 ? (
          <>বাকি খরচ তাঁদের টাকায় হাত দিচ্ছে, <Money value={-free} /> কম আছে।</>
        ) : (
          <>ব্যবসার খরচের জন্য আছে <Money value={free} />।</>
        )}
      </p>
    </InfoNote>
    </>
  );
}
