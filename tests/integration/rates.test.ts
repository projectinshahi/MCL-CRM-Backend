import type { Agent } from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { COUNTRIES } from "../../src/lib/countries.ts";
import { todayIST } from "../../src/lib/format.ts";
import { API, hasDb, prisma, resetDb, signedIn } from "../helpers.ts";

// Test fixtures only (a throwaway database), as Settings enters them. The client's FedEx sheet by zone: flat slabs up to
// 20 kg, then per-kg bands, with no 45–70 kg price for zone B.
const sheet = [
  { kind: "flat", toKg: "0.5", prices: ["1200", "1300", "1093.54", "1093.54"] },
  { kind: "flat", toKg: "1", prices: ["1400.25", "1500", "1251.9", "1251.9"] },
  { kind: "flat", toKg: "2", prices: ["1800", "1900", "1614.63", "1614.63"] },
  { kind: "flat", toKg: "20", prices: ["9000", "9500", "8466.91", "8466.91"] },
  { kind: "per_kg", fromKg: "20", toKg: "44", prices: ["450.5", "500", "451.54", "451.54"] },
  { kind: "per_kg", fromKg: "45", toKg: "70", prices: ["400", null, "371.29", "371.29"] },
];
/** One zone's column of the sheet as a group's weight slabs: A (Germany, France), B (UAE, Japan), G (USA, Puerto Rico), I (Israel). */
const zone = (z: "A" | "B" | "G" | "I") =>
  sheet.flatMap(({ prices, ...slab }) => {
    const price = prices["ABGI".indexOf(z)];
    return price ? [{ ...slab, price }] : [];
  });
// The client's cards as country groups: each with its countries, its surcharge (FedEx's demand surcharge, Aramex's ESS,
// DHL's fixed ESS: 0 per kg, at least 998) and its zone's prices
const fedexGroups = [
  { name: "US, MX & Canada", countries: ["United States", "Mexico", "Canada", "Puerto Rico"], perKg: "120", minCharge: "61", slabs: zone("G") },
  { name: "Europe", countries: ["Germany", "France"], perKg: "93", minCharge: "61", slabs: zone("A") },
  { name: "Israel", countries: ["Israel"], perKg: "282", minCharge: "92", slabs: zone("I") },
  { name: "Rest of World", restOfWorld: true, perKg: "73", minCharge: "61", slabs: zone("B") },
];
const aramexGroups = [
  { name: "USA", countries: ["United States"], perKg: "340", slabs: zone("G") },
  { name: "Rest of the Countries", restOfWorld: true, perKg: "15", slabs: zone("B") },
];
const dhlGroups = [
  { name: "Zone G", countries: ["United States", "Puerto Rico"], minCharge: "998", slabs: zone("G") },
  { name: "Zone B", countries: ["United Arab Emirates", "Japan"], minCharge: "998", slabs: zone("B") },
];
const india = { name: "India", countries: ["India"], slabs: [{ kind: "flat", toKg: "0.25", price: "60" }, { kind: "flat", toKg: "0.5", price: "80" }, { kind: "additional", unitKg: "0.5", price: "55" }] };

