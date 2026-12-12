// The FedEx vs Aramex quote, cell for cell as the client's workbook "courier_rate_calculator_fedex_aramex.xlsx"
// works it out (sheets "Quote" and "Settings"; cell references in the comments). Plain numbers (IEEE doubles), the
// same arithmetic Excel does, so the totals match the workbook's; amounts are rounded to the paisa only for display.

export type CustomerType = "co_courier" | "b2b" | "dc"; // Co-Courier, B2B, Direct Customer
export type ShipmentType = "envelope" | "pak" | "package";
export const CUSTOMER_TYPE_NAME: Record<CustomerType, string> = { co_courier: "Co-Courier", b2b: "B2B", dc: "Direct Customer" };

/** One FedEx rate sheet ("fedex rate co-cor", "… B2B", "… DC"): prices by row key and zone column. */
export type FedexSheet = {
  zones: string[]; // header row 7: A … Q
  // "envelope", "pak:0.5" … "pak:2.5", "package:0.5" … "package:70.5" (slab prices), "perkg:71" (71–99 kg), "perkg:100" (100–299 kg)
  rows: Record<string, (number | null)[]>;
};
export type AramexLine = { key: string; perKgFrom: number | null; slabs: (number | null)[]; bands: (number | null)[] }; // slabs: 0.5 … 20 kg (40); bands: 20+, 30+, 40+, 50+, 70+ (per kg)
export type AramexCountry = { country: string; service: string; dpxKey: string | null; dpxFromKg: number | null; essPerKg: number | null; essMin: number | null };
export type Tables = {
  fedex: Record<CustomerType, FedexSheet>;
  zones: { country: string; zone: string | null }[]; // "fedex zone": country → export zone (IP)
  regions: { country: string; region: string }[]; // "Country region": country → demand-surcharge region
  aramexOptions: string[]; // "Country region" D4:D13: the Australia / UK lines staff may pick
  aramex: AramexLine[]; // "Aramex rates"
  aramexMap: AramexCountry[]; // "Aramex map"
};
export type Settings = {
  margins: { dc: number[]; co_courier: number[] }; // fractions, by weight slab: ≤ 3 kg, ≤ 6, ≤ 11, above (Settings I21:L23)
  b2bDelta: number; // B2B margin = max(0, Direct Customer margin − this) (I24)
  fedexFsc: number; // Quote C28
  aramexFsc: number; // Quote C29
  gst: number; // Settings B11
  demandSurcharge: { region: string; perKg: number }[]; // Settings D5:E11
  minDemandSurcharge: number; // E12
  essOverridePerKg: number | null; // E36 (blank: the country's ESS)
};
export type QuoteInput = { customerType: CustomerType; country: string; shipmentType: ShipmentType; weightKg: number; aramexOption?: string | null };

/** Country names match as Excel's MATCH does (case aside); runs of spaces count as one. */
export const countryKey = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const find = <T extends { country: string }>(list: T[], country: string) => list.find((r) => countryKey(r.country) === countryKey(country));

/** The margin for a customer type and billable weight (I25: slab 1–4; I26), B2B from Direct Customer (I22). */
export function marginFor(s: Settings, type: CustomerType, kg: number) {
  const slab = (kg > 3 ? 1 : 0) + (kg > 6 ? 1 : 0) + (kg > 11 ? 1 : 0);
  return type === "b2b" ? Math.max(0, s.margins.dc[slab]! - s.b2bDelta) : s.margins[type][slab]!;
}

/** The Aramex lines staff may choose for a country (Australia, UK): those named like its default line. */
export function aramexOptionsFor(t: Tables, country: string) {
  const row = find(t.aramexMap, country);
  const head = row?.service.split(/\s+/)[0]?.toLowerCase();
  return head ? t.aramexOptions.filter((o) => o.split(/\s+/)[0]?.toLowerCase() === head) : [];
}

export type Carrier = {
  status: string; // the workbook's own words ("OK", "Pak max 2.5 kg – use Package", …)
  available: boolean;
  service: string | null;
  freight: number | null; // rate incl. margin
  surcharge: number | null; // FedEx demand surcharge / Aramex ESS
  fsc: number | null;
  gst: number | null;
  total: number | null;
};
export type QuoteResult = {
  billableKg: number;
  fedex: Carrier & { zone: string | null; region: string; spotRate: boolean };
  aramex: Carrier;
  cheaper: "FedEx" | "Aramex" | "FedEx only" | "Aramex only" | "No rate available";
  difference: number | null; // INR the customer saves with the cheaper one
  savingPercent: number | null; // of the dearer total, as a percentage
  gstPercent: number;
};

const paisa = (n: number) => Math.round(n * 100) / 100;
const none = (status: string) => ({ status, available: false, service: null, freight: null, surcharge: null, fsc: null, gst: null, total: null });

