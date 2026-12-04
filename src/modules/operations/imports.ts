import { createHash, randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { Prisma } from "../../generated/prisma/client.ts";
import { audit } from "../../lib/audit.ts";
import { COUNTRIES } from "../../lib/countries.ts";
import { AppError, invalid, notFound } from "../../lib/errors.ts";
import { addSheet, cellValue, checkWorkbook, columnLetter, readSheet, sendXlsx, workbookUpload, type Cell, type ReadSheetOptions } from "../../lib/excel.ts";
import { indiaDate } from "../../lib/format.ts";
import { idParam, listOf, pageQuery, paged } from "../../lib/http.ts";
import { checkPhone } from "../../lib/phone.ts";
import { prisma } from "../../lib/prisma.ts";
import { me, requirePermission } from "../../middleware/auth.ts";
import {
  CATEGORY_FIELDS, FIELD_KEYS, fieldOf, MATCH_KEYS, SHIPMENT_FIELDS, cellText, columnNames, headerScore, nameKey, normHeader,
  numberText, signature, suggestMapping, toDate, toId, toText, toWeight, type FieldKey, type MatchKey, type Target,
} from "./fields.ts";

// Shipment Excel import: Upload → Map → Check → Import.
//  1. POST /operations/imports      the workbook is read (streamed) and its rows staged; nothing is a shipment yet
//  2. POST …/:id/validate           with a column mapping, match column and mode: every row is converted and checked,
//                                   and what importing would do is worked out (create / update with its changes /
//                                   unchanged / not imported, and why). Nothing is written to shipments.
//  3. POST …/:id/commit             the same checks again, under a lock and in one transaction, then the writes. Rows
//                                   with errors or duplicates are never imported; "attention" rows only if asked.
// Imports never delete: a shipment missing from the file is left as it is. In update mode an empty cell never
// clears a value, and only the columns the file maps are compared and changed.

const MAX_ROWS = 25_000; // data rows per file
const BATCH = 2000; // rows per SQL statement (a few MB at most): round trips, not row counts, cost most on a remote database

type ImportMode = "add" | "update";
type Level = "error" | "duplicate" | "attention";
export type Problem = { field: string | null; level: Level; message: string; value?: string }; // value: a new list value
type Category = "valid" | "attention" | "duplicate" | "invalid";
type Action = "create" | "update" | "unchanged" | "none";
type Change = { field: string; label: string; from: string | null; to: string | null };
type Links = { customerId?: string | null; salesExecutiveId?: string | null; assignedOperatorId?: string | null };
/** One staged row after checking: what it holds and what importing it would do. */
type Planned = {
  rowNumber: number;
  set: Partial<Record<FieldKey, string>>;
  extra: Record<string, string>;
  source: Record<string, Cell>;
  links: Links;
  problems: Problem[];
  category: Category;
  action: Action;
  target: string | null; // the shipment it updates
  changes: Change[];
};
type Db = typeof prisma | Prisma.TransactionClient;

// Model field ↔ column, as in schema.prisma (camelCase → snake_case).
const snake = (f: string) => f.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const col = (f: string) => Prisma.raw(`"${snake(f)}"`);
const LINK_OF: Partial<Record<FieldKey, keyof Links>> = { customerName: "customerId", salesExecutive: "salesExecutiveId", assignedOperator: "assignedOperatorId" };
/** Columns an update import may change, with their SQL types (as in schema.prisma). */
const UPDATABLE: [string, string][] = [
  ...FIELD_KEYS.map((f): [string, string] => [snake(f), f === "bookingDate" ? "date" : f === "weightKg" ? "numeric(10,3)" : "text"]),
  ...Object.values(LINK_OF).map((l): [string, string] => [snake(l), "uuid"]),
];

// ---------- reading the staged rows into shipment values ----------

/** Converts one cell for a field; problems found here are errors (the value can't be saved as written). */
function convert(key: FieldKey, c: Cell) {
  const f = fieldOf(key);
  switch (f.type) {
    case "id":
      return toId(c, f.header);
    case "date":
      return toDate(c, f.header);
    case "weight":
      return toWeight(c, f.header);
    case "phone":
      return typeof c === "number" ? { value: numberText(c) } : toText(c, f.header, 40);
    case "text":
      return toText(c, f.header, 500);
    default:
      return toText(c, f.header, 200);
  }
}

function readRow(cells: Cell[], headers: string[], mapping: Target[]) {
  const set: Partial<Record<FieldKey, string>> = {};
  const extra: Record<string, string> = {};
  const source: Record<string, Cell> = {};
  const problems: Problem[] = [];
  headers.forEach((h, i) => {
    const c = cells[i] ?? null;
    if (c === null) return;
    source[h] = c; // the whole row is kept, skipped columns included
    const t = mapping[i];
    if (t === "skip") return;
    const r = t === "extra" ? toText(c, h, 2000) : convert(t!, c);
    if ("error" in r) problems.push({ field: t === "extra" ? h : t!, level: "error", message: r.error });
    else if (r.value !== null) {
      if (t === "extra") extra[h] = r.value;
      else set[t!] = r.value;
    }
  });
  return { set, extra, source, problems };
}

/** Shown in change lists the way the screen shows it: dates dd/mm/yyyy, weights without trailing zeros. */
const display = (key: string, v: string | null) => (v === null ? null : key === "bookingDate" ? indiaDate(v) : key === "weightKg" ? String(Number(v)) : v);

type Existing = { id: string; version: number; extra: Record<string, string> } & Links & Record<FieldKey, string | null>;

/**
 * Shipments whose `key` column is one of `keys` (values as text), locked when importing: one query for the whole file,
 * answered from the column's index (shipments_awb_number_idx, …_awb_no_idx, …_forwarding_no_idx).
 */
async function existingByKey(db: Db, key: MatchKey, keys: string[], lock: boolean) {
  const found = new Map<string, Existing[]>();
  if (!keys.length) return found;
  const rows = await db.$queryRaw<Record<string, unknown>[]>`
    SELECT id, version, extra, customer_id, sales_executive_id, assigned_operator_id,
           ${Prisma.join(FIELD_KEYS.map((f) => Prisma.sql`${col(f)}::text AS ${Prisma.raw(`"${f}"`)}`))}
    FROM shipments WHERE ${col(key)} = ANY(${keys}::text[]) ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  for (const r of rows) {
    const e = { ...(r as Record<FieldKey, string | null>), id: r.id as string, version: r.version as number, extra: (r.extra ?? {}) as Record<string, string>, customerId: r.customer_id as string | null, salesExecutiveId: r.sales_executive_id as string | null, assignedOperatorId: r.assigned_operator_id as string | null };
    const k = e[key]!;
    const list = found.get(k);
    if (list) list.push(e);
    else found.set(k, [e]);
  }
  return found;
}

/** Names → ids, for linking a written name to CRM records only when exactly one matches. */
const byName = <T extends { id: string; name: string }>(rows: T[]) => {
  const m = new Map<string, string[]>();
  for (const r of rows) m.set(nameKey(r.name), [...(m.get(nameKey(r.name)) ?? []), r.id]);
  return m;
};

/**
 * Values each list-like column already holds, lower-cased → as written (so "delivered" is saved as "Delivered"), and
 * which columns hold any: a value is pointed out as new only once the CRM has values for its column (the first
 * import sets them).
 */
async function knownValues(db: Db) {
  const rows = await db.$queryRaw<{ f: string; v: string }[]>`
    ${Prisma.join(
      CATEGORY_FIELDS.map((f) => Prisma.sql`(SELECT DISTINCT ${f}::text AS f, ${col(f)} AS v FROM shipments WHERE ${col(f)} IS NOT NULL LIMIT 1000)`),
      " UNION ALL ",
    )}`;
  const known = new Map<string, Map<string, string>>(CATEGORY_FIELDS.map((f) => [f, new Map()]));
  for (const r of rows) known.get(r.f)!.set(r.v.toLowerCase(), r.v);
  const used = new Set(rows.map((r) => r.f));
  // Destinations and origins may also be any country, by its name or ISO code
  for (const f of ["origin", "destination"]) for (const [code, name] of COUNTRIES) known.get(f)!.set(name.toLowerCase(), name), known.get(f)!.set(code.toLowerCase(), code);
  return { known, used };
}

const phoneOk = (s: string) => "e164" in checkPhone(s) || (/^\d{11,15}$/.test(s) && "e164" in checkPhone(`+${s}`));

type Plan = { mapping: Target[]; matchKey: MatchKey; mode: ImportMode };
type ImportRow = { id: string; headers: unknown; mapping?: unknown };

/** Checks every staged row against `plan` and works out what importing it would do. Reads only. */
async function evaluate(db: Db, imp: ImportRow, plan: Plan, lock = false) {
  const headers = imp.headers as string[];
  const staged = await db.$queryRaw<{ row_number: number; cells: Cell[] }[]>`
    SELECT row_number, cells FROM shipment_import_rows WHERE import_id = ${imp.id}::uuid ORDER BY row_number`;
  const rows = staged.map((s) => ({ rowNumber: s.row_number, ...readRow(s.cells, headers, plan.mapping) }));
  const key = plan.matchKey;
  const keyLabel = fieldOf(key).header;

  // Where each key, and each other AWB column's value, appears in the file
  const seen = (f: FieldKey) => {
    const m = new Map<string, number[]>();
    for (const r of rows) if (r.set[f]) m.set(r.set[f]!, [...(m.get(r.set[f]!) ?? []), r.rowNumber]);
    return m;
  };
  const inFile = seen(key);
  const otherIds = MATCH_KEYS.filter((k) => k !== key && plan.mapping.includes(k)).map((k) => [k, seen(k)] as const);

  const [existing, users, customers, { known, used }] = await Promise.all([
    existingByKey(db, key, [...inFile.keys()], lock),
    db.user.findMany({ select: { id: true, name: true } }),
    db.customer.findMany({ where: { deletedAt: null }, select: { id: true, name: true } }),
    knownValues(db),
  ]);
  const userIds = byName(users);
  const customerIds = byName(customers);
  const phones = new Map<string, boolean>(); // each distinct number validated once (~30 µs each)
  const phoneValid = (s: string) => {
    let ok = phones.get(s);
    if (ok === undefined) phones.set(s, (ok = phoneOk(s)));
    return ok;
  };

  const planned: Planned[] = rows.map((r) => {
    const p: Planned = { ...r, links: {}, category: "valid", action: "none", target: null, changes: [] };
    const attention = (field: string | null, message: string) => p.problems.push({ field, level: "attention", message });
    const k = r.set[key];
    if (!k && !p.problems.some((x) => x.field === key)) p.problems.push({ field: key, level: "error", message: `${keyLabel} is empty: rows are matched by it.` });

    // List-like columns: the CRM's spelling of a known value; a value never used before is pointed out
    for (const f of CATEGORY_FIELDS) {
      const v = r.set[f];
      if (!v) continue;
      const values = known.get(f)!;
      const canonical = values.get(v.toLowerCase());
      if (canonical) r.set[f] = canonical;
      else if (used.has(f)) p.problems.push({ field: f, level: "attention", message: `New ${fieldOf(f).header} “${v}”: no shipment in the CRM has it yet.`, value: v });
    }
    // Links by name: set when exactly one CRM record has the name
    const link = (f: "salesExecutive" | "assignedOperator", ids: Map<string, string[]>, what: string) => {
      const name = r.set[f];
      if (!name) return;
      const match = ids.get(nameKey(name)) ?? [];
      p.links[LINK_OF[f]!] = match.length === 1 ? match[0]! : null;
      if (!match.length) attention(f, `No CRM ${what} is named “${name}”; it is kept as written.`);
      else if (match.length > 1) attention(f, `${match.length} CRM ${what}s are named “${name}”, so it isn't linked to one.`);
    };
    link("salesExecutive", userIds, "user");
    link("assignedOperator", userIds, "user");
    if (!r.set.customerName) {
      if (plan.mapping.includes("customerName") && !p.problems.some((x) => x.field === "customerName")) attention("customerName", "Customer Name is empty.");
    } else {
      const match = customerIds.get(nameKey(r.set.customerName)) ?? [];
      p.links.customerId = match.length === 1 ? match[0]! : null;
      if (!match.length) attention("customerName", `No CRM customer is named “${r.set.customerName}”; it is kept as written, not linked.`);
      else if (match.length > 1) attention("customerName", `${match.length} customers in the CRM are named “${r.set.customerName}”, so it isn't linked to one.`);
    }
    if (r.set.contactNumber && !phoneValid(r.set.contactNumber)) attention("contactNumber", `Contact Number “${r.set.contactNumber}” doesn't look like a valid phone number; it is kept as written.`);
    for (const [f, values] of otherIds) {
      const others = (r.set[f] && values.get(r.set[f]!)?.filter((n) => n !== r.rowNumber)) || [];
      if (others.length) attention(f, `${fieldOf(f).header} “${r.set[f]}” is also on row ${others.join(", ")}.`);
    }

    // Matching
    const twins = k ? inFile.get(k)!.filter((n) => n !== r.rowNumber) : [];
    const matches = k ? (existing.get(k) ?? []) : [];
    if (twins.length) p.problems.push({ field: key, level: "duplicate", message: `${keyLabel} “${k}” is also on row ${twins.join(", ")}: rows with the same ${keyLabel} are not imported.` });
    else if (matches.length > 1) p.problems.push({ field: key, level: "error", message: `${matches.length} shipments in the CRM have ${keyLabel} “${k}”, so this row can't be matched to one.` });
    else if (matches.length === 1 && plan.mode === "add") p.problems.push({ field: key, level: "duplicate", message: `${keyLabel} “${k}” is already in the CRM. Add mode doesn't change existing shipments.` });

    const levels = new Set(p.problems.map((x) => x.level));
    p.category = levels.has("error") ? "invalid" : levels.has("duplicate") ? "duplicate" : levels.has("attention") ? "attention" : "valid";
    if (p.category === "invalid" || p.category === "duplicate") return p;
    if (!matches.length) {
      p.action = "create";
      return p;
    }
    // Update: only what the file maps and fills in, and only where it differs
    const e = matches[0]!;
    p.target = e.id;
    for (const f of FIELD_KEYS) {
      const to = r.set[f];
      if (to === undefined || to === e[f]) continue;
      if (f === "weightKg" && e[f] !== null && Number(e[f]) === Number(to)) continue;
      p.changes.push({ field: f, label: fieldOf(f).header, from: display(f, e[f]), to: display(f, to) });
    }
    for (const [h, to] of Object.entries(r.extra)) if (e.extra[h] !== to) p.changes.push({ field: h, label: h, from: e.extra[h] ?? null, to });
    p.action = p.changes.length ? "update" : "unchanged";
    return p;
  });
  return { planned };
}

