-- Parcels on the shop's courier account that are not the shop's.
--
-- The courier pays one lump for everything on the account, so an owner's own
-- parcel arrives inside the shop's payout. With no order behind it, its money
-- used to land in the treasury as "payout difference". These rows are what
-- keeps it out, and what remembers whose it was.
CREATE TYPE "OutsideParcelKind" AS ENUM ('UNIDENTIFIED', 'PERSONAL');

CREATE TABLE "OutsideParcel" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "courierId" TEXT NOT NULL,
    "consignmentId" TEXT NOT NULL,
    "kind" "OutsideParcelKind" NOT NULL DEFAULT 'UNIDENTIFIED',
    "invoice" TEXT,
    "recipientName" TEXT,
    "note" TEXT,
    "codAmount" DECIMAL(12,2),
    "deliveryCharge" DECIMAL(12,2),
    "chargeConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "payoutId" TEXT,
    "inTreasury" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutsideParcel_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OutsideParcel_courierId_consignmentId_key" ON "OutsideParcel"("courierId", "consignmentId");
CREATE INDEX "OutsideParcel_workspaceId_idx" ON "OutsideParcel"("workspaceId");
CREATE INDEX "OutsideParcel_payoutId_idx" ON "OutsideParcel"("payoutId");

ALTER TABLE "OutsideParcel" ADD CONSTRAINT "OutsideParcel_workspaceId_fkey"
    FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OutsideParcel" ADD CONSTRAINT "OutsideParcel_courierId_fkey"
    FOREIGN KEY ("courierId") REFERENCES "Courier"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OutsideParcel" ADD CONSTRAINT "OutsideParcel_payoutId_fkey"
    FOREIGN KEY ("payoutId") REFERENCES "CourierPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The difference entry, tied to the payout it balances, so it can be corrected
-- in place rather than found again by its wording.
ALTER TABLE "TreasuryEntry" ADD COLUMN "courierPayoutId" TEXT;
CREATE UNIQUE INDEX "TreasuryEntry_courierPayoutId_key" ON "TreasuryEntry"("courierPayoutId");
ALTER TABLE "TreasuryEntry" ADD CONSTRAINT "TreasuryEntry_courierPayoutId_fkey"
    FOREIGN KEY ("courierPayoutId") REFERENCES "CourierPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Entries written before the link existed. Their note has always named the
-- payout ("… paid ৳X on SFC-123; …"). Only the link is written: no amount moves.
UPDATE "TreasuryEntry" e
SET "courierPayoutId" = m."payoutId"
FROM (
    SELECT DISTINCT ON (p."id") p."id" AS "payoutId", t."id" AS "entryId"
    FROM "CourierPayout" p
    JOIN "TreasuryEntry" t
      ON t."workspaceId" = p."workspaceId"
     AND t."source" LIKE '% payout difference'
     AND position(' on ' || p."externalId" || ';' IN COALESCE(t."note", '')) > 0
    ORDER BY p."id", t."createdAt"
) m
WHERE e."id" = m."entryId";
