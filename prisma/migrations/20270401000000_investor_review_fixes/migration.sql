-- Additive only: nothing here changes or removes a row that already exists.
-- The owners' capital form, sent twice, is written once.
ALTER TABLE "OwnerCapitalEvent" ADD COLUMN "requestKey" TEXT;
CREATE UNIQUE INDEX "OwnerCapitalEvent_requestKey_key" ON "OwnerCapitalEvent"("requestKey");

-- Which wrong entry a correction puts right.
ALTER TABLE "PoolEntryTag" ADD COLUMN "fixesId" TEXT;

-- Figures agreed to while being paid, and objections that came after their time.
ALTER TABLE "SettlementAck" ADD COLUMN "atPayment" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SettlementAck" ADD COLUMN "lateDay" TEXT;
ALTER TABLE "SettlementAck" ADD COLUMN "lateNote" TEXT;

-- A way out other than the contract's own, and the signed page that allows it.
ALTER TABLE "InvestorExit" ADD COLUMN "agreedRoute" "ExitRoute";
ALTER TABLE "InvestorExit" ADD COLUMN "routePaperId" TEXT;