function totalsOf(planned: Planned[]) {
  const count = <K extends keyof Planned>(k: K, v: Planned[K]) => planned.filter((p) => p[k] === v).length;
  // New values per column, with how many rows have each (the summary under the counts)
  const newValues: Record<string, Record<string, number>> = {};
  for (const p of planned)
    for (const x of p.problems)
      if (x.value !== undefined && x.field) {
        const counts = (newValues[x.field] ??= {});
        counts[x.value] = (counts[x.value] ?? 0) + 1;
      }
  return {
    rows: planned.length,
    valid: count("category", "valid"),
    attention: count("category", "attention"),
    duplicate: count("category", "duplicate"),
    invalid: count("category", "invalid"),
    create: count("action", "create"),
    update: count("action", "update"),
    unchanged: count("action", "unchanged"),
    changes: planned.reduce((n, p) => n + p.changes.length, 0),
    attentionWrites: planned.filter((p) => p.category === "attention" && (p.action === "create" || p.action === "update")).length, // left out unless asked
    newValues,
  };
}

/**
 * Saves each row's check result next to its cells: what the rows view and the error report read (category, planned
 * action, changes, problems). The converted values aren't stored: importing works them out again from the cells.
 */
async function saveRows(db: Db, importId: string, planned: Planned[], outcome?: (p: Planned) => { outcome: string; shipmentId: string | null }) {
  for (let i = 0; i < planned.length; i += BATCH) {
    const data = planned.slice(i, i + BATCH).map((p) => ({
      row_number: p.rowNumber,
      planned: { category: p.category, action: p.action, changes: p.changes },
      problems: p.problems,
      ...(outcome && (({ outcome: o, shipmentId }) => ({ outcome: o, shipment_id: shipmentId }))(outcome(p))),
    }));
    await db.$executeRaw`
      UPDATE shipment_import_rows r SET planned = x.planned, problems = x.problems
        ${outcome ? Prisma.sql`, outcome = x.outcome, shipment_id = x.shipment_id` : Prisma.empty}
      FROM json_to_recordset(${JSON.stringify(data)}::json) AS x(row_number int, planned jsonb, problems jsonb, outcome text, shipment_id uuid)
      WHERE r.import_id = ${importId}::uuid AND r.row_number = x.row_number`;
  }
}

