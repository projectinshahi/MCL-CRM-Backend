import { createHash } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { audit } from "../../lib/audit.ts";
import { AppError, invalid, notFound } from "../../lib/errors.ts";
import { checkWorkbook, readGrids, workbookUpload, type Cell } from "../../lib/excel.ts";
import { parseDateOnly } from "../../lib/format.ts";
import { idParam, listOf, pageQuery, paged } from "../../lib/http.ts";
import { prisma } from "../../lib/prisma.ts";
import { me, requirePermission } from "../../middleware/auth.ts";
import { compareZones, detectZoneList, readTable, readZones, suggestTables, type Problem, type TableLayout, type ZoneLayout } from "./parse.ts";
import { cardDetails, checkAccount, toCard } from "./shared.ts";

// Settings → Courier Rate Management → Upload Courier Rate Excel. Kept apart from the shipment import: a rate workbook
// is read as tables (where the administrator points), never as rows of records.
//  1. POST /rate-imports                 the workbook is read and kept (every sheet's cells); tables are suggested
//  2. POST /rate-imports/:id/read        a table (and a destination list) read with the chosen layout: the preview,
//                                        with every problem. Nothing is saved.
//  3. POST /rate-imports/:id/save        the same reading, refused while it has errors, saved as one rate card.
// One workbook can give several cards (FedEx's Doc, Pak and Package tables): read and save each in turn.

export const rateImportsRouter = Router();
const admin = requirePermission("settings");
const BATCH = 2000; // rows per INSERT

const decimal = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,6}(\.\d{1,8})?$/, "Enter a weight in kg"));
const slab = z.object({ kind: z.enum(["flat", "per_kg", "additional"]), fromKg: decimal, toKg: decimal.nullable(), unitKg: decimal.nullable() });
const tableLayout = z
  .object({
    sheet: z.number().int().min(0),
    orientation: z.enum(["weights_down", "weights_across"]),
    headerRow: z.number().int().min(1),
    labelColumn: z.number().int().min(1).max(500),
    lastColumn: z.number().int().min(2).max(500),
    firstRow: z.number().int().min(1),
    lastRow: z.number().int().min(1),
    unit: z.enum(["kg", "lb"]),
    readings: z.record(z.string().max(200), slab).optional(),
  })
  .refine((t) => t.lastRow >= t.firstRow && t.lastRow - t.firstRow < 5000, { message: "Choose the rows of one table (up to 5,000).", path: ["lastRow"] })
  .refine((t) => t.lastColumn > t.labelColumn, { message: "The last column must be after the label column.", path: ["lastColumn"] });
const zoneLayout = z.object({
  sheet: z.number().int().min(0),
  headerRow: z.number().int().min(1),
  pairs: z.array(z.object({ key: z.number().int().min(1).max(500), zone: z.number().int().min(1).max(500) })).min(1).max(20),
});
const readBody = z.object({ table: tableLayout, zones: zoneLayout.nullable().default(null) }).strict();

async function importOf(id: string) {
  const imp = await prisma.rateImport.findUnique({ where: { id }, include: { sheets: { orderBy: { index: "asc" }, select: { index: true, name: true, rows: true } }, createdBy: { select: { id: true, name: true } }, cards: { select: { id: true, name: true } } } });
  if (!imp) throw notFound("Rate workbook");
  return imp;
}
const rowsOf = (imp: Awaited<ReturnType<typeof importOf>>, index: number) => {
  const sheet = imp.sheets.find((s) => s.index === index);
  if (!sheet) throw invalid({ sheet: "The workbook has no such sheet." });
  return { name: sheet.name, rows: sheet.rows as Cell[][] };
};

/** What the wizard shows of a workbook: its sheets, with the tables and destination lists found in each. */
function workbookView(imp: Awaited<ReturnType<typeof importOf>>) {
  return {
    id: imp.id,
    fileName: imp.fileName,
    fileSize: imp.fileSize,
    createdAt: imp.createdAt,
    createdBy: imp.createdBy,
    cards: imp.cards,
    sheets: imp.sheets.map((s) => {
      const rows = s.rows as Cell[][];
      return { index: s.index, name: s.name, rows: rows.length, columns: Math.max(0, ...rows.map((r) => r.length)), tables: suggestTables(rows, s.index), zoneList: detectZoneList(rows, s.index) };
    }),
  };
}

/** A table and its destination list read with a layout: everything the preview shows and the save checks. */
function readAll(imp: Awaited<ReturnType<typeof importOf>>, body: z.infer<typeof readBody>) {
  const sheet = rowsOf(imp, body.table.sheet);
  const table = readTable(sheet.rows, sheet.name, body.table as TableLayout);
  let list: ReturnType<typeof readZones> | null = null;
  const problems: Problem[] = [...table.problems];
  if (body.zones) {
    const zs = rowsOf(imp, body.zones.sheet);
    list = readZones(zs.rows, zs.name, body.zones as ZoneLayout);
    problems.push(...list.problems, ...compareZones(table, list.zones));
  }
  return { table, list, problems };
}

