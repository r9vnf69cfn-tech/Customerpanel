-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "contractTerms" JSONB,
ADD COLUMN     "deliverableDefs" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "QuoteItem" ADD COLUMN     "contractTerms" JSONB;

-- AlterTable
ALTER TABLE "Service" ADD COLUMN     "contractTerms" JSONB;
