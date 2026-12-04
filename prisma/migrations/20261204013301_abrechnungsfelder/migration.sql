-- AlterTable
ALTER TABLE "BillableItem" ADD COLUMN     "costKind" "CostKind" NOT NULL DEFAULT 'FEE';

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "creditedCents" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "InvoiceLine" ADD COLUMN     "costKind" "CostKind" NOT NULL DEFAULT 'FEE';
