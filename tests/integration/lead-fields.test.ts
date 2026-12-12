import ExcelJS from "exceljs";
import type request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { API, ALL, hasDb, prisma, resetDb, signedIn, sourceByName, statusByName } from "../helpers.ts";

// The 2026-12 lead fields (customer type B2B/DC/Co-Courier, rate, destination, service, quantity, dimensions), the
// dashboard reports' filters and breakdowns, and new leads added to an existing customer.

/** The leads export (an .xlsx workbook) as rows of cell values, header first. */
async function exportRows(req: request.Test) {
  const res = await req.buffer(true).parse((r, cb) => {
    const parts: Buffer[] = [];
    r.on("data", (c: Buffer) => parts.push(c));
    r.on("end", () => cb(null, Buffer.concat(parts)));
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(res.body as unknown as ArrayBuffer);
  const rows: unknown[][] = [];
  wb.worksheets[0]!.eachRow((r) => rows.push((r.values as unknown[]).slice(1)));
  return rows;
}

describe.skipIf(!hasDb)("lead fields, reports and customers with several leads", () => {
  beforeEach(resetDb);

  it("customer type: B2B, DC or Co-Courier, kept on edit and copied to the new customer; Direct is gone", async () => {
    const { agent } = await signedIn(["leads", "customers"]);
    const lead = (await agent.post(`${API}/leads`).send({ title: "Courier partner", company: { name: "Speedy Couriers" }, customerType: "co_courier" })).body;
    expect(lead).toMatchObject({ customerType: "co_courier", customer: { name: "Speedy Couriers" } });
    expect((await agent.get(`${API}/customers/${lead.customer.id}`)).body.type).toBe("co_courier");
    const edited = (await agent.patch(`${API}/leads/${lead.id}`).send({ customerType: "dc", version: lead.version })).body;
    expect((await agent.get(`${API}/leads/${edited.id}`)).body.customerType).toBe("dc");
    const refused = await agent.post(`${API}/leads`).send({ title: "Old", contact: { name: "A" }, customerType: "direct" });
    expect(refused.status).toBe(422);
    expect(refused.body.error.fields.customerType).toBe("Choose B2B, DC or Co-Courier");
    expect((await agent.patch(`${API}/customers/${lead.customer.id}`).send({ type: "direct" })).status).toBe(422);
  });

  it("rate, quantity and dimensions: saved, validated, edited, cleared; leads without them still list", async () => {
    const { agent } = await signedIn(["leads"]);
    const bare = (await agent.post(`${API}/leads`).send({ title: "Old style", contact: { name: "B" } })).body;
    expect(bare).toMatchObject({ rate: null, quantity: null, dimensions: null, service: null });
    const lead = (
      await agent.post(`${API}/leads`).send({ title: "Boxes", contact: { name: "C" }, expectedValue: "50000", rate: "1250.50", quantity: "3", dimensions: { length: "40", width: "30.5", height: 20, unit: "cm" } })
    ).body;
    expect(lead).toMatchObject({ expectedValue: 50000, rate: 1250.5, quantity: 3, dimensions: { length: 40, width: 30.5, height: 20, unit: "cm" } });

    for (const [body, field] of [
      [{ quantity: "0" }, "quantity"],
      [{ quantity: "1.5" }, "quantity"],
      [{ quantity: "-2" }, "quantity"],
      [{ rate: "-5" }, "rate"],
      [{ dimensions: { length: "10", width: "10", height: "0", unit: "cm" } }, "dimensions.height"],
      [{ dimensions: { length: "10", width: "10", height: "5", unit: "mm" } }, "dimensions.unit"],
      [{ dimensions: { length: "10", width: "10", unit: "cm" } }, "dimensions.height"], // all four, or none
    ] as const) {
      const r = await agent.patch(`${API}/leads/${lead.id}`).send(body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(r.body.error.fields).toHaveProperty(field);
    }
    const edited = (await agent.patch(`${API}/leads/${lead.id}`).send({ quantity: 7, dimensions: { length: 15, width: 10, height: 8.25, unit: "inch" } })).body;
    expect(edited).toMatchObject({ quantity: 7, dimensions: { length: 15, width: 10, height: 8.25, unit: "inch" }, rate: 1250.5 });
    const cleared = (await agent.patch(`${API}/leads/${lead.id}`).send({ quantity: "", rate: "", dimensions: null })).body;
    expect(cleared).toMatchObject({ quantity: null, rate: null, dimensions: null, expectedValue: 50000 }); // the expected value is its own field

    await agent.patch(`${API}/leads/${bare.id}`).send({ rate: "900" });
    const sorted = (await agent.get(`${API}/leads`).query({ sort: "rate_desc" })).body.items.map((l: { title: string; rate: number | null }) => [l.title, l.rate]);
    expect(sorted).toEqual([["Old style", 900], ["Boxes", null]]);
  });

  it("destination: a country from the list (as the list writes it); an older free-text value stays until changed", async () => {
    const { agent } = await signedIn(["leads"]);
    expect((await agent.get(`${API}/settings/countries`)).body).toContain("United Kingdom");
    const lead = (await agent.post(`${API}/leads`).send({ title: "Export", contact: { name: "D" }, shipment: { destinationCountry: "germany" } })).body;
    expect(lead.shipment.destinationCountry).toBe("Germany");
    const unknown = await agent.post(`${API}/leads`).send({ title: "X", contact: { name: "E" }, shipment: { destinationCountry: "Atlantis" } });
    expect(unknown.body.error.fields["shipment.destinationCountry"]).toBe("Choose a country from the list");

    await prisma.lead.update({ where: { id: lead.id }, data: { shipmentDestinationCountry: "UK" } }); // as older leads hold it
    const kept = await agent.patch(`${API}/leads/${lead.id}`).send({ title: "Export (edited)", shipment: { destinationCountry: "UK", commodity: "Tea" } });
    expect(kept.body.shipment).toMatchObject({ destinationCountry: "UK", commodity: "Tea" });
    expect((await agent.patch(`${API}/leads/${lead.id}`).send({ shipment: { destinationCountry: "GCC" } })).status).toBe(422);
    expect((await agent.patch(`${API}/leads/${lead.id}`).send({ shipment: { destinationCountry: "United Kingdom" } })).body.shipment.destinationCountry).toBe("United Kingdom");
  });

  it("services: managed in Settings without duplicates; used by leads; a used one is deactivated, not deleted", async () => {
    const admin = await signedIn(["settings", "leads"]);
    const sales = await signedIn(["leads"]);
    expect((await sales.agent.post(`${API}/settings/services`).send({ name: "Express" })).status).toBe(403);
    const express = (await admin.agent.post(`${API}/settings/services`).send({ name: "Express" })).body;
    expect((await admin.agent.post(`${API}/settings/services`).send({ name: "express" })).status).toBe(409);
    const economy = (await admin.agent.post(`${API}/settings/services`).send({ name: "Economy" })).body;
    expect((await admin.agent.patch(`${API}/settings/services/${economy.id}`).send({ name: "Express" })).status).toBe(409);
    await admin.agent.patch(`${API}/settings/services/${economy.id}`).send({ name: "Economy Saver" });

    const lead = (await sales.agent.post(`${API}/leads`).send({ title: "Parcel", contact: { name: "F" }, serviceId: express.id })).body;
    expect(lead.service).toEqual({ id: express.id, name: "Express" });
    expect((await admin.agent.delete(`${API}/settings/services/${express.id}`)).status).toBe(204); // in use: deactivated
    expect((await admin.agent.delete(`${API}/settings/services/${economy.id}`)).status).toBe(204); // unused: deleted
    expect((await sales.agent.get(`${API}/settings/services`)).body).toEqual([{ id: express.id, name: "Express", active: false }]);
    expect((await sales.agent.get(`${API}/leads/${lead.id}`)).body.service.name).toBe("Express"); // the lead keeps it
    const refused = await sales.agent.post(`${API}/leads`).send({ title: "New", contact: { name: "G" }, serviceId: express.id });
    expect(refused.body.error.fields.serviceId).toBe("Unknown or inactive service");
    expect((await sales.agent.patch(`${API}/leads/${lead.id}`).send({ title: "Parcel (edited)", serviceId: express.id })).status).toBe(200); // unchanged: allowed
    // Re-adding brings the same service back
    expect((await admin.agent.post(`${API}/settings/services`).send({ name: "EXPRESS" })).body).toMatchObject({ id: express.id, active: true });
  });

  it("leads export carries the new columns", async () => {
    const admin = await signedIn(["settings", "leads"]);
    const service = (await admin.agent.post(`${API}/settings/services`).send({ name: "Priority" })).body;
    await admin.agent.post(`${API}/leads`).send({
      title: "Full", contact: { name: "H" }, customerType: "b2b", company: { name: "Acme" }, rate: "99.5", serviceId: service.id, quantity: 2,
      dimensions: { length: 10, width: 20, height: 30, unit: "inch" }, shipment: { destinationCountry: "Japan" },
    });
    const [header, row] = await exportRows(admin.agent.get(`${API}/leads/export`));
    const at = (name: string) => row![header!.indexOf(name)];
    expect([at("Customer type"), at("Rate (INR)"), at("Destination"), at("Service"), at("Quantity"), at("Dimensions")]).toEqual(["B2B", 99.5, "Japan", "Priority", 2, "10 × 20 × 30 in"]);
  });

  it("dashboard reports: lead filters by stage group, stage, source (or none) and created days, with a breakdown that matches", async () => {
    const { agent, user } = await signedIn(["leads", "all_records"]);
    const [fresh, won, lost, meta] = await Promise.all([statusByName("New"), statusByName("Converted"), statusByName("Lost"), sourceByName("Meta Ads")]);
    const make = (title: string, statusId: string, createdAt: string, over: Record<string, unknown> = {}) =>
      prisma.lead.create({ data: { title, statusId, createdById: user.id, ownerId: user.id, createdAt: new Date(createdAt), ...over } });
    await make("A", fresh.id, "2026-11-10T10:00:00+05:30", { sourceId: meta.id, expectedValue: "1000", rate: "10" });
    await make("B", won.id, "2026-11-12T23:30:00+05:30", { sourceId: meta.id, expectedValue: "2500.50", rate: "20" });
    await make("C", lost.id, "2026-11-13T00:10:00+05:30"); // no source
    await make("D", won.id, "2026-11-20T09:00:00+05:30", { expectedValue: "100" });
    const titles = async (q: Record<string, string>) => (await agent.get(`${API}/leads`).query({ ...q, sort: "oldest" })).body.items.map((l: { title: string }) => l.title);
    expect(await titles({ stage: "won" })).toEqual(["B", "D"]);
    expect(await titles({ stage: "lost" })).toEqual(["C"]);
    expect(await titles({ stage: "active" })).toEqual(["A"]);
    expect(await titles({ statusId: fresh.id })).toEqual(["A"]);
    expect(await titles({ sourceId: "none" })).toEqual(["C", "D"]);
    expect(await titles({ from: "2026-11-12", to: "2026-11-13" })).toEqual(["B", "C"]); // India days, both included
    expect((await agent.get(`${API}/leads`).query({ stage: "maybe" })).status).toBe(422);

    const b = (await agent.get(`${API}/leads/breakdown`).query({ from: "2026-11-01", to: "2026-11-15" })).body;
    expect(b).toMatchObject({ count: 3, value: 3500.5, rate: 30 });
    expect(b.byStage.map((s: { status: { name: string }; count: number; value: number }) => [s.status.name, s.count, s.value])).toEqual([["New", 1, 1000], ["Converted", 1, 2500.5], ["Lost", 1, 0]]);
    expect(b.bySource.map((s: { source: { name: string } | null; count: number }) => [s.source?.name ?? null, s.count])).toEqual([["Meta Ads", 2], [null, 1]]);
    // The export follows the same filters
    const rows = await exportRows(agent.get(`${API}/leads/export`).query({ stage: "won", sort: "oldest" }));
    expect(rows.slice(1).map((r) => r[0])).toEqual(["B", "D"]);
    // Out of scope stays out: someone else's leads aren't counted for a user without "all_records"
    const other = await signedIn(["leads"]);
    expect((await other.agent.get(`${API}/leads/breakdown`)).body.count).toBe(0);
  });

  it("monthly reports: each month's leads (India time, exact boundaries), by stage group, matching the list, pipeline and export", async () => {
    const { agent, user } = await signedIn(["leads", "all_records"]);
    const [fresh, won, lost, meta] = await Promise.all([statusByName("New"), statusByName("Converted"), statusByName("Lost"), sourceByName("Meta Ads")]);
    const make = (title: string, statusId: string, createdAt: string, over: Record<string, unknown> = {}) =>
      prisma.lead.create({ data: { title, statusId, createdById: user.id, ownerId: user.id, createdAt: new Date(createdAt), ...over } });
    await make("Dec end", won.id, "2025-12-31T23:59:59.999+05:30", { expectedValue: "500" });
    await make("Jan start", fresh.id, "2026-01-01T00:00:00+05:30", { expectedValue: "1000", rate: "10", quantity: 2, sourceId: meta.id });
    await make("Jan won", won.id, "2026-01-15T12:00:00+05:30", { expectedValue: "2500.50", rate: "20", quantity: 3 });
    await make("Jan end", lost.id, "2026-01-31T23:59:59.999+05:30", { expectedValue: "300" });
    await make("Feb start", fresh.id, "2026-02-01T00:00:00+05:30", { sourceId: meta.id });
    await make("Deleted", won.id, "2026-01-10T10:00:00+05:30", { expectedValue: "9999", deletedAt: new Date() });
    const monthly = async (q: Record<string, unknown>, who = agent) => (await who.get(`${API}/leads/monthly`).query(q)).body;

    const year = (y: number) => ({ from: `${y}-01-01`, to: `${y}-12-31` });
    const y2026 = await monthly(year(2026));
    expect(y2026).toMatchObject(year(2026));
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    expect(y2026.months).toHaveLength(today.startsWith("2026-") ? Number(today.slice(5, 7)) : 12); // no months still to come
    expect(y2026.months[0]).toEqual({ month: "2026-01", from: "2026-01-01", to: "2026-01-31", count: 3, active: 1, won: 1, lost: 1, value: 3800.5, wonValue: 2500.5, rate: 30, quantity: 5 });
    expect(y2026.months[1]).toMatchObject({ month: "2026-02", from: "2026-02-01", to: "2026-02-28", count: 1, active: 1, value: 0 });
    expect(y2026.months[2]).toMatchObject({ month: "2026-03", count: 0, active: 0, value: 0, wonValue: 0, rate: 0, quantity: 0 }); // an empty month
    expect(y2026.total).toMatchObject({ count: 4, active: 2, won: 1, lost: 1, value: 3800.5, wonValue: 2500.5, rate: 30, quantity: 5 });
    const y2025 = await monthly(year(2025));
    expect(y2025.months).toHaveLength(12);
    expect(y2025.months[11]).toMatchObject({ month: "2025-12", to: "2025-12-31", count: 1, won: 1, wonValue: 500 }); // 23:59:59 on 31 Dec stays in December
    expect((await monthly(year(2100))).months).toEqual([]);

    // A custom range: its first and last months are cut to it (15 Jan – 10 Feb: Jan start, 1 Jan, is left out)
    const range = { from: "2026-01-15", to: "2026-02-10" };
    const r = await monthly(range);
    expect(r.months.map((m: { month: string; from: string; to: string; count: number }) => [m.month, m.from, m.to, m.count])).toEqual([["2026-01", "2026-01-15", "2026-01-31", 2], ["2026-02", "2026-02-01", "2026-02-10", 1]]);
    expect(r.total).toMatchObject({ count: 3, active: 1, won: 1, lost: 1, value: 2800.5, wonValue: 2500.5, rate: 20, quantity: 3 });
    expect((await agent.get(`${API}/leads/breakdown`).query(range)).body).toMatchObject({ count: 3, value: 2800.5 }); // the figures above it
    // Across a new year, one day each side, exact to the last millisecond of 31 Dec
    const turn = await monthly({ from: "2025-12-31", to: "2026-01-01" });
    expect(turn.months.map((m: { from: string; to: string; count: number }) => [m.from, m.to, m.count])).toEqual([["2025-12-31", "2025-12-31", 1], ["2026-01-01", "2026-01-01", 1]]);
    expect((await monthly({ from: "2016-01-01", to: "2025-12-31" })).months).toHaveLength(120); // ten years: the longest range

    // A month's days give the same leads everywhere: the list, its breakdown, the pipeline and the export
    const jan = { from: "2026-01-01", to: "2026-01-31" };
    const titles = async (q: Record<string, string>) => (await agent.get(`${API}/leads`).query({ ...q, sort: "oldest" })).body.items.map((l: { title: string }) => l.title);
    expect(await titles(jan)).toEqual(["Jan start", "Jan won", "Jan end"]);
    expect((await agent.get(`${API}/leads/breakdown`).query(jan)).body).toMatchObject({ count: 3, value: 3800.5, rate: 30, quantity: 5 });
    const board = (await agent.get(`${API}/leads/pipeline`).query(jan)).body.columns as { count: number }[];
    expect(board.reduce((n, c) => n + c.count, 0)).toBe(3);
    expect((await exportRows(agent.get(`${API}/leads/export`).query({ ...jan, sort: "oldest" }))).slice(1).map((r) => r[0])).toEqual(["Jan start", "Jan won", "Jan end"]);

    // With the other filters and the search, as the list applies them
    expect((await monthly({ ...year(2026), sourceId: meta.id })).months.slice(0, 2).map((m: { count: number }) => m.count)).toEqual([1, 1]);
    expect((await monthly({ ...year(2026), q: "jan" })).total.count).toBe(3);
    expect((await monthly({ ...range, q: "won" })).total.count).toBe(1);
    expect(await titles({ ...jan, q: "won" })).toEqual(["Jan won"]);

    // Bad input is refused; other people's leads and no Leads access stay out
    const refused = async (q: Record<string, string>) => (await agent.get(`${API}/leads/monthly`).query(q)).status;
    expect(await refused({})).toBe(422);
    expect(await refused({ from: "2026-01-01" })).toBe(422); // no end date
    expect(await refused({ from: "2026-02-01", to: "2026-01-31" })).toBe(422); // ends before it starts
    expect(await refused({ from: "2015-12-31", to: "2025-12-31" })).toBe(422); // 121 months
    expect(await refused({ from: "2026-02-30", to: "2026-03-01" })).toBe(422);
    expect((await agent.get(`${API}/leads`).query({ from: "2026-13-01" })).status).toBe(422);
    const other = await signedIn(["leads"]);
    expect((await monthly(year(2026), other.agent)).total.count).toBe(0);
    expect((await (await signedIn(["customers"])).agent.get(`${API}/leads/monthly`).query(year(2026))).status).toBe(403);
  });

  it("dashboard reports: follow-ups due today, and customers by type, with breakdowns", async () => {
    const { agent, user } = await signedIn(ALL);
    const lead = (await agent.post(`${API}/leads`).send({ title: "Fu", contact: { name: "I" }, customerType: "dc" })).body;
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    const tomorrow = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + 86_400_000));
    await agent.post(`${API}/follow-ups`).send({ leadId: lead.id, followUpDate: today, note: "Call today", type: "call" });
    await agent.post(`${API}/follow-ups`).send({ leadId: lead.id, followUpDate: tomorrow, note: "Mail tomorrow", type: "email" });
    const due = (await agent.get(`${API}/follow-ups`).query({ status: "due_today" })).body;
    expect(due.items.map((f: { note: string }) => f.note)).toEqual(["Call today"]);
    expect((await agent.get(`${API}/follow-ups/breakdown`).query({ status: "pending" })).body).toMatchObject({ count: 2, byType: expect.arrayContaining([{ type: "call", label: "Call", count: 1 }]), byAssignee: [{ assignee: { id: user.id }, count: 2 }] });
    await agent.post(`${API}/leads`).send({ title: "B2B", company: { name: "Corp" }, customerType: "b2b" });
    const c = (await agent.get(`${API}/customers/breakdown`).query({ status: "active" })).body;
    expect(c.count).toBe(2);
    expect(c.byType.map((t: { type: string; count: number }) => [t.type, t.count]).sort()).toEqual([["b2b", 1], ["dc", 1]]);
  });

  it("several leads for one customer: duplicates found by email, phone or company (never name alone), and linked on create", async () => {
    const { agent } = await signedIn(["leads", "customers"]);
    const first = (await agent.post(`${API}/leads`).send({ title: "First order", contact: { name: "Ravi", phone: "98450 11111", email: "ravi@x.in" }, customerType: "dc" })).body;
    const customer = first.customer;
    const customers = await prisma.customer.count();

    const match = async (b: Record<string, string>) => (await agent.post(`${API}/customers/matches`).send(b)).body.matches.map((m: { id: string; matchedOn: string[] }) => [m.id, m.matchedOn]);
    expect(await match({ phone: "+91 98450 11111" })).toEqual([[customer.id, ["phone"]]]);
    expect(await match({ email: "RAVI@x.in" })).toEqual([[customer.id, ["email"]]]);
    expect(await match({ phone: "98450 99999" })).toEqual([]); // another person called Ravi is not the same customer

    const second = (await agent.post(`${API}/leads`).send({ title: "Second order", contact: { name: "Ravi" }, customerId: customer.id, rate: "500" })).body;
    expect(second.customer).toMatchObject({ id: customer.id, code: customer.code });
    expect(await prisma.customer.count()).toBe(customers); // no duplicate customer
    // Linking needs no contact name (the customer has one), and leaves the customer exactly as it was
    const third = (await agent.post(`${API}/leads`).send({ title: "Third order", customerId: customer.id })).body;
    const detail = (await agent.get(`${API}/customers/${customer.id}`)).body;
    expect(detail.leads.map((l: { title: string }) => l.title).sort()).toEqual(["First order", "Second order", "Third order"]);
    expect(detail).toMatchObject({ name: "Ravi", leadId: first.id, code: customer.code }); // its first lead and ID are kept
    const activity = (await agent.get(`${API}/leads/${third.id}/activities`)).body.items.map((a: { text: string }) => a.text);
    expect(activity).toContain(`Linked to existing customer ${customer.code}`);

    // Only with Customers access, and only a customer the caller may see
    const salesOnly = await signedIn(["leads"]);
    expect((await salesOnly.agent.post(`${API}/leads`).send({ title: "X", customerId: customer.id })).status).toBe(403);
    const otherRep = await signedIn(["leads", "customers"]);
    const notTheirs = await otherRep.agent.post(`${API}/leads`).send({ title: "Y", customerId: customer.id });
    expect(notTheirs.body.error.fields.customerId).toBe("This customer doesn't exist or isn't yours");
  });
});
