import { vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { treasuryBalance } from "@/lib/finance";
import { createPartner, createPartnerTxn } from "@/server/actions/partners";
import { createProduct } from "@/server/actions/products";
import { createPurchase } from "@/server/actions/purchases";
import { createCustomer } from "@/server/actions/customers";
import { createOrder, recordPayment, updateOrderStatus } from "@/server/actions/orders";
import { markAllCashDeposited } from "@/server/actions/cash-custody";
import { createTreasuryEntry } from "@/server/actions/treasury";
import * as investors from "@/server/actions/investors";
import * as pools from "@/server/actions/investment-pools";
import * as settlements from "@/server/actions/settlements";
import { loadPool } from "@/lib/investors/pool-data";
import { fromPaisa } from "@/lib/investors/paisa";
import { actAs, createUser, createWorkspaceWithOwner, fd } from "./harness";

type Res = { ok: boolean; error?: string; id?: string };
export function must<T extends Res>(r: T): T & { id?: string } {
  if (!r.ok) throw new Error(r.error ?? "refused");
  return r;
}
/** Everything the paper needs to know about a person, and about the shop. */
export const DETAILS = {
  phone: "01700000000", statementTo: "01700000000", fatherName: "করিম উদ্দিন", address: "মিরপুর ১০, ঢাকা", nationalId: "1990123456789",
  nomineeName: "ফাতেমা", nomineeRelation: "স্ত্রী",
};
export const READY = { address: "ইসলামপুর, ঢাকা", phone: "01711111111", signer: "মালিক", signerRole: "স্বত্বাধিকারী", understood: "1" };

/** A yes to spending investors' money, however much of it. */
export const YES = "999999999";

let serial = 0;
export const key = () => `kit-key-${++serial}-${Math.random().toString(36).slice(2)}`;

/** Midday in Dhaka. Dates in these tests run ahead of the real clock. */
export function onDay(day: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${day}T06:00:00.000Z`));
}

/** A shop with one product, run through the app's own actions. */
export class Shop {
  ws = "";
  owner = "";
  partner = "";
  variant = "";
  customer = "";
  constructor(readonly slug: string) {}

  async open(day: string, cash: number, stock = 0) {
    onDay(day);
    this.owner = (await createUser(`owner@${this.slug}.test`, "মালিক")).id;
    this.ws = (await createWorkspaceWithOwner(this.slug, this.slug, this.owner)).id;
    await actAs(this.owner);
    must(await createPartner(this.slug, fd({ userId: this.owner, profitSharePercent: 100 })));
    this.partner = (await prisma.partner.findFirstOrThrow({ where: { workspaceId: this.ws } })).id;
    must(await createPartnerTxn(this.slug, fd({ partnerId: this.partner, type: "DEPOSIT_TO_TREASURY", amount: cash, date: day })));
    must(
      await createProduct(this.slug, fd({
        name: "Toy", category: "Toys", lowStockThreshold: 0, attributeNames: ["Size"],
        variants: [{ attributes: [{ name: "Size", value: "M" }], salePrice: 200, unitCost: 100 }],
      })),
    );
    this.variant = (await prisma.productVariant.findFirstOrThrow({ where: { product: { workspaceId: this.ws } } })).id;
    this.customer = must(await createCustomer(this.slug, fd({ name: "ক্রেতা", phone: "01712345678", address: "ঢাকা" }))).id!;
    if (stock) await this.buy(stock, day);
    must(await investors.saveInvestorSettings(this.slug, fd({ investorCode: "KT", badDebtDays: 60, ownerSalaryMonthly: 0, equipmentSpreadMin: 5000, equipmentSpreadMonths: 24 })));
    must(await investors.setInvestorSwitch(this.slug, "investorsEnabled", true));
  }

  buy = async (quantity: number, date: string, over: object = {}) =>
    must(await createPurchase(this.slug, fd({
      productVariantId: this.variant, date, unitCost: 100, salePrice: 200, quantity, fundingSource: "TREASURY", ...over,
    })));

  /** One order, taken this day. `pay` delivers it, collects it and banks it. */
  async sell(date: string, profit: number, pay = true, quantity = 1) {
    const o = must(await createOrder(this.slug, fd({
      customerId: this.customer, date, status: "CONFIRMED", deliveryType: "SELF", deliveryCharge: 0,
      paymentMethod: "CASH", paymentStatus: "UNPAID", packagingCost: 0, discount: 0,
      items: [{ productVariantId: this.variant, quantity, unitPrice: 100 + profit / quantity, discount: 0 }],
    }))) as Res;
    if (pay) await this.finish(o.id!, 100 * quantity + profit);
    return o.id!;
  }
  async finish(id: string, total: number) {
    must(await updateOrderStatus(this.slug, id, "DELIVERED"));
    must(await recordPayment(this.slug, id, total));
    await markAllCashDeposited(this.slug, [id]);
  }
  /** A business cost written straight into the treasury. */
  spend = async (date: string, amount: number, poolKind = "EXPENSE") =>
    createTreasuryEntry(this.slug, fd({ type: "OUT", amount, source: "খরচ", date, poolKind, confirmEarmark: YES }));

  async contract(name: string, capital: number, over: object = {}) {
    if ("kind" in over && over.kind === "MUSHARAKA") must(await investors.setInvestorSwitch(this.slug, "sharesEnabled", true));
    const investorId = must(await investors.saveInvestor(this.slug, null, fd({ ...DETAILS, name }))).id!;
    const id = must(await investors.saveContract(this.slug, null, fd({
      investorId, kind: "POOL_MUDARABA", capital, ratePercent: 50, termDays: 360, lockInDays: 0, exitNoticeDays: 0, ...over,
    }))).id!;
    return { investorId, id };
  }
  async sign(id: string) {
    const today = new Date().toISOString().slice(0, 10);
    must(await investors.makeReady(this.slug, id, await this.checks({ ...READY, plannedDay: today })));
    must(await investors.signContract(this.slug, id, fd({ signedDay: today, signedPlace: "ঢাকা", witnesses: "ক, খ" })));
  }
  deposit = async (id: string, amount: number) =>
    must(await investors.receiveMoney(this.slug, id, fd({ amount, date: new Date().toISOString().slice(0, 10), requestKey: key() })));
  /** What the person on the valuation screen confirms with their own eyes. */
  checks = async (over: object = {}) =>
    fd({ stockCounted: "1", treasuryCounted: await treasuryBalance(this.ws), requestKey: key(), ...over });
  work = async (id: string, over: object = {}) => pools.putMoneyToWork(this.slug, id, await this.checks(over));

  async join(name: string, capital: number, over: object = {}) {
    const c = await this.contract(name, capital, over);
    await this.sign(c.id);
    await this.deposit(c.id, capital);
    must(await this.work(c.id));
    return c;
  }

  async close(contractId: string, answer: "ACCEPTED" | null = "ACCEPTED") {
    const id = must(await settlements.closeCycle(this.slug, contractId)).id!;
    const today = new Date().toISOString().slice(0, 10);
    if (answer) {
      must(await settlements.recordSent(this.slug, id, fd({ sentVia: "WhatsApp", sentTo: "01700000000", sentDay: today, sentRef: "msg-1" })));
      must(await settlements.recordAnswer(this.slug, id, fd({ answer, answerVia: "ফোনে জানালেন" })));
    }
    return prisma.investmentSettlement.findUniqueOrThrow({ where: { id } });
  }
  pay = async (settlementId: string, amount: number) =>
    settlements.payProfit(this.slug, settlementId, fd({ amount, date: new Date().toISOString().slice(0, 10), requestKey: key() }));

  /** Both have signed the newest page that was waiting for it. */
  async signLast(contractId: string) {
    const paper = await prisma.contractDocument.findFirstOrThrow({ where: { contractId, kind: "ADDENDUM", status: "READY" }, orderBy: { createdAt: "desc" } });
    must(await investors.signPaper(this.slug, paper.id, fd({ signedDay: new Date().toISOString().slice(0, 10), signedPlace: "ঢাকা", witnesses: "ক, খ" })));
  }

  /** Another way out than the contract's own, on paper and signed. */
  async agreeRoute(exitId: string, route: string) {
    const paper = must(await pools.agreeExitRoute(this.slug, exitId, fd({ route }))).id!;
    must(await investors.signPaper(this.slug, paper, fd({ signedDay: new Date().toISOString().slice(0, 10), signedPlace: "ঢাকা", witnesses: "ক, খ" })));
  }

  /** Where a contract stands right now, in taka. */
  async at(contractId: string) {
    const v = (await loadPool(this.ws))!;
    const c = v.standing.contracts.get(contractId)!;
    return { total: fromPaisa(c.total), undrawn: fromPaisa(c.undrawn), capital: fromPaisa(c.capital), value: fromPaisa(c.value) };
  }
  async ownersNow() {
    const o = (await loadPool(this.ws))!.standing.owners;
    return { entitled: fromPaisa(o.entitled), undrawn: fromPaisa(o.undrawn), capital: fromPaisa(o.capital) };
  }
}
