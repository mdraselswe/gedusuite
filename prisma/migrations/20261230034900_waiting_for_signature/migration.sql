-- What a paper will change once both sides have signed it. Nothing until then.
ALTER TABLE "ContractDocument" ADD COLUMN "pending" TEXT;
