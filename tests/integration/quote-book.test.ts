import { readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import { beforeEach, describe, expect, it } from "vitest";
import { API, hasDb, prisma, resetDb, signedIn } from "../helpers.ts";

// Rate Calculator → FedEx vs Aramex (src/modules/rates/quote). A small workbook laid out like the client's
// "courier_rate_calculator_fedex_aramex.xlsx", with made-up rates, so every number below can be worked out by hand.
// The client's own workbook is checked too when QUOTE_WORKBOOK names it (its rates stay out of the repository).

const SLABS = Array.from({ length: 40 }, (_, i) => (i + 1) / 2); // Aramex 0.5 … 20 kg
const PACKAGE = Array.from({ length: 141 }, (_, i) => (i + 1) / 2); // FedEx 0.5 … 70.5 kg
const ZONES = ["A", "B"];

async function workbook(o: { fsc?: number; omit?: string; ddRate?: number } = {}) {
  const wb = new ExcelJS.Workbook();
  const sheet = (name: string, rows: unknown[][]) => {
    if (name === o.omit) return;
    const ws = wb.addWorksheet(name);
    rows.forEach((r) => ws.addRow(r));
  };
  sheet("Quote", [["", "Courier Quote – FedEx vs Aramex"], [], ["", "FedEx fuel surcharge (FSC) %", o.fsc ?? 0.3], ["", "Aramex fuel surcharge (FSC) %", 0.3]]);
  sheet("Settings", [
    ["SETTINGS & WORKINGS"],
    ["", "", "", "Region", "INR per kg"],
    ["", "", "", "Europe", o.ddRate ?? 139],
    ["", "", "", "GCC", 77],
    ["", "", "", "AU & NZ", 77],
    ["", "", "", "Rest of World", 109],
    ["", "", "", "Minimum DS per shipment (INR)", 92],
    ["GST %", 0.18],
    ["", "", "", "", "", "", "", "MARGIN % BY CUSTOMER TYPE AND WEIGHT"],
    ["", "", "", "", "", "", "", "Customer type", "Up to 3 kg", "3 - 6 kg", "6 - 11 kg", "11 - 30 kg+"],
    ["", "", "", "", "", "", "", "Direct Customer", 0.5, 0.45, 0.4, 0.35],
    ["", "", "", "", "", "", "", "B2B"],
    ["", "", "", "", "", "", "", "Co-Courier", 0.35, 0.3, 0.3, 0.3],
    ["", "", "", "", "", "", "", "B2B margin is lower than Direct Customer by", 0.05],
    ["", "", "", "ESS override INR/kg (optional – type new rate)"],
  ]);
  // FedEx: co-cor package = 100 × kg (+10 in zone B); B2B and DC are the co-cor prices × 1.2 and × 1.3
  for (const [name, f] of [["fedex rate co-cor", 1], ["fedex rate B2B", 1.2], ["fedex rate DC", 1.3]] as const)
    sheet(name, [
      ["", "", "", "FedEx Rates Sheet"],
      ["Kgs", ...ZONES],
      ["Envelope"],
      ["", ...ZONES.map((_, z) => (50 + 10 * z) * f)],
      ["Pak"],
      ...[0.5, 1, 1.5, 2, 2.5].map((w) => [w, ...ZONES.map((_, z) => (80 * w + 10 * z) * f)]),
      ["Package"],
      ...PACKAGE.map((w) => [w, ...ZONES.map((_, z) => (100 * w + 10 * z) * f)]),
      ["Weight", "Zone(s)"],
      ["71.0 - 99.0", ...ZONES.map((_, z) => (90 + z) * f)],
      ["100.0 - 299.0", ...ZONES.map((_, z) => (85 + z) * f)],
    ]);
  sheet("fedex zone", [["", "", "", "IP"], ["Country/Territory", "", "", "IP", "IPF"], ["Testland", "", "", "A"], ["Gulfia", "", "", "B"], ["Kangaroo", "", "", "A"], ["Nozone", "", "", ""]]);
  sheet("Country region", [
    ["Country → demand-surcharge region"],
    [],
    ["Country", "Demand surcharge region", "", "Aramex options (Australia / UK)"],
    ["Testland", "Europe", "", "Roo PPX - Main"],
    ["Gulfia", "GCC", "", "Roo DPX - Main"],
    ["Kangaroo", "AU & NZ"],
    ["Nozone", "Europe"],
  ]);
  // Aramex: 60 × kg on the slabs; Gulf DPX 70 × kg; Roo lines are per-kg rates from 6 kg (20 / kg)
  const line = (key: string, perKgFrom: number | null, slab: (w: number) => number) => [key, "row 1", perKgFrom ?? "", ...SLABS.map(slab), 55, 50, 45, 40, 35];
  sheet("Aramex rates", [
    ["Aramex export rates"],
    ["Service key", "Source rows (original sheet)", "Per-kg from (kg)", ...SLABS, "20+ kg/kg", "30+ kg/kg", "40+ kg/kg", "50+ kg/kg", "70+ kg/kg"],
    line("Test Line", null, (w) => 60 * w),
    line("Gulf Line", null, (w) => 60 * w),
    line("Gulf DPX", null, (w) => 70 * w),
    line("Roo PPX - Main", 6, (w) => (w < 6 ? 60 * w : 20)),
    line("Roo DPX - Main", 6, (w) => (w < 6 ? 65 * w : 21)),
  ]);
  sheet("Aramex map", [
    ["Country → Aramex service map"],
    ["Country (FedEx list name)", "Aramex service key", "DPX key (heavy weights)", "Use DPX from (kg)", "ESS INR/kg", "ESS minimum INR"],
    ["Testland", "Test Line", "", "", 75, 0],
    ["Gulfia", "Gulf Line", "Gulf DPX", 11, 100, 180],
    ["Kangaroo", "Roo PPX - Main", "", "", 0, 0],
  ]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

type Agent = Awaited<ReturnType<typeof signedIn>>["agent"];
const upload = async (agent: Agent, bytes: Buffer, applySettings?: boolean) => {
  const req = agent.post(`${API}/quote-book/upload`).attach("file", bytes, "rates.xlsx");
  return applySettings === undefined ? req : req.field("applySettings", String(applySettings));
};
const quoteOf = (agent: Agent, body: Record<string, unknown>) => agent.post(`${API}/quote-book/quote`).send({ customerType: "co_courier", shipmentType: "package", ...body });

describe.skipIf(!hasDb)("FedEx vs Aramex quotes", () => {
  beforeEach(resetDb);

  it("Settings uploads the workbook (the first one sets the settings); staff quote with the Rate Calculator only", async () => {
    const manager = await signedIn(["settings", "calculator"]);
    const staff = await signedIn(["calculator"]);
    expect((await staff.agent.get(`${API}/quote-book`)).body).toEqual({ version: null, countries: [], gstPercent: null });
    expect((await quoteOf(staff.agent, { country: "Testland", weightKg: 5 })).status).toBe(409); // nothing uploaded yet

    for (const res of [await upload(staff.agent, await workbook()), await staff.agent.get(`${API}/quote-book/settings`), await staff.agent.put(`${API}/quote-book/settings`).send({}), await staff.agent.get(`${API}/quote-book/versions`)])
      expect(res.status).toBe(403);
    const up = await upload(manager.agent, await workbook());
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ settingsApplied: true, version: { fileName: "rates.xlsx", summary: { countries: 4, fedexZones: 2, aramexLines: 5, aramexCountries: 3 } } });
    expect((await (await signedIn(["settings"])).agent.post(`${API}/quote-book/quote`).send({ customerType: "b2b", country: "Testland", shipmentType: "package", weightKg: 1 })).status).toBe(403);

    const book = (await staff.agent.get(`${API}/quote-book`)).body;
    expect(book.gstPercent).toBe(18);
    expect(book.countries.map((c: { name: string }) => c.name)).toEqual(["Gulfia", "Kangaroo", "Nozone", "Testland"]);
    expect(book.countries.find((c: { name: string }) => c.name === "Kangaroo")).toEqual({ name: "Kangaroo", aramexOptions: ["Roo PPX - Main", "Roo DPX - Main"], aramexDefault: "Roo PPX - Main" });
    expect(book.countries.find((c: { name: string }) => c.name === "Testland").aramexOptions).toEqual([]);

    // Co-Courier, Testland, Package, 5 kg (worked out by hand):
    // FedEx: 500 + 30 % = 650; DS Europe 139 × 5 = 695; FSC (650 + 695) × 30 % = 403.50; 1,748.50 + GST 314.73 = 2,063.23
    // Aramex: 300 + 30 % = 390; ESS 75 × 5 = 375; FSC 229.50; 994.50 + GST 179.01 = 1,173.51
    const q = await quoteOf(staff.agent, { country: "testland", weightKg: "4.7" });
    expect(q.status).toBe(200);
    expect(q.body).toMatchObject({
      billableKg: 5,
      fedex: { status: "OK", available: true, service: "FedEx IP - zone A", freight: 650, surcharge: 695, fsc: 403.5, gst: 314.73, total: 2063.23, zone: "A", region: "Europe", spotRate: false },
      aramex: { status: "OK", available: true, service: "Test Line", freight: 390, surcharge: 375, fsc: 229.5, gst: 179.01, total: 1173.51 },
      cheaper: "Aramex",
      difference: 889.72,
      savingPercent: 43.12,
      input: { country: "Testland", customerTypeName: "Co-Courier" },
    });
  });

  it("the workbook's rules: margins by type and slab, B2B / DC FedEx without margin, Gulf DPX from 11 kg, per-kg rates, statuses", async () => {
    const { agent } = await signedIn(["settings", "calculator"]);
    await upload(agent, await workbook());
    // B2B, Gulfia, 12 kg: FedEx B2B sheet (no margin) (100 × 12 + 10) × 1.2 = 1,452; DS 77 × 12 = 924
    // Aramex: DPX from 11 kg, 70 × 12 = 840 + B2B margin (35 − 5 = 30 %) = 1,092; ESS max(180, 100 × 12) = 1,200
    let q = (await quoteOf(agent, { customerType: "b2b", country: "Gulfia", weightKg: 12 })).body;
    expect([q.fedex.freight, q.fedex.surcharge, q.aramex.service, q.aramex.freight, q.aramex.surcharge]).toEqual([1452, 924, "Gulf DPX", 1092, 1200]);
    // 1 kg: still the default line, and the ESS minimum (180) applies to light Gulf shipments
    q = (await quoteOf(agent, { customerType: "b2b", country: "Gulfia", weightKg: 1 })).body;
    expect([q.aramex.service, q.aramex.surcharge]).toEqual(["Gulf Line", 180]);
    // Direct Customer, 2 kg: FedEx DC sheet, no margin; Aramex + 50 % (slab ≤ 3 kg); FedEx DS minimum 92
    q = (await quoteOf(agent, { customerType: "dc", country: "Testland", weightKg: 0.5 })).body;
    expect([q.fedex.freight, q.fedex.surcharge, q.aramex.freight]).toEqual([65, 92, 45]);
    // Spot rate: 75 kg is the 71–99 kg per-kg rate × weight, with the warning; above 299 kg FedEx is quoted by hand
    q = (await quoteOf(agent, { country: "Testland", weightKg: 75 })).body;
    expect([q.fedex.status, q.fedex.spotRate, q.fedex.freight, q.aramex.freight]).toEqual(["OK – 71 kg+ is spot rate, confirm before sending", true, 8775, 3412.5]); // 90 × 75 × 1.3; 35 × 75 × 1.3
    q = (await quoteOf(agent, { country: "Testland", weightKg: 300 })).body;
    expect([q.fedex.status, q.fedex.total, q.cheaper]).toEqual(["Above 299 kg – quote manually", null, "Aramex only"]);
    expect((await quoteOf(agent, { country: "Testland", shipmentType: "envelope", weightKg: 1 })).body.fedex.status).toBe("Envelope max 0.5 kg");
    expect((await quoteOf(agent, { country: "Testland", shipmentType: "pak", weightKg: 3 })).body.fedex.status).toBe("Pak max 2.5 kg – use Package");
    q = (await quoteOf(agent, { country: "Testland", shipmentType: "pak", weightKg: 2.5 })).body;
    expect(q.fedex.freight).toBe(270); // 80 × 2.5 + 35 % (2.5 kg is in the "up to 3 kg" slab)
    q = (await quoteOf(agent, { country: "Nozone", weightKg: 1 })).body;
    expect([q.fedex.status, q.aramex.status, q.cheaper, q.difference]).toEqual(["Zone not found for this country – pick another entry", "Aramex not available for this country", "No rate available", null]);
    // Kangaroo: per-kg from 6 kg (20 × 6 = 120, + 30 %); an option picks another line; options are checked
    expect((await quoteOf(agent, { country: "Kangaroo", weightKg: 6 })).body.aramex).toMatchObject({ service: "Roo PPX - Main", freight: 156 });
    expect((await quoteOf(agent, { country: "Kangaroo", weightKg: 6, aramexOption: "Roo DPX - Main" })).body.aramex).toMatchObject({ service: "Roo DPX - Main", freight: 163.8 });
    expect((await quoteOf(agent, { country: "Kangaroo", weightKg: 6, aramexOption: "UK GPX" })).body.error.fields).toEqual({ aramexOption: "Choose one of the Aramex options for Kangaroo" });
    expect((await quoteOf(agent, { country: "Testland", weightKg: 6, aramexOption: "Roo DPX - Main" })).body.error.fields).toEqual({ aramexOption: "Testland has no Aramex options to choose from" });
    expect((await quoteOf(agent, { country: "Atlantis", weightKg: 1 })).body.error.fields).toEqual({ country: "Choose a country from the list" });
    expect(Object.keys((await quoteOf(agent, { country: "Testland", weightKg: 0 })).body.error.fields)).toEqual(["weightKg"]);
  });

  it("managers change the settings (audited; regions stay the workbook's); a new upload keeps them unless asked", async () => {
    const { agent, user } = await signedIn(["settings", "calculator"]);
    await upload(agent, await workbook());
    const view = (await agent.get(`${API}/quote-book/settings`)).body.settings;
    expect(view).toEqual({
      margins: { dc: [50, 45, 40, 35], co_courier: [35, 30, 30, 30] },
      b2bDelta: 5, fedexFsc: 30, aramexFsc: 30, gst: 18,
      demandSurcharge: [{ region: "Europe", perKg: 139 }, { region: "GCC", perKg: 77 }, { region: "AU & NZ", perKg: 77 }, { region: "Rest of World", perKg: 109 }],
      minDemandSurcharge: 92, essOverridePerKg: null,
    });
    const changed = { ...view, fedexFsc: 25, essOverridePerKg: 10, margins: { ...view.margins, co_courier: [40, 30, 30, 30] } };
    const put = await agent.put(`${API}/quote-book/settings`).send(changed);
    expect(put.status).toBe(200);
    expect(put.body.updatedBy).toEqual({ id: user.id, name: user.name });
    expect(await prisma.auditLog.count({ where: { action: "quote_settings_updated", actorId: user.id } })).toBe(1);
    // Co-Courier, 2 kg: margin 40 %, FedEx FSC 25 %, ESS override 10 / kg
    const q = (await quoteOf(agent, { country: "Testland", weightKg: 2 })).body;
    expect([q.fedex.freight, q.fedex.fsc, q.aramex.freight, q.aramex.surcharge]).toEqual([280, 139.5, 168, 20]); // 200 × 1.4; (280 + 139 × 2) × 25 %; 120 × 1.4; 10 × 2
    expect((await agent.put(`${API}/quote-book/settings`).send({ ...changed, demandSurcharge: [{ region: "Mars", perKg: 1 }] })).body.error.fields).toHaveProperty("demandSurcharge");
    expect(Object.keys((await agent.put(`${API}/quote-book/settings`).send({ ...changed, gst: 120 })).body.error.fields)).toEqual(["gst"]);

    // A newer workbook: its rates are used at once; the managers' settings stay, unless "apply its settings" is ticked
    expect((await upload(agent, await workbook({ fsc: 0.2, ddRate: 150 }))).body.settingsApplied).toBe(false);
    expect((await agent.get(`${API}/quote-book/settings`)).body.settings.fedexFsc).toBe(25);
    expect((await upload(agent, await workbook({ fsc: 0.2, ddRate: 150 }), true)).body.settingsApplied).toBe(true);
    expect((await agent.get(`${API}/quote-book/settings`)).body.settings).toMatchObject({ fedexFsc: 20, essOverridePerKg: null, demandSurcharge: expect.arrayContaining([{ region: "Europe", perKg: 150 }]) });
    const versions = (await agent.get(`${API}/quote-book/versions`)).body;
    expect(versions.total).toBe(3);
    expect(versions.items.map((v: { inUse: boolean }) => v.inUse)).toEqual([true, false, false]); // the newest prices quotes; older ones are kept
    expect(await prisma.auditLog.count({ where: { action: "quote_book_uploaded" } })).toBe(3);
  });

  it("refuses a workbook that isn't laid out as the client's, saving nothing", async () => {
    const { agent } = await signedIn(["settings"]);
    const missing = await upload(agent, await workbook({ omit: "Aramex map" }));
    expect(missing.status).toBe(422);
    expect(missing.body.error.message).toContain("The sheet “Aramex map” is missing");
    expect((await agent.post(`${API}/quote-book/upload`).attach("file", Buffer.from("not a workbook"), "rates.xlsx")).status).toBe(422);
    expect(await prisma.quoteBook.count()).toBe(0);
  });

  it.skipIf(!process.env.QUOTE_WORKBOOK)("the client's workbook: the spec's three cases, as its formulas give them", async () => {
    const { agent } = await signedIn(["settings", "calculator"]);
    expect((await upload(agent, readFileSync(process.env.QUOTE_WORKBOOK!))).status).toBe(201);
    const totals = async (body: Record<string, unknown>) => {
      const q = (await quoteOf(agent, body)).body;
      return [q.fedex.status, q.fedex.total, q.aramex.service, q.aramex.total, q.cheaper];
    };
    expect(await totals({ customerType: "co_courier", country: "United Arab Emirates", weightKg: 5 })).toEqual(["OK", 6847.92, "UAE", 5498.14, "Aramex"]);
    expect(await totals({ customerType: "b2b", country: "United Kingdom (Great Britain)", weightKg: 15 })).toEqual(["OK", 21821.52, "UK PPX", 12437.86, "Aramex"]);
    expect(await totals({ customerType: "b2b", country: "United Kingdom (Great Britain)", weightKg: 15, aramexOption: "UK GPX" })).toEqual(["OK", 21821.52, "UK GPX", 12437.86, "Aramex"]);
    expect(await totals({ customerType: "dc", country: "U.S.A. - REST OF COUNTRY", weightKg: 75 })).toEqual(["OK – 71 kg+ is spot rate, confirm before sending", 96054.55, "USA CSB 4&5", 87569.39, "Aramex"]);
  });
});
