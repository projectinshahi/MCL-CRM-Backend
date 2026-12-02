-- Internal transfers: the person at the destination branch a transfer is assigned to (optional). Additive only.
-- AlterTable
ALTER TABLE "transfers" ADD COLUMN     "assigned_to" UUID;

-- CreateIndex
CREATE INDEX "transfers_assigned_to_idx" ON "transfers"("assigned_to");

-- AddForeignKey
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_assigned_to_fkey" FOREIGN KEY ("assigned_to") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