// ---------- views ----------

const PREVIEW = 20;

async function importView(id: string) {
  const imp = await prisma.shipmentImport.findUnique({ where: { id }, include: { createdBy: { select: { id: true, name: true } } } });
  if (!imp) throw notFound("Import");
  const headers = imp.headers as string[];
  const [preview, saved, sameFile] = await Promise.all([
    prisma.$queryRaw<{ row_number: number; cells: Cell[] }[]>`SELECT row_number, cells FROM shipment_import_rows WHERE import_id = ${id}::uuid ORDER BY row_number LIMIT ${PREVIEW}`,
    imp.mapping ? null : prisma.importMapping.findUnique({ where: { kind_signature: { kind: "shipments", signature: signature(headers) } } }),
    prisma.shipmentImport.findFirst({
      where: { fileHash: imp.fileHash, status: "imported", id: { not: id } },
      orderBy: { importedAt: "desc" },
      select: { id: true, importedAt: true, createdBy: { select: { name: true } } },
    }),
  ]);
  return {
    id: imp.id,
    fileName: imp.fileName,
    fileSize: imp.fileSize,
    sheetName: imp.sheetName,
    sheets: imp.sheets,
    headerRow: imp.headerRow,
    headers,
    rowCount: imp.rowCount,
    status: imp.status,
    mode: imp.mode,
    matchKey: imp.matchKey ?? saved?.matchKey ?? (headers.some((h) => normHeader(h) === "awbnumber") ? "awbNumber" : headers.some((h) => normHeader(h) === "awbno") ? "awbNo" : "awbNumber"),
    mapping: (imp.mapping as Target[] | null) ?? suggestMapping(headers, saved?.mapping as Record<string, Target> | undefined),
    savedMapping: !!saved,
    totals: imp.totals,
    preview: preview.map((r) => ({ rowNumber: r.row_number, cells: r.cells })),
    sameFile: sameFile && { id: sameFile.id, importedAt: sameFile.importedAt, by: sameFile.createdBy.name },
    createdBy: imp.createdBy,
    createdAt: imp.createdAt,
    validatedAt: imp.validatedAt,
    importedAt: imp.importedAt,
  };
}

