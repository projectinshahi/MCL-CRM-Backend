-- Operations module: shipments imported from the client's Excel workbooks (src/modules/operations). Additive only:
-- two enums, four new tables and their indexes; no existing table, column or row is changed or removed.
--  - shipments: one row per shipment, with the client's columns; nothing is unique in the database, because the
--    column that identifies a shipment is chosen at each import, which checks it under an advisory lock.
--  - shipment_imports / shipment_import_rows: each uploaded workbook, its staged rows and what importing did to
--    each (the error report); rows go with their import (ON DELETE CASCADE).
--  - import_mappings: column mappings approved at import, reused for workbooks with the same headers.
-- A new page permission, "operations", is granted to the Admin role only (a new module: nobody loses access);
-- administrators give it to other roles in Users → Roles.

-- CreateEnum
CREATE TYPE "ShipmentImportStatus" AS ENUM ('uploaded', 'validated', 'imported', 'cancelled');

-- CreateEnum
CREATE TYPE "ImportMode" AS ENUM ('add', 'update');

-- CreateTable
CREATE TABLE "shipments" (
    "id" UUID NOT NULL,
    "awb_number" TEXT,
    "status" TEXT,
    "booking_date" DATE,
    "awb_no" TEXT,
    "forwarding_no" TEXT,
    "client_name" TEXT,
    "customer_name" TEXT,
    "customer_id" UUID,
    "weight_kg" DECIMAL(10,3),
    "sales_executive" TEXT,
    "sales_executive_id" UUID,
    "origin" TEXT,
    "destination" TEXT,
    "service_type" TEXT,
    "pickup_status" TEXT,
    "documentation_status" TEXT,
    "shipment_status" TEXT,
    "invoice" TEXT,
    "payment" TEXT,
    "assigned_operator" TEXT,
    "assigned_operator_id" UUID,
    "contact_number" TEXT,
    "imd_invoice" TEXT,
    "extra" JSONB NOT NULL DEFAULT '{}',
    "source" JSONB,
    "import_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID NOT NULL,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "shipments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shipment_imports" (
    "id" UUID NOT NULL,
    "file_name" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "file_hash" TEXT NOT NULL,
    "sheet_name" TEXT NOT NULL,
    "sheets" JSONB NOT NULL,
    "header_row" INTEGER NOT NULL,
    "headers" JSONB NOT NULL,
    "row_count" INTEGER NOT NULL,
    "mapping" JSONB,
    "match_key" TEXT,
    "mode" "ImportMode",
    "status" "ShipmentImportStatus" NOT NULL DEFAULT 'uploaded',
    "totals" JSONB NOT NULL DEFAULT '{}',
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "validated_at" TIMESTAMPTZ(3),
    "imported_at" TIMESTAMPTZ(3),

    CONSTRAINT "shipment_imports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shipment_import_rows" (
    "import_id" UUID NOT NULL,
    "row_number" INTEGER NOT NULL,
    "cells" JSONB NOT NULL,
    "planned" JSONB,
    "problems" JSONB,
    "outcome" TEXT,
    "shipment_id" UUID,

    CONSTRAINT "shipment_import_rows_pkey" PRIMARY KEY ("import_id","row_number")
);

-- CreateTable
CREATE TABLE "import_mappings" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "mapping" JSONB NOT NULL,
    "match_key" TEXT,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "import_mappings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "shipments_awb_number_idx" ON "shipments"("awb_number");

-- CreateIndex
CREATE INDEX "shipments_awb_no_idx" ON "shipments"("awb_no");

-- CreateIndex
CREATE INDEX "shipments_forwarding_no_idx" ON "shipments"("forwarding_no");

-- CreateIndex
CREATE INDEX "shipments_booking_date_idx" ON "shipments"("booking_date" DESC);

-- CreateIndex
CREATE INDEX "shipments_customer_id_idx" ON "shipments"("customer_id");

-- CreateIndex
CREATE INDEX "shipments_sales_executive_id_idx" ON "shipments"("sales_executive_id");

-- CreateIndex
CREATE INDEX "shipments_assigned_operator_id_idx" ON "shipments"("assigned_operator_id");

-- CreateIndex
CREATE INDEX "shipment_imports_created_at_idx" ON "shipment_imports"("created_at" DESC);

-- CreateIndex
CREATE INDEX "shipment_imports_file_hash_idx" ON "shipment_imports"("file_hash");

-- CreateIndex
CREATE UNIQUE INDEX "import_mappings_kind_signature_key" ON "import_mappings"("kind", "signature");

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_sales_executive_id_fkey" FOREIGN KEY ("sales_executive_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_assigned_operator_id_fkey" FOREIGN KEY ("assigned_operator_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_import_id_fkey" FOREIGN KEY ("import_id") REFERENCES "shipment_imports"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipment_imports" ADD CONSTRAINT "shipment_imports_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipment_import_rows" ADD CONSTRAINT "shipment_import_rows_import_id_fkey" FOREIGN KEY ("import_id") REFERENCES "shipment_imports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_mappings" ADD CONSTRAINT "import_mappings_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Permission for the Operations pages and endpoints
INSERT INTO "permissions" ("code", "label") VALUES ('operations', 'Operations')
ON CONFLICT ("code") DO UPDATE SET "label" = EXCLUDED."label";

INSERT INTO "role_permissions" ("role_id", "permission_code")
SELECT "id", 'operations' FROM "roles" WHERE "name" = 'Admin'
ON CONFLICT DO NOTHING;
