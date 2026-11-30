-- Rate types (B2B, DC, Co-Courier) for the Rate Calculator: each rate card has one (existing cards become B2B), and
-- each courier has its own ESS (₹), FSC (%) and GST (%) per rate type. Additive: no data is removed
-- (the cards' old fuel, GST and charge columns stay, unused).

-- CreateEnum
CREATE TYPE "RateType" AS ENUM ('b2b', 'dc', 'co_courier');

-- AlterTable
ALTER TABLE "rate_cards" ADD COLUMN     "rate_type" "RateType" NOT NULL DEFAULT 'b2b';

-- CreateTable
CREATE TABLE "courier_pricing" (
    "courier_id" UUID NOT NULL,
    "rate_type" "RateType" NOT NULL,
    "ess" DECIMAL(14,2) NOT NULL,
    "fsc_percent" DECIMAL(7,3) NOT NULL,
    "gst_percent" DECIMAL(7,3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "courier_pricing_pkey" PRIMARY KEY ("courier_id","rate_type")
);

-- AddForeignKey
ALTER TABLE "courier_pricing" ADD CONSTRAINT "courier_pricing_courier_id_fkey" FOREIGN KEY ("courier_id") REFERENCES "couriers"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- The calculator permission is now called "Rate Calculator" (prisma/seed.ts writes it for new databases).
UPDATE "permissions" SET "label" = 'Rate Calculator' WHERE "code" = 'calculator';
