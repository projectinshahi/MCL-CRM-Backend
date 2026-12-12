import { createHash } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import type { Prisma } from "../../../generated/prisma/client.ts";
import { audit } from "../../../lib/audit.ts";
import { AppError, invalid } from "../../../lib/errors.ts";
import { checkWorkbook, workbookUpload } from "../../../lib/excel.ts";
import { listOf, pageQuery, paged } from "../../../lib/http.ts";
import { prisma } from "../../../lib/prisma.ts";
import { me, requirePermission } from "../../../middleware/auth.ts";
import { readQuoteBook, summaryOf } from "./book.ts";
import { aramexOptionsFor, CUSTOMER_TYPE_NAME, quote, type Settings, type Tables } from "./engine.ts";

// Rate Calculator → FedEx vs Aramex (the client's quote workbook):
//  GET  /quote-book                  what staff choose from: countries (with their Aramex options), the version in use
//  POST /quote-book/quote            a quote, FedEx vs Aramex                                  (Rate Calculator)
//  GET  /quote-book/settings         margins, surcharges, FSC, GST                             (Settings)
//  PUT  /quote-book/settings         change them (audited)                                     (Settings)
//  POST /quote-book/upload           a new version of the workbook; earlier ones are kept      (Settings)
//  GET  /quote-book/versions         every version uploaded                                    (Settings)

export const quoteBookRouter = Router();
const calculator = requirePermission("calculator");
const admin = requirePermission("settings");

// The tables of the version in use, kept in memory by version (they are read-only once uploaded)
let cached: { id: string; tables: Tables } | null = null;
async function inUse() {
  const latest = await prisma.quoteBook.findFirst({ orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: { id: true, fileName: true, createdAt: true, createdBy: { select: { id: true, name: true } } } });
  if (!latest) return null;
  if (cached?.id !== latest.id) {
    const row = await prisma.quoteBook.findUniqueOrThrow({ where: { id: latest.id }, select: { tables: true } });
    cached = { id: latest.id, tables: row.tables as unknown as Tables };
  }
  return { version: latest, tables: cached.tables };
}
const noBook = () => new AppError(409, "NO_QUOTE_WORKBOOK", "No FedEx vs Aramex rate workbook has been uploaded yet. Ask an administrator to upload it in Settings → Courier Rate Management → FedEx & Aramex.");

async function settingsInUse(): Promise<Settings | null> {
  const row = await prisma.quoteSettings.findUnique({ where: { id: 1 }, select: { values: true } });
  return (row?.values as unknown as Settings) ?? null;
}

const display = (name: string) => name.trim().replace(/\s+/g, " ");
/** Every country the workbook names (FedEx zones, regions, Aramex map), each with its Aramex options. */
function countriesOf(t: Tables) {
  const byKey = new Map<string, string>();
  for (const name of [...t.zones.map((z) => z.country), ...t.regions.map((r) => r.country), ...t.aramexMap.map((m) => m.country)]) {
    const key = display(name).toLowerCase();
    if (!byKey.has(key)) byKey.set(key, display(name));
  }
  return [...byKey.values()]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const options = aramexOptionsFor(t, name);
      return { name, aramexOptions: options, aramexDefault: options.length ? (t.aramexMap.find((m) => display(m.country).toLowerCase() === name.toLowerCase())?.service ?? null) : null };
    });
}

quoteBookRouter.get("/quote-book", calculator, async (_req, res) => {
  const [book, settings] = await Promise.all([inUse(), settingsInUse()]);
  if (!book || !settings) return res.json({ version: null, countries: [], gstPercent: null });
  res.json({ version: book.version, countries: countriesOf(book.tables), gstPercent: Math.round(settings.gst * 1e6) / 1e4 });
});

