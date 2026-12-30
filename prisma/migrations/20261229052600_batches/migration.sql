-- CreateEnum
CREATE TYPE "BatchCostKind" AS ENUM ('COST', 'NEGLIGENCE');

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "batchEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "InvestmentLot" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "requestKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvestmentLot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvestmentCostLink" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "kind" "BatchCostKind" NOT NULL,
    "day" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "entity" TEXT,
    "entityId" TEXT,
    "note" TEXT NOT NULL,
    "requestKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvestmentCostLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InvestmentLot_requestKey_key" ON "InvestmentLot"("requestKey");

-- CreateIndex
CREATE INDEX "InvestmentLot_workspaceId_idx" ON "InvestmentLot"("workspaceId");

-- CreateIndex
CREATE INDEX "InvestmentLot_purchaseId_idx" ON "InvestmentLot"("purchaseId");

-- CreateIndex
CREATE UNIQUE INDEX "InvestmentLot_contractId_purchaseId_key" ON "InvestmentLot"("contractId", "purchaseId");

-- CreateIndex
CREATE UNIQUE INDEX "InvestmentCostLink_requestKey_key" ON "InvestmentCostLink"("requestKey");

-- CreateIndex
CREATE INDEX "InvestmentCostLink_workspaceId_idx" ON "InvestmentCostLink"("workspaceId");

-- CreateIndex
CREATE INDEX "InvestmentCostLink_contractId_idx" ON "InvestmentCostLink"("contractId");

-- AddForeignKey
ALTER TABLE "InvestmentLot" ADD CONSTRAINT "InvestmentLot_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentLot" ADD CONSTRAINT "InvestmentLot_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "InvestmentContract"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentLot" ADD CONSTRAINT "InvestmentLot_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentCostLink" ADD CONSTRAINT "InvestmentCostLink_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestmentCostLink" ADD CONSTRAINT "InvestmentCostLink_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "InvestmentContract"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- Money in a lot is somebody's capital, and a cost says where it was written.
ALTER TABLE "InvestmentLot" ADD CONSTRAINT "InvestmentLot_amount" CHECK ("amount" > 0);
ALTER TABLE "InvestmentCostLink" ADD CONSTRAINT "InvestmentCostLink_amount" CHECK ("amount" > 0);
ALTER TABLE "InvestmentCostLink" ADD CONSTRAINT "InvestmentCostLink_source"
  CHECK (("kind" = 'NEGLIGENCE') = ("entityId" IS NULL) AND ("entity" IS NULL) = ("entityId" IS NULL));
