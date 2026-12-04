import ExcelJS from "exceljs";
import { beforeEach, describe, expect, it } from "vitest";
import { SHIPMENT_FIELDS } from "../../src/modules/operations/fields.ts";
import { API, hasDb, istStamp, prisma, resetDb, signedIn } from "../helpers.ts";

// The client's columns, in their order (the workbook the import is built for).
const HEADERS: string[] = SHIPMENT_FIELDS.map((f) => f.header);
type Agent = Awaited<ReturnType<typeof signedIn>>["agent"];

/** An .xlsx built like the client's: optional title rows above the headers, other sheets before it. */
async function workbook(rows: unknown[][], { headers = HEADERS, title = false, before = [] as string[], dateCols = [] as number[] } = {}) {
  const wb = new ExcelJS.Workbook();
  for (const name of before) wb.addWorksheet(name).addRow([`${name} sheet`, "notes only"]);
  const ws = wb.addWorksheet("Shipments");
  if (title) ws.addRows([["MCL shipment register"], []]);
  ws.addRow(headers);
  for (const r of rows) {
    const row = ws.addRow(r);
    for (const c of dateCols) row.getCell(c + 1).numFmt = "dd/mm/yyyy";
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** One row with the client's 20 columns (and any extra ones named in `over`); `over` replaces cells by header. */
function shipment(over: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    "AWB Number": "MCL1001", Status: "Booked", "Booking Date": new Date(Date.UTC(2026, 10, 2)), "AWB No.": "D700001", "Forwarding No.": "FW-1",
    "Client Name (for courier)": "Shahi Exports", "Customer Name": "Aravind Traders", "Weight/KG": 2.5, "Sales Executive": null,
    Origin: "Kochi", Destination: "United Arab Emirates", "Service Type": "Express", "Pickup Status": "Picked", "Documentation Status": "Complete",
    "Shipment Status": "In Transit", Invoice: "Raised", Payment: "Pending", "Assigned Operator": null, "Contact Number": 9876543210, "IMD Invoice": "IMD-77",
  };
  // Each row's own AWB No. and Forwarding No. (shared ones are pointed out), unless the test sets them
  const awb = String(over["AWB Number"] ?? base["AWB Number"]);
  const r: Record<string, unknown> = { ...base, "AWB No.": `D-${awb}`, "Forwarding No.": `FW-${awb}`, ...over };
  return [...HEADERS, ...Object.keys(over).filter((h) => !HEADERS.includes(h))].map((h) => r[h] ?? null);
}

async function upload(agent: Agent, bytes: Buffer, name = "shipments.xlsx", fields: Record<string, string> = {}) {
  let req = agent.post(`${API}/operations/imports`);
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req.attach("file", bytes, name);
}
const check = (agent: Agent, imp: { id: string; mapping: string[] }, mode = "add", over: Record<string, unknown> = {}) =>
  agent.post(`${API}/operations/imports/${imp.id}/validate`).send({ mapping: imp.mapping, matchKey: "awbNumber", mode, ...over });
const rows = async (agent: Agent, id: string, view: string) => (await agent.get(`${API}/operations/imports/${id}/rows?view=${view}&pageSize=100`)).body.items;
/** The xlsx body of a download (supertest gives binary bodies as Buffers with this parser). */
const binary = (res: { on: (e: string, cb: (c?: Buffer) => void) => void }, cb: (err: Error | null, body: Buffer) => void) => {
  const parts: Buffer[] = [];
  res.on("data", (c?: Buffer) => parts.push(c!));
  res.on("end", () => cb(null, Buffer.concat(parts)));
};
async function sheetRows(bytes: Buffer, sheet = 1) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  const out: unknown[][] = [];
  wb.worksheets[sheet - 1]!.eachRow((r) => out.push((r.values as unknown[]).slice(1)));
  return out;
}

