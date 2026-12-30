-- Investors: money that shares in profit and loss without being a Partner's.
-- Additive only. New tables, four defaulted/nullable columns on Workspace and
-- one nullable link on TreasuryEntry; no existing row is read or rewritten.

-- CreateEnum
CREATE TYPE "InvestmentKind" AS ENUM ('BATCH_MUDARABA', 'POOL_MUDARABA', 'MUSHARAKA');

-- CreateEnum
CREATE TYPE "ContractStatus" AS ENUM ('DRAFT', 'READY', 'SIGNED', 'ACTIVE', 'EXITING', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PayoutMode" AS ENUM ('PAY_EACH', 'ACCUMULATE', 'REINVEST');

-- CreateEnum
CREATE TYPE "InvestorTxnType" AS ENUM ('HELD_IN', 'HELD_RETURNED', 'CAPITAL_IN', 'PROFIT_ADVANCE', 'PROFIT_PAID', 'PROFIT_REINVESTED', 'CAPITAL_RETURN', 'EXIT_PAID');

-- CreateEnum
CREATE TYPE "ExitRoute" AS ENUM ('CASH', 'INSTALMENTS', 'SELL_DOWN', 'TRANSFER');

-- CreateEnum
CREATE TYPE "ExitStatus" AS ENUM ('NOTICE', 'PAYING', 'DONE', 'CANCELLED');

-- AlterTable
ALTER TABLE "TreasuryEntry" ADD COLUMN     "investorTxnId" TEXT;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "contractNoticeAt" TIMESTAMP(3),
ADD COLUMN     "contractReviewedDay" TEXT,
ADD COLUMN     "investorCode" TEXT,
ADD COLUMN     "investorsEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "poolSettings" JSONB;

-- CreateTable
CREATE TABLE "Investor" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "statementTo" TEXT,
    "nomineeName" TEXT,
    "nomineeRelation" TEXT,
    "notes" TEXT,
    "fatherNameEnc" TEXT,
    "addressEnc" TEXT,
    "nationalIdEnc" TEXT,
    "diedDay" TEXT,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Investor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvestmentPool" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "openKey" TEXT,
    "startDay" TEXT NOT NULL,
    "closedDay" TEXT,
    "badDebtDays" INTEGER NOT NULL DEFAULT 60,
    "ownerSalaryMonthly" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "equipmentSpreadMin" DECIMAL(12,2) NOT NULL DEFAULT 5000,
    "equipmentSpreadMonths" INTEGER NOT NULL DEFAULT 24,
    "profitBefore" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvestmentPool_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PoolPeriod" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "fromDay" TEXT NOT NULL,
    "toDay" TEXT,
    "reason" TEXT NOT NULL,
    "ownersCapital" DECIMAL(14,2) NOT NULL,
    "ownersBase" DECIMAL(14,2) NOT NULL,
    "ownersTaken" DECIMAL(14,2) NOT NULL,
    "valuation" JSONB NOT NULL,
    "valuationTotal" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PoolPeriod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PoolPeriodShare" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "periodId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "capital" DECIMAL(14,2) NOT NULL,
    "rateOfTotal" BOOLEAN NOT NULL DEFAULT false,
    "rateBps" INTEGER NOT NULL,
    "base" DECIMAL(14,2) NOT NULL,
    "taken" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "finalised" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "keepNum" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "keepDen" DECIMAL(14,2) NOT NULL DEFAULT 0,

    CONSTRAINT "PoolPeriodShare_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerCapitalEvent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "periodId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "day" TEXT NOT NULL,
    "consent" TEXT NOT NULL,
    "partnerId" TEXT,
    "partnerTxnId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerCapitalEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PoolEntryTag" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "marketPrice" DECIMAL(12,2),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PoolEntryTag_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvestmentContract" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "investorId" TEXT NOT NULL,
    "poolId" TEXT,
    "number" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "serial" INTEGER NOT NULL,
    "kind" "InvestmentKind" NOT NULL,
    "status" "ContractStatus" NOT NULL DEFAULT 'DRAFT',
    "capital" DECIMAL(12,2) NOT NULL,
    "profitShareOfOwnBps" INTEGER,
    "profitShareOfTotalBps" INTEGER,
    "investorWorks" BOOLEAN NOT NULL DEFAULT false,
    "termDays" INTEGER NOT NULL,
    "signedShareBps" INTEGER,
    "startDay" TEXT,
    "endDay" TEXT,
    "closedDay" TEXT,
    "frozenEntitled" DECIMAL(14,2),
    "extraTerms" TEXT,
    "replacesId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvestmentContract_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractTerms" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "effectiveDay" TEXT,
    "settlementEveryDays" INTEGER NOT NULL DEFAULT 90,
    "payoutMode" "PayoutMode" NOT NULL DEFAULT 'PAY_EACH',
    "payoutEveryDays" INTEGER NOT NULL DEFAULT 365,
    "lockInDays" INTEGER NOT NULL DEFAULT 180,
    "exitNoticeDays" INTEGER NOT NULL DEFAULT 60,
    "exitPayWithinDays" INTEGER NOT NULL DEFAULT 90,
    "exitRoute" TEXT NOT NULL DEFAULT 'CASH_OR_SELL',
    "shareToleranceBps" INTEGER NOT NULL DEFAULT 100,
    "disputeDays" INTEGER NOT NULL DEFAULT 7,
    "consent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractTerms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractDocument" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'READY',
    "bodyEnc" TEXT NOT NULL,
    "signedDay" TEXT,
    "signedPlace" TEXT,
    "witnesses" TEXT,
    "scanUrl" TEXT,
    "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BadDebtDate" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BadDebtDate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvestorExit" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "status" "ExitStatus" NOT NULL DEFAULT 'NOTICE',
    "partialAmount" DECIMAL(12,2),
    "noticeDay" TEXT NOT NULL,
    "readyDay" TEXT NOT NULL,
    "reason" TEXT,
    "earlyConsent" TEXT,
    "route" "ExitRoute",
    "valueDay" TEXT,
    "value" DECIMAL(14,2),
    "profitPart" DECIMAL(14,2),
    "capitalPart" DECIMAL(14,2),
    "entitledAtValue" DECIMAL(14,2),
    "buyerContractId" TEXT,
    "finalAdjustment" DECIMAL(12,2),
    "finalisedDay" TEXT,
    "releaseDay" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvestorExit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvestorTxn" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "investorId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "type" "InvestorTxnType" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "via" TEXT NOT NULL DEFAULT 'TREASURY',
    "date" TIMESTAMP(3) NOT NULL,
    "dateHasTime" BOOLEAN NOT NULL DEFAULT false,
    "day" TEXT NOT NULL,
    "method" TEXT,
    "note" TEXT,
    "periodId" TEXT,
    "settlementId" TEXT,
    "exitId" TEXT,
    "requestKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvestorTxn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvestmentSettlement" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "cycle" INTEGER NOT NULL,
    "asOfDay" TEXT NOT NULL,
    "poolProfit" DECIMAL(14,2) NOT NULL,
    "poolProfitChange" DECIMAL(14,2) NOT NULL,
    "entitled" DECIMAL(14,2) NOT NULL,
    "previousEntitled" DECIMAL(14,2) NOT NULL,
    "refilled" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "profitPart" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "lossPart" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "taken" DECIMAL(14,2) NOT NULL,
    "due" DECIMAL(14,2) NOT NULL,
    "payoutMode" "PayoutMode" NOT NULL,
    "isPayoutDay" BOOLEAN NOT NULL,
    "value" DECIMAL(14,2) NOT NULL,
    "snapshot" JSONB NOT NULL,
    "engineVersion" INTEGER NOT NULL DEFAULT 1,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvestmentSettlement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementAck" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "settlementId" TEXT NOT NULL,
    "sentVia" TEXT NOT NULL,
    "sentTo" TEXT NOT NULL,
    "sentDay" TEXT NOT NULL,
    "sentRef" TEXT NOT NULL,
    "disputeDays" INTEGER NOT NULL,
    "answer" TEXT,
    "answerDay" TEXT,
    "answerVia" TEXT,
    "disputedAmount" DECIMAL(12,2),
    "disputeReason" TEXT,
    "resolvedDay" TEXT,
    "resolution" TEXT,
    "recordedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SettlementAck_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Investor_workspaceId_idx" ON "Investor"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "InvestmentPool_openKey_key" ON "InvestmentPool"("openKey");

-- CreateIndex
CREATE INDEX "InvestmentPool_workspaceId_idx" ON "InvestmentPool"("workspaceId");

-- CreateIndex
CREATE INDEX "PoolPeriod_workspaceId_idx" ON "PoolPeriod"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "PoolPeriod_poolId_seq_key" ON "PoolPeriod"("poolId", "seq");

-- CreateIndex
CREATE INDEX "PoolPeriodShare_workspaceId_idx" ON "PoolPeriodShare"("workspaceId");

-- CreateIndex
CREATE INDEX "PoolPeriodShare_contractId_idx" ON "PoolPeriodShare"("contractId");

-- CreateIndex
CREATE UNIQUE INDEX "PoolPeriodShare_periodId_contractId_key" ON "PoolPeriodShare"("periodId", "contractId");

-- CreateIndex
CREATE INDEX "OwnerCapitalEvent_workspaceId_idx" ON "OwnerCapitalEvent"("workspaceId");

-- CreateIndex
CREATE INDEX "OwnerCapitalEvent_poolId_idx" ON "OwnerCapitalEvent"("poolId");

-- CreateIndex
CREATE UNIQUE INDEX "PoolEntryTag_workspaceId_entity_entityId_key" ON "PoolEntryTag"("workspaceId", "entity", "entityId");

-- CreateIndex
CREATE INDEX "InvestmentContract_investorId_idx" ON "InvestmentContract"("investorId");

-- CreateIndex
CREATE INDEX "InvestmentContract_poolId_idx" ON "InvestmentContract"("poolId");

-- CreateIndex
CREATE UNIQUE INDEX "InvestmentContract_workspaceId_number_key" ON "InvestmentContract"("workspaceId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "InvestmentContract_workspaceId_year_serial_key" ON "InvestmentContract"("workspaceId", "year", "serial");

-- CreateIndex
CREATE INDEX "ContractTerms_workspaceId_idx" ON "ContractTerms"("workspaceId");

-- CreateIndex
CREATE INDEX "ContractTerms_contractId_idx" ON "ContractTerms"("contractId");

-- CreateIndex
CREATE INDEX "ContractDocument_contractId_idx" ON "ContractDocument"("contractId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractDocument_workspaceId_number_version_key" ON "ContractDocument"("workspaceId", "number", "version");

-- CreateIndex
CREATE UNIQUE INDEX "BadDebtDate_orderId_key" ON "BadDebtDate"("orderId");

-- CreateIndex
CREATE INDEX "BadDebtDate_workspaceId_idx" ON "BadDebtDate"("workspaceId");

-- CreateIndex
CREATE INDEX "InvestorExit_workspaceId_idx" ON "InvestorExit"("workspaceId");

-- CreateIndex
CREATE INDEX "InvestorExit_contractId_idx" ON "InvestorExit"("contractId");

-- CreateIndex
CREATE UNIQUE INDEX "InvestorTxn_requestKey_key" ON "InvestorTxn"("requestKey");

-- CreateIndex
CREATE INDEX "InvestorTxn_workspaceId_day_idx" ON "InvestorTxn"("workspaceId", "day");

-- CreateIndex
CREATE INDEX "InvestorTxn_investorId_idx" ON "InvestorTxn"("investorId");

-- CreateIndex
CREATE INDEX "InvestorTxn_contractId_idx" ON "InvestorTxn"("contractId");

-- CreateIndex
CREATE INDEX "InvestmentSettlement_workspaceId_idx" ON "InvestmentSettlement"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "InvestmentSettlement_contractId_cycle_key" ON "InvestmentSettlement"("contractId", "cycle");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementAck_settlementId_key" ON "SettlementAck"("settlementId");

-- CreateIndex
CREATE INDEX "SettlementAck_workspaceId_idx" ON "SettlementAck"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "TreasuryEntry_investorTxnId_key" ON "TreasuryEntry"("investorTxnId");

-- AddForeignKey
ALTER TABLE "TreasuryEntry" ADD CONSTRAINT "TreasuryEntry_investorTxnId_fkey" FOREIGN KEY ("investorTxnId") REFERENCES "InvestorTxn"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Investor" ADD CONSTRAINT "Investor_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentPool" ADD CONSTRAINT "InvestmentPool_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolPeriod" ADD CONSTRAINT "PoolPeriod_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolPeriod" ADD CONSTRAINT "PoolPeriod_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "InvestmentPool"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolPeriodShare" ADD CONSTRAINT "PoolPeriodShare_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolPeriodShare" ADD CONSTRAINT "PoolPeriodShare_periodId_fkey" FOREIGN KEY ("periodId") REFERENCES "PoolPeriod"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolPeriodShare" ADD CONSTRAINT "PoolPeriodShare_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "InvestmentContract"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerCapitalEvent" ADD CONSTRAINT "OwnerCapitalEvent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerCapitalEvent" ADD CONSTRAINT "OwnerCapitalEvent_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "InvestmentPool"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerCapitalEvent" ADD CONSTRAINT "OwnerCapitalEvent_periodId_fkey" FOREIGN KEY ("periodId") REFERENCES "PoolPeriod"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PoolEntryTag" ADD CONSTRAINT "PoolEntryTag_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentContract" ADD CONSTRAINT "InvestmentContract_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentContract" ADD CONSTRAINT "InvestmentContract_investorId_fkey" FOREIGN KEY ("investorId") REFERENCES "Investor"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentContract" ADD CONSTRAINT "InvestmentContract_poolId_fkey" FOREIGN KEY ("poolId") REFERENCES "InvestmentPool"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractTerms" ADD CONSTRAINT "ContractTerms_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractTerms" ADD CONSTRAINT "ContractTerms_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "InvestmentContract"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractDocument" ADD CONSTRAINT "ContractDocument_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractDocument" ADD CONSTRAINT "ContractDocument_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "InvestmentContract"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BadDebtDate" ADD CONSTRAINT "BadDebtDate_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestorExit" ADD CONSTRAINT "InvestorExit_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestorExit" ADD CONSTRAINT "InvestorExit_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "InvestmentContract"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestorTxn" ADD CONSTRAINT "InvestorTxn_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestorTxn" ADD CONSTRAINT "InvestorTxn_investorId_fkey" FOREIGN KEY ("investorId") REFERENCES "Investor"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestorTxn" ADD CONSTRAINT "InvestorTxn_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "InvestmentContract"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestorTxn" ADD CONSTRAINT "InvestorTxn_periodId_fkey" FOREIGN KEY ("periodId") REFERENCES "PoolPeriod"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestorTxn" ADD CONSTRAINT "InvestorTxn_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "InvestmentSettlement"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestorTxn" ADD CONSTRAINT "InvestorTxn_exitId_fkey" FOREIGN KEY ("exitId") REFERENCES "InvestorExit"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentSettlement" ADD CONSTRAINT "InvestmentSettlement_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentSettlement" ADD CONSTRAINT "InvestmentSettlement_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "InvestmentContract"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementAck" ADD CONSTRAINT "SettlementAck_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementAck" ADD CONSTRAINT "SettlementAck_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "InvestmentSettlement"("id") ON DELETE NO ACTION ON UPDATE CASCADE;


-- Exactly one profit rate, and in the box its kind uses. A musharaka rate read
-- as a mudaraba one would be wrong by several times, so the database refuses it.
-- The IS NOT NULLs matter: a CHECK that comes out NULL counts as passed.
ALTER TABLE "InvestmentContract" ADD CONSTRAINT "InvestmentContract_one_rate" CHECK (
    ("kind" = 'MUSHARAKA' AND "profitShareOfTotalBps" IS NOT NULL AND "profitShareOfTotalBps" BETWEEN 0 AND 10000 AND "profitShareOfOwnBps" IS NULL)
    OR
    ("kind" <> 'MUSHARAKA' AND "profitShareOfOwnBps" IS NOT NULL AND "profitShareOfOwnBps" BETWEEN 0 AND 10000 AND "profitShareOfTotalBps" IS NULL)
);
ALTER TABLE "InvestmentContract" ADD CONSTRAINT "InvestmentContract_capital_positive" CHECK ("capital" > 0);
ALTER TABLE "InvestorTxn" ADD CONSTRAINT "InvestorTxn_amount_positive" CHECK ("amount" > 0);
