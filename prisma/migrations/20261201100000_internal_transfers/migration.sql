-- Operations → Internal Transfers: courier parcels moved between the Kochi and Kozhikode branches. Additive only:
-- new types, tables, a nullable users.branch column, three new permissions; no existing row is changed except that
-- users of the Admin role get branch "all" and the Admin role gets the new permissions (like "operations" before).

-- Transfer codes TRF-0001, TRF-0002, … (more digits once past 9999), made by the database so they never repeat.
CREATE SEQUENCE "transfer_code_seq" AS BIGINT START 1;
CREATE FUNCTION next_transfer_code() RETURNS TEXT LANGUAGE SQL VOLATILE AS $$
  SELECT 'TRF-' || lpad(n::text, greatest(4, length(n::text)), '0') FROM nextval('transfer_code_seq') AS n
$$;
-- CreateEnum
CREATE TYPE "Branch" AS ENUM ('kochi', 'kozhikode');

-- CreateEnum
CREATE TYPE "BranchAccess" AS ENUM ('kochi', 'kozhikode', 'all');

-- CreateEnum
CREATE TYPE "TransferStatus" AS ENUM ('in_transit', 'accepted', 'rejected');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "branch" "BranchAccess";

-- CreateTable
CREATE TABLE "transfers" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL DEFAULT next_transfer_code(),
    "from_branch" "Branch" NOT NULL,
    "to_branch" "Branch" NOT NULL,
    "transfer_date" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expected_delivery" DATE,
    "carrier" TEXT,
    "reference" TEXT,
    "description" TEXT,
    "quantity" INTEGER NOT NULL,
    "weight_kg" DECIMAL(10,3) NOT NULL,
    "dimension_length" DECIMAL(10,2),
    "dimension_width" DECIMAL(10,2),
    "dimension_height" DECIMAL(10,2),
    "dimension_unit" "DimensionUnit",
    "remarks" TEXT,
    "status" "TransferStatus" NOT NULL DEFAULT 'in_transit',
    "received_quantity" INTEGER,
    "receipt_note" TEXT,
    "created_by" UUID NOT NULL,
    "received_by" UUID,
    "received_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transfer_shipments" (
    "transfer_id" UUID NOT NULL,
    "shipment_id" UUID NOT NULL,

    CONSTRAINT "transfer_shipments_pkey" PRIMARY KEY ("transfer_id","shipment_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "transfers_code_key" ON "transfers"("code");

-- CreateIndex
CREATE INDEX "transfers_status_idx" ON "transfers"("status");

-- CreateIndex
CREATE INDEX "transfers_from_branch_idx" ON "transfers"("from_branch");

-- CreateIndex
CREATE INDEX "transfers_to_branch_idx" ON "transfers"("to_branch");

-- CreateIndex
CREATE INDEX "transfers_transfer_date_idx" ON "transfers"("transfer_date" DESC);

-- CreateIndex
CREATE INDEX "transfer_shipments_shipment_id_idx" ON "transfer_shipments"("shipment_id");

-- AddForeignKey
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_received_by_fkey" FOREIGN KEY ("received_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_shipments" ADD CONSTRAINT "transfer_shipments_transfer_id_fkey" FOREIGN KEY ("transfer_id") REFERENCES "transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_shipments" ADD CONSTRAINT "transfer_shipments_shipment_id_fkey" FOREIGN KEY ("shipment_id") REFERENCES "shipments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A transfer goes from one branch to the other, with at least one piece and some weight.
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_branches_differ" CHECK ("from_branch" <> "to_branch");
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_quantity_positive" CHECK ("quantity" >= 1);
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_weight_positive" CHECK ("weight_kg" > 0);
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_received_quantity_valid" CHECK ("received_quantity" IS NULL OR "received_quantity" >= 0);

-- Permissions (Users → Roles): see the page, dispatch transfers, accept / reject them at the destination branch.
-- Granted to the Admin role only; admins give them to other roles.
INSERT INTO "permissions" ("code", "label") VALUES
  ('transfers', 'Internal Transfers'),
  ('transfers_create', 'Create Transfers'),
  ('transfers_accept', 'Accept Transfers')
ON CONFLICT ("code") DO UPDATE SET "label" = EXCLUDED."label";

INSERT INTO "role_permissions" ("role_id", "permission_code")
SELECT r."id", p."code" FROM "roles" r CROSS JOIN (VALUES ('transfers'), ('transfers_create'), ('transfers_accept')) AS p("code")
WHERE r."name" = 'Admin'
ON CONFLICT DO NOTHING;

-- Administrators work with both branches.
UPDATE "users" SET "branch" = 'all' WHERE "branch" IS NULL AND "role_id" IN (SELECT "id" FROM "roles" WHERE "name" = 'Admin');
