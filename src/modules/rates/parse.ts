import { Prisma } from "../../generated/prisma/client.ts";
import { columnLetter, type Cell } from "../../lib/excel.ts";
import { numberText } from "../operations/fields.ts";

// Reading a courier's rate table out of its own workbook. Couriers lay their cards out in many ways (weights down the
// side or across the top, stacked tables, notes, per-kg bands, zones or countries, postcode lists), so a table is read
// where the administrator points (sheet, rows, label column), each weight label is read into a slab they can correct,
// and every price is kept exactly as in the file. Nothing is guessed into a price: an empty, "-", 0 or text cell is
// reported and left out.

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;
const LB_KG = new D("0.45359237"); // the international pound, exactly

export type Unit = "kg" | "lb";
export type Kind = "flat" | "per_kg" | "additional";
/**
 * A weight slab, in kg as exact decimal text. flat: up to toKg. per_kg: from fromKg (to toKg), the price being per
 * unitKg of weight (1 = per kg, 0.45359237 = per lb: prices stay as written). additional: each unitKg above fromKg.
 */
export type Slab = { kind: Kind; fromKg: string; toKg: string | null; unitKg: string | null };
export type Problem = { cell: string | null; level: "error" | "warning"; message: string };

const text = (c: Cell | undefined): string | null => (c === null || c === undefined ? null : typeof c === "number" ? numberText(c) : typeof c === "string" ? c.trim() || null : typeof c === "boolean" ? String(c) : "d" in c ? c.d : c.e);

/** Destinations as matched: case, dots and spacing ignored ("U.A.E." = "uae", " Town " = "town"). */
export const destKey = (s: string) => s.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
/** Zones as matched: as destKey, and "Zone A" = "A", "ZONE 1" = "1". */
export const zoneKey = (s: string) => destKey(s).replace(/^zone\s*/, "") || destKey(s);

// ---------- weight labels ----------

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(\d)\s*(kgs|kilos?|kilograms?)\b/g, "$1 kg")
    .replace(/\b(kgs|kilos?|kilograms?)\b/g, "kg")
    .replace(/(\d)\s*(gms|gm|grams?)\b/g, "$1 g")
    .replace(/(\d)\s*(lbs|pounds?)\b/g, "$1 lb")
    .replace(/\b(lbs|pounds?)\b/g, "lb");

const AMOUNT = String.raw`(\d+(?:\.\d+)?)\s*(kg|g|lb)?`;
const toKg = (n: string, unit: string | undefined, table: Unit) => {
  const v = new D(n);
  const u = unit ?? table;
  return (u === "g" ? v.div(1000) : u === "lb" ? v.mul(LB_KG) : v).toString();
};

/**
 * Reads a weight label as written on a rate card, or null when it can't be read without the administrator:
 *   0.5 · "1 KG" · "250 g" · "up to 2 kg"          → flat, up to that weight
 *   "20-44" · "6 TO 11KG"                           → per kg, from the first weight to the second
 *   "21 KG ABOVE" · "6kg++" · "6 PLUS PER KG"      → per kg, from that weight up
 *   "2 KG/kg" · "3/ KG"                             → per kg, at exactly that weight
 *   "Add'l 0.5 kg" · "Additional 500 g"             → each further 0.5 kg, above the largest flat slab
 * `unit` is the table's unit for labels that don't say (pounds are converted exactly).
 */
