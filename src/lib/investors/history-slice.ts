import { prisma } from "@/lib/prisma";
import { dhakaToday } from "@/lib/dhaka-time";
import { HISTORY_FILTERS, sliceHistory } from "./history";
import { investorsOverview } from "./load";

type Query = Record<string, string | string[] | undefined>;
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** The same slice the screen shows, for the PDF and the CSV of it. */
export async function historySlice(workspaceId: string, investorId: string, q: Query) {
  const [person] = await investorsOverview(workspaceId, investorId);
  if (!person) return null;
  const mine = { where: { workspaceId, investorId }, select: { id: true, number: true } };
  const contracts = [...(await prisma.investmentContract.findMany(mine)), ...(await prisma.debt.findMany(mine))];
  const contract = contracts.find((c) => c.id === q.contract);
  const only = typeof q.only === "string" && Object.hasOwn(HISTORY_FILTERS, q.only) ? q.only : "all";
  const cut = sliceHistory(person.history, {
    from: isDay(q.from) ? q.from : undefined, to: isDay(q.to) ? q.to : undefined, contractIds: contract ? [contract.id] : [],
    events: HISTORY_FILTERS[only],
  });
  return {
    person, ...cut, numbers: new Map(contracts.map((c) => [c.id, c.number])),
    from: isDay(q.from) ? q.from : (person.history[0]?.day ?? null), to: isDay(q.to) ? q.to : dhakaToday(), only,
  };
}