rateImportsRouter.post("/rate-imports", admin, workbookUpload, async (req, res) => {
  const file = req.file;
  if (!file) throw invalid({ file: "Choose an .xlsx file to upload." });
  checkWorkbook(file.buffer, file.originalname);
  const grids = await readGrids(file.buffer);
  const imp = await prisma.$transaction(async (tx) => {
    const created = await tx.rateImport.create({
      data: { fileName: file.originalname, fileSize: file.size, fileHash: createHash("sha256").update(file.buffer).digest("hex"), createdById: me(req).id },
    });
    for (const [index, g] of grids.entries()) await tx.rateImportSheet.create({ data: { importId: created.id, index, name: g.name, rows: g.rows } });
    return created;
  });
  res.status(201).json(workbookView(await importOf(imp.id)));
});

rateImportsRouter.get("/rate-imports", admin, async (req, res) => {
  const q = pageQuery.parse(req.query);
  const [items, total] = await Promise.all([
    prisma.rateImport.findMany({ orderBy: { createdAt: "desc" }, ...paged(q), select: { id: true, fileName: true, fileSize: true, createdAt: true, createdBy: { select: { id: true, name: true } }, cards: { select: { id: true, name: true } } } }),
    prisma.rateImport.count(),
  ]);
  res.json(listOf(items, q, total));
});

rateImportsRouter.get("/rate-imports/:id", admin, async (req, res) => {
  res.json(workbookView(await importOf(idParam(req))));
});

/** A window of one sheet's cells, for choosing the rows and columns of a table. */
rateImportsRouter.get("/rate-imports/:id/sheets/:index", admin, async (req, res) => {
  const q = z.object({ index: z.coerce.number().int().min(0), from: z.coerce.number().int().min(1).default(1), to: z.coerce.number().int().min(1).optional() }).parse({ ...req.query, index: req.params.index });
  const sheet = await prisma.rateImportSheet.findUnique({ where: { importId_index: { importId: idParam(req), index: q.index } } });
  if (!sheet) throw notFound("Sheet");
  const rows = sheet.rows as Cell[][];
  const to = Math.min(q.to ?? q.from + 99, q.from + 299, rows.length);
  res.json({ name: sheet.name, total: rows.length, from: q.from, rows: rows.slice(q.from - 1, to) });
});

rateImportsRouter.post("/rate-imports/:id/read", admin, async (req, res) => {
  const imp = await importOf(idParam(req));
  const { table, list, problems } = readAll(imp, readBody.parse(req.body));
  res.json({
    weights: table.weights,
    zones: table.zones,
    prices: table.entries.length,
    empty: table.empty,
    // The prices as a grid (weights × zones), for checking against the file
    grid: table.weights.map((w) => table.zones.map((z) => table.entries.find((e) => e.label === w.label && e.zoneKey === z.key)?.price ?? null)),
    zoneList: list && { count: list.zones.length, sample: list.zones.slice(0, 30), zones: [...new Set(list.zones.map((z) => z.zone))] },
    problems,
  });
});

const saveBody = readBody.extend({ details: cardDetails }).strict();

rateImportsRouter.post("/rate-imports/:id/save", admin, async (req, res) => {
  const id = idParam(req);
  const body = saveBody.parse(req.body);
  const imp = await importOf(id);
  const { table, list, problems } = readAll(imp, body);
  const errors = problems.filter((p) => p.level === "error");
  if (errors.length) throw new AppError(422, "RATE_TABLE_PROBLEMS", `The table has ${errors.length} problem${errors.length === 1 ? "" : "s"} to fix before saving.`, { table: errors[0]!.message });
  const d = body.details;
  await checkAccount(d.courierId, d.accountId);
  const actor = me(req).id;
  const card = await prisma.$transaction(
    async (tx) => {
      const sheet = imp.sheets.find((s) => s.index === body.table.sheet)!.name;
      const created = await tx.rateCard.create({
        data: {
          ...d,
          effectiveFrom: parseDateOnly(d.effectiveFrom),
          effectiveTo: d.effectiveTo ? parseDateOnly(d.effectiveTo) : null,
          importId: id,
          layout: { sheet, table: body.table, zones: body.zones, weights: table.weights.map((w) => ({ label: w.label, slab: w.slab, read: w.read })) },
          createdById: actor,
        },
      });
      const entries = table.entries.map((e) => ({ rateCardId: created.id, zone: e.zone, zoneKey: e.zoneKey, kind: e.slab.kind, fromKg: e.slab.fromKg, toKg: e.slab.toKg, unitKg: e.slab.unitKg, price: e.price, label: e.label, cell: e.cell }));
      for (let i = 0; i < entries.length; i += BATCH) await tx.rateEntry.createMany({ data: entries.slice(i, i + BATCH) });
      const zones = (list?.zones ?? []).map((z) => ({ rateCardId: created.id, ...z }));
      for (let i = 0; i < zones.length; i += BATCH) await tx.rateZone.createMany({ data: zones.slice(i, i + BATCH) });
      await audit(tx, { actorId: actor, action: "rate_card_imported", entityType: "rate_card", entityId: created.id, after: { file: imp.fileName, sheet, name: d.name, prices: entries.length, destinations: zones.length }, ip: req.ip });
      return created;
    },
    { timeout: 60_000 },
  );
  res.status(201).json(await toCard(card.id));
});
