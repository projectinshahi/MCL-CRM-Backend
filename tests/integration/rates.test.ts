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
    const fedex = (await agent.post(`${API}/couriers`).send({ name: "FedEx" })).body;
    const dtdc = (await agent.post(`${API}/couriers`).send({ name: "DTDC" })).body;
    return { agent, user, fedex, dtdc };
  }
  const details = (courierId: string, over: Record<string, unknown> = {}) => ({ courierId, name: "FedEx IP Package", scope: "international", service: "International Priority", contents: "non_document", origin: "Kochi", effectiveFrom: "2026-11-01", fuelPercent: "29", gstPercent: "18", ...over });

  async function importFedex(agent: Agent, courierId: string, over: Record<string, unknown> = {}) {
    const wb = (await upload(agent, await fedexWorkbook(), "FedEx rates.xlsx")).body;
    const [table] = wb.sheets[0].tables;
    const zones = wb.sheets[1].zoneList;
    const saved = await agent.post(`${API}/rate-imports/${wb.id}/save`).send({ table, zones, details: details(courierId, over) });
    expect(saved.status).toBe(201);
    return { wb, card: saved.body };
  }
  const quote = (agent: Agent, body: Record<string, unknown>) => agent.post(`${API}/calculator/quote`).send({ origin: "Kochi", contents: "non_document", ...body });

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
    expect(saved.body).toMatchObject({ name: "FedEx IP Doc", prices: 2, destinations: 4, import: { fileName: "rates.xlsx" }, fuelPercent: "29", gstPercent: "18" });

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

  it("prices shipments from the saved card: weight rules, slabs, per-kg bands, fuel and GST", async () => {
    const { agent, fedex } = await setup();
    await agent.put(`${API}/couriers/${fedex.id}/weight-rules`).send({ useVolumetric: true, divisor: 5000, minChargeableKg: null, steps: [{ upToKg: 20, stepKg: 0.5 }, { upToKg: null, stepKg: 1 }] });
    await importFedex(agent, fedex.id);

    const one = (await quote(agent, { destination: "germany", weightKg: "0.8" })).body;
    expect(one.quotes).toHaveLength(1);
    expect(one.quotes[0]).toMatchObject({
      courier: { name: "FedEx" }, zone: "Zone A", zoneFound: expect.stringContaining("Germany is in zone A"),
      weight: { actualKg: "0.8", chargeableKg: "1" },
      freight: { amount: "1400.25", cell: "RATE SHEET!B11" },
      lines: [{ label: "Freight", amount: "1400.25" }, { label: "Fuel surcharge", rate: "29%", amount: "406.07" }, { label: "GST", rate: "18%", amount: "325.14" }],
      total: "2131.46",
    });
    // Dimensional weight: 40 × 30 × 20 / 5000 = 4.8 kg → 5 kg is above the card's flat slabs it has (up to 20 at 9000)
    expect((await quote(agent, { destination: "Germany", weightKg: "1", dimensions: { lengthCm: 40, widthCm: 30, heightCm: 20 } })).body.quotes[0]).toMatchObject({ weight: { volumetricKg: "4.8", chargeableKg: "5" }, freight: { amount: "9000" } });
    // A per-kg band: 20.4 kg → 21 kg × 450.5
    expect((await quote(agent, { destination: "France", weightKg: "20.4" })).body.quotes[0]).toMatchObject({ weight: { chargeableKg: "21" }, freight: { amount: "9460.5" } });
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
    await importFedex(agent, fedex.id, { name: "General", fuelPercent: null, gstPercent: null });
    await importFedex(agent, fedex.id, { name: "ACC-001 rates", accountId: acc.id, fuelPercent: "10", gstPercent: null });
    const general = (await quote(agent, { destination: "Germany", weightKg: "0.5" })).body.quotes;
    expect(general.map((q: { card: { name: string } }) => q.card.name)).toEqual(["General"]);
    const account = (await quote(agent, { destination: "Germany", weightKg: "0.5", courierId: fedex.id, accountId: acc.id })).body.quotes;
    expect(account.map((q: { card: { name: string }; total: string }) => [q.card.name, q.total])).toEqual([["ACC-001 rates", "1320.00"]]); // 1200 + 10%
    // An account without rates of its own gets none: no falling back to the general card
    const other = (await agent.post(`${API}/couriers/${fedex.id}/accounts`).send({ name: "ACC-002" })).body;
    expect((await quote(agent, { destination: "Germany", weightKg: "0.5", accountId: other.id })).body.message).toBe("No rate configured for this account, destination and weight.");

    // A newer card replaces the general one from its date; expired and inactive cards are never used
    const { card: newer } = await importFedex(agent, fedex.id, { name: "General (Dec)", effectiveFrom: "2026-11-10", fuelPercent: null, gstPercent: null });
    expect((await quote(agent, { destination: "Germany", weightKg: "0.5" })).body.quotes[0].card.name).toBe("General (Dec)");
    await agent.patch(`${API}/rate-cards/${newer.id}`).send({ active: false });
    expect((await quote(agent, { destination: "Germany", weightKg: "0.5" })).body.quotes[0].card.name).toBe("General");
    const old = await prisma.rateCard.findFirstOrThrow({ where: { name: "General" } });
    await agent.patch(`${API}/rate-cards/${old.id}`).send({ effectiveTo: "2026-11-02" });
    expect((await quote(agent, { destination: "Germany", weightKg: "0.5" })).body.quotes).toEqual([]);
  });

  it("prices domestic rates laid out across, with additional weight, and a card's charges as edited", async () => {
    const { agent, dtdc } = await setup();
    const wb = (await upload(agent, await domesticWorkbook())).body;
    const [table] = wb.sheets[0].tables;
    expect(table).toMatchObject({ orientation: "weights_across", headerRow: 2, labelColumn: 1, firstRow: 3, lastRow: 5 });
    const saved = await agent.post(`${API}/rate-imports/${wb.id}/save`).send({ table, zones: null, details: { courierId: dtdc.id, name: "DTDC Domestic", scope: "domestic", effectiveFrom: "2026-11-01", gstPercent: "18" } });
    expect(saved.status).toBe(201);
    await agent.put(`${API}/couriers/${dtdc.id}/weight-rules`).send({ useVolumetric: false, divisor: null, minChargeableKg: null, steps: [{ upToKg: null, stepKg: 0.25 }] });
    const q = (await quote(agent, { destination: "metro", weightKg: "1.6", origin: "" })).body.quotes[0];
    expect(q).toMatchObject({ zone: "Metro", weight: { chargeableKg: "1.75" }, freight: { amount: "245" }, total: "289.10" }); // 80 + 3 × 55, + 18%
    // Charges are edited on the card; its prices aren't
    await agent.patch(`${API}/rate-cards/${saved.body.id}`).send({ charges: [{ label: "Docket charge", type: "fixed", value: "20" }] });
    const again = (await quote(agent, { destination: "Metro", weightKg: "1.6" })).body.quotes[0];
    expect(again.lines.map((l: { label: string; amount: string }) => [l.label, l.amount])).toEqual([["Freight", "245.00"], ["Docket charge", "20.00"], ["GST", "47.70"]]);
    expect(again.total).toBe("312.70");
    expect((await agent.patch(`${API}/rate-cards/${saved.body.id}`).send({ gstIncluded: true })).status).toBe(422); // GST % still set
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
    expect([await prisma.courierAccount.count(), await prisma.weightRule.count()]).toEqual([0, 0]);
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
    await agent.post(`${API}/rate-imports/${eu.id}/save`).send({ table: eu.sheets[0].tables[0], zones: null, details: { courierId: dtdc.id, name: "Europe", scope: "international", effectiveFrom: "2026-11-01", gstIncluded: true } });

    const list = async (query: Record<string, string> = {}) => (await agent.get(`${API}/calculator/destinations`).query(query)).body;
    expect(await list()).toEqual({ items: ["AUSTRIA", "BELGIUM", "France", "Germany", "Japan", "Metro", "Rest of India", "United Arab Emirates", "Within City"], more: false });
    expect((await list({ courierId: fedex.id })).items).toEqual(["France", "Germany", "Japan", "United Arab Emirates"]);
    expect((await list({ courierId: fedex.id, contents: "document" })).items).toEqual([]); // that card is for parcels
    expect((await list({ q: "an" })).items).toEqual(["France", "Germany", "Japan"]);
    const acc = (await agent.post(`${API}/couriers/${fedex.id}/accounts`).send({ name: "ACC-001" })).body;
    expect((await list({ courierId: fedex.id, accountId: acc.id })).items).toEqual([]); // no rates of its own
    // A destination picked from the list is priced
    expect((await quote(agent, { destination: "BELGIUM", weightKg: "2", origin: "" })).body.quotes[0]).toMatchObject({ zone: "AUSTRIA, BELGIUM", total: "3448.00" });
  });
});
