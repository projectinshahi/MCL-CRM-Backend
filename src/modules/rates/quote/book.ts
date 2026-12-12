import { inflateRawSync } from "node:zlib";
import { AppError } from "../../../lib/errors.ts";
import type { Cell } from "../../../lib/excel.ts";
import type { AramexCountry, AramexLine, CustomerType, FedexSheet, Settings, Tables } from "./engine.ts";

// Reads the client's FedEx vs Aramex workbook ("courier_rate_calculator_fedex_aramex.xlsx") into the tables and
// settings the quote engine uses. Only the sheets its formulas read are kept; each table is found by its labels, and
// a workbook laid out differently is refused with what is missing, never half read.

const SHEETS = {
  quote: "Quote",
  settings: "Settings",
  aramex: "Aramex rates",
  aramexMap: "Aramex map",
  co_courier: "fedex rate co-cor",
  b2b: "fedex rate B2B",
  dc: "fedex rate DC",
  zones: "fedex zone",
  regions: "Country region",
} as const;
type Grid = Cell[][]; // grid[r][c]: Excel row r + 1, column c + 1

const bad = (message: string) => new AppError(422, "NOT_THE_QUOTE_WORKBOOK", message, { file: message });

// ---------- the sheets, read straight from the .xlsx zip: the same whatever order the program that saved it stored
// its parts in (ExcelJS's streaming reader drops a sheet or crashes on some orders; its full reader fails on the
// client's comments) ----------
type Zip = Map<string, { method: number; size: number; at: number }>;
function zipEntries(bytes: Buffer): Zip {
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (bytes.readUInt32LE(i) !== 0x06054b50) continue;
    const entries: Zip = new Map();
    let p = bytes.readUInt32LE(i + 16);
    for (let n = bytes.readUInt16LE(i + 10); n > 0 && bytes.readUInt32LE(p) === 0x02014b50; n--) {
      const nameLength = bytes.readUInt16LE(p + 28);
      entries.set(bytes.toString("utf8", p + 46, p + 46 + nameLength), { method: bytes.readUInt16LE(p + 10), size: bytes.readUInt32LE(p + 20), at: bytes.readUInt32LE(p + 42) });
      p += 46 + nameLength + bytes.readUInt16LE(p + 30) + bytes.readUInt16LE(p + 32);
    }
    return entries;
  }
  throw new Error("not a zip");
}
function zipText(bytes: Buffer, zip: Zip, name: string) {
  const e = zip.get(name);
  if (!e) return "";
  const start = e.at + 30 + bytes.readUInt16LE(e.at + 26) + bytes.readUInt16LE(e.at + 28);
  const data = bytes.subarray(start, start + e.size);
  return (e.method === 8 ? inflateRawSync(data) : data).toString("utf8");
}
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const xmlText = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e.startsWith("#") ? String.fromCodePoint(e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()]!,
  );
/** An attribute of an XML start tag ("r:id" too). */
const attr = (tag: string, name: string) => {
  for (const m of tag.matchAll(/\s([\w:]+)="([^"]*)"/g)) if (m[1] === name) return m[2];
  return undefined;
};
/** The text of an <si> or <is>: every <t> in it (rich text runs included), phonetic hints (<rPh>) left out. */
const runText = (xml: string) =>
  [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => xmlText(m[1]!)).join("");

