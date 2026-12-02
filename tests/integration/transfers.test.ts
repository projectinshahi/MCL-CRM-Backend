import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { notificationsSettled } from "../../src/lib/notify.ts";
import type { PermissionCode } from "../../src/lib/permissions.ts";
import { API, hasDb, login, prisma, resetDb, signedIn } from "../helpers.ts";

// Operations → Internal Transfers (src/modules/operations/transfers.ts).
const VIEW: PermissionCode[] = ["transfers", "notifications"];
const SEND: PermissionCode[] = ["transfers", "transfers_create", "notifications"];
const RECEIVE: PermissionCode[] = ["transfers", "transfers_accept", "notifications"];
type Branch = "kochi" | "kozhikode" | "all" | null;

async function person(perms: PermissionCode[], branch: Branch, name?: string) {
  const u = await signedIn(perms, { name });
  if (branch) await prisma.user.update({ where: { id: u.user.id }, data: { branch } });
  return u;
}
type Person = Awaited<ReturnType<typeof person>>;
const parcel = (over: Record<string, unknown> = {}) => ({ fromBranch: "kochi", toBranch: "kozhikode", quantity: 5, weightKg: "12.5", carrier: "Internal Fleet", reference: "KL-07-AB-1234", description: "Documents", ...over });
const send = (who: Person, over: Record<string, unknown> = {}) => who.agent.post(`${API}/operations/transfers`).send(parcel(over));

async function inbox(who: Person) {
  await notificationsSettled();
  const res = await who.agent.get(`${API}/notifications`).query({ pageSize: 100 });
  expect(res.status).toBe(200);
  return (res.body.items as { title: string; detail: string | null; link: string | null }[]).map(({ title, detail, link }) => ({ title, detail, link }));
}

