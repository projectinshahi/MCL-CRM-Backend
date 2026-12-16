-- The equation "FSC on rate + surcharge" splits by what the surcharge is called (2026-12-16): RATE + DS + FSC + GST
-- (FedEx Demand Surcharge) or RATE + ESS + FSC + GST (Aramex / DHL Extended Service Surcharge). Same sum, so no quote
-- changes. Cards named like FedEx get DS, the others ESS; "FSC on rate only" cards stay as they are.
CREATE TYPE "FormulaMode_new" AS ENUM ('ds', 'ess', 'rate_only');
ALTER TABLE "rate_cards" ALTER COLUMN "formula_mode" DROP DEFAULT;
ALTER TABLE "rate_cards" ALTER COLUMN "formula_mode" TYPE "FormulaMode_new" USING (
  CASE
    WHEN "formula_mode"::text = 'rate_only' THEN 'rate_only'
    WHEN "name" ILIKE '%fedex%' THEN 'ds'
    ELSE 'ess'
  END
)::"FormulaMode_new";
DROP TYPE "FormulaMode";
ALTER TYPE "FormulaMode_new" RENAME TO "FormulaMode";
ALTER TABLE "rate_cards" ALTER COLUMN "formula_mode" SET DEFAULT 'ds';
