import ExcelJS from "exceljs";
import type request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { API, hasDb, istStamp, makeUser, prisma, resetDb, signedIn, statusByName } from "../helpers.ts";

// Parsed back the way a spreadsheet reads it (enough for these files: quoted fields may hold commas and quotes).
function parse(text: string) {
  expect(text.startsWith("﻿")).toBe(true);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 1; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(cell), (cell = "");
    else if (c === "\r") continue;
    else if (c === "\n") row.push(cell), rows.push(row), (row = []), (cell = "");
    else cell += c;
  }
  return rows;
}
const csv = (res: { text: string }) => parse(res.text);

// An .xlsx download, read back as a spreadsheet does: each row's values, and its cells (value and number format)
const xlsx = (req: request.Test) =>
  req.buffer(true).parse((r, cb) => {
    const parts: Buffer[] = [];
    r.on("data", (c: Buffer) => parts.push(c));
    r.on("end", () => cb(null, Buffer.concat(parts)));
  });
async function sheet(bytes: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  const ws = wb.worksheets[0]!;
  const rows: unknown[][] = [];
  const cells: ExcelJS.Cell[][] = [];
  ws.eachRow((r) => {
    rows.push((r.values as unknown[]).slice(1));
    cells.push(Array.from({ length: ws.columnCount }, (_, i) => r.getCell(i + 1)));
  });
  return { rows, cells };
}