export function readWeightLabel(c: Cell, unit: Unit): Slab | null {
  if (typeof c === "number") return c > 0 ? { kind: "flat", fromKg: "0", toKg: toKg(numberText(c), undefined, unit), unitKg: null } : null;
  const raw = text(c);
  if (!raw) return null;
  const s = norm(raw);
  const per = toKg("1", /\blb\b/.test(s) ? "lb" : /kg\b/.test(s) ? "kg" : undefined, unit); // what a per-weight price is per
  let m: RegExpExecArray | null;
  if ((m = new RegExp(String.raw`^(?:each\s+)?(?:add(?:itional|'?l|l)?\.?|extra)\s*(?:per\s*|every\s*)?${AMOUNT}`).exec(s)))
    return { kind: "additional", fromKg: "0", toKg: null, unitKg: toKg(m[1]!, m[2], unit) };
  if ((m = new RegExp(String.raw`^${AMOUNT}\s*(?:-|–|to)\s*${AMOUNT}(?:\s*(?:/|per)\s*(?:kg|lb))?$`).exec(s)))
    return { kind: "per_kg", fromKg: toKg(m[1]!, m[2] ?? m[4], unit), toKg: toKg(m[3]!, m[4] ?? m[2], unit), unitKg: per };
  if ((m = new RegExp(String.raw`^(?:above|over|from|more than)\s*${AMOUNT}`).exec(s)) || (m = new RegExp(String.raw`^${AMOUNT}\s*(?:\+\+|\+|plus|above|and above|& above|onwards|and more|& more)(?:\s|$)`).exec(s + " ")))
    return { kind: "per_kg", fromKg: toKg(m[1]!, m[2], unit), toKg: null, unitKg: per };
  if ((m = new RegExp(String.raw`^${AMOUNT}\s*(?:/|per)\s*(?:kg|lb)$`).exec(s))) {
    const at = toKg(m[1]!, m[2], unit);
    return { kind: "per_kg", fromKg: at, toKg: at, unitKg: per };
  }
  if ((m = new RegExp(String.raw`^(?:up ?to|first|till)?\s*${AMOUNT}$`).exec(s)) && Number(m[1]) > 0) return { kind: "flat", fromKg: "0", toKg: toKg(m[1]!, m[2], unit), unitKg: null };
  return null;
}

/** Fills in where each slab starts (a flat slab after the previous one; additional weight above the largest flat) and checks them. */
export function settleSlabs(weights: { label: string; slab: Slab | null; at: string }[]): Problem[] {
  const problems: Problem[] = [];
  const flats = weights.filter((w) => w.slab?.kind === "flat").sort((a, b) => new D(a.slab!.toKg!).cmp(b.slab!.toKg!));
  flats.forEach((w, i) => (w.slab!.fromKg = i ? flats[i - 1]!.slab!.toKg! : "0"));
  const top = flats.at(-1)?.slab?.toKg ?? null;
  const seen = new Map<string, string>();
  for (const w of weights) {
    if (!w.slab) {
      problems.push({ cell: w.at, level: "error", message: `The weight “${w.label}” can't be read. Say what it means (e.g. up to 0.5 kg).` });
      continue;
    }
    if (w.slab.kind === "additional") {
      if (top === null) problems.push({ cell: w.at, level: "error", message: `“${w.label}” is a price for additional weight, but the table has no flat slab for it to add to.` });
      else w.slab.fromKg = top;
    }
    const key = `${w.slab.kind}:${w.slab.fromKg}:${w.slab.toKg}`;
    if (seen.has(key)) problems.push({ cell: w.at, level: "error", message: `“${w.label}” is the same weight slab as “${seen.get(key)}”.` });
    else seen.set(key, w.label);
  }
  return problems;
}

/** A price as Excel holds it (15 significant digits, so 2596.8900000000003 is 2596.89), or why the cell isn't one. */
export function readPrice(c: Cell): { price: string } | { skip: true } | { problem: string } {
  if (c === null) return { skip: true };
  if (typeof c === "number") {
    if (c === 0) return { problem: "0 isn't a price" };
    if (c < 0) return { problem: `${numberText(c)} is negative` };
    return { price: new D(c.toPrecision(15)).toString() };
  }
  if (typeof c === "string") {
    const s = c.trim();
    if (/^[-–—]+$|^n\/?a$/i.test(s)) return { skip: true };
    const plain = s.replace(/^(?:₹|rs\.?|inr)\s*/i, "").replace(/,/g, "");
    if (/^\d+(\.\d+)?$/.test(plain)) return Number(plain) > 0 ? { price: new D(plain).toString() } : { problem: "0 isn't a price" };
    return { problem: `“${s}” isn't a price` };
  }
  if (typeof c === "boolean") return { problem: `${c ? "TRUE" : "FALSE"} isn't a price` };
  return { problem: "d" in c ? "a date isn't a price" : `the Excel error ${c.e} isn't a price` };
}

// ---------- rate tables ----------

export type TableLayout = {
  sheet: number; // index of the sheet in the workbook
  orientation: "weights_down" | "weights_across"; // weights in the label column, zones across the header row; or the other way round
  headerRow: number; // Excel row number of the header (zones, or weights)
  labelColumn: number; // 1-based column of the labels down the side (weights, or zones)
  lastColumn: number; // the table's last column (anything to its right is something else: notes, another table)
  firstRow: number; // Excel rows of the table body, inclusive
  lastRow: number;
  unit: Unit;
  readings?: Record<string, Slab>; // the administrator's reading of weight labels, by label as written
};