describe.skipIf(!hasDb)("operations: shipment Excel import", () => {
  beforeEach(resetDb);

  it("needs the Operations permission", async () => {
    const { agent } = await signedIn(["leads", "customers"]);
    expect((await agent.get(`${API}/operations/shipments`)).status).toBe(403);
    expect((await upload(agent, await workbook([shipment()]))).status).toBe(403);
    expect((await agent.get(`${API}/operations/template`)).status).toBe(403);
  });

  it("gives a template with the client's 20 columns in their order", async () => {
    const { agent } = await signedIn(["operations"]);
    const before = istStamp(new Date());
    const res = await agent.get(`${API}/operations/template`).buffer(true).parse(binary);
    const after = istStamp(new Date());
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("spreadsheetml");
    const [, stamp] = /filename="MCL-shipments-template_(\S+)\.xlsx"/.exec(String(res.headers["content-disposition"])) ?? [];
    expect(!!stamp && stamp >= before && stamp <= after, String(res.headers["content-disposition"])).toBe(true); // generated now
    expect((await sheetRows(res.body))[0]).toEqual(HEADERS);
  });

  it("finds the shipment sheet and its header row, maps all 20 columns and keeps an unknown one as an extra field", async () => {
    const { agent } = await signedIn(["operations"]);
    const bytes = await workbook([shipment(), shipment({ "AWB Number": "MCL1002" })], { headers: [...HEADERS, "Remarks"], title: true, before: ["Index"] });
    const res = await upload(agent, bytes, "Register Nov.xlsx");
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ fileName: "Register Nov.xlsx", sheetName: "Shipments", headerRow: 3, rowCount: 2, status: "uploaded", matchKey: "awbNumber", savedMapping: false });
    expect(res.body.sheets).toEqual([{ name: "Index", rows: 1 }, { name: "Shipments", rows: 4 }]);
    expect(res.body.headers).toEqual([...HEADERS, "Remarks"]);
    expect(res.body.mapping).toEqual([...SHIPMENT_FIELDS.map((f) => f.key), "extra"]);
    expect(res.body.preview).toHaveLength(2);
    expect(res.body.preview[0]).toMatchObject({ rowNumber: 4 });
  });

  it("refuses old .xls files, non-Excel files and unreadable workbooks with what to do", async () => {
    const { agent } = await signedIn(["operations"]);
    const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]);
    const xls = await upload(agent, ole, "old.xls");
    expect(xls.status).toBe(422);
    expect(xls.body.error.code).toBe("OLD_EXCEL_FORMAT");
    expect(xls.body.error.message).toContain("Save As");
    expect((await upload(agent, Buffer.from("AWB,Status\n1,Booked"), "data.csv")).body.error.code).toBe("NOT_EXCEL");
    expect((await upload(agent, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(200)]), "broken.xlsx")).body.error.code).toBe("UNREADABLE_EXCEL");
    expect(await prisma.shipmentImport.count()).toBe(0); // nothing half-staged
  });

  it("checks every row: invalid, duplicate, needs attention or valid, each with its reason", async () => {
    const { agent } = await signedIn(["operations"]);
    await prisma.user.create({ data: { name: "Ravi Kumar", email: "ravi@test.local", passwordHash: "x", roleId: (await prisma.role.findFirstOrThrow()).id } });
    await prisma.customer.create({ data: { name: "Aravind Traders" } }); // the base row's customer
    const bytes = await workbook([
      shipment({ "AWB Number": "OK-1" }), // row 2: valid
      shipment({ "AWB Number": null }), // 3: no key
      shipment({ "AWB Number": "DUP" }), // 4: duplicate
      shipment({ "AWB Number": "DUP" }), // 5: duplicate
      shipment({ "AWB Number": "BAD-DATE", "Booking Date": "31/02/2026" }), // 6: invalid
      shipment({ "AWB Number": "BAD-WEIGHT", "Weight/KG": "2,5" }), // 7: invalid
      shipment({ "AWB Number": 1234567890123456800 }), // 8: rounded by Excel
      shipment({ "AWB Number": "ATT-1", "Sales Executive": "Nobody Here", "Customer Name": null, "Contact Number": "12" }), // 9: attention
      shipment({ "AWB Number": "ATT-2", "Customer Name": "Unknown Buyer" }), // 10: attention, not linked
    ], { dateCols: [2] });
    const imp = (await upload(agent, bytes)).body;
    const res = await check(agent, imp);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("validated");
    expect(res.body.totals).toMatchObject({ rows: 9, valid: 1, invalid: 4, duplicate: 2, attention: 2, create: 3 });
    const problems = Object.fromEntries((await rows(agent, imp.id, "problems")).map((r: { rowNumber: number; problems: { message: string }[] }) => [r.rowNumber, r.problems.map((p) => p.message).join(" | ")]));
    expect(problems[3]).toContain("AWB Number is empty");
    expect(problems[4]).toContain("also on row 5");
    expect(problems[6]).toContain("isn't a date");
    expect(problems[7]).toContain("isn't a weight in kg");
    expect(problems[8]).toContain("more than 15 digits");
    expect(problems[9]).toMatch(/No CRM user is named “Nobody Here”.*Customer Name is empty.*doesn't look like a valid phone number/);
    expect(problems[10]).toBe("No CRM customer is named “Unknown Buyer”; it is kept as written, not linked.");
    expect(await prisma.shipment.count()).toBe(0); // checking writes nothing
  });

  it("adds new shipments exactly as written, links names to CRM records, and skips ones already in the CRM", async () => {
    const { agent, user } = await signedIn(["operations"]);
    const ravi = await prisma.user.create({ data: { name: "Ravi Kumar", email: "ravi@test.local", passwordHash: "x", roleId: (await prisma.role.findFirstOrThrow()).id } });
    const customer = await prisma.customer.create({ data: { name: "Aravind Traders" } });
    const first = (await upload(agent, await workbook([shipment({ "AWB Number": 123456789012, "AWB No.": "000123", "Sales Executive": "ravi  kumar", "Assigned Operator": "Ravi Kumar", Remarks: "Fragile" })], { headers: [...HEADERS, "Remarks"], dateCols: [2] }))).body;
    await check(agent, first);
    const done = await agent.post(`${API}/operations/imports/${first.id}/commit`).send({});
    expect(done.status).toBe(200);
    expect(done.body.totals).toMatchObject({ created: 1, updated: 0 });

    const s = await prisma.shipment.findFirstOrThrow();
    expect(s).toMatchObject({ awbNumber: "123456789012", awbNo: "000123", contactNumber: "9876543210", customerId: customer.id, salesExecutiveId: ravi.id, assignedOperatorId: ravi.id, createdById: user.id, importId: first.id });
    expect(s.bookingDate?.toISOString().slice(0, 10)).toBe("2026-11-02");
    expect(s.weightKg?.toString()).toBe("2.5");
    expect(s.extra).toEqual({ Remarks: "Fragile" });
    expect((s.source as Record<string, unknown>)["Remarks"]).toBe("Fragile");

    // The same AWB again in Add mode: a duplicate, not imported, the shipment untouched
    const again = (await upload(agent, await workbook([shipment({ "AWB Number": "123456789012", Status: "Delivered" }), shipment({ "AWB Number": "NEW-2" })]))).body;
    const checked = await check(agent, again);
    expect(checked.body.totals).toMatchObject({ duplicate: 1, create: 1 });
    expect((await agent.post(`${API}/operations/imports/${again.id}/commit`).send({})).body.totals).toMatchObject({ created: 1, updated: 0, duplicate: 1 });
    expect((await prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).status).toBe("Booked");
    expect(await prisma.shipment.count()).toBe(2);
  });

  it("updates existing shipments only where the file differs, showing each change first; empty cells never clear", async () => {
    const { agent } = await signedIn(["operations"]);
    const seed = (await upload(agent, await workbook([shipment({ "AWB Number": "U-1" }), shipment({ "AWB Number": "U-2" })], { dateCols: [2] }))).body;
    await check(agent, seed);
    await agent.post(`${API}/operations/imports/${seed.id}/commit`).send({});
    const before = await prisma.shipment.findFirstOrThrow({ where: { awbNumber: "U-2" } });

    const next = (await upload(agent, await workbook([
      shipment({ "AWB Number": "U-1", "Shipment Status": "Delivered", "Weight/KG": "3", Destination: null }), // 2 changes, destination kept
      shipment({ "AWB Number": "U-2" }), // the same: unchanged
      shipment({ "AWB Number": "U-3" }), // new
    ], { dateCols: [2] }))).body;
    const checked = await check(agent, next, "update");
    expect(checked.body.totals).toMatchObject({ create: 1, update: 1, unchanged: 1, changes: 2 });
    const [update] = await rows(agent, next.id, "update");
    expect(update.changes).toEqual([
      { field: "weightKg", label: "Weight/KG", from: "2.5", to: "3" },
      { field: "shipmentStatus", label: "Shipment Status", from: "In Transit", to: "Delivered" },
    ]);
    expect((await prisma.shipment.findFirstOrThrow({ where: { awbNumber: "U-1" } })).shipmentStatus).toBe("In Transit"); // not yet

    const done = await agent.post(`${API}/operations/imports/${next.id}/commit`).send({});
    expect(done.body.totals).toMatchObject({ created: 1, updated: 1, unchanged: 1 });
    const u1 = await prisma.shipment.findFirstOrThrow({ where: { awbNumber: "U-1" } });
    expect(u1).toMatchObject({ shipmentStatus: "Delivered", destination: "United Arab Emirates", version: 2, importId: next.id });
    expect(u1.weightKg?.toString()).toBe("3");
    const u2 = await prisma.shipment.findFirstOrThrow({ where: { awbNumber: "U-2" } });
    expect(u2.updatedAt).toEqual(before.updatedAt); // unchanged rows aren't written
    expect(await prisma.shipment.count()).toBe(3); // nothing deleted
    // Importing it twice is refused; uploading the same file again is pointed out
    expect((await agent.post(`${API}/operations/imports/${next.id}/commit`).send({})).body.error.code).toBe("ALREADY_IMPORTED");
  });

  it("an update writes only the changed columns: other values, links and extra columns are kept", async () => {
    const { agent, user } = await signedIn(["operations"]);
    const roleId = (await prisma.role.findFirstOrThrow()).id;
    const ravi = await prisma.user.create({ data: { name: "Ravi Kumar", email: "ravi@test.local", passwordHash: "x", roleId } });
    const anu = await prisma.user.create({ data: { name: "Anu Thomas", email: "anu@test.local", passwordHash: "x", roleId } });
    const customer = await prisma.customer.create({ data: { name: "Aravind Traders" } });
    const headers = [...HEADERS, "Remarks", "Boxes"];
    const first = (await upload(agent, await workbook([shipment({ "AWB Number": "C-1", "Sales Executive": "Ravi Kumar", "Assigned Operator": "Ravi Kumar", Remarks: "Fragile", Boxes: 2 })], { headers, dateCols: [2] }))).body;
    await check(agent, first);
    await agent.post(`${API}/operations/imports/${first.id}/commit`).send({});
    const before = await prisma.shipment.findFirstOrThrow({ where: { awbNumber: "C-1" } });
    expect(before).toMatchObject({ salesExecutiveId: ravi.id, assignedOperatorId: ravi.id, customerId: customer.id, extra: { Remarks: "Fragile", Boxes: "2" } });

    // The operator and one extra column change; Boxes is left empty and Remarks is the same
    const next = (await upload(agent, await workbook([shipment({ "AWB Number": "C-1", "Sales Executive": "Ravi Kumar", "Assigned Operator": "Anu Thomas", Remarks: "Fragile", Boxes: null, Seal: "S-9" })], { headers: [...headers, "Seal"], dateCols: [2] }))).body;
    const checked = await check(agent, next, "update");
    expect(checked.body.totals).toMatchObject({ update: 1, changes: 2 });
    await agent.post(`${API}/operations/imports/${next.id}/commit`).send({});
    const after = await prisma.shipment.findFirstOrThrow({ where: { awbNumber: "C-1" } });
    expect(after).toMatchObject({
      assignedOperator: "Anu Thomas", assignedOperatorId: anu.id, // changed, and linked again
      salesExecutive: "Ravi Kumar", salesExecutiveId: ravi.id, customerId: customer.id, // unchanged links kept
      extra: { Remarks: "Fragile", Boxes: "2", Seal: "S-9" }, // a new extra column added, an empty one kept
      version: 2, importId: next.id, updatedById: user.id,
    });
    // Every other column exactly as before
    const same = (s: typeof before) => SHIPMENT_FIELDS.filter((f) => f.key !== "assignedOperator").map((f) => String(s[f.key as keyof typeof s]));
    expect(same(after)).toEqual(same(before));
    expect(after.createdAt).toEqual(before.createdAt);
    expect((after.source as Record<string, unknown>)["Assigned Operator"]).toBe("Anu Thomas"); // the latest file row
  });

  it("uses the CRM's spelling of known values and points out new ones; attention rows can be left out", async () => {
    const { agent } = await signedIn(["operations"]);
    await prisma.customer.create({ data: { name: "Aravind Traders" } }); // the base row's customer
    const seed = (await upload(agent, await workbook([shipment({ "AWB Number": "K-1", "Shipment Status": "Delivered" })]))).body;
    await check(agent, seed);
    await agent.post(`${API}/operations/imports/${seed.id}/commit`).send({});

    const next = (await upload(agent, await workbook([shipment({ "AWB Number": "K-2", "Shipment Status": "delivered" }), shipment({ "AWB Number": "K-3", "Shipment Status": "Lost in transit" })]))).body;
    const checked = await check(agent, next);
    expect(checked.body.totals).toMatchObject({ valid: 1, attention: 1, newValues: { shipmentStatus: { "Lost in transit": 1 } } });
    const done = await agent.post(`${API}/operations/imports/${next.id}/commit`).send({ includeAttention: false });
    expect(done.body.totals).toMatchObject({ created: 1, skipped: 1 });
    expect((await prisma.shipment.findFirstOrThrow({ where: { awbNumber: "K-2" } })).shipmentStatus).toBe("Delivered");
    expect(await prisma.shipment.findFirst({ where: { awbNumber: "K-3" } })).toBeNull();
  });

  it("remembers an approved mapping for workbooks with the same columns, and spots a file imported before", async () => {
    const { agent } = await signedIn(["operations"]);
    const bytes = await workbook([shipment()], { headers: [...HEADERS, "Remarks"] });
    const imp = (await upload(agent, bytes)).body;
    const mapping = [...imp.mapping.slice(0, -1), "skip"];
    await check(agent, { ...imp, mapping }, "add", { matchKey: "awbNo" });
    await agent.post(`${API}/operations/imports/${imp.id}/commit`).send({});

    const again = (await upload(agent, bytes)).body;
    expect(again).toMatchObject({ savedMapping: true, matchKey: "awbNo", mapping, sameFile: { id: imp.id } });
  });

  it("writes an error report with each problem row's original cells and the reasons", async () => {
    const { agent } = await signedIn(["operations"]);
    await prisma.customer.create({ data: { name: "Aravind Traders" } }); // the base row's customer
    const imp = (await upload(agent, await workbook([shipment({ "AWB Number": "R-1" }), shipment({ "AWB Number": "R-2", "Weight/KG": "heavy" })]))).body;
    await check(agent, imp);
    const res = await agent.get(`${API}/operations/imports/${imp.id}/report`).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    // Named, and dated inside, with the time the workbook was uploaded: the report is about that upload
    const uploadedAt = (await prisma.shipmentImport.findUniqueOrThrow({ where: { id: imp.id } })).createdAt;
    expect(res.headers["content-disposition"]).toContain(`-error-report_${istStamp(uploadedAt)}.xlsx"`);
    const props = new ExcelJS.Workbook();
    await props.xlsx.load(res.body as unknown as ArrayBuffer);
    expect([props.creator, Math.floor(props.created.getTime() / 1000)]).toEqual(["MCL CRM", Math.floor(uploadedAt.getTime() / 1000)]);
    const [head, row] = await sheetRows(res.body);
    expect(head!.slice(0, 4)).toEqual(["Excel row", "Result", "Problems", "AWB Number"]);
    expect(row!.slice(0, 2)).toEqual([3, "Will not import: needs fixing"]);
    expect(String(row![2])).toContain("“heavy” isn't a weight in kg");
    expect(row![3]).toBe("R-2");
  });

  it("lists, searches, filters and exports shipments; editing keeps the imported source and is audited", async () => {
    const { agent } = await signedIn(["operations"]);
    const imp = (await upload(agent, await workbook([
      shipment({ "AWB Number": "L-1", Destination: "Qatar", "Booking Date": "01/11/2026" }),
      shipment({ "AWB Number": "L-2", Destination: "Oman", "Booking Date": "05/11/2026", "Shipment Status": "Delivered" }),
    ], { headers: [...HEADERS, "Remarks"] }))).body;
    await check(agent, imp);
    await agent.post(`${API}/operations/imports/${imp.id}/commit`).send({});

    const list = (q: string) => agent.get(`${API}/operations/shipments?${q}`).then((r) => r.body);
    expect((await list("")).items.map((s: { awbNumber: string }) => s.awbNumber)).toEqual(["L-2", "L-1"]); // newest booking first
    expect((await list("q=l-1")).total).toBe(1);
    expect((await list("destination=Oman")).items[0].awbNumber).toBe("L-2");
    expect((await list("bookingFrom=2026-11-02&bookingTo=2026-11-30")).total).toBe(1);
    expect((await list(`importId=${imp.id}`)).total).toBe(2);
    const options = (await agent.get(`${API}/operations/shipments/options`)).body;
    expect(options.destination).toEqual(["Oman", "Qatar"]);
    expect(options.shipmentStatus).toEqual(["Delivered", "In Transit"]);

    const exported = await agent.get(`${API}/operations/shipments/export?shipmentStatus=Delivered`).buffer(true).parse(binary);
    const sheet = await sheetRows(exported.body);
    expect(sheet[0]).toEqual(HEADERS);
    expect(sheet).toHaveLength(2);
    expect(sheet[1]![0]).toBe("L-2");

    const s = (await list("q=L-1")).items[0];
    const edited = await agent.patch(`${API}/operations/shipments/${s.id}`).send({ version: s.version, fields: { shipmentStatus: "Delivered", weightKg: "4.25" }, extra: { Remarks: "Call first" } });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ shipmentStatus: "Delivered", weightKg: 4.25, version: 2, extra: { Remarks: "Call first" } });
    const detail = (await agent.get(`${API}/operations/shipments/${s.id}`)).body;
    expect(detail.source["Shipment Status"]).toBe("In Transit"); // the imported row as it was
    expect(await prisma.auditLog.count({ where: { action: "shipment_updated", entityId: s.id } })).toBe(1);
    // A stale version, a duplicate AWB and an invalid value are refused
    expect((await agent.patch(`${API}/operations/shipments/${s.id}`).send({ version: 1, fields: { status: "x" } })).status).toBe(409);
    expect((await agent.patch(`${API}/operations/shipments/${s.id}`).send({ version: 2, fields: { awbNumber: "L-2" } })).body.error.code).toBe("DUPLICATE_SHIPMENT");
    expect((await agent.patch(`${API}/operations/shipments/${s.id}`).send({ version: 2, fields: { bookingDate: "30/02/2026" } })).body.error.fields.bookingDate).toContain("isn't a date");
  });

  it("cancels an upload, removing its staged rows", async () => {
    const { agent } = await signedIn(["operations"]);
    const imp = (await upload(agent, await workbook([shipment()]))).body;
    expect((await agent.post(`${API}/operations/imports/${imp.id}/cancel`)).status).toBe(204);
    expect(await prisma.shipmentImportRow.count({ where: { importId: imp.id } })).toBe(0);
    expect((await check(agent, imp)).body.error.code).toBe("IMPORT_CANCELLED");
  });
});
