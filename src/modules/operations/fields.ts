// The shipment columns and how a workbook's cells become shipment values. Pure (no database, no env), so the unit
// tests load it directly.
import type { Cell } from "../../lib/excel.ts";

export type FieldType = "id" | "date" | "weight" | "text" | "category" | "place" | "customer" | "user" | "phone";

// The client's shipment workbook, column by column, in its order; `header` is their exact column name.
export const SHIPMENT_FIELDS = [
  { key: "awbNumber", header: "AWB Number", type: "id" },
  { key: "status", header: "Status", type: "category" },
  { key: "bookingDate", header: "Booking Date", type: "date" },
  { key: "awbNo", header: "AWB No.", type: "id" },
  { key: "forwardingNo", header: "Forwarding No.", type: "id" },
  { key: "clientName", header: "Client Name (for courier)", type: "text" },
  { key: "customerName", header: "Customer Name", type: "customer" },
  { key: "weightKg", header: "Weight/KG", type: "weight" },
  { key: "salesExecutive", header: "Sales Executive", type: "user" },
  { key: "origin", header: "Origin", type: "place" },
  { key: "destination", header: "Destination", type: "place" },
  { key: "serviceType", header: "Service Type", type: "category" },
  { key: "pickupStatus", header: "Pickup Status", type: "category" },
  { key: "documentationStatus", header: "Documentation Status", type: "category" },
  { key: "shipmentStatus", header: "Shipment Status", type: "category" },
  { key: "invoice", header: "Invoice", type: "category" },
  { key: "payment", header: "Payment", type: "category" },
  { key: "assignedOperator", header: "Assigned Operator", type: "user" },
  { key: "contactNumber", header: "Contact Number", type: "phone" },
  { key: "imdInvoice", header: "IMD Invoice", type: "text" },
] as const satisfies readonly { key: string; header: string; type: FieldType }[];

export type FieldKey = (typeof SHIPMENT_FIELDS)[number]["key"];
export const FIELD_KEYS = SHIPMENT_FIELDS.map((f) => f.key) as [FieldKey, ...FieldKey[]];
export const fieldOf = (key: FieldKey) => SHIPMENT_FIELDS.find((f) => f.key === key)!;

/** The columns a shipment can be matched by when importing (each import picks one). */
export const MATCH_KEYS = ["awbNumber", "awbNo", "forwardingNo"] as const satisfies readonly FieldKey[];
export type MatchKey = (typeof MATCH_KEYS)[number];

/** Columns whose values are compared with the ones already in the CRM ("a new Shipment Status"). */
export const CATEGORY_FIELDS = SHIPMENT_FIELDS.filter((f) => f.type === "category" || f.type === "place").map((f) => f.key);

/** Per column: a shipment field, "extra" (kept under its own header) or "skip" (not saved; still in the source row). */
export type Target = FieldKey | "extra" | "skip";

/**
 * Header text compared case- and punctuation-blind: "AWB No." → "awbno", "Weight/KG" → "weightkg". Only an exact
 * match counts: "AWB Number" and "AWB No." stay two different columns.
 */
export const normHeader = (h: string) => h.toLowerCase().replace(/[^a-z0-9]+/g, "");
const KNOWN = new Map<string, FieldKey>(SHIPMENT_FIELDS.map((f) => [normHeader(f.header), f.key]));

/** The workbook format: its headers, normalised, in order. Saved mappings are found by it. */
export const signature = (headers: string[]) => headers.map(normHeader).join("|");

/** How many cells of a row are known shipment column names (finds the header row under any title rows). */
export const headerScore = (cells: Cell[]) => cells.filter((c) => typeof c === "string" && KNOWN.has(normHeader(c))).length;

/**
 * A mapping for these headers: a saved one where it names the header, else the shipment field of the same name, else
 * "extra" — nothing in the file is dropped unless someone chooses to skip it. A field is used once: a second column
 * with the same name is kept as an extra field.
 */
export function suggestMapping(headers: string[], saved?: Record<string, Target> | null): Target[] {
  const used = new Set<string>();
  return headers.map((h) => {
    const n = normHeader(h);
    let t: Target = saved?.[n] ?? KNOWN.get(n) ?? "extra";
    if (t !== "extra" && t !== "skip") {
      if (used.has(t)) t = "extra";
      else used.add(t);
    }
    return t;
  });
}

/** Header texts for the columns: blank headers become "Column D", repeated ones "Status (column F)". */
export function columnNames(raw: Cell[], width: number, letter: (i: number) => string): string[] {
  const names: string[] = [];
  const seen = new Map<string, number>();
  for (let i = 0; i < width; i++) {
    const c = raw[i] ?? null;
    let name = c === null ? `Column ${letter(i)}` : cellText(c).trim().replace(/\s+/g, " ") || `Column ${letter(i)}`;
    const n = normHeader(name);
    if (seen.has(n)) name = `${name} (column ${letter(i)})`;
    seen.set(n, i);
    names.push(name);
  }
  return names;
}

// ---------- cell → value ----------

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const pad = (n: number) => String(n).padStart(2, "0");

// The same as n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 0 }), built once: building it
// per call cost ~40 µs, most of the time an import spent converting cells.
const WHOLE = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 0 });

/** A number as people write it: no float noise (0.30000000000000004 → "0.3"), no exponent for whole numbers. */
export const numberText = (n: number) => (Number.isInteger(n) ? WHOLE.format(n) : String(Number(n.toPrecision(12))));