describe.skipIf(!hasDb)("internal transfers", () => {
  beforeEach(async () => {
    await resetDb();
    await prisma.$executeRawUnsafe(`ALTER SEQUENCE "transfer_code_seq" RESTART WITH 1`); // codes from TRF-0001 in each test
  });

  it("without Internal Transfers access every endpoint answers 403; viewing alone can't dispatch or accept", async () => {
    const outsider = await person(["operations", "notifications"], "kochi");
    const id = randomUUID();
    for (const res of [
      await outsider.agent.get(`${API}/operations/transfers`),
      await outsider.agent.get(`${API}/operations/transfers/${id}`),
      await outsider.agent.get(`${API}/operations/transfers/shipment-options`),
      await send(outsider),
      await outsider.agent.post(`${API}/operations/transfers/${id}/accept`).send({}),
      await outsider.agent.post(`${API}/operations/transfers/${id}/reject`).send({ reason: "x" }),
    ])
      expect(res.status).toBe(403);
    const viewer = await person(VIEW, "kozhikode");
    expect((await viewer.agent.get(`${API}/operations/transfers`)).status).toBe(200);
    expect((await send(viewer, { fromBranch: "kozhikode", toBranch: "kochi" })).status).toBe(403);
    expect((await viewer.agent.post(`${API}/operations/transfers/${id}/accept`).send({})).status).toBe(403);
  });

  it("a Kochi sender dispatches to Kozhikode: TRF codes in order, and every Kozhikode (or All) transfers user is told", async () => {
    const sender = await person(SEND, "kochi", "Anu Kochi");
    const kzReceiver = await person(RECEIVE, "kozhikode");
    const kzViewer = await person(VIEW, "kozhikode");
    const manager = await person([...RECEIVE, "transfers_create"], "all");
    const kzNoAccess = await person(["notifications"], "kozhikode");
    const kochiColleague = await person(RECEIVE, "kochi");
    const noBranch = await person(VIEW, null);

    const res = await send(sender, { remarks: "Fragile" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ code: "TRF-0001", fromBranch: "kochi", toBranch: "kozhikode", status: "in_transit", quantity: 5, weightKg: 12.5, carrier: "Internal Fleet", reference: "KL-07-AB-1234", remarks: "Fragile", createdBy: { name: "Anu Kochi" }, receivedBy: null, canAccept: false });
    expect((await send(sender)).body.code).toBe("TRF-0002");

    const told = { title: "New incoming transfer: TRF-0001", detail: "From Kochi to Kozhikode · 5 boxes, 12.5 kg · dispatched by Anu Kochi", link: `/operations/transfers/${res.body.id}` };
    for (const who of [kzReceiver, kzViewer, manager]) expect(await inbox(who)).toContainEqual(told);
    for (const who of [sender, kochiColleague, noBranch]) expect(await inbox(who)).toEqual([]);
    expect(await prisma.notification.count({ where: { userId: kzNoAccess.user.id } })).toBe(0);
    // The receiver sees the Accept action; the audit trail has the dispatch
    expect((await kzReceiver.agent.get(`${API}/operations/transfers/${res.body.id}`)).body.canAccept).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: "transfer_created", entityId: res.body.id, actorId: sender.user.id } })).toBe(1);
  });

  it("dispatch rules: other branch, own branch only, sizes, dates and linked shipments", async () => {
    const sender = await person(SEND, "kochi");
    const fields = async (over: Record<string, unknown>) => {
      const r = await send(sender, over);
      expect(r.status).toBe(422);
      return Object.keys(r.body.error.fields);
    };
    expect(await fields({ toBranch: "kochi" })).toEqual(["toBranch"]);
    expect(await fields({ quantity: 0 })).toEqual(["quantity"]);
    expect(await fields({ weightKg: "0" })).toEqual(["weightKg"]);
    expect(await fields({ dimensions: { length: 10, width: 20, unit: "cm" } })).toEqual(["dimensions.height"]);
    expect(await fields({ transferDate: "2026-11-30T10:00:00+05:30", expectedDelivery: "2026-11-29" })).toEqual(["expectedDelivery"]);
    expect(await fields({ transferDate: new Date(Date.now() + 86_400_000).toISOString() })).toEqual(["transferDate"]);
    expect(await fields({ shipmentIds: [randomUUID()] })).toEqual(["shipmentIds"]);

    const fromOther = await send(sender, { fromBranch: "kozhikode", toBranch: "kochi" });
    expect(fromOther.status).toBe(403);
    expect(fromOther.body.error.code).toBe("NOT_YOUR_BRANCH");
    expect((await send(await person(SEND, null))).status).toBe(403);

    const shipment = await prisma.shipment.create({ data: { awbNumber: "AWB-778", customerName: "Malabar Spices", createdById: sender.user.id } });
    const options = await sender.agent.get(`${API}/operations/transfers/shipment-options`).query({ q: "778" });
    expect(options.body.items).toEqual([{ id: shipment.id, awb: "AWB-778", customerName: "Malabar Spices", destination: null }]);
    const ok = await send(sender, { shipmentIds: [shipment.id], dimensions: { length: 40, width: 30, height: 20.5, unit: "inch" }, expectedDelivery: "2099-01-01" });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ shipments: [{ awb: "AWB-778" }], dimensions: { length: 40, width: 30, height: 20.5, unit: "inch" }, expectedDelivery: "2099-01-01" });
  });

  it("Assign To: offers the destination branch's receivers; the assignee is told it is theirs", async () => {
    const sender = await person(SEND, "kochi", "Anu");
    const ravi = await person(RECEIVE, "kozhikode", "Ravi");
    const meera = await person(RECEIVE, "kozhikode", "Meera");
    const manager = await person([...RECEIVE, "transfers_create"], "all", "Manager");
    await person(VIEW, "kozhikode", "Viewer"); // can't accept: not offered
    const kochiReceiver = await person(RECEIVE, "kochi", "Kochi Receiver");
    const gone = await person(RECEIVE, "kozhikode", "Gone");
    await prisma.user.update({ where: { id: gone.user.id }, data: { status: "inactive" } });

    const names = async (branch: string) => (await sender.agent.get(`${API}/operations/transfers/assignees`).query({ branch })).body.items.map((u: { name: string }) => u.name);
    expect(await names("kozhikode")).toEqual(["Manager", "Meera", "Ravi"]);
    expect(await names("kochi")).toEqual(["Kochi Receiver", "Manager"]);
    expect((await ravi.agent.get(`${API}/operations/transfers/assignees`).query({ branch: "kozhikode" })).status).toBe(403); // the Create form's list

    const wrong = await send(sender, { assignedToId: kochiReceiver.user.id });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.fields).toEqual({ assignedToId: "Choose someone at Kozhikode who can accept transfers" });
    const ok = await send(sender, { assignedToId: ravi.user.id });
    expect(ok.status).toBe(201);
    expect(ok.body.assignedTo).toEqual({ id: ravi.user.id, name: "Ravi" });
    expect((await send(sender)).body.assignedTo).toBe(null);

    const detail = "From Kochi to Kozhikode · 5 boxes, 12.5 kg · dispatched by Anu";
    const link = `/operations/transfers/${ok.body.id}`;
    // The assignee: theirs. Everyone else at Kozhikode (and All): new incoming, and who it is assigned to.
    expect(await inbox(ravi)).toContainEqual({ title: "Transfer assigned to you: TRF-0001", detail, link });
    expect(await inbox(meera)).toContainEqual({ title: "New incoming transfer: TRF-0001", detail: `${detail} · assigned to Ravi`, link });
    expect(await inbox(manager)).toContainEqual({ title: "New incoming transfer: TRF-0001", detail: `${detail} · assigned to Ravi`, link });
    expect((await inbox(ravi)).filter((n) => n.title.endsWith("TRF-0001"))).toHaveLength(1); // once, as theirs
    // Unassigned (TRF-0002): no "assigned to"
    expect(await inbox(meera)).toContainEqual({ title: "New incoming transfer: TRF-0002", detail, link: expect.stringMatching(/^\/operations\/transfers\//) });

    // And the other way: Kozhikode → Kochi, assigned at Kochi; every Kochi transfers user is told who has it
    const kzSender = await person(SEND, "kozhikode", "Kozhikode Sender");
    const kochiColleague = await person(VIEW, "kochi", "Kochi Colleague");
    const back = await send(kzSender, { fromBranch: "kozhikode", toBranch: "kochi", quantity: 2, weightKg: "3", assignedToId: kochiReceiver.user.id });
    expect(back.status).toBe(201);
    const backDetail = "From Kozhikode to Kochi · 2 boxes, 3 kg · dispatched by Kozhikode Sender";
    const backLink = `/operations/transfers/${back.body.id}`;
    expect(await inbox(kochiReceiver)).toContainEqual({ title: "Transfer assigned to you: TRF-0003", detail: backDetail, link: backLink });
    for (const who of [kochiColleague, sender, manager])
      expect(await inbox(who)).toContainEqual({ title: "New incoming transfer: TRF-0003", detail: `${backDetail} · assigned to Kochi Receiver`, link: backLink });
    expect((await inbox(meera)).map((n) => n.title)).not.toContain("New incoming transfer: TRF-0003");
  });

  it("only the destination branch can accept, once; the sender and the source branch are told", async () => {
    const sender = await person(SEND, "kochi");
    const kochiReceiver = await person(RECEIVE, "kochi");
    const kzViewer = await person(VIEW, "kozhikode");
    const kzReceiver = await person(RECEIVE, "kozhikode", "Ravi Kozhikode");
    const { id } = (await send(sender)).body;

    expect((await kochiReceiver.agent.post(`${API}/operations/transfers/${id}/accept`).send({})).status).toBe(403);
    expect((await kzViewer.agent.post(`${API}/operations/transfers/${id}/accept`).send({})).status).toBe(403);
    const ok = await kzReceiver.agent.post(`${API}/operations/transfers/${id}/accept`).send({ note: "All boxes sealed" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: "accepted", receivedQuantity: 5, receiptNote: "All boxes sealed", receivedBy: { name: "Ravi Kozhikode" }, canAccept: false });
    expect(ok.body.receivedAt).toBeTruthy();
    expect((await kzReceiver.agent.post(`${API}/operations/transfers/${id}/accept`).send({})).status).toBe(409);
    expect((await kzReceiver.agent.post(`${API}/operations/transfers/${id}/reject`).send({ reason: "late" })).status).toBe(409);

    const told = { title: "Transfer accepted: TRF-0001", detail: "At Kozhikode by Ravi Kozhikode · 5 of 5 boxes received", link: `/operations/transfers/${id}` };
    expect(await inbox(sender)).toContainEqual(told);
    expect(await inbox(kochiReceiver)).toContainEqual(told);
    expect((await inbox(kzViewer)).map((n) => n.title)).not.toContain(told.title);
    expect(await prisma.auditLog.count({ where: { action: "transfer_accepted", entityId: id } })).toBe(1);
  });

  it("a short delivery needs a note; rejecting needs a reason and tells the sender", async () => {
    const sender = await person(SEND, "kochi");
    const receiver = await person(RECEIVE, "kozhikode", "Ravi");
    const { id } = (await send(sender)).body;
    const short = await receiver.agent.post(`${API}/operations/transfers/${id}/accept`).send({ receivedQuantity: 4 });
    expect(short.status).toBe(422);
    expect(Object.keys(short.body.error.fields)).toEqual(["note"]);
    const noReason = await receiver.agent.post(`${API}/operations/transfers/${id}/reject`).send({ reason: " " });
    expect(Object.keys(noReason.body.error.fields)).toEqual(["reason"]);
    const rejected = await receiver.agent.post(`${API}/operations/transfers/${id}/reject`).send({ receivedQuantity: 3, reason: "Two boxes missing" });
    expect(rejected.body).toMatchObject({ status: "rejected", receivedQuantity: 3, receiptNote: "Two boxes missing", receivedBy: { name: "Ravi" } });
    expect(await inbox(sender)).toContainEqual({ title: "Transfer rejected: TRF-0001", detail: "At Kozhikode by Ravi: Two boxes missing", link: `/operations/transfers/${id}` });
  });

  it("tabs: incoming / outgoing for one's branch (or the chosen one), completed, all; with counts and search", async () => {
    const kochi = await person([...SEND, "transfers_accept"], "kochi");
    const kz = await person([...SEND, "transfers_accept"], "kozhikode");
    const manager = await person(VIEW, "all");
    const a = (await send(kochi)).body;
    await send(kochi, { reference: "VAN-22" });
    await send(kz, { fromBranch: "kozhikode", toBranch: "kochi" });
    await kz.agent.post(`${API}/operations/transfers/${a.id}/accept`).send({});

    const list = async (who: Person, query: Record<string, string> = {}) => (await who.agent.get(`${API}/operations/transfers`).query(query)).body;
    expect((await list(kz)).counts).toEqual({ all: 3, incoming: 1, outgoing: 1, completed: 1 });
    expect((await list(kochi)).counts).toEqual({ all: 3, incoming: 1, outgoing: 1, completed: 1 });
    expect((await list(kz, { tab: "completed" })).items.map((t: { code: string }) => t.code)).toEqual(["TRF-0001"]);
    expect((await list(manager)).counts).toEqual({ all: 3, incoming: 2, outgoing: 2, completed: 1 });
    expect((await list(manager, { tab: "incoming", branch: "kochi" })).items.map((t: { code: string }) => t.code)).toEqual(["TRF-0003"]);
    expect((await list(manager, { q: "van-22" })).items.map((t: { code: string }) => t.code)).toEqual(["TRF-0002"]);
    expect((await list(manager, { from: "2000-01-01", to: "2000-01-02" })).total).toBe(0);
  });

  it("users: an administrator sets someone's branch, and /auth/me reports it", async () => {
    const admin = await signedIn(["users"]);
    const staff = await person(VIEW, null);
    const bad = await admin.agent.patch(`${API}/users/${staff.user.id}`).send({ branch: "mumbai" });
    expect(bad.status).toBe(422);
    const ok = await admin.agent.patch(`${API}/users/${staff.user.id}`).send({ branch: "kozhikode" });
    expect(ok.body.branch).toBe("kozhikode");
    expect((await staff.agent.get(`${API}/auth/me`)).body.user.branch).toBe("kozhikode");
    expect((await admin.agent.patch(`${API}/users/${staff.user.id}`).send({ branch: "" })).body.branch).toBe(null);
    const fresh = await login(staff.email);
    expect((await fresh.get(`${API}/auth/me`)).body.user.branch).toBe(null);
  });
});