const quoteBody = z
  .object({
    customerType: z.enum(["co_courier", "b2b", "dc"], "Choose the customer type"),
    country: z.string().trim().min(1, "Choose the destination country").max(200),
    shipmentType: z.enum(["envelope", "pak", "package"], "Choose the shipment type"),
    weightKg: z.union([z.number(), z.string().trim()]).transform(String).pipe(z.string().regex(/^\d{1,5}(\.\d{1,3})?$/, "Enter the weight in kg, e.g. 5 or 2.25")).transform(Number).refine((n) => n > 0, "Enter a weight above 0"),
    aramexOption: z.string().trim().max(200).nullish(),
  })
  .strict();

quoteBookRouter.post("/quote-book/quote", calculator, async (req, res) => {
  const body = quoteBody.parse(req.body);
  const [book, settings] = await Promise.all([inUse(), settingsInUse()]);
  if (!book || !settings) throw noBook();
  const country = countriesOf(book.tables).find((c) => c.name.toLowerCase() === display(body.country).toLowerCase());
  if (!country) throw invalid({ country: "Choose a country from the list" });
  const option = body.aramexOption || null;
  if (option && !country.aramexOptions.some((o) => o.toLowerCase() === option.toLowerCase()))
    throw invalid({ aramexOption: country.aramexOptions.length ? `Choose one of the Aramex options for ${country.name}` : `${country.name} has no Aramex options to choose from` });
  const result = quote(book.tables, settings, { customerType: body.customerType, country: country.name, shipmentType: body.shipmentType, weightKg: body.weightKg, aramexOption: option });
  res.json({ ...result, input: { ...body, country: country.name, customerTypeName: CUSTOMER_TYPE_NAME[body.customerType], aramexOption: option }, version: book.version });
});

// ---------- managers ----------
// Percentages travel as percentages (35 = 35 %); stored as the workbook's fractions (0.35).
const pct = (n: number) => Math.round(n * 1e8) / 1e6;
const toView = (s: Settings) => ({
  margins: { dc: s.margins.dc.map(pct), co_courier: s.margins.co_courier.map(pct) },
  b2bDelta: pct(s.b2bDelta),
  fedexFsc: pct(s.fedexFsc),
  aramexFsc: pct(s.aramexFsc),
  gst: pct(s.gst),
  demandSurcharge: s.demandSurcharge,
  minDemandSurcharge: s.minDemandSurcharge,
  essOverridePerKg: s.essOverridePerKg,
});
const percent = z.union([z.number(), z.string().trim()]).transform(String).pipe(z.string().regex(/^\d{1,3}(\.\d{1,4})?$/, "Enter a percentage, e.g. 30 or 12.5")).transform(Number).refine((n) => n <= 100, "Enter at most 100");
const inr = z.union([z.number(), z.string().trim()]).transform(String).pipe(z.string().regex(/^\d{1,7}(\.\d{1,2})?$/, "Enter an amount in ₹, e.g. 92")).transform(Number);
const slabs = z.array(percent).length(4, "Enter a margin for each of the 4 weight slabs");
const settingsBody = z
  .object({
    margins: z.object({ dc: slabs, co_courier: slabs }).strict(),
    b2bDelta: percent,
    fedexFsc: percent,
    aramexFsc: percent,
    gst: percent,
    demandSurcharge: z.array(z.object({ region: z.string().trim().min(1).max(100), perKg: inr }).strict()).min(1).max(30),
    minDemandSurcharge: inr,
    essOverridePerKg: inr.nullable(),
  })
  .strict();
const fraction = (p: number) => p / 100;

quoteBookRouter.get("/quote-book/settings", admin, async (_req, res) => {
  const [book, row] = await Promise.all([inUse(), prisma.quoteSettings.findUnique({ where: { id: 1 }, include: { updatedBy: { select: { id: true, name: true } } } })]);
  res.json({ version: book?.version ?? null, settings: row ? toView(row.values as unknown as Settings) : null, updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedBy ?? null });
});