export function quote(t: Tables, s: Settings, input: QuoteInput): QuoteResult {
  const w = input.weightKg > 0 ? Math.ceil(input.weightKg * 2) / 2 : 0; // B15: rounded up to 0.5 kg
  const margin = marginFor(s, input.customerType, w); // B9 = E17 = I26

  // ---------- FedEx (column B) ----------
  const zoneRow = find(t.zones, input.country);
  const zone = zoneRow?.zone ?? null; // B14
  const region = find(t.regions, input.country)?.region ?? "Rest of World"; // B8
  const fedexStatus = !zone // B18
    ? "Zone not found for this country – pick another entry"
    : w <= 0
      ? "Enter weight"
      : input.shipmentType === "envelope" && w > 0.5
        ? "Envelope max 0.5 kg"
        : input.shipmentType === "pak" && w > 2.5
          ? "Pak max 2.5 kg – use Package"
          : w > 299
            ? "Above 299 kg – quote manually"
            : w > 70.5
              ? "OK – 71 kg+ is spot rate, confirm before sending"
              : "OK";
  let fedex: QuoteResult["fedex"] = { ...none(fedexStatus), zone, region, spotRate: false };
  if (fedexStatus.startsWith("OK")) {
    const sheet = t.fedex[input.customerType]; // B19
    const key = input.shipmentType === "envelope" ? "envelope" : input.shipmentType === "pak" ? `pak:${w}` : w <= 70.5 ? `package:${w}` : w <= 99 ? "perkg:71" : "perkg:100"; // B16
    const perKg = input.shipmentType === "package" && w > 70.5; // B17
    const cell = sheet.rows[key]?.[sheet.zones.indexOf(zone!)] ?? 0; // B20 (an empty cell reads as 0, as INDEX does)
    const ds = s.demandSurcharge.find((d) => d.region.toLowerCase() === region.toLowerCase());
    if (!ds) fedex = { ...none(`No demand surcharge set for the region “${region}”`), zone, region, spotRate: false };
    else {
      const base = perKg ? cell * w : cell; // B23
      const freight = base + (input.customerType === "co_courier" ? base * margin : 0); // B24, B25
      const surcharge = Math.max(s.minDemandSurcharge, ds.perKg * w); // B26
      const fsc = (freight + surcharge) * s.fedexFsc; // B27
      const sub = freight + surcharge + fsc; // B28
      const gst = sub * s.gst; // B29
      fedex = { status: fedexStatus, available: true, service: `FedEx IP - zone ${zone}`, freight, surcharge, fsc, gst, total: sub + gst, zone, region, spotRate: w > 70.5 };
    }
  }

  // ---------- Aramex (column E) ----------
  const mapRow = find(t.aramexMap, input.country); // E19
  const override = input.aramexOption?.trim() || ""; // E16
  const service = override || mapRow?.service || ""; // E20
  const lineKey = !service ? "" : !override && mapRow && mapRow.dpxKey && w >= (mapRow.dpxFromKg ?? 0) ? mapRow.dpxKey : service; // E21
  const band = w <= 20 ? 0 : w < 30 ? 1 : w < 40 ? 2 : w < 50 ? 3 : w < 70 ? 4 : 5; // E22
  const line = lineKey ? t.aramex.find((l) => l.key.toLowerCase() === lineKey.toLowerCase()) : undefined;
  const value = !lineKey || w <= 0 || !line ? 0 : ((band === 0 ? line.slabs[2 * w - 1] : line.bands[band - 1]) ?? 0); // E23
  const perKgRate = w > 20 || (!!line?.perKgFrom && line.perKgFrom > 0 && w >= line.perKgFrom); // E24
  const aramexStatus = !service ? "Aramex not available for this country" : w <= 0 ? "Enter weight" : value <= 0 ? "No Aramex rate for this weight / service" : "OK"; // E25
  let aramex: Carrier = none(aramexStatus);
  if (aramexStatus === "OK") {
    const base = perKgRate ? value * w : value; // E26
    const freight = base + base * margin; // E27, E28
    const essPerKg = s.essOverridePerKg ?? mapRow?.essPerKg ?? 0; // E36 or E35
    const surcharge = Math.max(mapRow?.essMin ?? 0, essPerKg * w); // E29
    const fsc = (freight + surcharge) * s.aramexFsc; // E30
    const sub = freight + surcharge + fsc; // E31
    const gst = sub * s.gst; // E32
    aramex = { status: "OK", available: true, service: lineKey, freight, surcharge, fsc, gst, total: sub + gst };
  }

  // ---------- comparison (I11:I13) ----------
  const f = fedex.total, a = aramex.total;
  const both = f !== null && a !== null;
  const cheaper: QuoteResult["cheaper"] = both ? (f <= a ? "FedEx" : "Aramex") : f !== null ? "FedEx only" : a !== null ? "Aramex only" : "No rate available";
  const difference = both ? Math.abs(f - a) : null;
  const savingPercent = both ? (Math.max(f, a) > 0 ? (difference! / Math.max(f, a)) * 100 : 0) : null;

  const shown = <T extends Carrier>(c: T): T => ({ ...c, freight: c.freight === null ? null : paisa(c.freight), surcharge: c.surcharge === null ? null : paisa(c.surcharge), fsc: c.fsc === null ? null : paisa(c.fsc), gst: c.gst === null ? null : paisa(c.gst), total: c.total === null ? null : paisa(c.total) });
  return {
    billableKg: w,
    fedex: shown(fedex),
    aramex: shown(aramex),
    cheaper,
    difference: difference === null ? null : paisa(difference),
    savingPercent: savingPercent === null ? null : Math.round(savingPercent * 100) / 100,
    gstPercent: Math.round(s.gst * 1e6) / 1e4,
  };
}