const planBody = z
  .object({
    mapping: z.array(z.enum([...FIELD_KEYS, "extra", "skip"])),
    matchKey: z.enum(MATCH_KEYS),
    mode: z.enum(["add", "update"]),
    remember: z.boolean().default(true),
  })
  .strict();

/** The import, if it can still be checked or imported. */
async function openImport(id: string) {
  const imp = await prisma.shipmentImport.findUnique({ where: { id } });
  if (!imp) throw notFound("Import");
  if (imp.status === "imported") throw new AppError(409, "ALREADY_IMPORTED", "This file has already been imported. Upload it again to import it a second time.");
  if (imp.status === "cancelled") throw new AppError(409, "IMPORT_CANCELLED", "This upload was cancelled. Upload the file again.");
  return imp;
}

function checkPlan(headers: string[], plan: z.infer<typeof planBody>) {
  if (plan.mapping.length !== headers.length) throw invalid({ mapping: "Choose what to do with every column." });
  const fields = plan.mapping.filter((t) => t !== "extra" && t !== "skip");
  const twice = fields.find((f, i) => fields.indexOf(f) !== i);
  if (twice) throw invalid({ mapping: `Two columns are saved as ${fieldOf(twice as FieldKey).header}. Choose one.` });
  if (!plan.mapping.includes(plan.matchKey)) throw invalid({ matchKey: `No column is saved as ${fieldOf(plan.matchKey).header}, which shipments are matched by.` });
}

