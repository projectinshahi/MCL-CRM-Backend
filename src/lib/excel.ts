import { Readable } from "node:stream";
import type { RequestHandler, Response } from "express";
import ExcelJS from "exceljs";
import multer from "multer";
import { AppError } from "./errors.ts";
import { attachmentHeader, stampedName } from "./filename.ts";
import { logger } from "./logger.ts";

// Excel workbooks in and out (ExcelJS, .xlsx only). Reading streams the file: rows reach the caller one at a time, so
// memory stays flat however long a sheet is. Writing streams too, row by row, straight into the HTTP response.

/**
 * A cell as read, JSON-safe: text, number, true/false, a date ({ d: "2026-11-02" }, or with a time
 * "2026-11-02T10:30:00.000Z"), an Excel error ({ e: "#N/A" }), or null for an empty cell. Formulas give their result.
 */
export type Cell = string | number | boolean | { d: string } | { e: string } | null;

type ExcelValue = ExcelJS.CellValue | undefined;
export function cellOf(v: ExcelValue): Cell {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    const iso = v.toISOString();
    return { d: iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso };
  }
  if (typeof v === "string") return v.trim() === "" ? null : v;
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "object") {
    if ("result" in v) return cellOf(v.result as ExcelValue); // formula, shared formula
    if ("richText" in v) return cellOf(v.richText.map((t) => t.text).join(""));
    if ("error" in v) return { e: String(v.error) };
    if ("text" in v) return cellOf(v.text as ExcelValue); // hyperlink
  }
  return null;
}

const isBlank = (cells: Cell[]) => cells.every((c) => c === null);

/** "A" for the first column, "AB" for the 28th. */
export function columnLetter(index: number) {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Refuses what isn't an .xlsx workbook before trying to read it, with what to do about it. */
const MAX_BYTES = 20 * 1024 * 1024;

/** multipart/form-data with one workbook in "file" (20 MB at most), held in memory for reading. */
export const workbookUpload: RequestHandler = (req, res, next) =>
  multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 4 }, defParamCharset: "utf8" }).single("file")(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") return next(new AppError(413, "FILE_TOO_LARGE", "The file must be 20 MB or smaller.", { file: "The file must be 20 MB or smaller." }));
    next(new AppError(400, "MALFORMED_UPLOAD", "The upload could not be read. Please try again."));
  });

export function checkWorkbook(bytes: Buffer, fileName: string) {
  if (bytes.subarray(0, 8).equals(OLE))
    throw new AppError(422, "OLD_EXCEL_FORMAT", `“${fileName}” is an old Excel (.xls) file or is password-protected. Open it in Excel, choose File → Save As → Excel Workbook (.xlsx) without a password, and upload that.`, { file: "Save it as an Excel Workbook (.xlsx) first." });
  if (!bytes.subarray(0, 4).equals(ZIP) || !/\.(xlsx|xlsm)$/i.test(fileName))
    throw new AppError(422, "NOT_EXCEL", `“${fileName}” isn't an Excel workbook. Upload an .xlsx file.`, { file: "Upload an .xlsx file." });
}

export type SheetInfo = { name: string; rows: number };
export type ReadSheetOptions = {
  /**
   * By name. Without one, the first sheet whose header row scores at least 2 (names two known columns); when none
   * does, the result says so (sheet: null) and the caller can read again naming the sheet it wants.
   */
  sheet?: string;
  headerRow?: number; // Excel row number of the headers; default detected
  /** How likely a row is the header row (e.g. how many known column names it holds); the best of the first rows wins. */
  scoreHeader: (cells: Cell[]) => number;
  maxRows: number; // data rows of the chosen sheet beyond this are refused
  /** Called once the headers are known, before the first data row. */
  onHeaders: (sheet: string, headerRow: number, headers: Cell[]) => Promise<void>;
  /** Each non-blank data row of the chosen sheet, in order (row = Excel row number). */
  onRow: (row: number, cells: Cell[]) => Promise<void>;
};

const HEADER_SCAN = 25; // rows looked at for the header row (title rows above it are skipped)

