-- Leads: customer types B2B / DC / Co-Courier, rate, service, quantity and product dimensions (2026-12-01).
-- Nothing is dropped or reset: existing leads and customers keep every value; "direct" becomes "dc" (direct customer).

-- Customer type: renamed in place (rows keep their value), plus the new Co-Courier type
ALTER TYPE "CustomerType" RENAME VALUE 'direct' TO 'dc';
ALTER TYPE "CustomerType" ADD VALUE 'co_courier';
-- Customers keep the type as text (copied from their lead): the same rename
UPDATE "customers" SET "type" = 'dc' WHERE "type" = 'direct';

-- CreateEnum
CREATE TYPE "DimensionUnit" AS ENUM ('cm', 'inch');

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "dimension_height" DECIMAL(10,2),
ADD COLUMN     "dimension_length" DECIMAL(10,2),
ADD COLUMN     "dimension_unit" "DimensionUnit",
ADD COLUMN     "dimension_width" DECIMAL(10,2),
ADD COLUMN     "quantity" INTEGER,
ADD COLUMN     "rate" DECIMAL(14,2),
ADD COLUMN     "service_id" UUID;

-- CreateTable
CREATE TABLE "services" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "services_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "services_name_key" ON "services"("name");

-- CreateIndex
CREATE INDEX "leads_service_id_idx" ON "leads"("service_id");

-- AddForeignKey
ALTER TABLE "leads" ADD CONSTRAINT "leads_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
