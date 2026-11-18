export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new AppError(404, "NOT_FOUND", `${what} not found.`);

export const invalid = (fields: Record<string, string>) =>
  new AppError(422, "VALIDATION_FAILED", "The submitted data is invalid.", fields);

type DbError = { code?: string; meta?: { driverAdapterError?: { cause?: { kind?: string } } } } | null;
/** What refused a raw statement (P2010), as the driver adapter names it. */
const rawKind = (e: unknown) => ((e as DbError)?.code === "P2010" ? (e as DbError)!.meta?.driverAdapterError?.cause?.kind : undefined);

/** A unique constraint refused the write: P2002 from Prisma's own queries, or inside P2010 from a raw statement. */
export const isUniqueViolation = (e: unknown) => (e as DbError)?.code === "P2002" || rawKind(e) === "UniqueConstraintViolation";

/**
 * The database lacks a table or column this code uses: a migration in prisma/migrations hasn't been applied to it
 * (P2021 / P2022 from Prisma's own queries, inside P2010 from a raw statement).
 */
export const isSchemaBehind = (e: unknown) => ["P2021", "P2022"].includes((e as DbError)?.code ?? "") || ["TableDoesNotExist", "ColumnNotFound"].includes(rawKind(e) ?? "");

/** A raw write named a row that no longer exists (removed between the route's checks and the write). */
export const isMissingReference = (e: unknown) => rawKind(e) === "ForeignKeyConstraintViolation";
