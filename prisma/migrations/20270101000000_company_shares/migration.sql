-- CreateEnum
CREATE TYPE "ShareEventKind" AS ENUM ('OPENING', 'ISSUE', 'TRANSFER', 'BUYBACK', 'CONVERT');

-- CreateEnum
CREATE TYPE "ShareEventStatus" AS ENUM ('DRAFT', 'CONFIRMED');

-- AlterEnum
ALTER TYPE "ExitRoute" ADD VALUE 'SHARES';

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "sharesEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "TreasuryEntry" ADD COLUMN     "shareEventId" TEXT;

-- CreateTable
CREATE TABLE "Shareholder" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "partnerId" TEXT,
    "investorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Shareholder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShareEvent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "seq" INTEGER,
    "kind" "ShareEventKind" NOT NULL,
    "status" "ShareEventStatus" NOT NULL DEFAULT 'DRAFT',
    "day" TEXT,
    "fromId" TEXT,
    "toId" TEXT,
    "shares" INTEGER NOT NULL,
    "companyValue" DECIMAL(14,2),
    "amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "promised" DECIMAL(12,2),
    "docNumber" TEXT,
    "docDay" TEXT,
    "reason" TEXT,
    "priorProfit" TEXT,
    "settled" JSONB,
    "settledTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "contractId" TEXT,
    "offerId" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "confirmedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShareEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShareOffer" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "shares" INTEGER NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "day" TEXT NOT NULL,
    "untilDay" TEXT NOT NULL,
    "answers" JSONB NOT NULL DEFAULT '{}',
    "closed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShareOffer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerPayout" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "distributionId" TEXT NOT NULL,
    "shareholderId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "OwnerPayout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Shareholder_partnerId_key" ON "Shareholder"("partnerId");

-- CreateIndex
CREATE UNIQUE INDEX "Shareholder_investorId_key" ON "Shareholder"("investorId");

-- CreateIndex
CREATE INDEX "Shareholder_workspaceId_idx" ON "Shareholder"("workspaceId");

-- CreateIndex
CREATE INDEX "ShareEvent_workspaceId_status_idx" ON "ShareEvent"("workspaceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ShareEvent_workspaceId_seq_key" ON "ShareEvent"("workspaceId", "seq");

-- CreateIndex
CREATE INDEX "ShareOffer_workspaceId_idx" ON "ShareOffer"("workspaceId");

-- CreateIndex
CREATE INDEX "OwnerPayout_workspaceId_idx" ON "OwnerPayout"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "OwnerPayout_distributionId_shareholderId_key" ON "OwnerPayout"("distributionId", "shareholderId");

-- CreateIndex
CREATE UNIQUE INDEX "TreasuryEntry_shareEventId_key" ON "TreasuryEntry"("shareEventId");

-- AddForeignKey
ALTER TABLE "TreasuryEntry" ADD CONSTRAINT "TreasuryEntry_shareEventId_fkey" FOREIGN KEY ("shareEventId") REFERENCES "ShareEvent"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shareholder" ADD CONSTRAINT "Shareholder_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shareholder" ADD CONSTRAINT "Shareholder_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shareholder" ADD CONSTRAINT "Shareholder_investorId_fkey" FOREIGN KEY ("investorId") REFERENCES "Investor"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareEvent" ADD CONSTRAINT "ShareEvent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareEvent" ADD CONSTRAINT "ShareEvent_fromId_fkey" FOREIGN KEY ("fromId") REFERENCES "Shareholder"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareEvent" ADD CONSTRAINT "ShareEvent_toId_fkey" FOREIGN KEY ("toId") REFERENCES "Shareholder"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareOffer" ADD CONSTRAINT "ShareOffer_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareOffer" ADD CONSTRAINT "ShareOffer_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "Shareholder"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerPayout" ADD CONSTRAINT "OwnerPayout_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerPayout" ADD CONSTRAINT "OwnerPayout_distributionId_fkey" FOREIGN KEY ("distributionId") REFERENCES "ProfitDistribution"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerPayout" ADD CONSTRAINT "OwnerPayout_shareholderId_fkey" FOREIGN KEY ("shareholderId") REFERENCES "Shareholder"("id") ON DELETE NO ACTION ON UPDATE CASCADE;


-- A share is a whole thing, and who gives and who gets follows from the event.
ALTER TABLE "ShareEvent" ADD CONSTRAINT "ShareEvent_shares_positive" CHECK ("shares" > 0);
ALTER TABLE "ShareEvent" ADD CONSTRAINT "ShareEvent_sides" CHECK (
  CASE "kind"
    WHEN 'TRANSFER' THEN "fromId" IS NOT NULL AND "toId" IS NOT NULL AND "fromId" <> "toId"
    WHEN 'BUYBACK' THEN "fromId" IS NOT NULL AND "toId" IS NULL
    ELSE "fromId" IS NULL AND "toId" IS NOT NULL
  END
);
-- Without its paper it stays a draft, whatever the code above it thinks.
ALTER TABLE "ShareEvent" ADD CONSTRAINT "ShareEvent_confirmed" CHECK (
  "status" <> 'CONFIRMED' OR (
    "seq" IS NOT NULL AND "day" IS NOT NULL
    AND ("kind" = 'OPENING' OR ("docNumber" IS NOT NULL AND "docDay" IS NOT NULL))
  )
);
ALTER TABLE "OwnerPayout" ADD CONSTRAINT "OwnerPayout_amount_positive" CHECK ("amount" > 0);
