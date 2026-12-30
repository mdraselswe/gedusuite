-- CreateEnum
CREATE TYPE "DebtKind" AS ENUM ('MURABAHA', 'QARD');

-- CreateEnum
CREATE TYPE "DebtStatus" AS ENUM ('DRAFT', 'READY', 'SIGNED', 'OPEN', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DebtTxnType" AS ENUM ('RECEIVED', 'REPAID', 'WAIVED');

-- AlterTable
ALTER TABLE "ContractDocument" ADD COLUMN     "debtId" TEXT,
ALTER COLUMN "contractId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Purchase" ADD COLUMN     "debtId" TEXT;

-- AlterTable
ALTER TABLE "TreasuryEntry" ADD COLUMN     "debtTxnId" TEXT;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "debtsEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "Debt" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "investorId" TEXT NOT NULL,
    "kind" "DebtKind" NOT NULL,
    "status" "DebtStatus" NOT NULL DEFAULT 'DRAFT',
    "number" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "serial" INTEGER NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "cost" DECIMAL(12,2),
    "profit" DECIMAL(12,2),
    "productVariantId" TEXT,
    "quantity" INTEGER,
    "supplierId" TEXT,
    "requestedDay" TEXT,
    "boughtDay" TEXT,
    "possessedDay" TEXT,
    "soldDay" TEXT,
    "stockedDay" TEXT,
    "closedDay" TEXT,
    "note" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Debt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DebtInstallment" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "debtId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "dueDay" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "DebtInstallment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DebtTxn" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "debtId" TEXT NOT NULL,
    "type" "DebtTxnType" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "dateHasTime" BOOLEAN NOT NULL DEFAULT false,
    "day" TEXT NOT NULL,
    "method" TEXT,
    "note" TEXT,
    "requestKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DebtTxn_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Debt_investorId_idx" ON "Debt"("investorId");

-- CreateIndex
CREATE UNIQUE INDEX "Debt_workspaceId_number_key" ON "Debt"("workspaceId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "DebtInstallment_debtId_seq_key" ON "DebtInstallment"("debtId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "DebtTxn_requestKey_key" ON "DebtTxn"("requestKey");

-- CreateIndex
CREATE INDEX "DebtTxn_workspaceId_idx" ON "DebtTxn"("workspaceId");

-- CreateIndex
CREATE INDEX "DebtTxn_debtId_idx" ON "DebtTxn"("debtId");

-- CreateIndex
CREATE INDEX "ContractDocument_debtId_idx" ON "ContractDocument"("debtId");

-- CreateIndex
CREATE UNIQUE INDEX "TreasuryEntry_debtTxnId_key" ON "TreasuryEntry"("debtTxnId");

-- AddForeignKey
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_debtId_fkey" FOREIGN KEY ("debtId") REFERENCES "Debt"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TreasuryEntry" ADD CONSTRAINT "TreasuryEntry_debtTxnId_fkey" FOREIGN KEY ("debtTxnId") REFERENCES "DebtTxn"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractDocument" ADD CONSTRAINT "ContractDocument_debtId_fkey" FOREIGN KEY ("debtId") REFERENCES "Debt"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Debt" ADD CONSTRAINT "Debt_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Debt" ADD CONSTRAINT "Debt_investorId_fkey" FOREIGN KEY ("investorId") REFERENCES "Investor"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Debt" ADD CONSTRAINT "Debt_productVariantId_fkey" FOREIGN KEY ("productVariantId") REFERENCES "ProductVariant"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Debt" ADD CONSTRAINT "Debt_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DebtInstallment" ADD CONSTRAINT "DebtInstallment_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DebtInstallment" ADD CONSTRAINT "DebtInstallment_debtId_fkey" FOREIGN KEY ("debtId") REFERENCES "Debt"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DebtTxn" ADD CONSTRAINT "DebtTxn_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DebtTxn" ADD CONSTRAINT "DebtTxn_debtId_fkey" FOREIGN KEY ("debtId") REFERENCES "Debt"("id") ON DELETE NO ACTION ON UPDATE CASCADE;


-- A paper belongs to an investment or to a debt, never both and never neither.
ALTER TABLE "ContractDocument" ADD CONSTRAINT "ContractDocument_one_owner" CHECK (("contractId" IS NULL) <> ("debtId" IS NULL));
ALTER TABLE "Debt" ADD CONSTRAINT "Debt_figures" CHECK (
  "amount" > 0 AND (
    ("kind" = 'QARD' AND "cost" IS NULL AND "profit" IS NULL AND "quantity" IS NULL)
    OR ("kind" = 'MURABAHA' AND "cost" > 0 AND "profit" >= 0 AND "amount" = "cost" + "profit" AND "quantity" > 0)
  )
);
-- The lender buys and holds the goods before selling them, and they are sold before they are stocked.
ALTER TABLE "Debt" ADD CONSTRAINT "Debt_steps" CHECK (
  ("boughtDay" IS NULL OR ("requestedDay" <= "boughtDay") IS TRUE)
  AND ("possessedDay" IS NULL OR ("boughtDay" <= "possessedDay") IS TRUE)
  AND ("soldDay" IS NULL OR ("possessedDay" <= "soldDay") IS TRUE)
  AND ("stockedDay" IS NULL OR ("soldDay" <= "stockedDay") IS TRUE)
  AND ("kind" = 'QARD' OR "status" NOT IN ('OPEN', 'CLOSED') OR "stockedDay" IS NOT NULL)
);
ALTER TABLE "DebtInstallment" ADD CONSTRAINT "DebtInstallment_amount" CHECK ("amount" > 0);
ALTER TABLE "DebtTxn" ADD CONSTRAINT "DebtTxn_amount" CHECK ("amount" > 0);