// ---------- routes ----------

export const importsRouter = Router();
const ops = requirePermission("operations");

/** The shipment columns (in the client's order) and the columns a shipment can be matched by. */
importsRouter.get("/operations/fields", ops, (_req, res) => {
  res.json({ fields: SHIPMENT_FIELDS, matchKeys: MATCH_KEYS });
});

/** An empty workbook with the client's columns in their order, ready to fill in. */
importsRouter.get("/operations/template", ops, async (_req, res) => {
  const FORMAT: Partial<Record<string, string>> = { id: "@", phone: "@", date: "dd/mm/yyyy", weight: "0.000" };
  await sendXlsx(
    res,
    "shipments-template",
    async (wb) => {
      const ws = addSheet(wb, "Shipments", SHIPMENT_FIELDS.map((f) => ({ header: f.header, numFmt: FORMAT[f.type] })));
      ws.commit();
      const notes = addSheet(wb, "How to fill in", [{ header: "Column", width: 28 }, { header: "What to enter", width: 90 }]);
      const lines: [string, string][] = [
        ["AWB Number, AWB No., Forwarding No.", "Exactly as on the airway bill. These columns are formatted as Text, so leading zeros stay. Each import matches shipments by one of them (you choose which when importing)."],
        ["Booking Date", "Day/month/year, e.g. 02/11/2026."],
        ["Weight/KG", "Kilograms, with up to 3 decimals (e.g. 2.5 or 0.750)."],
        ["Sales Executive, Assigned Operator", "The person's name as in the CRM's Users list, so the shipment is linked to them."],
        ["Customer Name", "As in the CRM's Customers list, so the shipment is linked to the customer."],
        ["Other columns", "You may add your own columns after these; the import keeps them under their own names."],
      ];
      for (const l of lines) notes.addRow(l).commit();
      notes.commit();
    },
    "MCL-shipments-template.xlsx",
  );
});

