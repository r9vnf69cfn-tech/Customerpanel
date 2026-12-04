-- AlterTable
ALTER TABLE "Creative" ADD COLUMN     "deliverableId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Creative_deliverableId_key" ON "Creative"("deliverableId");

-- AddForeignKey
ALTER TABLE "Creative" ADD CONSTRAINT "Creative_deliverableId_fkey" FOREIGN KEY ("deliverableId") REFERENCES "Deliverable"("id") ON DELETE SET NULL ON UPDATE CASCADE;
