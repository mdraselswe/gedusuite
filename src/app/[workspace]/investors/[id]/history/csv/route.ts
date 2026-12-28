import { workspaceAccess } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { historySlice } from "@/lib/investors/history-slice";
import { historyCsv } from "@/lib/investors/papers";

export async function GET(req: Request, { params }: { params: Promise<{ workspace: string; id: string }> }) {
  const { workspace: slug, id } = await params;
  const access = await workspaceAccess(slug);
  const no = () => new Response("Not found", { status: 404 });
  if (!access || !can(access.role, "investors", "view", access.permissions)) return no();
  if (!(await prisma.workspace.count({ where: { id: access.workspaceId, investorsEnabled: true } }))) return no();
  const d = await historySlice(access.workspaceId, id, Object.fromEntries(new URL(req.url).searchParams));
  if (!d) return no();
  return new Response(historyCsv(d), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="investor-history-${d.to}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