/** Upload: reads the workbook (one sheet, by default the first with data) and stages its rows. */
importsRouter.post("/operations/imports", ops, workbookUpload, async (req, res) => {
  const file = req.file;
  if (!file) throw invalid({ file: "Choose an .xlsx file to upload." });
  checkWorkbook(file.buffer, file.originalname);
  const opts = z.object({ sheet: z.string().max(200).optional(), headerRow: z.coerce.number().int().min(1).max(10_000).optional() }).parse(req.body ?? {});
  const id = randomUUID();
  let headerCells: Cell[] = [];
  let width = 0;
  let staged: { row_number: number; cells: Cell[] }[] = [];
  const flush = async () => {
    if (!staged.length) return;
    const data = JSON.stringify(staged);
    staged = [];
    await prisma.$executeRaw`
      INSERT INTO shipment_import_rows (import_id, row_number, cells)
      SELECT ${id}::uuid, x.row_number, x.cells FROM json_to_recordset(${data}::json) AS x(row_number int, cells jsonb)`;
  };
  const lastFilled = (cells: Cell[]) => {
    let n = cells.length;
    while (n && cells[n - 1] === null) n--;
    return n;
  };
  let started = false;
  try {
    const options = (sheet?: string): ReadSheetOptions => ({
      sheet,
      headerRow: opts.headerRow,
      scoreHeader: headerScore,
      maxRows: MAX_ROWS,
      onHeaders: async (sheet, headerRow, cells) => {
        headerCells = cells.slice(0, lastFilled(cells));
        width = headerCells.length;
        await prisma.shipmentImport.create({
          data: { id, fileName: file.originalname, fileSize: file.size, fileHash: createHash("sha256").update(file.buffer).digest("hex"), sheetName: sheet, sheets: [], headerRow, headers: [], rowCount: 0, createdById: me(req).id },
        });
        started = true;
      },
      onRow: async (n, cells) => {
        const used = cells.slice(0, lastFilled(cells));
        width = Math.max(width, used.length);
        staged.push({ row_number: n, cells: used });
        if (staged.length >= BATCH) await flush();
      },
    });
    let read = await readSheet(file.buffer, options(opts.sheet));
    if (!read.sheet) {
      // No sheet has recognisable shipment headers: the first sheet with rows, to be mapped by hand
      const first = read.sheets.find((s) => s.rows > 0);
      if (!first) throw new AppError(422, "EMPTY_WORKBOOK", "Every sheet in this workbook is empty.", { file: "No rows to import." });
      read = await readSheet(file.buffer, options(first.name));
    }
    await flush();
    await prisma.shipmentImport.update({
      where: { id },
      data: { sheets: read.sheets, headers: columnNames(headerCells, width, columnLetter), rowCount: read.dataRows },
    });
  } catch (e) {
    if (started) await prisma.shipmentImport.delete({ where: { id } }); // its staged rows go with it
    throw e;
  }
  res.status(201).json(await importView(id));
});

importsRouter.get("/operations/imports", ops, async (req, res) => {
  const q = pageQuery.parse(req.query);
  const where = { status: { not: "cancelled" as const } };
  const [items, total] = await Promise.all([
    prisma.shipmentImport.findMany({
      where,
      orderBy: { createdAt: "desc" },
      ...paged(q),
      select: { id: true, fileName: true, sheetName: true, rowCount: true, status: true, mode: true, totals: true, createdAt: true, importedAt: true, createdBy: { select: { id: true, name: true } } },
    }),
    prisma.shipmentImport.count({ where }),
  ]);
  res.json(listOf(items, q, total));
});

importsRouter.get("/operations/imports/:id", ops, async (req, res) => {
  res.json(await importView(idParam(req)));
});

/** Check: converts and checks every row with this mapping and mode; says what importing would do. */
importsRouter.post("/operations/imports/:id/validate", ops, async (req, res) => {
  const id = idParam(req);
  const plan = planBody.parse(req.body);
  const imp = await openImport(id);
  const headers = imp.headers as string[];
  checkPlan(headers, plan);
  const { planned } = await evaluate(prisma, imp, plan);
  await saveRows(prisma, id, planned);
  const totals = totalsOf(planned);
  await prisma.shipmentImport.update({
    where: { id },
    data: { mapping: plan.mapping, matchKey: plan.matchKey, mode: plan.mode, status: "validated", validatedAt: new Date(), totals },
  });
  if (plan.remember) {
    const mapping = Object.fromEntries(headers.map((h, i) => [normHeader(h), plan.mapping[i]!]));
    const sig = signature(headers);
    await prisma.importMapping.upsert({
      where: { kind_signature: { kind: "shipments", signature: sig } },
      create: { kind: "shipments", signature: sig, mapping, matchKey: plan.matchKey, updatedById: me(req).id },
      update: { mapping, matchKey: plan.matchKey, updatedById: me(req).id },
    });
  }
  res.json(await importView(id));
});

const VIEWS = ["all", "valid", "attention", "duplicate", "invalid", "create", "update", "unchanged", "problems"] as const;

