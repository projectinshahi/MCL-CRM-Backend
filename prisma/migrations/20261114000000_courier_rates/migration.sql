-- Courier rate management: couriers, their accounts, weight rules, rate cards (prices, destination zones) and the
-- uploaded rate workbooks they came from. Additive only: new types and tables, nothing existing is changed.
-- Managing them uses the existing "settings" permission; the DTDC Calculator reads them with "calculator".

-- CreateEnum
CREATE TYPE "RateScope" AS ENUM ('domestic', 'international');

-- CreateEnum
CREATE TYPE "RateContents" AS ENUM ('any', 'document', 'non_document');

-- CreateEnum
CREATE TYPE "RateKind" AS ENUM ('flat', 'per_kg', 'additional');

-- CreateTable
CREATE TABLE "couriers" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "couriers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "courier_accounts" (
    "id" UUID NOT NULL,
    "courier_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "note" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "courier_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "weight_rules" (
    "id" UUID NOT NULL,
    "courier_id" UUID NOT NULL,
    "service" TEXT NOT NULL DEFAULT '',
    "use_volumetric" BOOLEAN NOT NULL DEFAULT true,
    "divisor" INTEGER,
    "min_chargeable_kg" DECIMAL(10,3),
    "steps" JSONB NOT NULL DEFAULT '[]',
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "weight_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_cards" (
    "id" UUID NOT NULL,
    "courier_id" UUID NOT NULL,
    "account_id" UUID,
    "name" TEXT NOT NULL,
    "scope" "RateScope" NOT NULL,
    "service" TEXT NOT NULL DEFAULT '',
    "contents" "RateContents" NOT NULL DEFAULT 'any',
    "origin" TEXT NOT NULL DEFAULT '',
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "fuel_percent" DECIMAL(7,3),
    "gst_percent" DECIMAL(7,3),
    "gst_included" BOOLEAN NOT NULL DEFAULT false,
    "charges" JSONB NOT NULL DEFAULT '[]',
    "import_id" UUID,
    "layout" JSONB,
    "created_by" UUID NOT NULL,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "rate_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_entries" (
    "id" UUID NOT NULL,
    "rate_card_id" UUID NOT NULL,
    "zone" TEXT NOT NULL,
    "zone_key" TEXT NOT NULL,
    "kind" "RateKind" NOT NULL,
    "from_kg" DECIMAL(16,8) NOT NULL,
    "to_kg" DECIMAL(16,8),
    "unit_kg" DECIMAL(16,8),
    "price" DECIMAL(24,10) NOT NULL,
    "label" TEXT NOT NULL,
    "cell" TEXT NOT NULL,

    CONSTRAINT "rate_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_zones" (
    "id" UUID NOT NULL,
    "rate_card_id" UUID NOT NULL,
    "destination" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "zone" TEXT NOT NULL,
    "zone_key" TEXT NOT NULL,
    "cell" TEXT NOT NULL,

    CONSTRAINT "rate_zones_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_imports" (
    "id" UUID NOT NULL,
    "file_name" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "file_hash" TEXT NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rate_imports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_import_sheets" (
    "import_id" UUID NOT NULL,
    "index" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "rows" JSONB NOT NULL,

    CONSTRAINT "rate_import_sheets_pkey" PRIMARY KEY ("import_id","index")
);

-- CreateIndex
CREATE UNIQUE INDEX "couriers_name_key" ON "couriers"("name");

-- CreateIndex
CREATE UNIQUE INDEX "courier_accounts_courier_id_name_key" ON "courier_accounts"("courier_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "weight_rules_courier_id_service_key" ON "weight_rules"("courier_id", "service");

-- CreateIndex
CREATE INDEX "rate_cards_courier_id_account_id_idx" ON "rate_cards"("courier_id", "account_id");

-- CreateIndex
CREATE INDEX "rate_entries_rate_card_id_zone_key_idx" ON "rate_entries"("rate_card_id", "zone_key");

-- CreateIndex
CREATE INDEX "rate_zones_rate_card_id_key_idx" ON "rate_zones"("rate_card_id", "key");

-- CreateIndex
CREATE INDEX "rate_imports_created_at_idx" ON "rate_imports"("created_at" DESC);

-- AddForeignKey
ALTER TABLE "courier_accounts" ADD CONSTRAINT "courier_accounts_courier_id_fkey" FOREIGN KEY ("courier_id") REFERENCES "couriers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_rules" ADD CONSTRAINT "weight_rules_courier_id_fkey" FOREIGN KEY ("courier_id") REFERENCES "couriers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_rules" ADD CONSTRAINT "weight_rules_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_cards" ADD CONSTRAINT "rate_cards_courier_id_fkey" FOREIGN KEY ("courier_id") REFERENCES "couriers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_cards" ADD CONSTRAINT "rate_cards_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "courier_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_cards" ADD CONSTRAINT "rate_cards_import_id_fkey" FOREIGN KEY ("import_id") REFERENCES "rate_imports"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_cards" ADD CONSTRAINT "rate_cards_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_cards" ADD CONSTRAINT "rate_cards_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_entries" ADD CONSTRAINT "rate_entries_rate_card_id_fkey" FOREIGN KEY ("rate_card_id") REFERENCES "rate_cards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_zones" ADD CONSTRAINT "rate_zones_rate_card_id_fkey" FOREIGN KEY ("rate_card_id") REFERENCES "rate_cards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_imports" ADD CONSTRAINT "rate_imports_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_import_sheets" ADD CONSTRAINT "rate_import_sheets_import_id_fkey" FOREIGN KEY ("import_id") REFERENCES "rate_imports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