export type Entry = { zone: string; zoneKey: string; label: string; slab: Slab; price: string; cell: string };
export type ReadTable = {
  weights: { label: string; slab: Slab | null; read: "auto" | "set" | "none"; at: string }[];
  zones: { label: string; key: string; at: string }[];
  entries: Entry[];
  empty: number; // cells with no price (blank or "-"): no rate there
  problems: Problem[];
};

const at = (sheet: string, row: number, col: number) => `${sheet}!${columnLetter(col - 1)}${row}`;
const cellAt = (rows: Cell[][], row: number, col: number): Cell => rows[row - 1]?.[col - 1] ?? null;

export function readTable(rows: Cell[][], sheet: string, t: TableLayout): ReadTable {
  const problems: Problem[] = [];
  const down = t.orientation === "weights_down";
  // The header: what each column beyond the label column is (zones, or weights)
  const columns: { col: number; label: string }[] = [];
  for (let col = t.labelColumn + 1; col <= t.lastColumn; col++) {
    const label = text(cellAt(rows, t.headerRow, col));
    if (label) columns.push({ col, label });
  }
  // The body rows: each a weight (or a zone) with its label
  const lines: { row: number; label: string; raw: Cell }[] = [];
  for (let row = t.firstRow; row <= t.lastRow; row++) {
    const raw = cellAt(rows, row, t.labelColumn);
    const label = text(raw);
    if (label) lines.push({ row, label, raw });
  }
  const weightCells = down ? lines.map((l) => ({ label: l.label, raw: l.raw, at: at(sheet, l.row, t.labelColumn) })) : columns.map((c) => ({ label: c.label, raw: cellAt(rows, t.headerRow, c.col), at: at(sheet, t.headerRow, c.col) }));
  const zoneCells = down ? columns.map((c) => ({ label: c.label, at: at(sheet, t.headerRow, c.col) })) : lines.map((l) => ({ label: l.label, at: at(sheet, l.row, t.labelColumn) }));

  const weights = weightCells.map((w) => {
    const set = t.readings?.[w.label];
    const slab = set ? { ...set } : readWeightLabel(w.raw, t.unit);
    return { label: w.label, slab, read: (set ? "set" : slab ? "auto" : "none") as "auto" | "set" | "none", at: w.at };
  });
  problems.push(...settleSlabs(weights));
  const zones = zoneCells.map((z) => ({ label: z.label, key: zoneKey(z.label), at: z.at }));
  if (!weights.length) problems.push({ cell: null, level: "error", message: "No weights in the chosen rows and columns." });
  if (!zones.length) problems.push({ cell: null, level: "error", message: "No zones or destinations in the chosen rows and columns." });

  const entries: (Entry & { zoneAt: string })[] = [];
  let empty = 0;
  for (let i = 0; i < lines.length; i++)
    for (let j = 0; j < columns.length; j++) {
      const c = columns[j]!;
      const [w, z] = down ? [weights[i]!, zones[j]!] : [weights[j]!, zones[i]!];
      const where = at(sheet, lines[i]!.row, c.col);
      const p = readPrice(cellAt(rows, lines[i]!.row, c.col));
      if ("skip" in p) empty++;
      else if ("problem" in p) problems.push({ cell: where, level: "warning", message: `${p.problem}: no rate for ${z.label}, ${w.label}.` });
      else if (w.slab) entries.push({ zone: z.label, zoneKey: z.key, zoneAt: z.at, label: w.label, slab: w.slab, price: p.price, cell: where });
    }
  if (!entries.length && weights.some((w) => w.slab) && zones.length) problems.push({ cell: null, level: "error", message: "No prices in the chosen rows and columns." });

  // A zone listed twice: kept once when its prices are the same, an error when they differ
  const prices = (z: { at: string }) => entries.filter((e) => e.zoneAt === z.at).map((e) => `${e.label}=${e.price}`).join("|");
  const first = new Map<string, { label: string; at: string }>();
  const dropped = new Set<string>();
  for (const z of zones) {
    const before = first.get(z.key);
    if (!before) first.set(z.key, z);
    else if (prices(before) === prices(z)) {
      dropped.add(z.at);
      problems.push({ cell: z.at, level: "warning", message: `“${z.label}” is listed twice with the same prices (also ${before.at}): kept once.` });
    } else problems.push({ cell: z.at, level: "error", message: `“${z.label}” is listed twice with different prices (also ${before.at}). Correct one of them in the file.` });
  }
  return { weights, zones: zones.filter((z) => !dropped.has(z.at)), entries: entries.filter((e) => !dropped.has(e.zoneAt)).map(({ zoneAt: _, ...e }) => e), empty, problems };
}

