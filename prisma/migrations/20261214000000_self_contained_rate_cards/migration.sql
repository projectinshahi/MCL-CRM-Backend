-- Self-contained rate cards (2026-12-14): each card has its own FSC, GST, formula and surcharge groups, replacing the
-- couriers' pricing per rate type and surcharge regions. Every card quotes as it does today:
--  1. rate_cards.fsc_percent / gst_percent from its courier's pricing for the card's rate type; formula_mode
--     rate_and_surcharge (FSC on the rate and surcharge, as before).
--  2. rate_card_groups: an international card gets its courier's surcharge regions; a courier's fixed ESS becomes one
--     group for every country, ₹0/kg with the ESS as its minimum.
--  3. What isn't entered any more keeps its default (no account, service, origin or expiry; contents any). A card that
--     isn't used today (not in force by its dates, an inactive courier or account, an account's own rates) is switched
--     off instead, so nothing starts quoting.
--  4. Dropped: courier_pricing, courier_surcharges, the Excel upload records (rate_imports, rate_import_sheets,
--     rate_cards.import_id / layout, the cells) and the unused rate_cards.fuel_percent / gst_included / charges.

-- Refused, changing nothing, where a card couldn't quote as it does today
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "rate_cards" c WHERE NOT EXISTS (SELECT 1 FROM "courier_pricing" p WHERE p."courier_id" = c."courier_id" AND p."rate_type" = c."rate_type")) THEN
    RAISE EXCEPTION 'A rate card''s courier has no FSC and GST for the card''s rate type: set them or delete the card first';
  END IF;
  IF EXISTS (SELECT 1 FROM "courier_pricing" WHERE "margin_percent" <> 0) THEN
    RAISE EXCEPTION 'A courier has a margin: rate cards have none after this migration';
  END IF;
  IF EXISTS (SELECT 1 FROM "rate_cards" WHERE "currency" <> 'INR') THEN
    RAISE EXCEPTION 'A rate card isn''t in INR';
  END IF;
  IF EXISTS (SELECT 1 FROM "rate_cards" c JOIN "courier_pricing" p ON p."courier_id" = c."courier_id" AND p."rate_type" = c."rate_type"
             WHERE p."ess" > 0 AND c."scope" = 'international' AND EXISTS (SELECT 1 FROM "courier_surcharges" s WHERE s."courier_id" = c."courier_id")) THEN
    RAISE EXCEPTION 'A courier has both an ESS and surcharge regions: one list of surcharge groups can''t hold both';
  END IF;
  IF EXISTS (SELECT 1 FROM "weight_rules" WHERE "service" <> '') THEN
    RAISE EXCEPTION 'A weight rule is for one service: services aren''t entered after this migration';
  END IF;
END $$;

-- CreateEnum
CREATE TYPE "FormulaMode" AS ENUM ('rate_and_surcharge', 'rate_only');

-- 1. Each card's FSC and GST
ALTER TABLE "rate_cards" ADD COLUMN "formula_mode" "FormulaMode" NOT NULL DEFAULT 'rate_and_surcharge',
ADD COLUMN "fsc_percent" DECIMAL(7,3),
ALTER COLUMN "scope" SET DEFAULT 'international';

UPDATE "rate_cards" c SET "fsc_percent" = p."fsc_percent", "gst_percent" = p."gst_percent"
FROM "courier_pricing" p WHERE p."courier_id" = c."courier_id" AND p."rate_type" = c."rate_type";

ALTER TABLE "rate_cards" ALTER COLUMN "fsc_percent" SET NOT NULL,
ALTER COLUMN "gst_percent" SET NOT NULL;

-- 2. Each card's surcharge groups
CREATE TABLE "rate_card_groups" (
    "id" UUID NOT NULL,
    "rate_card_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "countries" TEXT[],
    "per_kg" DECIMAL(14,2) NOT NULL,
    "min_charge" DECIMAL(14,2) NOT NULL DEFAULT 0,

    CONSTRAINT "rate_card_groups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "rate_card_groups_rate_card_id_name_key" ON "rate_card_groups"("rate_card_id", "name");

-- AddForeignKey
ALTER TABLE "rate_card_groups" ADD CONSTRAINT "rate_card_groups_rate_card_id_fkey" FOREIGN KEY ("rate_card_id") REFERENCES "rate_cards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Not in schema.prisma: a list (none = every other country) and amounts that are never negative
ALTER TABLE "rate_card_groups" ADD CONSTRAINT "rate_card_groups_values_check" CHECK ("countries" IS NOT NULL AND "per_kg" >= 0 AND "min_charge" >= 0);

INSERT INTO "rate_card_groups" ("id", "rate_card_id", "position", "name", "countries", "per_kg", "min_charge")
SELECT gen_random_uuid(), c."id", s."position", s."name", s."countries", s."per_kg", s."min_charge"
FROM "rate_cards" c JOIN "courier_surcharges" s ON s."courier_id" = c."courier_id"
WHERE c."scope" = 'international';

INSERT INTO "rate_card_groups" ("id", "rate_card_id", "position", "name", "countries", "per_kg", "min_charge")
SELECT gen_random_uuid(), c."id", 1, 'ESS', ARRAY[]::TEXT[], 0, p."ess"
FROM "rate_cards" c JOIN "courier_pricing" p ON p."courier_id" = c."courier_id" AND p."rate_type" = c."rate_type"
WHERE p."ess" > 0;

-- 3. The fields that aren't entered any more
UPDATE "rate_cards" c SET "active" = false
WHERE c."active" AND (
  c."effective_from" > (now() AT TIME ZONE 'Asia/Kolkata')::date
  OR c."effective_to" < (now() AT TIME ZONE 'Asia/Kolkata')::date
  OR c."account_id" IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM "couriers" k WHERE k."id" = c."courier_id" AND k."active")
);
UPDATE "rate_cards" SET "account_id" = NULL, "service" = '', "contents" = 'any', "origin" = '', "effective_to" = NULL,
"effective_from" = LEAST("effective_from", (now() AT TIME ZONE 'Asia/Kolkata')::date);
UPDATE "couriers" SET "active" = true WHERE NOT "active";

-- 4. What is replaced
-- DropForeignKey
ALTER TABLE "courier_pricing" DROP CONSTRAINT "courier_pricing_courier_id_fkey";

-- DropForeignKey
ALTER TABLE "courier_surcharges" DROP CONSTRAINT "courier_surcharges_courier_id_fkey";

-- DropForeignKey
ALTER TABLE "rate_cards" DROP CONSTRAINT "rate_cards_import_id_fkey";

-- DropForeignKey
ALTER TABLE "rate_import_sheets" DROP CONSTRAINT "rate_import_sheets_import_id_fkey";

-- DropForeignKey
ALTER TABLE "rate_imports" DROP CONSTRAINT "rate_imports_created_by_fkey";

-- AlterTable
ALTER TABLE "rate_cards" DROP COLUMN "charges",
DROP COLUMN "fuel_percent",
DROP COLUMN "gst_included",
DROP COLUMN "import_id",
DROP COLUMN "layout";

-- AlterTable
ALTER TABLE "rate_entries" DROP COLUMN "cell";

-- AlterTable
ALTER TABLE "rate_zones" DROP COLUMN "cell";

-- DropTable
DROP TABLE "courier_pricing";

-- DropTable
DROP TABLE "courier_surcharges";

-- DropTable
DROP TABLE "rate_import_sheets";

-- DropTable
DROP TABLE "rate_imports";