/** An error thrown by the caller's own callbacks: passed on as it is, never blamed on the workbook. */
class CallerError {
  constructor(readonly error: unknown) {}
}
const caller = async (fn: () => Promise<void>) => {
  try {
    await fn();
  } catch (e) {
    throw e instanceof AppError ? e : new CallerError(e);
  }
};

/** The zip's entry names in the order they are stored (from its central directory), or null if it has none. */
function zipOrder(bytes: Buffer): string[] | null {
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (bytes.readUInt32LE(i) !== 0x06054b50) continue; // end of central directory
    const count = bytes.readUInt16LE(i + 10);
    let p = bytes.readUInt32LE(i + 16);
    const entries: { name: string; at: number }[] = [];
    for (let n = 0; n < count && p + 46 <= bytes.length && bytes.readUInt32LE(p) === 0x02014b50; n++) {
      const nameLength = bytes.readUInt16LE(p + 28);
      entries.push({ name: bytes.toString("utf8", p + 46, p + 46 + nameLength), at: bytes.readUInt32LE(p + 42) });
      p += 46 + nameLength + bytes.readUInt16LE(p + 30) + bytes.readUInt16LE(p + 32);
    }
    return entries.sort((a, b) => a.at - b.at).map((e) => e.name);
  }
  return null;
}

type SheetRows = { name: string; rows: AsyncIterable<{ number: number; values: ExcelValue[] }> };
const valuesOf = (row: ExcelJS.Row) => (Array.isArray(row.values) ? (row.values as ExcelValue[]).slice(1) : []);

/**
 * The workbook's sheets and rows. Excel stores the workbook part before the sheets, and such files are streamed row by
 * row. Some other programs store it after them, which ExcelJS's streaming reader can't handle (it needs the sheet
 * names first): those files, at most MAX_BYTES, are read whole instead.
 */
