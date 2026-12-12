import ExcelJS from "exceljs";
import type { Agent } from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { API, hasDb, prisma, resetDb, signedIn } from "../helpers.ts";

// Test fixtures only (a throwaway database): laid out like the client's FedEx card and a DTDC domestic card.
async function fedexWorkbook() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("RATE SHEET");
  ws.addRow(["Weight", "FedEx International Priority"]);
  ws.addRow([]);
  ws.addRow([null, "Zone A", "Zone B"]);
  ws.addRow([null, "INR", "INR"]);
  ws.addRow(["Doc", 1000.5, 1100]);
  ws.addRow([]);
  ws.addRow(["Weight (KG)", "Package"]);
  ws.addRow([null, "Zone A", "Zone B"]);
  ws.addRow([null, "INR", "INR"]);
  for (const [w, a, b] of [[0.5, 1200, 1300], [1, 1400.25, 1500], [1.5, 1600, 1700], [2, 1800, 1900], [20, 9000, 9500]] as const) ws.addRow([w, a, b]);
  ws.addRow(["20-44", 450.5, 500]);
  ws.addRow(["45-70", 400, "-"]);
  ws.addRow(["TERMS & CONDITIONS"]);
  const z = wb.addWorksheet("ZONE");
  z.addRow([]);
  z.addRow(["Destination", "Zone", "Destination", "Zone"]);
  z.addRow(["Germany", "A", "United Arab Emirates", "B"]);
  z.addRow(["Japan", "B", "France", "A"]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
async function domesticWorkbook() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Domestic");
  ws.addRow(["DTDC DOMESTIC RATES"]);
  ws.addRow(["Zone", "250 GM", "500 GM", "Add'l 500 GM"]);
  ws.addRow(["Within City", 30, 40, 25]);
  ws.addRow(["Metro", 60, 80, 55]);
  ws.addRow(["Rest of India", 75, 95, 70]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const upload = (agent: Agent, bytes: Buffer, name = "rates.xlsx") => agent.post(`${API}/rate-imports`).attach("file", bytes, name);

describe.skipIf(!hasDb)("courier rate management", () => {
  beforeEach(resetDb);

  async function setup() {
    const { agent, user } = await signedIn(["settings", "calculator"]);
    // Their B2B pricing: FedEx ESS ₹150, FSC 29%, GST 18%; DTDC GST 18% only
    const fedex = (await agent.post(`${API}/couriers`).send({ name: "FedEx", pricing: [{ rateType: "b2b", ess: "150", fscPercent: "29", gstPercent: "18" }] })).body;
    const dtdc = (await agent.post(`${API}/couriers`).send({ name: "DTDC", pricing: [{ rateType: "b2b", ess: 0, fscPercent: 0, gstPercent: 18 }] })).body;
    return { agent, user, fedex, dtdc };
  }
  const details = (courierId: string, over: Record<string, unknown> = {}) => ({ courierId, name: "FedEx IP Package", scope: "international", service: "International Priority", contents: "non_document", origin: "Kochi", effectiveFrom: "2026-11-01", ...over });

  async function importFedex(agent: Agent, courierId: string, over: Record<string, unknown> = {}) {
    const wb = (await upload(agent, await fedexWorkbook(), "FedEx rates.xlsx")).body;
    const [table] = wb.sheets[0].tables;
    const zones = wb.sheets[1].zoneList;
    const saved = await agent.post(`${API}/rate-imports/${wb.id}/save`).send({ table, zones, details: details(courierId, over) });
    expect(saved.status).toBe(201);
    return { wb, card: saved.body };
  }
  const quote = (agent: Agent, body: Record<string, unknown>) => agent.post(`${API}/calculator/quote`).send({ rateType: "b2b", origin: "Kochi", contents: "non_document", ...body });

  it("is managed with the Settings permission; the calculator needs only its own", async () => {
    const calc = await signedIn(["calculator"]);
    expect((await calc.agent.get(`${API}/couriers`)).status).toBe(403);
    expect((await calc.agent.post(`${API}/rate-imports`).attach("file", await fedexWorkbook(), "x.xlsx")).status).toBe(403);
    expect((await calc.agent.get(`${API}/calculator/options`)).status).toBe(200);
  });

  it("keeps couriers and accounts unique, and checks weight rules", async () => {
    const { agent, fedex } = await setup();
    expect((await agent.post(`${API}/couriers`).send({ name: "fedex" })).status).toBe(409);
    const acc = await agent.post(`${API}/couriers/${fedex.id}/accounts`).send({ name: "ACC-001", note: "Cochin office" });
    expect(acc.status).toBe(201);
    expect((await agent.post(`${API}/couriers/${fedex.id}/accounts`).send({ name: "acc-001" })).status).toBe(409);
    const bad = await agent.put(`${API}/couriers/${fedex.id}/weight-rules`).send({ useVolumetric: true, divisor: null, minChargeableKg: null, steps: [] });
    expect(bad.body.error.fields).toHaveProperty("divisor");
    const unordered = await agent.put(`${API}/couriers/${fedex.id}/weight-rules`).send({ useVolumetric: false, divisor: null, minChargeableKg: null, steps: [{ upToKg: null, stepKg: 1 }, { upToKg: 20, stepKg: 0.5 }] });
    expect(unordered.status).toBe(422);
    const ok = await agent.put(`${API}/couriers/${fedex.id}/weight-rules`).send({ useVolumetric: true, divisor: 5000, minChargeableKg: "0.5", steps: [{ upToKg: 20, stepKg: 0.5 }, { upToKg: null, stepKg: 1 }] });
    expect(ok.body).toMatchObject({ service: "", divisor: 5000, minChargeableKg: "0.5" });
    const list = (await agent.get(`${API}/couriers`)).body;
    expect(list.find((c: { name: string }) => c.name === "FedEx")).toMatchObject({ accounts: [{ name: "ACC-001" }], weightRules: [{ divisor: 5000 }] });
  });

  it("keeps each courier's ESS (₹), FSC (%) and GST (%) per rate type, checked and audited", async () => {
    const { agent, fedex, dtdc } = await setup();
    expect((await agent.get(`${API}/couriers`)).body.map((c: { name: string; pricing: unknown }) => [c.name, c.pricing])).toEqual([
      ["DTDC", [{ rateType: "b2b", marginPercent: "0", ess: "0", fscPercent: "0", gstPercent: "18" }]],
      ["FedEx", [{ rateType: "b2b", marginPercent: "0", ess: "150", fscPercent: "29", gstPercent: "18" }]],
    ]);
    for (const pricing of [
      [{ rateType: "dc", ess: "10.555", fscPercent: "1", gstPercent: "18" }], // paise at most
      [{ rateType: "dc", ess: "10", fscPercent: "101", gstPercent: "18" }],
      [{ rateType: "dc", ess: "10", fscPercent: "1", gstPercent: "-1" }],
      [{ rateType: "b2b", ess: "1", fscPercent: "1", gstPercent: "1" }, { rateType: "b2b", ess: "2", fscPercent: "2", gstPercent: "2" }],
      [{ rateType: "express", ess: "1", fscPercent: "1", gstPercent: "1" }],
      [{ rateType: "dc", ess: "1", fscPercent: "1" }],
      [{ rateType: "dc", marginPercent: "101", ess: "1", fscPercent: "1", gstPercent: "1" }],
    ])
      expect((await agent.patch(`${API}/couriers/${fedex.id}`).send({ pricing })).status, JSON.stringify(pricing)).toBe(422);
    // The set sent replaces the last: B2B changed, DC added, Co-Courier still not set
    const saved = await agent.patch(`${API}/couriers/${fedex.id}`).send({ pricing: [{ rateType: "dc", ess: "40.5", fscPercent: "12.25", gstPercent: "18" }, { rateType: "b2b", ess: "100", fscPercent: "25", gstPercent: "18" }] });
    expect(saved.body.pricing).toEqual([{ rateType: "b2b", marginPercent: "0", ess: "100", fscPercent: "25", gstPercent: "18" }, { rateType: "dc", marginPercent: "0", ess: "40.5", fscPercent: "12.25", gstPercent: "18" }]);
    // A rename alone leaves the pricing; an empty set removes it
    await agent.patch(`${API}/couriers/${fedex.id}`).send({ name: "FedEx India" });
    expect((await agent.get(`${API}/couriers`)).body.find((c: { id: string }) => c.id === fedex.id).pricing).toHaveLength(2);
    await agent.patch(`${API}/couriers/${dtdc.id}`).send({ pricing: [] });
    expect(await prisma.courierPricing.count({ where: { courierId: dtdc.id } })).toBe(0);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "courier_updated", entityId: fedex.id }, orderBy: { createdAt: "asc" } });
    expect(log.before).toMatchObject({ pricing: [{ rateType: "b2b", ess: "150", fscPercent: "29", gstPercent: "18" }] });
  });

  it("prices each rate type from its own cards and the courier's own ESS, FSC and GST for it", async () => {
    const { agent, fedex } = await setup();
    const { card: b2b } = await importFedex(agent, fedex.id, { name: "FedEx B2B" });
    expect(b2b.rateType).toBe("b2b"); // the default, as for the cards from before rate types
    await importFedex(agent, fedex.id, { name: "FedEx DC", rateType: "dc" });
    expect((await agent.get(`${API}/calculator/options`)).body.couriers).toMatchObject([{ name: "FedEx", rateTypes: ["b2b", "dc"] }]);
    const dest = async (rateType: string) => (await agent.get(`${API}/calculator/destinations`).query({ rateType })).body.items;
    expect([await dest("dc"), await dest("co_courier")]).toEqual([["France", "Germany", "Japan", "United Arab Emirates"], []]);

    // DC has cards but no ESS, FSC and GST yet: said so, never priced with the B2B ones
    const unset = (await quote(agent, { rateType: "dc", destination: "Germany", weightKg: "1" })).body;
    expect(unset).toMatchObject({ quotes: [], message: "No rate configured for this account, destination and weight." });
    expect(unset.unmatched).toEqual([{ card: "FedEx DC", courier: "FedEx", reason: "ESS, FSC and GST for DC rates aren't set for FedEx (Settings → Courier Rate Management → Couriers)." }]);
    await agent.patch(`${API}/couriers/${fedex.id}`).send({ pricing: [{ rateType: "b2b", ess: "150", fscPercent: "29", gstPercent: "18" }, { rateType: "dc", ess: "50", fscPercent: "10", gstPercent: "5" }] });
    // 1400.25 + 50 + FSC 10% of 1450.25 = 1595.275 → 1595.28; GST 5% = 79.764 → 79.76
    const dc = (await quote(agent, { rateType: "dc", destination: "Germany", weightKg: "1" })).body.quotes;
    expect(dc.map((q: { card: { name: string }; rateType: string; price: string; gst: string; total: string }) => [q.card.name, q.rateType, q.price, q.gst, q.total])).toEqual([["FedEx DC", "dc", "1595.28", "79.76", "1675.04"]]);
    expect((await quote(agent, { destination: "Germany", weightKg: "1" })).body.quotes.map((q: { card: { name: string } }) => q.card.name)).toEqual(["FedEx B2B"]);

    // A card's rate type is changed on the card; the calculator needs a rate type
    await agent.patch(`${API}/rate-cards/${b2b.id}`).send({ rateType: "co_courier" });
    expect((await quote(agent, { destination: "Germany", weightKg: "1" })).body.quotes).toEqual([]);
    expect((await agent.patch(`${API}/rate-cards/${b2b.id}`).send({ rateType: "retail" })).status).toBe(422);
    expect((await agent.post(`${API}/calculator/quote`).send({ destination: "Germany", weightKg: "1", contents: "non_document" })).body.error.fields).toHaveProperty("rateType");
  });

  it("adds the courier's margin and its surcharge by destination (international rates), then FSC on all of it", async () => {
    const { agent, fedex } = await setup();
    const europe = { name: "Europe", countries: ["Germany", "France"], perKg: "93", minCharge: "61" };
    const rest = { name: "Rest of World", countries: [], perKg: "73", minCharge: "61" };
    // Checked: a country in two regions, two regions for every other country, a country not on the list, a name twice, a negative rate
    for (const surcharges of [[europe, { ...rest, countries: ["germany"] }], [rest, { ...rest, name: "Others" }], [{ ...europe, countries: ["Germania"] }], [europe, { ...europe, name: "europe", countries: ["Spain"] }], [{ ...europe, perKg: "-1" }]])
      expect((await agent.patch(`${API}/couriers/${fedex.id}`).send({ surcharges })).status, JSON.stringify(surcharges)).toBe(422);
    expect((await agent.patch(`${API}/couriers/${fedex.id}`).send({ surcharges: [europe, { ...rest, countries: ["Germany"] }] })).body.error.fields).toEqual({ "surcharges.1.countries": "Germany is already in “Europe”." });

    const saved = await agent.patch(`${API}/couriers/${fedex.id}`).send({ pricing: [{ rateType: "b2b", marginPercent: "10", ess: "0", fscPercent: "59", gstPercent: "18" }], surcharges: [europe, rest] });
    expect(saved.body).toMatchObject({ pricing: [{ rateType: "b2b", marginPercent: "10", ess: "0", fscPercent: "59", gstPercent: "18" }], surcharges: [europe, rest] });
    expect((await agent.get(`${API}/couriers`)).body.find((c: { id: string }) => c.id === fedex.id).surcharges).toEqual([europe, rest]);
    expect((await prisma.courierSurcharge.findMany({ orderBy: { position: "asc" } })).map((s) => s.countries)).toEqual([["DE", "FR"], []]); // kept as ISO codes
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "courier_updated", entityId: fedex.id }, orderBy: { id: "desc" } });
    expect(log.after).toMatchObject({ surcharges: [{ name: "Europe" }, { name: "Rest of World" }] });
    const aramex = (await agent.post(`${API}/couriers`).send({ name: "Aramex", surcharges: [{ name: "USA", countries: ["United States"], perKg: "340" }] })).body;
    expect(aramex.surcharges).toEqual([{ name: "USA", countries: ["United States"], perKg: "340", minCharge: "0" }]);

    await importFedex(agent, fedex.id);
    // Germany, 0.5 kg: 1200 + 10% = 1320; DS max(61, 46.5) = 61; FSC 59% of 1381 = 814.79; 2195.79 + GST 395.2422
    const de = (await quote(agent, { destination: "Germany", weightKg: "0.5" })).body.quotes[0];
    expect(de).toMatchObject({ surchargeRegion: "Europe", price: "2195.79", gst: "395.24", total: "2591.03" });
    expect(de).not.toHaveProperty("surcharge");
    expect(JSON.stringify(de)).not.toContain("814.79");
    // Germany, 2 kg: 1800 → 1980; DS 93 × 2 = 186; × 1.59 = 3443.94; GST 619.9092
    expect((await quote(agent, { destination: "Germany", weightKg: "2" })).body.quotes[0]).toMatchObject({ price: "3443.94", gst: "619.91", total: "4063.85" });
    // Japan (zone B), 1 kg: 1500 → 1650; Rest of World 73; × 1.59 = 2739.57; GST 493.1226
    expect((await quote(agent, { destination: "Japan", weightKg: "1" })).body.quotes[0]).toMatchObject({ surchargeRegion: "Rest of World", price: "2739.57", gst: "493.12", total: "3232.69" });
    // No region for every other country: Japan isn't priced, and says why
    await agent.patch(`${API}/couriers/${fedex.id}`).send({ surcharges: [europe] });
    expect((await quote(agent, { destination: "Japan", weightKg: "1" })).body.unmatched).toEqual([{ card: "FedEx IP Package", courier: "FedEx", reason: "None of FedEx's surcharge regions covers Japan (Settings → Courier Rate Management → Couriers)." }]);

    // A destination that isn't a country: not priced on an international card (never given another region's surcharge);
    // a domestic card has no surcharge by destination
    const dom = (await upload(agent, await domesticWorkbook())).body;
    const metro = (await agent.post(`${API}/rate-imports/${dom.id}/save`).send({ table: dom.sheets[0].tables[0], zones: null, details: { courierId: fedex.id, name: "FedEx Metro", scope: "international", service: "Metro", effectiveFrom: "2026-11-01" } })).body;
    const unknown = (await quote(agent, { destination: "Metro", weightKg: "0.5" })).body;
    expect(unknown.quotes).toEqual([]);
    expect(unknown.unmatched).toContainEqual({ card: "FedEx Metro", courier: "FedEx", reason: "Can't tell which country “Metro” is, so FedEx's surcharge by destination can't be worked out." });
    await agent.patch(`${API}/rate-cards/${metro.id}`).send({ scope: "domestic" });
    // 80 + 10% = 88; × 1.59 = 139.92; GST 25.1856
    expect((await quote(agent, { destination: "Metro", weightKg: "0.5" })).body.quotes[0]).toMatchObject({ card: { name: "FedEx Metro" }, surchargeRegion: null, price: "139.92", gst: "25.19", total: "165.11" });
  });

  it("doesn't price a card in another currency (ESS is in ₹)", async () => {
    const { agent, fedex } = await setup();
    await importFedex(agent, fedex.id, { currency: "USD" });
    const r = (await quote(agent, { destination: "Germany", weightKg: "1" })).body;
    expect(r.quotes).toEqual([]);
    expect(r.unmatched[0].reason).toBe("Its prices are in USD; ESS is in ₹, so it can't be priced.");
  });

  it("reads an uploaded rate workbook: tables and destination lists found, every price previewed before saving", async () => {
    const { agent, fedex } = await setup();
    const up = await upload(agent, await fedexWorkbook());
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const wb = up.body;
    expect(wb.sheets.map((s: { name: string }) => s.name)).toEqual(["RATE SHEET", "ZONE"]);
    const [table] = wb.sheets[0].tables;
    expect(table).toMatchObject({ orientation: "weights_down", headerRow: 8, labelColumn: 1, lastColumn: 3, firstRow: 10, lastRow: 16 });
    expect(wb.sheets[1].zoneList).toEqual({ sheet: 1, headerRow: 2, pairs: [{ key: 1, zone: 2 }, { key: 3, zone: 4 }] });
    const read = (await agent.post(`${API}/rate-imports/${wb.id}/read`).send({ table, zones: wb.sheets[1].zoneList })).body;
    expect(read).toMatchObject({ prices: 13, empty: 1, zoneList: { count: 4, zones: ["A", "B"] } });
    expect(read.grid[1]).toEqual(["1400.25", "1500"]);
    expect(read.problems.filter((p: { level: string }) => p.level === "error")).toEqual([]);
    expect(await prisma.rateCard.count()).toBe(0); // reading saves nothing

    // The Doc row can't be read until the administrator says what it is; saving is refused meanwhile
    const doc = { ...table, headerRow: 3, firstRow: 5, lastRow: 5 };
    const refused = await agent.post(`${API}/rate-imports/${wb.id}/save`).send({ table: doc, zones: null, details: details(fedex.id, { name: "Doc", contents: "document" }) });
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toMatch(/1 problem/);
    const withReading = { ...doc, readings: { Doc: { kind: "flat", fromKg: "0", toKg: "0.5", unitKg: null } } };
    const saved = await agent.post(`${API}/rate-imports/${wb.id}/save`).send({ table: withReading, zones: wb.sheets[1].zoneList, details: details(fedex.id, { name: "FedEx IP Doc", contents: "document" }) });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ name: "FedEx IP Doc", rateType: "b2b", prices: 2, destinations: 4, import: { fileName: "rates.xlsx" } });
    expect(saved.body).not.toHaveProperty("fuelPercent");

    // The same workbook, its other table: a second card
    const pkg = await agent.post(`${API}/rate-imports/${wb.id}/save`).send({ table, zones: wb.sheets[1].zoneList, details: details(fedex.id) });
    expect(pkg.body).toMatchObject({ prices: 13, destinations: 4 });
    const card = (await agent.get(`${API}/rate-cards/${pkg.body.id}`)).body;
    expect(card.zones).toEqual(["Zone A", "Zone B"]);
    expect(card.weights.map((w: { label: string }) => w.label)).toEqual(["0.5", "1", "1.5", "2", "20", "20-44", "45-70"]);
    expect(card.grid[6]).toEqual([{ price: "400", cell: "RATE SHEET!B16" }, null]); // "-": no rate, none made up
    expect((await prisma.auditLog.findMany({ where: { action: "rate_card_imported" } })).length).toBe(2);
    expect((await agent.get(`${API}/rate-imports`)).body.items[0].cards).toHaveLength(2);
  });

  it("prices shipments from the saved card: weight rules, slabs, per-kg bands, the courier's ESS, FSC and GST", async () => {
    const { agent, fedex } = await setup();
    await agent.put(`${API}/couriers/${fedex.id}/weight-rules`).send({ useVolumetric: true, divisor: 5000, minChargeableKg: null, steps: [{ upToKg: 20, stepKg: 0.5 }, { upToKg: null, stepKg: 1 }] });
    await importFedex(agent, fedex.id);

    const one = (await quote(agent, { destination: "germany", weightKg: "0.8" })).body;
    expect(one.quotes).toHaveLength(1);
    expect(one.quotes[0]).toMatchObject({
      courier: { name: "FedEx" }, zone: "Zone A", zoneFound: expect.stringContaining("Germany is in zone A"),
      weight: { actualKg: "0.8", chargeableKg: "1" },
      // Base 1400.25 (cell B11) + ESS 150 + FSC 29% of both (449.5725) = 1999.8225; GST 18% of 1999.82 = 359.9676
      price: "1999.82",
      gstPercent: "18",
      gst: "359.97",
      total: "2359.79",
      surchargeRegion: null, // FedEx has no surcharge by destination here
    });
    // Only the price, GST and total: never the base, ESS or FSC
    const sent = JSON.stringify(one);
    for (const hidden of ["1400.25", "449.57", '"freight"', '"lines"', '"ess"', '"fscPercent"']) expect(sent).not.toContain(hidden);
    // Dimensional weight: 40 × 30 × 20 / 5000 = 4.8 kg → 5 kg is above the card's flat slabs it has (up to 20 at 9000)
    expect((await quote(agent, { destination: "Germany", weightKg: "1", dimensions: { lengthCm: 40, widthCm: 30, heightCm: 20 } })).body.quotes[0]).toMatchObject({ weight: { volumetricKg: "4.8", chargeableKg: "5" }, price: "11803.50" }); // (9000 + 150) × 1.29
    // A per-kg band: 20.4 kg → 21 kg × 450.5 = 9460.5; (+ 150) × 1.29 = 12397.545
    expect((await quote(agent, { destination: "France", weightKg: "20.4" })).body.quotes[0]).toMatchObject({ weight: { chargeableKg: "21" }, price: "12397.55" });
    // No price is made up: above the card, a zone with "-", a destination not on it
    for (const [destination, weightKg] of [["Germany", "71"], ["Japan", "50"], ["Mars", "1"]]) {
      const r = (await quote(agent, { destination, weightKg })).body;
      expect(r).toMatchObject({ quotes: [], message: "No rate configured for this account, destination and weight." });
      expect(r.unmatched[0].reason).toMatch(/No rate for|isn't on this card/);
    }
  });

  it("uses an account's rates only for that account, and only cards in force (the latest one)", async () => {
    const { agent, fedex } = await setup();
    const acc = (await agent.post(`${API}/couriers/${fedex.id}/accounts`).send({ name: "ACC-001" })).body;
    await importFedex(agent, fedex.id, { name: "General" });
    await importFedex(agent, fedex.id, { name: "ACC-001 rates", accountId: acc.id });
    const general = (await quote(agent, { destination: "Germany", weightKg: "0.5" })).body.quotes;
    expect(general.map((q: { card: { name: string } }) => q.card.name)).toEqual(["General"]);
    const account = (await quote(agent, { destination: "Germany", weightKg: "0.5", courierId: fedex.id, accountId: acc.id })).body.quotes;
    expect(account.map((q: { card: { name: string }; total: string }) => [q.card.name, q.total])).toEqual([["ACC-001 rates", "2054.97"]]); // (1200 + 150) × 1.29 = 1741.50, + 18%
    // An account without rates of its own gets none: no falling back to the general card
    const other = (await agent.post(`${API}/couriers/${fedex.id}/accounts`).send({ name: "ACC-002" })).body;
    expect((await quote(agent, { destination: "Germany", weightKg: "0.5", accountId: other.id })).body.message).toBe("No rate configured for this account, destination and weight.");

    // A newer card replaces the general one from its date; expired and inactive cards are never used
    const { card: newer } = await importFedex(agent, fedex.id, { name: "General (Dec)", effectiveFrom: "2026-11-10" });
    expect((await quote(agent, { destination: "Germany", weightKg: "0.5" })).body.quotes[0].card.name).toBe("General (Dec)");
    await agent.patch(`${API}/rate-cards/${newer.id}`).send({ active: false });
    expect((await quote(agent, { destination: "Germany", weightKg: "0.5" })).body.quotes[0].card.name).toBe("General");
    const old = await prisma.rateCard.findFirstOrThrow({ where: { name: "General" } });
    await agent.patch(`${API}/rate-cards/${old.id}`).send({ effectiveTo: "2026-11-02" });
    expect((await quote(agent, { destination: "Germany", weightKg: "0.5" })).body.quotes).toEqual([]);
  });

  it("prices domestic rates laid out across, with additional weight, and the courier's pricing as edited", async () => {
    const { agent, dtdc } = await setup();
    const wb = (await upload(agent, await domesticWorkbook())).body;
    const [table] = wb.sheets[0].tables;
    expect(table).toMatchObject({ orientation: "weights_across", headerRow: 2, labelColumn: 1, firstRow: 3, lastRow: 5 });
    const saved = await agent.post(`${API}/rate-imports/${wb.id}/save`).send({ table, zones: null, details: { courierId: dtdc.id, name: "DTDC Domestic", scope: "domestic", effectiveFrom: "2026-11-01" } });
    expect(saved.status).toBe(201);
    await agent.put(`${API}/couriers/${dtdc.id}/weight-rules`).send({ useVolumetric: false, divisor: null, minChargeableKg: null, steps: [{ upToKg: null, stepKg: 0.25 }] });
    const q = (await quote(agent, { destination: "metro", weightKg: "1.6", origin: "" })).body.quotes[0];
    expect(q).toMatchObject({ zone: "Metro", weight: { chargeableKg: "1.75" }, price: "245.00", gst: "44.10", total: "289.10" }); // 80 + 3 × 55, + 18%
    // The courier's ESS, FSC and GST are edited on the courier; the card's prices aren't
    await agent.patch(`${API}/couriers/${dtdc.id}`).send({ pricing: [{ rateType: "b2b", ess: "20", fscPercent: "10", gstPercent: "18" }] });
    const again = (await quote(agent, { destination: "Metro", weightKg: "1.6" })).body.quotes[0];
    expect(again).toMatchObject({ price: "291.50", gst: "52.47", total: "343.97" }); // (245 + 20) × 1.1
  });

  it("edits and deletes: a card moves to another courier; a card, an account or a courier is deleted with only what is its own", async () => {
    const { agent, fedex, dtdc } = await setup();
    const acc = (await agent.post(`${API}/couriers/${fedex.id}/accounts`).send({ name: "ACC-001" })).body;
    const { card: general } = await importFedex(agent, fedex.id, { name: "General" });
    const { card: own } = await importFedex(agent, fedex.id, { name: "ACC-001 rates", accountId: acc.id });
    // A card moves to another courier (without an account of the old one)
    expect((await agent.patch(`${API}/rate-cards/${own.id}`).send({ courierId: dtdc.id })).body.error.fields).toHaveProperty("accountId");
    const moved = (await agent.patch(`${API}/rate-cards/${general.id}`).send({ courierId: dtdc.id, name: "Moved" })).body;
    expect(moved).toMatchObject({ courier: { name: "DTDC" }, name: "Moved", prices: 13, destinations: 4 });
    expect((await agent.get(`${API}/couriers`)).body.find((c: { name: string }) => c.name === "FedEx")).toMatchObject({ rateCards: 1, accounts: [{ name: "ACC-001", rateCards: 1 }] });

    // Deleting an account deletes its own cards; deleting a card deletes its prices and destinations
    expect((await agent.delete(`${API}/courier-accounts/${acc.id}`)).status).toBe(204);
    expect(await prisma.rateCard.findUnique({ where: { id: own.id } })).toBeNull();
    expect((await agent.delete(`${API}/rate-cards/${general.id}`)).status).toBe(204);
    expect([await prisma.rateEntry.count(), await prisma.rateZone.count(), await prisma.rateCard.count()]).toEqual([0, 0, 0]);
    expect(await prisma.rateImport.count()).toBe(2); // the uploaded workbooks stay in the history

    // Deleting a courier deletes its cards, accounts and weight rules; other couriers are untouched
    await importFedex(agent, fedex.id, { name: "Again" });
    await agent.post(`${API}/couriers/${fedex.id}/accounts`).send({ name: "ACC-002" });
    await agent.put(`${API}/couriers/${fedex.id}/weight-rules`).send({ useVolumetric: false, divisor: null, minChargeableKg: null, steps: [] });
    await importFedex(agent, dtdc.id, { name: "DTDC card" });
    expect((await agent.delete(`${API}/couriers/${fedex.id}`)).status).toBe(204);
    expect((await agent.get(`${API}/couriers`)).body.map((c: { name: string; rateCards: number }) => [c.name, c.rateCards])).toEqual([["DTDC", 1]]);
    expect([await prisma.courierAccount.count(), await prisma.weightRule.count(), await prisma.courierPricing.count()]).toEqual([0, 0, 1]); // DTDC's stays
    const actions = (await prisma.auditLog.findMany({ where: { action: { endsWith: "_deleted" } }, orderBy: { createdAt: "asc" } })).map((a) => a.action);
    expect(actions).toEqual(["courier_account_deleted", "rate_card_deleted", "courier_deleted"]);
    expect((await agent.delete(`${API}/couriers/${fedex.id}`)).status).toBe(404);
  });

  it("lists the destinations the calculator can price, for the chosen courier, account and contents", async () => {
    const { agent, fedex, dtdc } = await setup();
    await importFedex(agent, fedex.id); // a destination list: Germany, United Arab Emirates, Japan, France (parcels)
    const dom = (await upload(agent, await domesticWorkbook())).body; // destinations as its row headings
    await agent.post(`${API}/rate-imports/${dom.id}/save`).send({ table: dom.sheets[0].tables[0], zones: null, details: { courierId: dtdc.id, name: "DTDC Domestic", scope: "domestic", effectiveFrom: "2026-11-01" } });
    const wb = new ExcelJS.Workbook(); // a heading naming two countries
    const ws = wb.addWorksheet("Europe");
    ws.addRow(["Destination", "1 KG", "2 KG", "3 KG"]);
    ws.addRow(["AUSTRIA, BELGIUM", 2611, 3448, 4434]);
    ws.addRow(["GERMANY", 2117, 2954, 3939]); // also on the FedEx card's destination list, as "Germany"
    const eu = (await upload(agent, Buffer.from(await wb.xlsx.writeBuffer()))).body;
    await agent.post(`${API}/rate-imports/${eu.id}/save`).send({ table: eu.sheets[0].tables[0], zones: null, details: { courierId: dtdc.id, name: "Europe", scope: "international", effectiveFrom: "2026-11-01" } });

    const list = async (query: Record<string, string> = {}) => (await agent.get(`${API}/calculator/destinations`).query(query)).body;
    expect(await list()).toEqual({ items: ["AUSTRIA", "BELGIUM", "France", "Germany", "Japan", "Metro", "Rest of India", "United Arab Emirates", "Within City"], more: false });
    expect((await list({ courierId: fedex.id })).items).toEqual(["France", "Germany", "Japan", "United Arab Emirates"]);
    expect((await list({ courierId: fedex.id, contents: "document" })).items).toEqual([]); // that card is for parcels
    expect((await list({ q: "an" })).items).toEqual(["France", "Germany", "Japan"]);
    const acc = (await agent.post(`${API}/couriers/${fedex.id}/accounts`).send({ name: "ACC-001" })).body;
    expect((await list({ courierId: fedex.id, accountId: acc.id })).items).toEqual([]); // no rates of its own
    // A destination picked from the list is priced
    expect((await quote(agent, { destination: "BELGIUM", weightKg: "2", origin: "" })).body.quotes[0]).toMatchObject({ zone: "AUSTRIA, BELGIUM", price: "3448.00", total: "4068.64" });
  });
});
