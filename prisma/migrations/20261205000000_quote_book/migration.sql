-- Rate Calculator → FedEx vs Aramex: the client's rate workbook, kept by version, and the managers' quote settings.
-- Additive only: two new tables; nothing existing changes.

-- CreateTable
CREATE TABLE "quote_books" (
    "id" UUID NOT NULL,
    "file_name" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "file_hash" TEXT NOT NULL,
    "tables" JSONB NOT NULL,
    "settings" JSONB NOT NULL,
    "summary" JSONB NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quote_books_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quote_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "values" JSONB NOT NULL,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "quote_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "quote_books_created_at_idx" ON "quote_books"("created_at" DESC);

-- AddForeignKey
ALTER TABLE "quote_books" ADD CONSTRAINT "quote_books_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_settings" ADD CONSTRAINT "quote_settings_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One settings row only.
ALTER TABLE "quote_settings" ADD CONSTRAINT "quote_settings_single_row" CHECK ("id" = 1);