/** Rate tables that look like one (a run of weight labels beside numbers), biggest first: the starting point offered. */
export function suggestTables(rows: Cell[][], sheet: number): (TableLayout & { cells: number })[] {
  const found: (TableLayout & { cells: number })[] = [];
  const numeric = (c: Cell) => typeof c === "number" || (typeof c === "string" && /^[\d,]+(\.\d+)?$/.test(c.trim()));
  const unitNear = (...cells: Cell[]): Unit => (cells.some((c) => /\blbs?\b|pound/i.test(text(c) ?? "")) ? "lb" : "kg");
  // A weights column is headed "Weight (KG)", "WEIGHT_KG"… or not at all; a heading that is itself a weight ("1 KG") heads a price column
  const weightHeading = (c: Cell) => c === null || (typeof c === "string" && /weight|\bwt\b|\bkgs?\b|\blbs?\b|_kg/i.test(c) && !readWeightLabel(c, "kg"));
  const covered = new Set<string>(); // sheet rows already in a table further left
  // Weights down a column: a run of weight labels (single blank rows allowed) with numbers to their right
  const runs: { col: number; rows: number[] }[] = [];
  for (let col = 1; col <= 12; col++) {
    let run: number[] = [];
    let blanks = 0;
    const close = () => {
      if (run.length >= 2) runs.push({ col, rows: run });
      run = [];
      blanks = 0;
    };
    for (let r = 1; r <= rows.length + 1; r++) {
      const label = r <= rows.length ? cellAt(rows, r, col) : "end";
      if (label === null) {
        if (++blanks >= 2) close();
      } else if (readWeightLabel(label, "kg") && (rows[r - 1] ?? []).slice(col).some(numeric)) {
        run.push(r);
        blanks = 0;
      } else close();
    }
  }
  for (const { col, rows: run } of runs) {
    {
      if (run.some((x) => covered.has(`${x}`))) continue;
      const first = run[0]!;
      const numberCols = (rows[first - 1] ?? []).map((c, i) => (i >= col && numeric(c) ? i + 1 : 0)).filter(Boolean);
      // The header: the nearest row above with different labels over at least two of the price columns
      let head = 0;
      for (let h = first - 1; h >= Math.max(1, first - 6) && !head; h--) {
        if (readWeightLabel(cellAt(rows, h, col), "kg")) break; // a data row of a table above: no header in between
        const labels = numberCols.map((n) => text(cellAt(rows, h, n))).filter(Boolean);
        if (labels.length >= Math.min(2, numberCols.length) && (labels.length < 2 || new Set(labels).size >= 2)) head = h;
      }
      if (!head || !weightHeading(cellAt(rows, head, col))) continue;
      let lastColumn = col;
      while (text(cellAt(rows, head, lastColumn + 1))) lastColumn++;
      if (lastColumn === col) continue;
      run.forEach((x) => covered.add(`${x}`));
      found.push({ sheet, orientation: "weights_down", headerRow: head, labelColumn: col, lastColumn, firstRow: first, lastRow: run.at(-1)!, unit: unitNear(cellAt(rows, head, col), cellAt(rows, first - 1, col)), cells: run.length * (lastColumn - col) });
    }
  }
  // Weights across a row: at least three weight labels in a row, with labelled rows of numbers below
  for (let head = 1; head <= Math.min(rows.length, 300); head++) {
    const row = rows[head - 1] ?? [];
    const firstWeight = row.findIndex((c) => typeof c === "string" && readWeightLabel(c, "kg")) + 1;
    if (!firstWeight) continue;
    let lastColumn = firstWeight;
    while (typeof cellAt(rows, head, lastColumn + 1) === "string" && readWeightLabel(cellAt(rows, head, lastColumn + 1), "kg")) lastColumn++;
    if (lastColumn - firstWeight < 2) continue;
    let labelColumn = 0;
    for (let col = firstWeight - 1; col >= 1 && !labelColumn; col--) if (text(cellAt(rows, head + 1, col))) labelColumn = col;
    if (!labelColumn) continue;
    let last = head;
    const priced = (r: number) => Array.from({ length: lastColumn - firstWeight + 1 }, (_, i) => cellAt(rows, r, firstWeight + i)).some(numeric);
    while (text(cellAt(rows, last + 1, labelColumn)) && priced(last + 1)) last++;
    if (last > head) found.push({ sheet, orientation: "weights_across", headerRow: head, labelColumn, lastColumn, firstRow: head + 1, lastRow: last, unit: unitNear(...row), cells: (last - head) * (lastColumn - firstWeight + 1) });
  }
  return found.sort((a, b) => b.cells - a.cells).slice(0, 8);
}