describe.skipIf(!hasDb)("report downloads", () => {
  beforeEach(resetDb);

  async function leadsFor(ownerId: string, n: number, over: Record<string, unknown> = {}) {
    const status = await statusByName("New");
    await prisma.lead.createMany({ data: Array.from({ length: n }, (_, i) => ({ title: `Lead ${i}`, statusId: status.id, ownerId, createdById: ownerId, priority: "low" as const, ...over })) });
  }

  it("leads: every matching lead (not one page), with the list's filters, as a named Excel workbook; audited", async () => {
    const boss = await signedIn(["leads", "all_records"]);
    await leadsFor(boss.user.id, 25);
    await leadsFor(boss.user.id, 2, { priority: "high", expectedValue: "1500000.5", title: "=HYPERLINK(\"http://x\")", companyName: "Malabar, Spices \"Intl\"" });
    const before = istStamp(new Date());
    const res = await xlsx(boss.agent.get(`${API}/leads/export`));
    const after = istStamp(new Date());
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("spreadsheetml");
    // Named with the time it was generated (India time): leads_2026-12-04_10-55-30.xlsx
    const [, stamp] = /^attachment; filename="leads_(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})\.xlsx"; filename\*=UTF-8''leads_\1\.xlsx$/.exec(String(res.headers["content-disposition"])) ?? [];
    expect(!!stamp && stamp >= before && stamp <= after, `${res.headers["content-disposition"]} vs ${before}..${after}`).toBe(true);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    const { rows } = await sheet(res.body);
    expect(rows[0]!.slice(0, 4)).toEqual(["Title", "Stage", "Priority", "Expected value (INR)"]);
    expect(rows[0]!.at(-1)).toBe("Lead Created Date & Time");
    expect(rows).toHaveLength(1 + 27); // the list pages by 20: the export doesn't

    const high = (await sheet((await xlsx(boss.agent.get(`${API}/leads/export`).query({ priority: "high" }))).body)).rows;
    expect(high).toHaveLength(3);
    expect(high[1]!.slice(0, 4)).toEqual(["=HYPERLINK(\"http://x\")", "New", "high", 1500000.5]); // a text cell, never a formula; amounts are numbers
    expect(high[1]![11]).toBe('Malabar, Spices "Intl"'); // Company (after Rate, added 2026-12)

    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "leads_exported", actorId: boss.user.id } });
    expect(log.after).toEqual({ rows: 27, filters: [] });
  });

  it("leads: each lead's own creation date & time (India time, a real date-time cell), unchanged by edits and filters", async () => {
    const boss = await signedIn(["leads", "all_records"]);
    const status = await statusByName("New");
    const at = { a: "2026-12-02T04:12:10.000Z", b: "2026-12-03T10:48:45.000Z", c: "2026-12-04T05:05:22.000Z", d: "2026-12-04T12:00:00.000Z" }; // c, d: same day, different times
    const ids: Record<string, string> = {};
    for (const [k, createdAt] of Object.entries(at))
      ids[k] = (await prisma.lead.create({ data: { title: `Lead ${k}`, statusId: status.id, ownerId: boss.user.id, createdById: boss.user.id, createdAt: new Date(createdAt) } })).id;
    // Edited afterwards: its creation time must not move
    expect((await boss.agent.patch(`${API}/leads/${ids.b}`).send({ title: "Lead b (edited)", priority: "high" })).status).toBe(200);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: ids.b } })).createdAt.toISOString()).toBe(at.b);
    // India wall-clock time, as Excel shows it: 02-12-2026 09:42:10 AM, 03-12-2026 04:18:45 PM, 04-12-2026 10:35:22 AM, 04-12-2026 05:30:00 PM
    const shown = { a: "2026-12-02T09:42:10.000Z", b: "2026-12-03T16:18:45.000Z", c: "2026-12-04T10:35:22.000Z", d: "2026-12-04T17:30:00.000Z" };

    const createdOf = async (query: Record<string, string>) => {
      const { rows, cells } = await sheet((await xlsx(boss.agent.get(`${API}/leads/export`).query(query))).body);
      const col = rows[0]!.indexOf("Lead Created Date & Time");
      expect(cells.slice(1).every((r) => r[col]!.numFmt === "dd-mm-yyyy hh:mm:ss AM/PM" && r[col]!.value instanceof Date)).toBe(true); // a real date-time, sortable
      return Object.fromEntries(rows.slice(1).map((r) => [String(r[0]), (r[col] as Date).toISOString()]));
    };
    expect(await createdOf({ sort: "oldest" })).toEqual({ "Lead a": shown.a, "Lead b (edited)": shown.b, "Lead c": shown.c, "Lead d": shown.d });
    expect(await createdOf({ from: "2026-12-04", to: "2026-12-04" })).toEqual({ "Lead c": shown.c, "Lead d": shown.d }); // a date range
    await prisma.lead.update({ where: { id: ids.a }, data: { statusId: (await statusByName("Proposal")).id } });
    expect(await createdOf({ statusId: (await statusByName("Proposal")).id })).toEqual({ "Lead a": shown.a }); // a stage
    expect(await createdOf({ q: "edited" })).toEqual({ "Lead b (edited)": shown.b }); // a search
    expect((await prisma.lead.findMany({ orderBy: { title: "asc" } })).map((l) => l.createdAt.toISOString())).toEqual([at.a, at.b, at.c, at.d]); // nothing rewritten
  });

  it("leads: only the caller's own without All records; needs the Leads permission", async () => {
    const rep = await signedIn(["leads"]);
    const other = await makeUser(["leads"]);
    await leadsFor(rep.user.id, 3);
    await leadsFor(other.user.id, 4);
    const { rows } = await sheet((await xlsx(rep.agent.get(`${API}/leads/export`))).body);
    expect(rows).toHaveLength(1 + 3);
    expect((await (await signedIn(["customers"])).agent.get(`${API}/leads/export`)).status).toBe(403);
  });

  it("customers: the list's search and filters within the caller's scope", async () => {
    const rep = await signedIn(["leads", "customers"]);
    for (const name of ["Asha", "Bina", "Chitra"]) await rep.agent.post(`${API}/leads`).send({ title: `Deal ${name}`, contact: { name } });
    const other = await signedIn(["leads", "customers"]);
    await other.agent.post(`${API}/leads`).send({ title: "Not yours", contact: { name: "Deepa" } });
    const bina = await prisma.customer.findFirstOrThrow({ where: { name: "Bina" } });
    await rep.agent.patch(`${API}/customers/${bina.id}`).send({ status: "inactive" });

    const all = csv(await rep.agent.get(`${API}/customers/export`));
    expect(all.slice(1).map((r) => r[1]).sort()).toEqual(["Asha", "Bina", "Chitra"]);
    expect(all[1]![0]).toMatch(/^CU-\d{5}$/);
    const inactive = csv(await rep.agent.get(`${API}/customers/export`).query({ status: "inactive" }));
    expect(inactive.slice(1).map((r) => [r[1], r[12]])).toEqual([["Bina", "inactive"]]);
    expect(csv(await rep.agent.get(`${API}/customers/export`).query({ q: "chit" })).slice(1).map((r) => r[1])).toEqual(["Chitra"]);
  });

  it("follow-ups: status worked out like the list (overdue), filtered and scoped", async () => {
    const rep = await signedIn(["leads", "follow_ups"]);
    const lead = (await rep.agent.post(`${API}/leads`).send({ title: "Proposal", company: { name: "MediShip" }, contact: { name: "Ribeesh" } })).body;
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    await rep.agent.post(`${API}/follow-ups`).send({ leadId: lead.id, followUpDate: day(3), note: "Later", type: "call" });
    const past = await rep.agent.post(`${API}/follow-ups`).send({ leadId: lead.id, followUpDate: day(1), note: "Was due", type: "email" });
    await prisma.followUp.update({ where: { id: past.body.id }, data: { dueDate: new Date(`${day(-2)}T00:00:00Z`) } });
    const rows = csv(await rep.agent.get(`${API}/follow-ups/export`));
    expect(rows[0]).toEqual(["Due date", "Status", "Type", "Note", "Lead", "Assigned to", "Next follow-up", "Completed", "Created"]);
    expect(rows.slice(1).map((r) => [r[1], r[3], r[4]])).toEqual([["overdue", "Was due", "MediShip - Ribeesh"], ["pending", "Later", "MediShip - Ribeesh"]]);
    expect(csv(await rep.agent.get(`${API}/follow-ups/export`).query({ status: "overdue" })).slice(1).map((r) => r[3])).toEqual(["Was due"]);
    const stranger = await signedIn(["follow_ups"]);
    expect(csv(await stranger.agent.get(`${API}/follow-ups/export`))).toHaveLength(1); // header only
  });
});