/** The checked rows, by category or planned action, with their problems and (for updates) the changes. */
importsRouter.get("/operations/imports/:id/rows", ops, async (req, res) => {
  const id = idParam(req);
  const q = pageQuery.extend({ view: z.enum(VIEWS).default("all") }).parse(req.query);
  const where =
    q.view === "all"
      ? Prisma.empty
      : q.view === "problems"
        ? Prisma.sql`AND planned->>'category' <> 'valid'`
        : (["create", "update", "unchanged"] as string[]).includes(q.view)
          ? Prisma.sql`AND planned->>'action' = ${q.view}`
          : Prisma.sql`AND planned->>'category' = ${q.view}`;
  const { skip, take } = paged(q);
  const [rows, [count]] = await Promise.all([
    prisma.$queryRaw<{ row_number: number; cells: Cell[]; planned: Record<string, unknown> | null; problems: Problem[] | null; outcome: string | null }[]>`
      SELECT row_number, cells, planned, problems, outcome FROM shipment_import_rows
      WHERE import_id = ${id}::uuid ${where} ORDER BY row_number LIMIT ${take} OFFSET ${skip}`,
    prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM shipment_import_rows WHERE import_id = ${id}::uuid ${where}`,
  ]);
  res.json(
    listOf(
      rows.map((r) => ({ rowNumber: r.row_number, cells: r.cells, problems: r.problems ?? [], category: r.planned?.category ?? null, action: r.planned?.action ?? null, changes: r.planned?.changes ?? [], outcome: r.outcome })),
      q,
      count?.n ?? 0,
    ),
  );
});

const RESULT: Record<string, string> = {
  invalid: "Not imported: needs fixing",
  duplicate: "Not imported: duplicate",
  skipped: "Not imported: needs attention",
};

/** Error report: every row with a problem, its original cells, what happened to it and why. */
importsRouter.get("/operations/imports/:id/report", ops, async (req, res) => {
  const id = idParam(req);
  const imp = await prisma.shipmentImport.findUnique({ where: { id } });
  if (!imp) throw notFound("Import");
  const headers = imp.headers as string[];
  const rows = await prisma.$queryRaw<{ row_number: number; cells: Cell[]; problems: Problem[] | null; outcome: string | null; planned: { category?: string } | null }[]>`
    SELECT row_number, cells, problems, outcome, planned FROM shipment_import_rows
    WHERE import_id = ${id}::uuid AND jsonb_array_length(coalesce(problems, '[]'::jsonb)) > 0 ORDER BY row_number`;
  const base = imp.fileName.replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_").slice(0, 60) || "import";
  await sendXlsx(
    res,
    "",
    async (wb) => {
      const ws = addSheet(wb, "Rows to check", [{ header: "Excel row", width: 10 }, { header: "Result", width: 30 }, { header: "Problems", width: 70 }, ...headers.map((h) => ({ header: h }))]);
      for (const r of rows) {
        const result =
          RESULT[r.outcome ?? ""] ??
          (r.outcome ? "Imported; please check" : r.planned?.category === "invalid" ? "Will not import: needs fixing" : r.planned?.category === "duplicate" ? "Will not import: duplicate" : "Needs attention");
        const problems = (r.problems ?? []).map((p) => p.message).join("\n");
        const row = ws.addRow([r.row_number, result, problems, ...headers.map((_, i) => cellValue(r.cells[i] ?? null))]);
        row.getCell(3).alignment = { wrapText: true, vertical: "top" };
        row.commit();
      }
      ws.commit();
    },
    `${base}-error-report.xlsx`,
    imp.createdAt, // named after the upload it reports on, not the moment it is downloaded
  );
});

/** Drops an upload that won't be imported; its staged rows go with it. */
importsRouter.post("/operations/imports/:id/cancel", ops, async (req, res) => {
  const id = idParam(req);
  await openImport(id);
  await prisma.$transaction([
    prisma.shipmentImportRow.deleteMany({ where: { importId: id } }),
    prisma.shipmentImport.update({ where: { id }, data: { status: "cancelled" } }),
  ]);
  res.status(204).end();
});

/**
 * Import: the checks again with the database as it is now (rows locked, imports one at a time), then every write in
 * one transaction: either the whole file is imported or nothing is.
 */
importsRouter.post("/operations/imports/:id/commit", ops, async (req, res) => {
  const id = idParam(req);
  const { includeAttention } = z.object({ includeAttention: z.boolean().default(true) }).strict().parse(req.body ?? {});
  const imp = await openImport(id);
  if (imp.status !== "validated" || !imp.mapping || !imp.matchKey || !imp.mode) throw new AppError(409, "NOT_CHECKED", "Check the data before importing.");
  const plan: Plan = { mapping: imp.mapping as Target[], matchKey: imp.matchKey as MatchKey, mode: imp.mode };
  const actor = me(req).id;
  const headers = imp.headers as string[];

  const totals = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('shipment-import'))`; // one import at a time
      const { planned } = await evaluate(tx, imp, plan, true);
      const now = new Date();
      const take = (p: Planned) => p.action === "create" || p.action === "update" ? p.category === "valid" || (includeAttention && p.category === "attention") : false;
      const created = new Map<number, string>();
      const creates = planned.filter((p) => p.action === "create" && take(p));
      const updates = planned.filter((p) => p.action === "update" && take(p));

      // A new shipment: every column from the file (empty ones null), its links
      const fieldsOf = (p: Planned) => Object.fromEntries(FIELD_KEYS.map((f) => [snake(f), p.set[f] ?? null]));
      const linksOf = (p: Planned) => Object.fromEntries(Object.values(LINK_OF).map((l) => [snake(l), p.links[l] ?? null]));
      const source = (p: Planned) => Object.fromEntries(headers.filter((h) => p.source[h] !== undefined).map((h) => [h, p.source[h]]));

      for (let i = 0; i < creates.length; i += BATCH) {
        const rows = creates.slice(i, i + BATCH).map((p) => {
          const sid = randomUUID();
          created.set(p.rowNumber, sid);
          return { id: sid, ...fieldsOf(p), ...linksOf(p), extra: p.extra, source: source(p), import_id: id, created_by: actor, created_at: now, updated_at: now };
        });
        const names = Object.keys(rows[0]!);
        await tx.$executeRaw`
          INSERT INTO shipments (${Prisma.join(names.map((n) => Prisma.raw(`"${n}"`)))})
          SELECT ${Prisma.join(names.map((n) => Prisma.raw(`x."${n}"`)))} FROM json_populate_recordset(NULL::shipments, ${JSON.stringify(rows)}::json) x`;
      }
      // Updates write only the columns each row changes (and the link of a changed name); every other column keeps
      // what the shipment holds. The matched shipments are locked (evaluate), so the changes shown are the changes made.
      const isField = (f: string): f is FieldKey => (FIELD_KEYS as readonly string[]).includes(f);
      for (let i = 0; i < updates.length; i += BATCH) {
        const rows = updates.slice(i, i + BATCH).map((p) => {
          const fields = p.changes.map((c) => c.field).filter(isField);
          const links = fields.flatMap((f) => (LINK_OF[f] ? [LINK_OF[f]] : []));
          return {
            id: p.target,
            changed: [...fields.map(snake), ...links.map(snake)],
            ...Object.fromEntries(fields.map((f) => [snake(f), p.set[f]])),
            ...Object.fromEntries(links.map((l) => [snake(l), p.links[l] ?? null])),
            extra: Object.fromEntries(p.changes.filter((c) => !isField(c.field)).map((c) => [c.field, c.to])),
            source: source(p),
          };
        });
        await tx.$executeRaw`
          UPDATE shipments s SET
            ${Prisma.join(UPDATABLE.map(([c]) => Prisma.sql`${Prisma.raw(`"${c}"`)} = CASE WHEN ${c}::text = ANY(x.changed) THEN x.${Prisma.raw(`"${c}"`)} ELSE s.${Prisma.raw(`"${c}"`)} END`), ", ")},
            extra = s.extra || x.extra, source = x.source, import_id = ${id}::uuid, updated_by = ${actor}::uuid, version = s.version + 1, updated_at = ${now}
          FROM json_to_recordset(${JSON.stringify(rows)}::json) AS x(id uuid, changed text[], ${Prisma.join(UPDATABLE.map(([c, t]) => Prisma.raw(`"${c}" ${t}`)), ", ")}, extra jsonb, source jsonb)
          WHERE s.id = x.id`;
      }

      const outcomeOf = (p: Planned) => {
        if (p.category === "invalid" || p.category === "duplicate") return { outcome: p.category, shipmentId: p.target };
        if (!take(p) && p.action !== "unchanged") return { outcome: "skipped", shipmentId: p.target };
        if (p.action === "create") return { outcome: "created", shipmentId: created.get(p.rowNumber)! };
        return { outcome: p.action === "update" ? "updated" : "unchanged", shipmentId: p.target };
      };
      await saveRows(tx, id, planned, outcomeOf);
      const counts = totalsOf(planned);
      const result = {
        ...counts,
        created: creates.length,
        updated: updates.length,
        skipped: planned.filter((p) => outcomeOf(p).outcome === "skipped").length,
        includeAttention,
      };
      await tx.shipmentImport.update({ where: { id }, data: { status: "imported", importedAt: now, totals: result } });
      await audit(tx, { actorId: actor, action: "shipments_imported", entityType: "shipment_import", entityId: id, after: { file: imp.fileName, mode: plan.mode, matchKey: plan.matchKey, ...result }, ip: req.ip });
      return result;
    },
    { maxWait: 30_000, timeout: 5 * 60_000 },
  );
  res.json({ ...(await importView(id)), totals });
});
