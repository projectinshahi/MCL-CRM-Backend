-- Rate Calculator: the client's FedEx and Aramex rules (2026-12-12) on the couriers themselves, replacing the workbook.
--  1. courier_pricing.margin_percent: rate = card price + margin, before ESS, surcharge and FSC (0 for every row now).
--  2. courier_surcharges: each courier's surcharge by destination country (FedEx demand surcharge, Aramex ESS),
--     ₹ per chargeable kg with a minimum.
--  3. The FedEx vs Aramex workbook tables (20261205000000_quote_book) are dropped, refused if either holds a row.
--  4. The couriers named FedEx and Aramex (if any) get the client's regions, FSC and GST.

-- The workbook tables are dropped only while empty: nothing uploaded is ever lost
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "quote_books") OR EXISTS (SELECT 1 FROM "quote_settings") THEN
    RAISE EXCEPTION 'quote_books / quote_settings hold data: back it up and empty them before this migration';
  END IF;
END $$;

-- DropForeignKey
ALTER TABLE "quote_books" DROP CONSTRAINT "quote_books_created_by_fkey";

-- DropForeignKey
ALTER TABLE "quote_settings" DROP CONSTRAINT "quote_settings_updated_by_fkey";

-- AlterTable
ALTER TABLE "courier_pricing" ADD COLUMN     "margin_percent" DECIMAL(7,3) NOT NULL DEFAULT 0;

-- DropTable
DROP TABLE "quote_books";

-- DropTable
DROP TABLE "quote_settings";

-- CreateTable
CREATE TABLE "courier_surcharges" (
    "id" UUID NOT NULL,
    "courier_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "countries" TEXT[],
    "per_kg" DECIMAL(14,2) NOT NULL,
    "min_charge" DECIMAL(14,2) NOT NULL DEFAULT 0,

    CONSTRAINT "courier_surcharges_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "courier_surcharges_courier_id_name_key" ON "courier_surcharges"("courier_id", "name");

-- AddForeignKey
ALTER TABLE "courier_surcharges" ADD CONSTRAINT "courier_surcharges_courier_id_fkey" FOREIGN KEY ("courier_id") REFERENCES "couriers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Not in schema.prisma: a list (none = every other country) and amounts that are never negative
ALTER TABLE "courier_surcharges" ADD CONSTRAINT "courier_surcharges_values_check" CHECK ("countries" IS NOT NULL AND "per_kg" >= 0 AND "min_charge" >= 0);

-- The client's FSC and GST for FedEx (59 %, 18 %) and Aramex (46 %, 18 %), every rate type, no ESS or margin:
-- replacing what was set for them
INSERT INTO "courier_pricing" ("courier_id", "rate_type", "margin_percent", "ess", "fsc_percent", "gst_percent", "updated_at")
SELECT c."id", t."rate_type", 0, 0, CASE lower(btrim(c."name")) WHEN 'fedex' THEN 59 ELSE 46 END, 18, CURRENT_TIMESTAMP
FROM "couriers" c
CROSS JOIN (VALUES ('b2b'::"RateType"), ('dc'::"RateType"), ('co_courier'::"RateType")) AS t("rate_type")
WHERE lower(btrim(c."name")) IN ('fedex', 'aramex')
ON CONFLICT ("courier_id", "rate_type") DO UPDATE
SET "margin_percent" = 0, "ess" = 0, "fsc_percent" = EXCLUDED."fsc_percent", "gst_percent" = 18, "updated_at" = CURRENT_TIMESTAMP;

-- Their surcharges by destination (₹/kg, minimum ₹). Europe and APAC as the client's workbook lists them.
INSERT INTO "courier_surcharges" ("id", "courier_id", "position", "name", "countries", "per_kg", "min_charge")
SELECT gen_random_uuid(), c."id", r."position", r."name", r."countries", r."per_kg", r."min_charge"
FROM "couriers" c
JOIN (VALUES
  ('fedex', 1, 'US, MX & Canada', ARRAY['CA','MX','PR','US','VI'], 120, 61),
  ('fedex', 2, 'Europe', ARRAY['AD','AL','AT','BA','BE','BG','BY','CH','CY','CZ','DE','DK','EE','ES','FI','FO','FR','GB','GI','GR','HR','HU','IE','IS','IT','LI','LT','LU','LV','MC','MD','ME','MK','MT','NL','NO','PL','PT','RO','RS','RU','SE','SI','SK','UA'], 93, 61),
  ('fedex', 3, 'Israel', ARRAY['IL'], 282, 92),
  ('fedex', 4, 'APAC (excl. AU & NZ)', ARRAY['AF','BD','BN','BT','CK','CN','FJ','FM','HK','ID','JP','KH','KI','KR','LA','LK','MH','MM','MN','MO','MV','MY','NC','NP','PF','PG','PH','PK','PW','SB','SG','TH','TL','TO','TV','TW','VN','VU','WS'], 33, 61),
  ('fedex', 5, 'AU & NZ', ARRAY['AU','NZ'], 51, 61),
  ('fedex', 6, 'GCC - AE, BH, JO, KW, OM, SA, QA', ARRAY['AE','BH','JO','KW','OM','QA','SA'], 51, 61),
  ('fedex', 7, 'Rest of World', ARRAY[]::TEXT[], 73, 61),
  ('aramex', 1, 'Taiwan / China / Hong Kong', ARRAY['CN','HK','TW'], 125, 0),
  ('aramex', 2, 'USA', ARRAY['US'], 340, 0),
  ('aramex', 3, 'Canada & Mexico', ARRAY['CA','MX'], 140, 0),
  ('aramex', 4, 'Europe / UK', ARRAY['AD','AL','AT','BA','BE','BG','BY','CH','CY','CZ','DE','DK','EE','ES','FI','FO','FR','GB','GI','GR','HR','HU','IE','IS','IT','LI','LT','LU','LV','MC','MD','ME','MK','MT','NL','NO','PL','PT','RO','RS','RU','SE','SI','SK','UA'], 75, 0),
  ('aramex', 5, 'UAE, KSA, Oman, Bahrain, Kuwait', ARRAY['AE','BH','KW','OM','SA'], 100, 0),
  ('aramex', 6, 'Rest of the Countries', ARRAY[]::TEXT[], 15, 0)
) AS r("courier", "position", "name", "countries", "per_kg", "min_charge") ON lower(btrim(c."name")) = r."courier";