/** How a cell reads in Excel: a date as dd/mm/yyyy, TRUE/FALSE, an error as its code. */
export function cellText(c: Cell): string {
  if (c === null) return "";
  if (typeof c === "string") return c;
  if (typeof c === "number") return numberText(c);
  if (typeof c === "boolean") return c ? "TRUE" : "FALSE";
  if ("d" in c) {
    const [y, m, d] = c.d.slice(0, 10).split("-");
    return `${d}/${m}/${y}`;
  }
  return c.e;
}

export type Converted<T> = { value: T | null } | { error: string };

const clean = (s: string) => s.trim().replace(/\s+/g, " ");

/** Free text: trimmed, inner runs of spaces made single; too long is an error. */
export function toText(c: Cell, label: string, max = 500): Converted<string> {
  if (c === null) return { value: null };
  if (typeof c === "object" && "e" in c) return { error: `${label} holds the Excel error ${c.e}.` };
  const s = clean(cellText(c));
  if (!s) return { value: null };
  if (s.length > max) return { error: `${label} is longer than ${max} characters.` };
  return { value: s };
}

/**
 * An identifier (AWB, forwarding number): kept exactly as written. A number cell is read back as its digits; one of
 * 16 or more digits has already been rounded by Excel (it keeps 15), so it is refused rather than saved wrong.
 */
export function toId(c: Cell, label: string): Converted<string> {
  if (c === null) return { value: null };
  if (typeof c === "number") {
    if (Math.abs(c) >= 1e15)
      return { error: `${label} ${numberText(c)} has more than 15 digits, so Excel has already rounded it. Format the column as Text in Excel, type the number again, and upload the file again.` };
    return { value: numberText(c) };
  }
  if (typeof c !== "string") return { error: `${label} must be text or digits, not ${cellText(c)}.` };
  const s = c.trim();
  if (!s) return { value: null };
  if (s.length > 60) return { error: `${label} is longer than 60 characters.` };
  return { value: s };
}

const validDay = (y: number, m: number, d: number) => {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 ? `${y}-${pad(m)}-${pad(d)}` : null;
};

/**
 * A date as "YYYY-MM-DD". Excel date cells are used as they are. Typed dates are read day first, as in India
 * (02/11/2026 is 2 November): dd/mm/yyyy, dd-mm-yyyy, dd.mm.yyyy, 2-digit years (→ 20yy), "2 Nov 2026",
 * "02-Nov-26", and yyyy-mm-dd. A plain number in Excel's date range is a date that lost its format.
 */
export function toDate(c: Cell, label: string): Converted<string> {
  if (c === null) return { value: null };
  const bad = { error: `${label} “${cellText(c)}” isn't a date. Use day/month/year, e.g. 02/11/2026.` };
  if (typeof c === "object" && "d" in c) return { value: c.d.slice(0, 10) };
  if (typeof c === "number") {
    if (c < 32874 || c > 73050) return bad; // Excel serials for 1990-01-01 … 2099-12-31
    return { value: new Date(Date.UTC(1899, 11, 30) + Math.floor(c) * 86_400_000).toISOString().slice(0, 10) };
  }
  if (typeof c !== "string") return bad;
  const s = c.trim();
  if (!s) return { value: null };
  const year = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
  let day: string | null = null;
  let m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(s);
  if (m) day = validDay(year(m[3]!), Number(m[2]), Number(m[1]));
  else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) day = validDay(Number(m[1]), Number(m[2]), Number(m[3]));
  else if ((m = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s,-]+(\d{2}|\d{4})$/.exec(s))) {
    const month = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1;
    day = month ? validDay(year(m[3]!), month, Number(m[1])) : null;
  }
  return day ? { value: day } : bad;
}

/**
 * A weight in kg with at most 3 decimals (grams), as a decimal string for NUMERIC. Number cells are used as they are
 * (float noise such as 2.3000000000000003 is the same 2.3); text may say "2.5 kg". Anything more precise than a gram,
 * negative, or not a number is an error: rounding it here would change the client's figure.
 */
export function toWeight(c: Cell, label: string): Converted<string> {
  if (c === null) return { value: null };
  let n: number;
  if (typeof c === "number") n = c;
  else if (typeof c === "string") {
    const s = c.trim();
    if (!s) return { value: null };
    if (/^\d+(\.\d+)?\s*(g|gm|gms|gram|grams)$/i.test(s)) return { error: `${label} “${s}” is in grams. Write the weight in kg, e.g. 0.5.` };
    const m = /^(\d+(?:\.\d+)?)\s*(kg|kgs|kilo|kilos|kilogram|kilograms)?$/i.exec(s);
    if (!m) return { error: `${label} “${s}” isn't a weight in kg. Write it like 2.5 (a dot for decimals, no commas).` };
    n = Number(m[1]);
  } else return { error: `${label} “${cellText(c)}” isn't a weight in kg.` };
  if (!Number.isFinite(n) || n < 0) return { error: `${label} “${cellText(c)}” can't be negative.` };
  if (n >= 10_000_000) return { error: `${label} “${cellText(c)}” is too large.` };
  const grams = Math.round(n * 1000);
  if (Math.abs(n * 1000 - grams) > 1e-6) return { error: `${label} “${cellText(c)}” has more than 3 decimals. Round it to the gram (e.g. 2.346) in the file.` };
  return { value: (grams / 1000).toFixed(3) };
}

/** Names compared the way people mean them: case, spacing and dots ignored ("Ravi  Kumar." = "ravi kumar"). */
export const nameKey = (s: string) => s.toLowerCase().replace(/[.\s]+/g, " ").trim();