async function* sheetsOf(bytes: Buffer): AsyncGenerator<SheetRows> {
  const names = zipOrder(bytes) ?? [];
  const workbookAt = names.indexOf("xl/workbook.xml");
  const firstSheetAt = names.findIndex((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  if (workbookAt >= 0 && (firstSheetAt < 0 || workbookAt < firstSheetAt)) {
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(bytes), { sharedStrings: "cache", styles: "cache", hyperlinks: "ignore", worksheets: "emit", entries: "emit" });
    for await (const ws of reader) {
      const name = (ws as unknown as { name?: string }).name ?? "";
      yield { name, rows: (async function* () { for await (const row of ws) yield { number: row.number, values: valuesOf(row) }; })() };
    }
    return;
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  for (const ws of wb.worksheets) {
    const rows: { number: number; values: ExcelValue[] }[] = [];
    ws.eachRow((row) => void rows.push({ number: row.number, values: valuesOf(row) }));
    yield { name: ws.name, rows: (async function* () { yield* rows; })() };
  }
}

export type Grid = { name: string; rows: Cell[][] }; // rows[n] = Excel row n + 1, empty cells at the end left off

/**
 * Every sheet of a workbook as a grid of cells, for files read as tables rather than as rows of records (rate cards:
 * stacked tables, notes, zone lists side by side). Bounded, so a huge file is refused instead of filling memory.
 */
export async function readGrids(bytes: Buffer, limits = { rowsPerSheet: 20_000, cells: 1_000_000 }): Promise<Grid[]> {
  const grids: Grid[] = [];
  let cells = 0;
  try {
    for await (const sheet of sheetsOf(bytes)) {
      const rows: Cell[][] = [];
      for await (const row of sheet.rows) {
        if (row.number > limits.rowsPerSheet)
          throw new AppError(422, "TOO_MANY_ROWS", `The sheet “${sheet.name}” has more than ${limits.rowsPerSheet.toLocaleString("en-IN")} rows.`, { file: "Too many rows." });
        const values = Array.from(row.values, (v) => cellOf(v)); // ExcelJS leaves holes for empty cells: null, not a hole
        let n = values.length;
        while (n && values[n - 1] === null) n--;
        if (!n) continue;
        cells += n;
        if (cells > limits.cells) throw new AppError(422, "WORKBOOK_TOO_LARGE", "This workbook has too many cells to read. Remove the sheets you don't need and upload it again.", { file: "Too many cells." });
        while (rows.length < row.number - 1) rows.push([]);
        rows[row.number - 1] = values.slice(0, n);
      }
      grids.push({ name: sheet.name, rows });
    }
  } catch (e) {
    if (e instanceof AppError) throw e;
    logger.warn({ reason: String((e as Error)?.message ?? e) }, "an uploaded workbook could not be read");
    throw new AppError(422, "UNREADABLE_EXCEL", "The workbook couldn't be read. Open it in Excel, save it again as .xlsx, and upload that.", { file: "This workbook couldn't be read." });
  }
  if (!grids.some((g) => g.rows.length)) throw new AppError(422, "EMPTY_WORKBOOK", "Every sheet in this workbook is empty.", { file: "No rows to read." });
  return grids;
}

/**
 * Reads one sheet of an .xlsx workbook: finds its header row, then hands over the data rows below it. Every sheet's
 * name and size is returned, so another can be picked. Throws AppError for anything the user can act on.
 */
export async function readSheet(bytes: Buffer, o: ReadSheetOptions): Promise<{ sheets: SheetInfo[]; sheet: string | null; headerRow: number; dataRows: number }> {
  const sheets: SheetInfo[] = [];
  let chosen: { name: string; headerRow: number } | null = null;
  let chosenRows = 0;
  const take = async (n: number, cells: Cell[]) => {
    if (++chosenRows > o.maxRows)
      throw new AppError(422, "TOO_MANY_ROWS", `This sheet has more than ${o.maxRows.toLocaleString("en-IN")} rows. Split it into smaller files and upload them one after another.`, { file: "Too many rows." });
    await caller(() => o.onRow(n, cells));
  };
  // Settles a sheet's header row from its first rows: takes the sheet (headers reported, rows below handed over) or,
  // when picking automatically and nothing there looks like shipment headers, passes it by.
  const decide = async (head: { n: number; cells: Cell[] }[], name: string) => {
    const best = headerOf(head, o, name);
    if (o.sheet === undefined && best.score < 2) return false;
    await caller(() => o.onHeaders(name, best.n, best.cells));
    for (const h of head) if (h.n > best.n) await take(h.n, h.cells);
    chosen = { name, headerRow: best.n };
    return true;
  };
  try {
    for await (const ws of sheetsOf(bytes)) {
      const name = ws.name || `Sheet${sheets.length + 1}`;
      const info: SheetInfo = { name, rows: 0 };
      sheets.push(info);
      let state: "scan" | "take" | "pass" = !chosen && (o.sheet === undefined || o.sheet === name) ? "scan" : "pass";
      const head: { n: number; cells: Cell[] }[] = []; // the first rows, until the header row is settled
      for await (const row of ws.rows) {
        const cells = Array.from(row.values, cellOf);
        if (isBlank(cells)) continue;
        info.rows++;
        if (state === "take") await take(row.number, cells);
        if (state !== "scan") continue;
        head.push({ n: row.number, cells });
        if (o.headerRow ? row.number < o.headerRow : head.length < HEADER_SCAN) continue;
        state = (await decide(head, name)) ? "take" : "pass";
      }
      if (state === "scan" && head.length) await decide(head, name); // a short sheet: every row was looked at
    }
  } catch (e) {
    if (e instanceof CallerError) throw e.error;
    if (e instanceof AppError) throw e;
    logger.warn({ reason: String((e as Error)?.message ?? e) }, "an uploaded workbook could not be read");
    throw new AppError(422, "UNREADABLE_EXCEL", "The workbook couldn't be read. Open it in Excel, save it again as .xlsx, and upload that.", { file: "This workbook couldn't be read." });
  }
  const picked = chosen as { name: string; headerRow: number } | null;
  if (!picked && o.sheet !== undefined) {
    if (!sheets.some((s) => s.name === o.sheet)) throw new AppError(422, "NO_SUCH_SHEET", `The workbook has no sheet named “${o.sheet}”.`, { sheet: "No sheet with this name." });
    throw new AppError(422, "EMPTY_WORKBOOK", `The sheet “${o.sheet}” is empty.`, { file: "No rows to import." });
  }
  return { sheets, sheet: picked?.name ?? null, headerRow: picked?.headerRow ?? 0, dataRows: chosenRows };
}

/** The header row among a sheet's first rows: the one asked for, else the one naming the most known columns. */
function headerOf(head: { n: number; cells: Cell[] }[], o: ReadSheetOptions, sheet: string) {
  if (o.headerRow) {
    const wanted = head.find((h) => h.n === o.headerRow);
    if (!wanted) throw new AppError(422, "NO_HEADER_ROW", `Row ${o.headerRow} of “${sheet}” is empty or missing. Pick the row that holds the column names.`, { headerRow: "This row is empty." });
    return { ...wanted, score: o.scoreHeader(wanted.cells) };
  }
  let best = { ...head[0]!, score: o.scoreHeader(head[0]!.cells) };
  for (const h of head) {
    const score = o.scoreHeader(h.cells);
    if (score > best.score) best = { ...h, score };
  }
  // Nothing recognised: the first row with two or more text cells is the likeliest header row
  if (best.score < 2) best = { ...(head.find((h) => h.cells.filter((c) => typeof c === "string").length >= 2) ?? head[0]!), score: best.score };
  return best;
}

// ---------- writing ----------

export type XlsxColumn = { header: string; width?: number; numFmt?: string };

/**
 * Streams an .xlsx download named `<name or fileName>_<India date>_<time>.xlsx`, `at` being when it came to be (generated
 * now, unless the caller passes the time of the record it reports on); the workbook's own Created / Modified say the same. `fill` adds sheets and rows;
 * each row is committed as it is written, so memory stays flat. Strings stay text in Excel (an AWB keeps its
 * leading zeros, and "=…" is never run as a formula: formulas are a separate cell type ExcelJS only writes when asked).
 */
export async function sendXlsx(res: Response, name: string, fill: (wb: ExcelJS.stream.xlsx.WorkbookWriter) => Promise<void>, fileName?: string, at = new Date()) {
  res.set({ "Content-Type": XLSX_TYPE, "Content-Disposition": attachmentHeader(stampedName(fileName ?? `${name}.xlsx`, at)), "Cache-Control": "private, no-store" });
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true, useSharedStrings: false, created: at, modified: at, creator: "MCL CRM" } as ConstructorParameters<typeof ExcelJS.stream.xlsx.WorkbookWriter>[0]);
  await fill(wb);
  await wb.commit();
}