/** Sheet name → its part in the zip ("xl/worksheets/sheet3.xml"). */
function sheetParts(bytes: Buffer, zip: Zip) {
  const rels = new Map([...zipText(bytes, zip, "xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)].map((m) => [attr(m[0], "Id"), attr(m[0], "Target")]));
  const parts = new Map<string, string>();
  for (const m of zipText(bytes, zip, "xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], "name");
    const target = rels.get(attr(m[0], "r:id"));
    if (name && target) parts.set(xmlText(name), target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  }
  return parts;
}

/** A sheet's cells as a grid: shared strings, inline strings, formula results (no result: empty), numbers, booleans. */
function grid(xml: string, shared: string[]): Grid {
  const out: Grid = [];
  for (const m of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const ref = /^([A-Z]+)(\d+)$/.exec(attr(m[1]!, "r") ?? "");
    if (!ref) continue;
    const row = Number(ref[2]) - 1;
    if (row >= 2000) throw bad("A sheet of this workbook is longer than expected. Upload the client's rate calculator workbook.");
    const col = [...ref[1]!].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    const inner = m[2] ?? "";
    const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
    const t = attr(m[1]!, "t");
    const value: Cell =
      t === "s" ? (v === undefined ? null : (shared[Number(v)] ?? null))
      : t === "inlineStr" ? runText(inner)
      : t === "str" ? (v === undefined ? null : xmlText(v))
      : t === "b" ? (v === undefined ? null : v === "1")
      : t === "e" ? (v === undefined ? null : { e: v })
      : v === undefined || v.trim() === "" ? null
      : Number(v);
    (out[row] ??= [])[col] = typeof value === "string" && !value.trim() ? null : value;
  }
  return Array.from(out, (r) => Array.from(r ?? [], (c) => c ?? null));
}

/** The workbook's wanted sheets as grids; the others (such as the 67,000-row ODA list) aren't even unpacked. */
async function grids(bytes: Buffer) {
  const zip = zipEntries(bytes);
  const parts = sheetParts(bytes, zip);
  const shared = [...zipText(bytes, zip, "xl/sharedStrings.xml").matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => runText(m[1]!));
  const out = new Map<string, Grid>();
  for (const name of Object.values(SHEETS)) {
    const part = parts.get(name);
    if (!part || !zip.has(part)) throw bad(`The sheet “${name}” is missing. Upload the client's FedEx vs Aramex rate calculator workbook (it has sheets such as “Quote”, “Settings”, “Aramex rates” and “fedex rate co-cor”).`);
    out.set(name, grid(zipText(bytes, zip, part), shared));
  }
  return out;
}

// ---------- cells ----------
const text = (c: Cell | undefined) => (typeof c === "string" ? c.trim() : typeof c === "number" ? String(c) : "");
const num = (c: Cell | undefined) => (typeof c === "number" && Number.isFinite(c) ? c : typeof c === "string" && c.trim() !== "" && Number.isFinite(Number(c)) ? Number(c) : null);
/** The first cell (row, column) whose text starts with `label` (or is exactly it), case aside. */
function locate(g: Grid, label: string, sheet: string, exact = false) {
  const want = label.toLowerCase();
  for (let r = 0; r < g.length; r++)
    for (let c = 0; c < (g[r]?.length ?? 0); c++) {
      const t = text(g[r]![c]).toLowerCase();
      if (exact ? t === want : t.startsWith(want)) return { r, c };
    }
  throw bad(`“${label}” wasn't found on the sheet “${sheet}”. Upload the client's rate calculator workbook, laid out as before.`);
}
const rightOf = (g: Grid, label: string, sheet: string, by = 1) => {
  const at = locate(g, label, sheet);
  return g[at.r]?.[at.c + by] ?? null;
};
const required = (n: number | null, what: string) => {
  if (n === null) throw bad(`${what} isn't a number in the workbook.`);
  return n;
};

// ---------- FedEx rate sheets ----------
function fedexSheet(g: Grid, sheet: string): FedexSheet {
  const head = locate(g, "Kgs", sheet);
  const zones = (g[head.r] ?? []).slice(head.c + 1).map(text).filter(Boolean);
  if (!zones.length) throw bad(`The zone row (Kgs | A | B …) of “${sheet}” is empty.`);
  const width = zones.length;
  const values = (r: number) => Array.from({ length: width }, (_, i) => num(g[r]?.[head.c + 1 + i]));
  const rows: FedexSheet["rows"] = {};
  let section = "";
  for (let r = head.r + 1; r < g.length; r++) {
    const label = text(g[r]?.[head.c]).toLowerCase();
    if (label === "envelope" || label === "pak" || label === "package") {
      section = label;
      continue;
    }
    if (/^71(\.0)?\s*-\s*99/.test(label)) rows["perkg:71"] = values(r);
    else if (/^100(\.0)?\s*-\s*299/.test(label)) rows["perkg:100"] = values(r);
    else if (section === "envelope" && !label && !rows.envelope && values(r).some((v) => v !== null)) rows.envelope = values(r);
    else if ((section === "pak" || section === "package") && num(g[r]?.[head.c]) !== null) rows[`${section}:${num(g[r]?.[head.c])}`] = values(r);
  }
  const missing = [
    ...(rows.envelope ? [] : ["the Envelope rates"]),
    ...[0.5, 1, 1.5, 2, 2.5].filter((w) => !rows[`pak:${w}`]).map((w) => `Pak ${w} kg`),
    ...Array.from({ length: 141 }, (_, i) => (i + 1) / 2).filter((w) => !rows[`package:${w}`]).map((w) => `Package ${w} kg`),
    ...(rows["perkg:71"] ? [] : ["the 71–99 kg per-kg rates"]),
    ...(rows["perkg:100"] ? [] : ["the 100–299 kg per-kg rates"]),
  ];
  if (missing.length) throw bad(`The sheet “${sheet}” has no ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` and ${missing.length - 3} more` : ""}.`);
  return { zones, rows };
}

// ---------- the other tables ----------
/** Rows under a header row, until the first row with nothing in its first column. */
function block(g: Grid, header: { r: number; c: number }) {
  const out: Cell[][] = [];
  for (let r = header.r + 1; r < g.length && text(g[r]?.[header.c]); r++) out.push((g[r] ?? []).slice(header.c));
  return out;
}

function aramexLines(g: Grid): AramexLine[] {
  const s = SHEETS.aramex;
  const head = locate(g, "Service key", s);
  const header = g[head.r] ?? [];
  const col = (want: (t: string) => boolean, what: string) => {
    const i = header.findIndex((h, c) => c > head.c && want(text(h)));
    if (i < 0) throw bad(`The “${what}” column wasn't found on the sheet “${s}”.`);
    return i;
  };
  const perKgFrom = col((t) => /^per-kg from/i.test(t), "Per-kg from (kg)");
  const slabs = Array.from({ length: 40 }, (_, i) => col((t) => num(t) === (i + 1) / 2, `${(i + 1) / 2} kg`));
  const bands = ["20+", "30+", "40+", "50+", "70+"].map((b) => col((t) => t.startsWith(b), `${b} kg/kg`));
  const lines = block(g, head).map((row) => {
    const at = (c: number) => num(row[c - head.c]);
    return { key: text(row[0]), perKgFrom: at(perKgFrom), slabs: slabs.map(at), bands: bands.map(at) };
  });
  if (!lines.length) throw bad(`The sheet “${s}” has no rate lines.`);
  return lines;
}

function aramexMap(g: Grid): AramexCountry[] {
  const rows = block(g, locate(g, "Country (FedEx list name)", SHEETS.aramexMap));
  return rows.map((r) => ({ country: text(r[0]), service: text(r[1]), dpxKey: text(r[2]) || null, dpxFromKg: num(r[3]), essPerKg: num(r[4]), essMin: num(r[5]) }));
}

function settings(quote: Grid, g: Grid): Settings {
  const s = SHEETS.settings;
  const head = locate(g, "MARGIN % BY CUSTOMER TYPE", s);
  const marginRow = (name: string) => {
    for (let r = head.r + 1; r < head.r + 8; r++)
      if (text(g[r]?.[head.c]).toLowerCase() === name.toLowerCase()) return [1, 2, 3, 4].map((i) => required(num(g[r]?.[head.c + i] ?? null), `The ${name} margin`));
    throw bad(`The ${name} row of the margin table wasn't found on the sheet “${s}”.`);
  };
  const dsHead = locate(g, "Region", s);
  const demandSurcharge: Settings["demandSurcharge"] = [];
  for (let r = dsHead.r + 1; r < g.length; r++) {
    const region = text(g[r]?.[dsHead.c]);
    if (!region || /^minimum/i.test(region)) break;
    demandSurcharge.push({ region, perKg: required(num(g[r]?.[dsHead.c + 1] ?? null), `The demand surcharge for ${region}`) });
  }
  if (!demandSurcharge.length) throw bad(`The demand surcharge table wasn't found on the sheet “${s}”.`);
  return {
    margins: { dc: marginRow("Direct Customer"), co_courier: marginRow("Co-Courier") },
    b2bDelta: required(num(rightOf(g, "B2B margin is lower than", s)), "The B2B margin difference"),
    fedexFsc: required(num(rightOf(quote, "FedEx fuel surcharge", SHEETS.quote)), "The FedEx FSC %"),
    aramexFsc: required(num(rightOf(quote, "Aramex fuel surcharge", SHEETS.quote)), "The Aramex FSC %"),
    gst: required(num(rightOf(g, "GST %", s)), "GST %"),
    demandSurcharge,
    minDemandSurcharge: required(num(rightOf(g, "Minimum DS per shipment", s)), "The minimum demand surcharge"),
    essOverridePerKg: num(rightOf(g, "ESS override", s)),
  };
}

export type Book = { tables: Tables; settings: Settings };

/** The workbook's tables and settings; refused with what is missing when it isn't laid out as the client's. */
export async function readQuoteBook(bytes: Buffer): Promise<Book> {
  let sheets: Map<string, Grid>;
  try {
    sheets = await grids(bytes);
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError(422, "UNREADABLE_EXCEL", "The workbook couldn't be read. Open it in Excel, save it again as .xlsx, and upload that.", { file: "This workbook couldn't be read." });
  }
  const get = (name: string) => sheets.get(name)!;
  const fedex = Object.fromEntries((["co_courier", "b2b", "dc"] as CustomerType[]).map((t) => [t, fedexSheet(get(SHEETS[t]), SHEETS[t])])) as Tables["fedex"];
  const zones = block(get(SHEETS.zones), locate(get(SHEETS.zones), "Country/Territory", SHEETS.zones)).map((r) => ({ country: text(r[0]), zone: text(r[3]) || null }));
  const regionGrid = get(SHEETS.regions);
  const regionHead = locate(regionGrid, "Country", SHEETS.regions, true); // the header cell, not the sheet's title
  const regions = block(regionGrid, regionHead).map((r) => ({ country: text(r[0]), region: text(r[1]) })).filter((r) => r.region);
  const optionsHead = locate(regionGrid, "Aramex options", SHEETS.regions);
  const aramexOptions = block(regionGrid, optionsHead).map((r) => text(r[0]));
  const tables: Tables = { fedex, zones, regions, aramexOptions, aramex: aramexLines(get(SHEETS.aramex)), aramexMap: aramexMap(get(SHEETS.aramexMap)) };
  if (!zones.length) throw bad(`The sheet “${SHEETS.zones}” lists no countries.`);
  return { tables, settings: settings(get(SHEETS.quote), get(SHEETS.settings)) };
}

/** What a version holds, for the version list. */
export const summaryOf = (t: Tables) => ({
  countries: t.zones.length,
  fedexZones: t.fedex.co_courier.zones.length,
  aramexLines: t.aramex.length,
  aramexCountries: t.aramexMap.length,
});