// ---------- destination → zone lists ----------

export type ZoneLayout = { sheet: number; headerRow: number; pairs: { key: number; zone: number }[] };
const KEY_HEADERS = /^(destinations?|country|countries|country name|post ?code|postal code|pin ?code|pin|zip ?code|zip|city|state|suburb)$/;

/** The header row of a zone list and its (destination, zone) column pairs: FedEx's three side-by-side, a postcode list… */
export function detectZoneList(rows: Cell[][], sheet: number): ZoneLayout | null {
  for (let head = 1; head <= Math.min(rows.length, 40); head++) {
    const row = rows[head - 1] ?? [];
    const pairs: { key: number; zone: number }[] = [];
    row.forEach((c, i) => {
      if (!KEY_HEADERS.test(destKey(text(c) ?? ""))) return;
      for (const j of [i + 1, i + 2]) if (/^zone/.test(destKey(text(row[j] ?? null) ?? ""))) return void pairs.push({ key: i + 1, zone: j + 1 });
    });
    if (pairs.length) return { sheet, headerRow: head, pairs };
  }
  return null;
}

export type ZoneRow = { destination: string; key: string; zone: string; zoneKey: string; cell: string };

export function readZones(rows: Cell[][], sheet: string, z: ZoneLayout): { zones: ZoneRow[]; problems: Problem[] } {
  const zones: ZoneRow[] = [];
  const problems: Problem[] = [];
  const seen = new Map<string, ZoneRow>();
  for (const pair of z.pairs) {
    const keyHeader = destKey(text(cellAt(rows, z.headerRow, pair.key)) ?? "");
    for (let row = z.headerRow + 1; row <= rows.length; row++) {
      const destination = text(cellAt(rows, row, pair.key));
      const zone = text(cellAt(rows, row, pair.zone));
      if (!destination || !zone || destKey(destination) === keyHeader) continue; // a blank, or the header repeated
      const r = { destination, key: destKey(destination), zone, zoneKey: zoneKey(zone), cell: at(sheet, row, pair.key) };
      const before = seen.get(r.key);
      if (!before) {
        seen.set(r.key, r);
        zones.push(r);
      } else if (before.zoneKey !== r.zoneKey)
        problems.push({ cell: r.cell, level: "warning", message: `“${destination}” is in zone ${before.zone} (${before.cell}) and zone ${zone}: ${before.zone} is used.` });
    }
  }
  if (!zones.length) problems.push({ cell: null, level: "error", message: "No destinations with a zone in the chosen columns." });
  return { zones, problems };
}

/** Zones the price table and the destination list don't share: worth knowing before saving. */
export function compareZones(table: ReadTable, list: ZoneRow[]): Problem[] {
  const priced = new Set(table.zones.map((z) => z.key));
  const listed = new Set(list.map((z) => z.zoneKey));
  const problems: Problem[] = [];
  const unpriced = [...new Set(list.filter((z) => !priced.has(z.zoneKey)).map((z) => z.zone))];
  if (unpriced.length) problems.push({ cell: null, level: "warning", message: `Destinations in zone ${unpriced.slice(0, 8).join(", ")}${unpriced.length > 8 ? "…" : ""} have no prices in this table.` });
  const unlisted = table.zones.filter((z) => !listed.has(z.key)).map((z) => z.label);
  if (unlisted.length) problems.push({ cell: null, level: "warning", message: `No destination is in ${unlisted.slice(0, 8).join(", ")}${unlisted.length > 8 ? "…" : ""}: those prices can only be found by their own name.` });
  return problems;
}

export type { Decimal };