/**
 * A moment as an Excel date-time cell showing India time. Excel cells have no time zone, so the value written is the
 * India wall-clock time (UTC+5:30; India has no daylight saving). Sorting and filtering then work as dates.
 */
export const indiaTimeCell = (d: Date) => new Date(d.getTime() + 330 * 60_000);
/** How a date-time cell reads: 04-12-2026 10:35:22 AM */
export const DATE_TIME_FORMAT = "dd-mm-yyyy hh:mm:ss AM/PM";

/** A sheet with a bold, frozen header row and the given columns (widths, number formats). */
export function addSheet(wb: ExcelJS.stream.xlsx.WorkbookWriter, name: string, columns: XlsxColumn[]) {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = columns.map((c) => ({ header: c.header, key: c.header, width: c.width ?? Math.min(40, Math.max(12, c.header.length + 4)), style: c.numFmt ? { numFmt: c.numFmt } : {} }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).commit();
  return ws;
}

/** A cell as it was read, written back the same way (a date as a date, a number as a number). */
export function cellValue(c: Cell): ExcelJS.CellValue {
  if (c === null) return null;
  if (typeof c === "object") return "d" in c ? new Date(c.d.length === 10 ? `${c.d}T00:00:00.000Z` : c.d) : c.e;
  return c;
}