describe.skipIf(!hasDb)("courier rate management", () => {
  beforeEach(resetDb);

  const fields = (over: Record<string, unknown> = {}) => ({ name: "FedEx", rateType: "b2b", fscPercent: "59", gstPercent: "18", ...over });
  /** A rate card as Settings makes one: its 6 fields, then its country groups one by one. Returns GET's card. */
  async function addCard(agent: Agent, over: Record<string, unknown> = {}, groups: object[] = fedexGroups) {
    const created = await agent.post(`${API}/rate-cards`).send(fields(over));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    for (const g of groups) {
      const saved = await agent.post(`${API}/rate-cards/${created.body.id}/groups`).send(g);
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    }
    return (await agent.get(`${API}/rate-cards/${created.body.id}`)).body;
  }
  const quote = (agent: Agent, body: Record<string, unknown>) => agent.post(`${API}/calculator/quote`).send({ rateType: "b2b", ...body });
  const priced = (q: { card: { name: string }; group: string | null; price: string; gst: string; total: string }) => [q.card.name, q.group, q.price, q.gst, q.total];
  const admin = () => signedIn(["settings", "calculator"]);

  it("is managed with the Settings permission; the calculator needs only its own", async () => {
    const calc = await signedIn(["calculator"]);
    expect((await calc.agent.get(`${API}/couriers`)).status).toBe(403);
    expect((await calc.agent.post(`${API}/rate-cards`).send({})).status).toBe(403);
    expect((await calc.agent.get(`${API}/calculator/options`)).status).toBe(200);
  });

  it("has no Excel upload, no couriers, accounts or courier pricing to manage, and no zones apart from country groups", async () => {
    const { agent } = await admin();
    const id = "00000000-0000-4000-8000-000000000000";
    for (const [method, path] of [
      ["get", "/rate-imports"], ["post", "/rate-imports"], ["post", `/rate-imports/${id}/save`],
      ["post", "/couriers"], ["patch", `/couriers/${id}`], ["delete", `/couriers/${id}`], ["post", `/couriers/${id}/accounts`], ["patch", `/courier-accounts/${id}`], ["delete", `/courier-accounts/${id}`],
      // zones and surcharge groups entered apart: gone with the country groups
      ["get", `/rate-cards/${id}/rates`], ["put", `/rate-cards/${id}/rates`], ["put", `/rate-cards/${id}/groups`], ["get", `/rate-cards/${id}/destinations`],
    ] as const)
      expect((await agent[method](`${API}${path}`).send({})).body.error, `${method} ${path}`).toMatchObject({ code: "NOT_FOUND", message: "Route not found." });
  });

  it("creates a card from its name, rate type, FSC, GST, formula and Active only; the rest are defaults", async () => {
    const { agent } = await admin();
    // Required, checked, and nothing else accepted
    for (const body of [fields({ name: "" }), fields({ fscPercent: undefined }), fields({ gstPercent: "" }), fields({ fscPercent: "101" }), fields({ gstPercent: "-1" }), fields({ rateType: "retail" }), fields({ formulaMode: "margin" }), fields({ formulaMode: "rate_and_surcharge" }), fields({ courierId: "00000000-0000-4000-8000-000000000000" }), fields({ scope: "domestic" }), fields({ effectiveFrom: "2026-01-01" })])
      expect((await agent.post(`${API}/rate-cards`).send(body)).status, JSON.stringify(body)).toBe(422);
    const created = await agent.post(`${API}/rate-cards`).send(fields({ fscPercent: 59, gstPercent: "18" }));
    expect(created.status).toBe(201);
    expect(created.body).toEqual({
      id: created.body.id, name: "FedEx", rateType: "b2b", fscPercent: "59", gstPercent: "18", formulaMode: "ds", active: true,
      groups: 0, prices: 0, createdBy: expect.any(Object), createdAt: expect.any(String), updatedAt: expect.any(String),
    });
    const row = await prisma.rateCard.findUniqueOrThrow({ where: { id: created.body.id }, include: { courier: true } });
    expect(row).toMatchObject({ accountId: null, scope: "international", service: "", contents: "any", origin: "", currency: "INR", effectiveTo: null, courier: { name: "FedEx" } });
    expect(row.effectiveFrom.toISOString().slice(0, 10)).toBe(todayIST());
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: "rate_card_created", entityId: created.body.id } })).after).toMatchObject({ name: "FedEx", fscPercent: "59", copiedFrom: null, prices: 0 });

    // A card with the same name (any case) is filed under the same courier; another name gets its own
    const dc = await agent.post(`${API}/rate-cards`).send(fields({ name: "FEDEX", rateType: "dc", fscPercent: "30", formulaMode: "rate_only", active: false }));
    expect(dc.body).toMatchObject({ name: "FEDEX", rateType: "dc", fscPercent: "30", formulaMode: "rate_only", active: false });
    await agent.post(`${API}/rate-cards`).send(fields({ name: "Aramex", fscPercent: "46", formulaMode: "ess" }));
    expect((await agent.get(`${API}/couriers`)).body.map((c: { name: string; rateCards: string[] }) => [c.name, [...c.rateCards].sort()])).toEqual([["Aramex", ["Aramex"]], ["FedEx", ["FEDEX", "FedEx"]]]);
    expect((await agent.get(`${API}/rate-cards`)).body.map((c: { name: string; rateType: string; fscPercent: string; gstPercent: string; formulaMode: string; active: boolean }) => [c.name, c.rateType, c.fscPercent, c.gstPercent, c.formulaMode, c.active]).sort((x: unknown[], y: unknown[]) => (String(x[0]) < String(y[0]) ? -1 : 1))).toEqual([
      ["Aramex", "b2b", "46", "18", "ess", true],
      ["FEDEX", "dc", "30", "18", "rate_only", false],
      ["FedEx", "b2b", "59", "18", "ds", true],
    ]);
  });

  it("edits a card's fields, renaming its courier with it, and keeps each name's weight rule", async () => {
    const { agent } = await admin();
    const card = (await agent.post(`${API}/rate-cards`).send(fields({ name: "Fedx" }))).body;
    const courierOf = async (id: string) => (await prisma.rateCard.findUniqueOrThrow({ where: { id }, include: { courier: true } })).courier;
    const first = await courierOf(card.id);
    expect((await agent.patch(`${API}/rate-cards/${card.id}`).send({ courierId: first.id })).status).toBe(422);
    expect((await agent.patch(`${API}/rate-cards/${card.id}`).send({ gstPercent: "101" })).status).toBe(422);
    // The only card of its courier: the courier is renamed with it
    const renamed = await agent.patch(`${API}/rate-cards/${card.id}`).send({ name: "FedEx", fscPercent: "60", formulaMode: "rate_only" });
    expect(renamed.body).toMatchObject({ name: "FedEx", fscPercent: "60", formulaMode: "rate_only" });
    expect(await courierOf(card.id)).toMatchObject({ id: first.id, name: "FedEx" });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "rate_card_updated", entityId: card.id } });
    expect(log).toMatchObject({ before: { name: "Fedx", fscPercent: "59", formulaMode: "ds" }, after: { name: "FedEx", fscPercent: "60", formulaMode: "rate_only" } });
    // An edit changes only what it sends: the rate type, equation and Active it leaves out stay as they are
    await agent.patch(`${API}/rate-cards/${card.id}`).send({ rateType: "dc", formulaMode: "ess", active: false });
    expect((await agent.patch(`${API}/rate-cards/${card.id}`).send({ fscPercent: "59" })).body).toMatchObject({ rateType: "dc", formulaMode: "ess", active: false, fscPercent: "59" });
    await agent.patch(`${API}/rate-cards/${card.id}`).send({ rateType: "b2b", formulaMode: "rate_only", active: true });

    // A weight rule is per courier: the cards with one name share it
    const rule = await agent.put(`${API}/couriers/${first.id}/weight-rules`).send({ useVolumetric: true, divisor: 5000, minChargeableKg: null, steps: [{ upToKg: 20, stepKg: 0.5 }, { upToKg: null, stepKg: 1 }] });
    expect(rule.status).toBe(200);
    const copy = (await agent.post(`${API}/rate-cards`).send(fields({ name: "fedex", rateType: "dc" }))).body;
    expect((await courierOf(copy.id)).id).toBe(first.id);
    // Renamed while another card shares the courier: a courier of its own, with the same weight rule
    await agent.patch(`${API}/rate-cards/${copy.id}`).send({ name: "FedEx DC" });
    const split = await courierOf(copy.id);
    expect(split).toMatchObject({ name: "FedEx DC" });
    expect(await prisma.weightRule.findFirstOrThrow({ where: { courierId: split.id } })).toMatchObject({ divisor: 5000, service: "" });
    // Renamed to another card's name: filed with that card; the courier left without cards or rules goes
    const other = (await agent.post(`${API}/rate-cards`).send(fields({ name: "Temp" }))).body;
    const temp = await courierOf(other.id);
    await agent.patch(`${API}/rate-cards/${other.id}`).send({ name: "FEDEX dc" });
    expect((await courierOf(other.id)).id).toBe(split.id);
    expect(await prisma.courier.findUnique({ where: { id: temp.id } })).toBeNull();
  });

  it("keeps one weight rule per courier, checked, listed with the names of its cards", async () => {
    const { agent } = await admin();
    await agent.post(`${API}/rate-cards`).send(fields());
    const [fedex] = (await agent.get(`${API}/couriers`)).body;
    const put = (body: object) => agent.put(`${API}/couriers/${fedex.id}/weight-rules`).send(body);
    expect((await put({ useVolumetric: true, divisor: null, minChargeableKg: null, steps: [] })).body.error.fields).toHaveProperty("divisor");
    expect((await put({ useVolumetric: false, divisor: null, minChargeableKg: null, steps: [{ upToKg: null, stepKg: 1 }, { upToKg: 20, stepKg: 0.5 }] })).status).toBe(422);
    expect((await put({ service: "Priority", useVolumetric: false, divisor: null, minChargeableKg: null, steps: [] })).status).toBe(422); // no services any more
    expect((await put({ useVolumetric: true, divisor: 5000, minChargeableKg: "0.5", steps: [] })).body).toMatchObject({ divisor: 5000, minChargeableKg: "0.5" });
    const saved = await put({ useVolumetric: true, divisor: 6000, minChargeableKg: null, steps: [{ upToKg: null, stepKg: 0.5 }] });
    expect((await agent.get(`${API}/couriers`)).body).toEqual([{ id: fedex.id, name: "FedEx", rateCards: ["FedEx"], weightRules: [{ ...saved.body }] }]);
    expect((await agent.delete(`${API}/weight-rules/${saved.body.id}`)).status).toBe(204);
    expect((await agent.get(`${API}/couriers`)).body[0].weightRules).toEqual([]);
  });

  it("keeps each card's country groups: countries or Rest of World, surcharge and slabs, checked, as ISO codes, audited", async () => {
    const { agent } = await admin();
    const card = (await agent.post(`${API}/rate-cards`).send(fields())).body;
    const post = (g: object) => agent.post(`${API}/rate-cards/${card.id}/groups`).send(g);
    const put = (id: string, g: object) => agent.put(`${API}/rate-cards/${card.id}/groups/${id}`).send(g);
    const errors = async (r: { status: number; body: { error: { fields: Record<string, string> } } }) => {
      expect(r.status).toBe(422);
      return r.body.error.fields;
    };
    const [usa, europe, , rest] = fedexGroups as [(typeof fedexGroups)[0], (typeof fedexGroups)[0], unknown, (typeof fedexGroups)[3]];
    // On its own: countries (each on the country list, once) or Rest of World; a surcharge in ₹, 0 for none; slabs
    expect(await errors(await post({ ...europe, countries: [] }))).toEqual({ countries: "Add its countries, or tick Rest of World." });
    expect(await errors(await post({ ...europe, restOfWorld: true }))).toEqual({ countries: "A Rest of World group has no countries of its own." });
    expect(await errors(await post({ ...europe, countries: ["Germania"] }))).toEqual({ countries: "“Germania” isn't on the country list." });
    expect(await errors(await post({ ...europe, countries: ["Germany", "germany "] }))).toEqual({ countries: "Germany is listed twice." });
    expect(await errors(await post({ ...europe, slabs: [] }))).toEqual({ slabs: "Add a weight slab." });
    for (const g of [{ ...europe, name: " " }, { ...europe, perKg: "-1" }, { ...europe, minCharge: "1.234" }, { ...europe, zone: "Zone A" }])
      expect((await post(g)).status, JSON.stringify(g)).toBe(422);
    // Its slabs: flat prices up to a weight, per-kg bands that don't overlap, "each further" on top of the heaviest flat slab
    const slabs = (...s: object[]) => post({ ...europe, slabs: s });
    expect(await errors(await slabs({ kind: "flat", toKg: "0.5", price: "1" }, { kind: "flat", toKg: "0.50", price: "2" }))).toEqual({ "slabs.1.toKg": "Another flat slab is also up to 0.5 kg." });
    expect(await errors(await slabs({ kind: "per_kg", fromKg: "20", toKg: "44", price: "1" }, { kind: "per_kg", fromKg: "30", toKg: "50", price: "2" }))).toEqual({ "slabs.1.fromKg": "Overlaps the per-kg band 20–44 kg." });
    expect(await errors(await slabs({ kind: "flat", toKg: "20", price: "1" }, { kind: "per_kg", fromKg: "10", price: "2" }))).toEqual({ "slabs.1.fromKg": "Start per-kg bands at 20 kg or above: lighter weights are priced by the flat slabs." });
    expect(await errors(await slabs({ kind: "additional", unitKg: "0.5", price: "1" }))).toEqual({ "slabs.0.kind": "Add a flat slab for the “each further” price to add to." });
    expect(await errors(await slabs({ kind: "flat", toKg: "1", price: "0" }))).toEqual({ "slabs.0.price": "Enter a price above 0" });
    expect(await prisma.rateCardGroup.count()).toBe(0);

    const saved = await post(europe);
    expect(saved.status).toBe(201);
    expect(saved.body).toEqual({
      id: expect.any(String), name: "Europe", restOfWorld: false, countries: ["France", "Germany"], perKg: "93", minCharge: "61",
      slabs: [
        { kind: "flat", fromKg: "0", toKg: "0.5", unitKg: null, price: "1200", label: "0.5" },
        { kind: "flat", fromKg: "0.5", toKg: "1", unitKg: null, price: "1400.25", label: "1" },
        { kind: "flat", fromKg: "1", toKg: "2", unitKg: null, price: "1800", label: "2" },
        { kind: "flat", fromKg: "2", toKg: "20", unitKg: null, price: "9000", label: "20" },
        { kind: "per_kg", fromKg: "20", toKg: "44", unitKg: "1", price: "450.5", label: "20-44" },
        { kind: "per_kg", fromKg: "45", toKg: "70", unitKg: "1", price: "400", label: "45-70" },
      ],
    });
    // Against the card's other groups: each name once, each country in one group, one Rest of World
    expect(await errors(await post({ ...rest, name: "europe" }))).toEqual({ name: "Another group is called “Europe”." });
    expect(await errors(await post({ ...usa, countries: ["United States", "Germany"] }))).toEqual({ countries: "Germany is already in “Europe”." });
    expect((await post(rest)).status).toBe(201);
    expect(await errors(await post({ ...rest, name: "Others" }))).toEqual({ restOfWorld: "“Rest of World” is already Rest of World." });
    // Two saves at once can't put a country in two groups
    const both = await Promise.all([post({ ...usa, name: "One", countries: ["Italy"] }), post({ ...usa, name: "Two", countries: ["Italy"] })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(await prisma.rateCardGroup.findMany({ where: { rateCardId: card.id }, orderBy: { position: "asc" }, select: { name: true, countries: true, position: true } })).toEqual([
      { name: "Europe", countries: ["DE", "FR"], position: 1 },
      { name: "Rest of World", countries: [], position: 2 },
      { name: expect.stringMatching(/^(One|Two)$/), countries: ["IT"], position: 3 },
    ]);

    // Edited: its name and countries checked against the others only; a slab that didn't change keeps its label
    const id = saved.body.id;
    await prisma.rateEntry.updateMany({ where: { groupId: id, kind: "per_kg", toKg: 44 }, data: { label: "20-44 KG" } }); // as the client's sheet wrote it
    const edited = await put(id, { ...europe, countries: ["Germany", "France", "Spain"], perKg: "95", slabs: zone("A").map((s) => (s.toKg === "2" ? { ...s, price: "1850" } : s)) });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ id, name: "Europe", countries: ["France", "Germany", "Spain"], perKg: "95", minCharge: "61" });
    expect(edited.body.slabs.map((s: { label: string; price: string }) => [s.label, s.price])).toEqual([["0.5", "1200"], ["1", "1400.25"], ["2", "1850"], ["20", "9000"], ["20-44 KG", "450.5"], ["45-70", "400"]]);
    expect(await errors(await put(id, { ...europe, countries: ["Italy"] }))).toEqual({ countries: expect.stringMatching(/^Italy is already in “(One|Two)”\.$/) });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "rate_card_updated", entityId: card.id }, orderBy: { id: "desc" } });
    expect(log).toMatchObject({ before: { group: { name: "Europe", countries: ["France", "Germany"], perKg: "93" } }, after: { group: { name: "Europe", countries: ["France", "Germany", "Spain"], perKg: "95" } } });
    expect((await agent.get(`${API}/rate-cards/${card.id}`)).body).toMatchObject({ groups: 3, prices: 11 + both.filter((r) => r.status === 201).length * 6, countryGroups: [{ id, name: "Europe" }, { name: "Rest of World", restOfWorld: true, countries: [] }, { countries: ["Italy"] }] });

    // Only a group of the card; deleted with its prices, audited
    const other = (await agent.post(`${API}/rate-cards`).send(fields({ name: "Other" }))).body;
    expect((await agent.put(`${API}/rate-cards/${other.id}/groups/${id}`).send(europe)).status).toBe(404);
    expect((await agent.delete(`${API}/rate-cards/${other.id}/groups/${id}`)).status).toBe(404);
    expect((await put("not-a-group", europe)).status).toBe(404);
    await agent.delete(`${API}/rate-cards/${card.id}/groups/${id}`).expect(204);
    expect(await prisma.rateEntry.count({ where: { groupId: id } })).toBe(0);
    expect((await agent.get(`${API}/rate-cards/${card.id}`)).body).toMatchObject({ groups: 2, prices: 11 });
    expect(await prisma.auditLog.findFirstOrThrow({ where: { action: "rate_card_updated", entityId: card.id }, orderBy: { id: "desc" } })).toMatchObject({ before: { group: { name: "Europe" } }, after: { group: null } });
  });

  it("prices the client's examples by card: FedEx FSC 59%, Aramex FSC 46%, DHL with a fixed ESS, GST on the lot", async () => {
    const { agent } = await admin();
    const fedex = await addCard(agent);
    const aramex = await addCard(agent, { name: "Aramex", fscPercent: "46" }, aramexGroups);
    await addCard(agent, { name: "DHL", fscPercent: "14", gstPercent: "17" }, dhlGroups);
    expect(fedex).toMatchObject({ groups: 4, prices: 23 });
    expect(fedex.countryGroups.map((g: { name: string; slabs: unknown[] }) => [g.name, g.slabs.length])).toEqual([["US, MX & Canada", 6], ["Europe", 6], ["Israel", 6], ["Rest of World", 5]]); // no 45–70 kg price: none made up

    // USA, 2 kg (rate 1614.63), every card compared, cheapest first:
    //  FedEx: DS 120 × 2 = 240; FSC 59% of 1854.63; 2948.8617 + GST 18% 530.79
    //  DHL: ESS 998; FSC 14% of 2612.63; 2978.3982 + GST 17% 506.328
    //  Aramex: ESS 340 × 2 = 680; FSC 46% of 2294.63; 3350.1598 + GST 18% 603.0288
    const usa = (await quote(agent, { destination: "U.S.A -REST OF COUNTRY", weightKg: "2" })).body;
    expect(usa.quotes.map(priced)).toEqual([
      ["FedEx", "US, MX & Canada", "2948.86", "530.79", "3479.65"],
      ["DHL", "Zone G", "2978.40", "506.33", "3484.73"],
      ["Aramex", "USA", "3350.16", "603.03", "3953.19"],
    ]);
    // The same by the country's name; Puerto Rico (or one of its cities) by its country
    expect((await quote(agent, { destination: "United States", weightKg: "2" })).body.quotes.map(priced)).toEqual(usa.quotes.map(priced));
    for (const destination of ["Puerto Rico", "Puerto Rico - Aguadilla"])
      expect((await quote(agent, { destination, weightKg: "2", cardId: fedex.id })).body.quotes.map(priced)).toEqual([["FedEx", "US, MX & Canada", "2948.86", "530.79", "3479.65"]]);
    // One card only
    expect((await quote(agent, { destination: "United States", weightKg: "2", cardId: aramex.id })).body.quotes.map(priced)).toEqual([["Aramex", "USA", "3350.16", "603.03", "3953.19"]]);
    // FedEx minimums: Israel 0.3 kg → DS 92 (not 84.60); Germany 0.5 kg → DS 61 (not 46.50)
    expect(priced((await quote(agent, { destination: "Israel", weightKg: "0.3", cardId: fedex.id })).body.quotes[0])).toEqual(["FedEx", "Israel", "1885.01", "339.30", "2224.31"]);
    expect(priced((await quote(agent, { destination: "Germany", weightKg: "0.5", cardId: fedex.id })).body.quotes[0])).toEqual(["FedEx", "Europe", "2004.99", "360.90", "2365.89"]);
    // Japan: FedEx's Rest of World 73 at 1 kg; Aramex's Rest of the Countries 15/kg; DHL's group for it
    const japan = [
      ["Aramex", "Rest of the Countries", "2211.90", "398.14", "2610.04"],
      ["FedEx", "Rest of World", "2501.07", "450.19", "2951.26"],
    ];
    expect((await quote(agent, { destination: "Japan", weightKg: "1" })).body.quotes.map(priced)).toEqual([...japan, ["DHL", "Zone B", "2847.72", "484.11", "3331.83"]]);
    // Brazil: in the Rest of World groups; DHL has none
    expect((await quote(agent, { destination: "Brazil", weightKg: "1" })).body).toMatchObject({ unmatched: [{ card: "DHL", reason: "Brazil isn't on this card." }] });
    expect((await quote(agent, { destination: "Brazil", weightKg: "1" })).body.quotes.map(priced)).toEqual(japan);

    // RATE + ESS + FSC + GST: the same sum as DS, so the same price (only its name differs)
    await agent.patch(`${API}/rate-cards/${fedex.id}`).send({ formulaMode: "ess" });
    expect(priced((await quote(agent, { destination: "United States", weightKg: "2", cardId: fedex.id })).body.quotes[0])).toEqual(["FedEx", "US, MX & Canada", "2948.86", "530.79", "3479.65"]);
    // FSC on the rate only: FedEx USA 2 kg = 1614.63 × 1.59 + 240 = 2807.2617
    await agent.patch(`${API}/rate-cards/${fedex.id}`).send({ formulaMode: "rate_only" });
    expect(priced((await quote(agent, { destination: "United States", weightKg: "2", cardId: fedex.id })).body.quotes[0])).toEqual(["FedEx", "US, MX & Canada", "2807.26", "505.31", "3312.57"]);
  });

  it("shows the rate, surcharge and FSC to administrators only", async () => {
    const { agent } = await admin();
    const fedex = await addCard(agent);
    const q = (await quote(agent, { destination: "United States", weightKg: "2" })).body.quotes[0];
    expect(q).toMatchObject({ card: { id: fedex.id, name: "FedEx" }, rateType: "b2b", group: "US, MX & Canada", gstPercent: "18" });
    expect(Object.keys(q).sort()).toEqual(["breakdown", "card", "group", "gst", "gstPercent", "price", "rateType", "total", "weight", "weightRule"]);
    expect(q.breakdown).toEqual({ rate: "1614.63", surcharge: "240.00", fscPercent: "59", fsc: "1094.23", formulaMode: "ds" });
    const staff = await signedIn(["calculator"]);
    const seen = (await quote(staff.agent, { destination: "United States", weightKg: "2" })).body;
    expect(seen.quotes[0]).toMatchObject({ price: "2948.86", gst: "530.79", total: "3479.65" });
    expect(seen.quotes[0]).not.toHaveProperty("breakdown");
    for (const hidden of ["1614.63", "240.00", "1094.23", "fscPercent"]) expect(JSON.stringify(seen)).not.toContain(hidden);
  });

  it("charges the courier's weight rule, uses slabs and per-kg bands, and never makes a price up", async () => {
    const { agent } = await admin();
    await addCard(agent);
    const [courier] = (await agent.get(`${API}/couriers`)).body;
    await agent.put(`${API}/couriers/${courier.id}/weight-rules`).send({ useVolumetric: true, divisor: 5000, minChargeableKg: null, steps: [{ upToKg: 20, stepKg: 0.5 }, { upToKg: null, stepKg: 1 }] });
    // 0.8 kg → 1 kg: (1400.25 + DS 93) × 1.59
    expect((await quote(agent, { destination: "germany", weightKg: "0.8" })).body.quotes[0]).toMatchObject({ weight: { actualKg: "0.8", chargeableKg: "1" }, price: "2374.27" });
    // Dimensional weight: 40 × 30 × 20 / 5000 = 4.8 kg → 5 kg, in the flat slab up to 20 kg (9000); DS 93 × 5
    expect((await quote(agent, { destination: "Germany", weightKg: "1", dimensions: { lengthCm: 40, widthCm: 30, heightCm: 20 } })).body.quotes[0]).toMatchObject({ weight: { volumetricKg: "4.8", chargeableKg: "5" }, price: "15049.35" });
    // A per-kg band: 20.4 kg → 21 kg × 450.5 = 9460.5; DS 93 × 21 = 1953; × 1.59
    expect((await quote(agent, { destination: "France", weightKg: "20.4" })).body.quotes[0]).toMatchObject({ weight: { chargeableKg: "21" }, price: "18147.47" });
    for (const [destination, weightKg, reason] of [["Germany", "71", "No rate for 71 kg to Europe."], ["Japan", "50", "No rate for 50 kg to Rest of World."], ["Mars", "1", "Mars isn't on this card."]]) {
      const r = (await quote(agent, { destination, weightKg })).body;
      expect(r).toEqual({ quotes: [], unmatched: [{ card: "FedEx", reason }], message: "No rate configured for this destination and weight." });
    }
  });

  it("adds “each further” weight to the heaviest flat slab, and no surcharge for a group without one", async () => {
    const { agent } = await admin();
    const card = await addCard(agent, { name: "Domestic", rateType: "dc" }, [india]);
    expect(card.countryGroups).toEqual([expect.objectContaining({ perKg: "0", minCharge: "0", slabs: [expect.objectContaining({ label: "0.25" }), expect.objectContaining({ label: "0.5" }), { kind: "additional", fromKg: "0.5", toKg: null, unitKg: "0.5", price: "55", label: "Add'l 0.5" }] })]);
    // 1.6 kg → 80 + 3 × 55 = 245 (each further 500 g); × 1.59 = 389.55
    const q = (await quote(agent, { rateType: "dc", destination: "india", weightKg: "1.6" })).body.quotes[0];
    expect(q).toMatchObject({ group: "India", price: "389.55", total: "459.67", breakdown: { rate: "245.00", surcharge: "0.00" } });
  });

  it("offers the cards in use by rate type, and every country as the destination", async () => {
    const { agent } = await admin();
    const dhl = await addCard(agent, { name: "DHL" }, dhlGroups);
    const dc = await addCard(agent, { name: "FedEx DC", rateType: "dc" }, [india]);
    await agent.post(`${API}/rate-cards`).send(fields({ name: "Empty" })); // no prices yet: not offered
    const off = await addCard(agent, { name: "Old", active: false });
    expect((await agent.get(`${API}/calculator/options`)).body).toEqual({ cards: [{ id: dhl.id, name: "DHL", rateType: "b2b" }, { id: dc.id, name: "FedEx DC", rateType: "dc" }] });
    // Every country, by its name, to anyone who uses the calculator: a card without the country says so when quoted
    const staff = await signedIn(["calculator"]);
    const countries: string[] = (await staff.agent.get(`${API}/settings/countries`)).body;
    expect([countries.length, countries.includes("Brazil"), countries.includes("Kosovo")]).toEqual([COUNTRIES.length, true, true]);
    // The country picker's lookup (2026-12-16): aliases, ISO codes and the sheets' regions, by name
    const lookup = (await staff.agent.get(`${API}/settings/countries/lookup`)).body;
    expect([lookup.ksa, lookup.are, lookup.gcc.length]).toEqual([["Saudi Arabia"], ["United Arab Emirates"], 7]);
    // An inactive card isn't priced; the calculator needs a rate type and no longer takes a courier, account or contents
    expect((await quote(agent, { destination: "Germany", weightKg: "1", cardId: off.id })).body.quotes).toEqual([]);
    expect((await agent.post(`${API}/calculator/quote`).send({ destination: "Germany", weightKg: "1" })).body.error.fields).toHaveProperty("rateType");
    expect((await quote(agent, { destination: "Germany", weightKg: "1", contents: "non_document" })).status).toBe(422);
  });

  it("duplicates a card with its country groups and prices, and deletes only what is its own", async () => {
    const { agent } = await admin();
    const card = await addCard(agent);
    // As the Duplicate button sends it: the same name, switched off
    const copy = await agent.post(`${API}/rate-cards`).send({ ...fields({ active: false }), copyFrom: card.id });
    expect(copy.status).toBe(201);
    expect(copy.body).toMatchObject({ name: "FedEx", active: false, prices: 23, groups: 4 });
    const [a, b] = await Promise.all([agent.get(`${API}/rate-cards/${card.id}`), agent.get(`${API}/rate-cards/${copy.body.id}`)]);
    const content = (groups: { id: string }[]) => groups.map(({ id: _, ...g }) => g);
    expect(content(b.body.countryGroups)).toEqual(content(a.body.countryGroups));
    expect(b.body.countryGroups.map((g: { id: string }) => g.id)).not.toContain(a.body.countryGroups[0].id);
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: "rate_card_created", entityId: copy.body.id } })).after).toMatchObject({ copiedFrom: { id: card.id, name: "FedEx" }, prices: 23, groups: 4 });
    expect((await agent.get(`${API}/couriers`)).body).toHaveLength(1); // the same name: the same courier
    expect((await quote(agent, { destination: "Germany", weightKg: "1" })).body.quotes.map((q: { card: { id: string } }) => q.card.id)).toEqual([card.id]);
    // A copy under a new name gets its own courier, with the weight rule
    const [courier] = (await agent.get(`${API}/couriers`)).body;
    await agent.put(`${API}/couriers/${courier.id}/weight-rules`).send({ useVolumetric: false, divisor: null, minChargeableKg: "1", steps: [] });
    const renamed = (await agent.post(`${API}/rate-cards`).send({ ...fields({ name: "FedEx 2027" }), copyFrom: card.id })).body;
    const own = await prisma.rateCard.findUniqueOrThrow({ where: { id: renamed.id }, include: { courier: { include: { weightRules: true } } } });
    expect(own.courier).toMatchObject({ name: "FedEx 2027", weightRules: [{ minChargeableKg: expect.anything() }] });
    expect((await agent.post(`${API}/rate-cards`).send({ ...fields(), copyFrom: "00000000-0000-4000-8000-000000000000" })).status).toBe(404);

    // Deleting a card deletes its groups and prices; its courier goes with its last card (unless it has a weight rule)
    expect((await agent.delete(`${API}/rate-cards/${renamed.id}`)).status).toBe(204);
    expect(await prisma.courier.findUnique({ where: { id: own.courierId } })).not.toBeNull(); // its weight rule keeps it
    await agent.delete(`${API}/weight-rules/${own.courier.weightRules[0]!.id}`).expect(204);
    expect(await prisma.courier.findUnique({ where: { id: own.courierId } })).toBeNull();
    await agent.delete(`${API}/rate-cards/${copy.body.id}`).expect(204);
    expect([await prisma.rateEntry.count(), await prisma.rateCardGroup.count()]).toEqual([23, 4]); // the original's
    expect((await prisma.auditLog.findMany({ where: { action: "rate_card_deleted" }, orderBy: { id: "asc" } })).map((l) => l.before)).toEqual([
      { name: "FedEx 2027", rateType: "b2b", prices: 23, groups: 4 },
      { name: "FedEx", rateType: "b2b", prices: 23, groups: 4 },
    ]);
  });
});