quoteBookRouter.put("/quote-book/settings", admin, async (req, res) => {
  const body = settingsBody.parse(req.body);
  const current = await settingsInUse();
  if (!current) throw noBook();
  // The regions are the workbook's (each country is mapped to one of them): their rates change here, not their names
  const regions = (list: { region: string }[]) => JSON.stringify(list.map((d) => d.region.toLowerCase()).sort());
  if (regions(body.demandSurcharge) !== regions(current.demandSurcharge)) throw invalid({ demandSurcharge: "Change the rates of the existing regions; the regions themselves come from the workbook" });
  const values: Settings = {
    margins: { dc: body.margins.dc.map(fraction), co_courier: body.margins.co_courier.map(fraction) },
    b2bDelta: fraction(body.b2bDelta),
    fedexFsc: fraction(body.fedexFsc),
    aramexFsc: fraction(body.aramexFsc),
    gst: fraction(body.gst),
    demandSurcharge: current.demandSurcharge.map((d) => ({ region: d.region, perKg: body.demandSurcharge.find((x) => x.region.toLowerCase() === d.region.toLowerCase())!.perKg })),
    minDemandSurcharge: body.minDemandSurcharge,
    essOverridePerKg: body.essOverridePerKg,
  };
  const row = await prisma.$transaction(async (tx) => {
    const saved = await tx.quoteSettings.update({ where: { id: 1 }, data: { values: values as unknown as Prisma.InputJsonValue, updatedById: me(req).id }, include: { updatedBy: { select: { id: true, name: true } } } });
    await audit(tx, { actorId: me(req).id, action: "quote_settings_updated", entityType: "quote_settings", entityId: "1", before: toView(current), after: toView(values), ip: req.ip });
    return saved;
  });
  res.json({ settings: toView(values), updatedAt: row.updatedAt, updatedBy: row.updatedBy });
});

/** A new version of the workbook. The settings come with it only the first time, or when asked (applySettings). */
quoteBookRouter.post("/quote-book/upload", admin, workbookUpload, async (req: Request, res) => {
  const file = req.file;
  if (!file) throw invalid({ file: "Choose the rate calculator workbook (.xlsx) to upload." });
  checkWorkbook(file.buffer, file.originalname);
  const applySettings = z.enum(["true", "false"]).default("false").parse(req.body?.applySettings ?? "false") === "true";
  const { tables, settings } = await readQuoteBook(file.buffer);
  const summary = summaryOf(tables);
  const { version, settingsApplied } = await prisma.$transaction(async (tx) => {
    const created = await tx.quoteBook.create({
      data: { fileName: file.originalname, fileSize: file.size, fileHash: createHash("sha256").update(file.buffer).digest("hex"), tables: tables as unknown as Prisma.InputJsonValue, settings: settings as unknown as Prisma.InputJsonValue, summary, createdById: me(req).id },
      select: { id: true, fileName: true, fileSize: true, createdAt: true, summary: true, createdBy: { select: { id: true, name: true } } },
    });
    const first = !(await tx.quoteSettings.findUnique({ where: { id: 1 }, select: { id: true } }));
    const apply = first || applySettings;
    if (apply) await tx.quoteSettings.upsert({ where: { id: 1 }, create: { id: 1, values: settings as unknown as Prisma.InputJsonValue, updatedById: me(req).id }, update: { values: settings as unknown as Prisma.InputJsonValue, updatedById: me(req).id } });
    await audit(tx, { actorId: me(req).id, action: "quote_book_uploaded", entityType: "quote_book", entityId: created.id, after: { fileName: file.originalname, ...summary, settingsApplied: apply }, ip: req.ip });
    return { version: created, settingsApplied: apply };
  });
  res.status(201).json({ version, settingsApplied, settings: toView(settings) });
});

quoteBookRouter.get("/quote-book/versions", admin, async (req, res) => {
  const q = pageQuery.parse(req.query);
  const [items, total, latest] = await Promise.all([
    prisma.quoteBook.findMany({ orderBy: [{ createdAt: "desc" }, { id: "asc" }], ...paged(q), select: { id: true, fileName: true, fileSize: true, createdAt: true, summary: true, createdBy: { select: { id: true, name: true } } } }),
    prisma.quoteBook.count(),
    prisma.quoteBook.findFirst({ orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: { id: true } }),
  ]);
  res.json(listOf(items.map((v) => ({ ...v, inUse: v.id === latest?.id })), q, total));
});
