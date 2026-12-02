import { randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import type { Prisma } from "../../generated/prisma/client.ts";
import { Branch, DimensionUnit } from "../../generated/prisma/enums.ts";
import { audit } from "../../lib/audit.ts";
import { AppError, invalid, notFound } from "../../lib/errors.ts";
import { addDays, dateOnly, parseDateOnly, todayIST } from "../../lib/format.ts";
import { blankToNull, dateOnlyStr, idParam, listOf, optText, pageQuery, paged, searchQ } from "../../lib/http.ts";
import { notify, type Say } from "../../lib/notify.ts";
import { prisma } from "../../lib/prisma.ts";
import { me, requirePermission } from "../../middleware/auth.ts";

// Operations → Internal Transfers: parcels sent from one branch to the other (Kochi ↔ Kozhikode).
//  - "transfers": see every transfer (both branches) and open one;
//  - "transfers_create": dispatch from one's own branch (the user's branch, set in Users; "all": either);
//  - "transfers_accept": accept, or reject / flag a discrepancy, on transfers arriving at one's own branch.
// A dispatch tells the destination branch (lib/notify.ts: its users holding "transfers", and those with "all"); an
// acceptance or rejection tells the sender and the source branch.

export const BRANCH_LABEL: Record<Branch, string> = { kochi: "Kochi", kozhikode: "Kozhikode" };
const BRANCHES = Object.values(Branch);
/** The branches the signed-in user works at: theirs, both ("all"), or none. */
const branchesOf = (req: Request): Branch[] => {
  const b = me(req).branch;
  return b === "all" ? BRANCHES : b ? [b] : [];
};

const shipmentSelect = { id: true, awbNumber: true, awbNo: true, customerName: true, destination: true } satisfies Prisma.ShipmentSelect;
const toShipmentRef = (s: Prisma.ShipmentGetPayload<{ select: typeof shipmentSelect }>) => ({ id: s.id, awb: s.awbNumber ?? s.awbNo, customerName: s.customerName, destination: s.destination });
const include = {
  createdBy: { select: { id: true, name: true } },
  assignedTo: { select: { id: true, name: true } },
  receivedBy: { select: { id: true, name: true } },
  shipments: { select: { shipment: { select: shipmentSelect } } },
} satisfies Prisma.TransferInclude;
type Row = Prisma.TransferGetPayload<{ include: typeof include }>;

const num = (d: Prisma.Decimal | null) => (d == null ? null : Number(d));
const toTransfer = (t: Row, req: Request) => ({
  id: t.id,
  code: t.code,
  fromBranch: t.fromBranch,
  toBranch: t.toBranch,
  transferDate: t.transferDate,
  expectedDelivery: t.expectedDelivery && dateOnly(t.expectedDelivery),
  carrier: t.carrier,
  reference: t.reference,
  description: t.description,
  quantity: t.quantity,
  weightKg: Number(t.weightKg),
  dimensions:
    t.dimensionLength && t.dimensionWidth && t.dimensionHeight && t.dimensionUnit
      ? { length: num(t.dimensionLength), width: num(t.dimensionWidth), height: num(t.dimensionHeight), unit: t.dimensionUnit }
      : null,
  remarks: t.remarks,
  status: t.status,
  receivedQuantity: t.receivedQuantity,
  receiptNote: t.receiptNote,
  createdBy: t.createdBy,
  createdAt: t.createdAt,
  assignedTo: t.assignedTo,
  receivedBy: t.receivedBy,
  receivedAt: t.receivedAt,
  shipments: t.shipments.map((s) => toShipmentRef(s.shipment)),
  // Whether the reader may accept / reject it now: still in transit, arriving at their branch, and they hold the right
  canAccept: t.status === "in_transit" && req.auth!.permissions.has("transfers_accept") && branchesOf(req).includes(t.toBranch),
});

// ---------- validation ----------
const pattern = (re: RegExp, message: string) => z.union([z.number(), z.string().trim()]).transform(String).pipe(z.string().regex(re, message));
const pieces = pattern(/^[1-9]\d{0,5}$/, "Enter a whole number of 1 or more").transform(Number);
const weight = pattern(/^\d{1,7}(\.\d{1,3})?$/, "Enter the weight in kg, with at most 3 decimals").refine((v) => Number(v) > 0, "Enter a weight above 0");
const size = pattern(/^\d{1,6}(\.\d{1,2})?$/, "Enter a size, with at most 2 decimals").refine((v) => Number(v) > 0, "Enter a size above 0");
const branch = z.enum(Branch, "Choose Kochi or Kozhikode");

const createBody = z
  .object({
    fromBranch: branch,
    toBranch: branch,
    transferDate: z.iso.datetime({ offset: true, message: "Enter the date and time it was dispatched" }).optional(),
    expectedDelivery: blankToNull(dateOnlyStr).optional(),
    carrier: optText(80),
    reference: optText(80),
    shipmentIds: z.array(z.uuid()).max(50, "Link at most 50 shipments").default([]),
    assignedToId: blankToNull(z.uuid("Choose someone from the list")).optional(),
    description: optText(500),
    quantity: pieces,
    weightKg: weight,
    dimensions: z.object({ length: size, width: size, height: size, unit: z.enum(DimensionUnit, "Choose cm or in") }).strict().nullable().optional(),
    remarks: optText(1000),
  })
  .strict();

const pluralBoxes = (n: number) => `${n} ${n === 1 ? "box" : "boxes"}`;
/** Midnight in India on `day` (YYYY-MM-DD): the date filters are the days people see. */
const istStart = (day: string) => new Date(`${day}T00:00:00+05:30`);

export const transfersRouter = Router();

// ---------- list: tabs, branch and date filters, search; counts for the summary cards ----------
const listQuery = pageQuery.extend({
  tab: z.enum(["all", "incoming", "outgoing", "completed"]).default("all"),
  branch: branch.optional(),
  from: dateOnlyStr.optional(),
  to: dateOnlyStr.optional(),
  q: searchQ,
});
type ListQuery = z.infer<typeof listQuery>;

/**
 * Incoming / Outgoing: in transit to / from the chosen branch (the Warehouse filter), else the user's own branches.
 * All / Completed: every transfer (accepted ones), narrowed to the chosen branch when one is picked.
 */
function tabWhere(req: Request, q: ListQuery, tab: ListQuery["tab"]): Prisma.TransferWhereInput {
  const contains = { contains: q.q, mode: "insensitive" } as const;
  const base: Prisma.TransferWhereInput[] = [
    ...(q.from || q.to ? [{ transferDate: { ...(q.from && { gte: istStart(q.from) }), ...(q.to && { lt: istStart(addDays(q.to, 1)) }) } }] : []),
    ...(q.q ? [{ OR: [{ code: contains }, { reference: contains }, { carrier: contains }, { description: contains }] }] : []),
  ];
  const mine = q.branch ? [q.branch] : branchesOf(req);
  const either = q.branch ? [{ OR: [{ fromBranch: q.branch }, { toBranch: q.branch }] }] : [];
  const tabs: Record<ListQuery["tab"], Prisma.TransferWhereInput[]> = {
    all: either,
    incoming: [{ status: "in_transit", toBranch: { in: mine } }],
    outgoing: [{ status: "in_transit", fromBranch: { in: mine } }],
    completed: [{ status: "accepted" }, ...either],
  };
  return { AND: [...base, ...tabs[tab]] };
}

transfersRouter.get("/operations/transfers", requirePermission("transfers"), async (req, res) => {
  const q = listQuery.parse(req.query);
  const where = tabWhere(req, q, q.tab);
  const count = (tab: ListQuery["tab"]) => prisma.transfer.count({ where: tabWhere(req, q, tab) });
  const [rows, total, all, incoming, outgoing, completed] = await Promise.all([
    prisma.transfer.findMany({ where, include, orderBy: [{ transferDate: "desc" }, { createdAt: "desc" }, { id: "asc" }], ...paged(q) }),
    prisma.transfer.count({ where }),
    count("all"),
    count("incoming"),
    count("outgoing"),
    count("completed"),
  ]);
  res.json({ ...listOf(rows.map((t) => toTransfer(t, req)), q, total), counts: { all, incoming, outgoing, completed } });
});

// Shipments to link to a new transfer (the newest, or those matching an AWB / forwarding no. / customer name).
transfersRouter.get("/operations/transfers/shipment-options", requirePermission("transfers_create"), async (req, res) => {
  const { q } = z.object({ q: searchQ }).parse(req.query);
  const contains = { contains: q, mode: "insensitive" } as const;
  const rows = await prisma.shipment.findMany({
    where: q ? { OR: [{ awbNumber: contains }, { awbNo: contains }, { forwardingNo: contains }, { customerName: contains }] } : {},
    select: shipmentSelect,
    orderBy: [{ bookingDate: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }, { id: "asc" }],
    take: 30,
  });
  res.json({ items: rows.map(toShipmentRef) });
});

/** Who a transfer to `branch` can be assigned to: active users there (or with both branches) who can accept transfers. */
const assignableAt = (branch: Branch) =>
  ({ status: "active", branch: { in: [branch, "all"] }, role: { permissions: { some: { permissionCode: "transfers_accept" } } } }) satisfies Prisma.UserWhereInput;

// The Assign To list of the Create form, for the destination branch.
transfersRouter.get("/operations/transfers/assignees", requirePermission("transfers_create"), async (req, res) => {
  const q = z.object({ branch }).parse(req.query);
  const users = await prisma.user.findMany({ where: assignableAt(q.branch), select: { id: true, name: true, branch: true }, orderBy: [{ name: "asc" }, { id: "asc" }] });
  res.json({ items: users });
});

transfersRouter.get("/operations/transfers/:id", requirePermission("transfers"), async (req, res) => {
  const t = await prisma.transfer.findUnique({ where: { id: idParam(req) }, include });
  if (!t) throw notFound("Transfer");
  res.json(toTransfer(t, req));
});

// ---------- dispatch ----------
transfersRouter.post("/operations/transfers", requirePermission("transfers_create"), async (req, res) => {
  const body = createBody.parse(req.body);
  const user = me(req);
  if (body.toBranch === body.fromBranch) throw invalid({ toBranch: "Choose the other branch: a transfer goes from one branch to the other" });
  if (!branchesOf(req).includes(body.fromBranch))
    throw new AppError(
      403,
      "NOT_YOUR_BRANCH",
      user.branch ? `You can only dispatch transfers from ${BRANCH_LABEL[user.branch as Branch]}.` : "Your account has no branch yet. Ask an administrator to set one in Users.",
    );
  const transferDate = body.transferDate ? new Date(body.transferDate) : new Date();
  if (transferDate.getTime() > Date.now() + 5 * 60_000) throw invalid({ transferDate: "The dispatch time can't be in the future" });
  if (body.expectedDelivery && body.expectedDelivery < todayIST(transferDate)) throw invalid({ expectedDelivery: "Can't be before the transfer date" });
  const shipmentIds = [...new Set(body.shipmentIds)];
  if (shipmentIds.length && (await prisma.shipment.count({ where: { id: { in: shipmentIds } } })) !== shipmentIds.length)
    throw invalid({ shipmentIds: "Some of these shipments no longer exist. Pick them again." });
  if (body.assignedToId && !(await prisma.user.count({ where: { id: body.assignedToId, ...assignableAt(body.toBranch) } })))
    throw invalid({ assignedToId: `Choose someone at ${BRANCH_LABEL[body.toBranch]} who can accept transfers` });

  const d = body.dimensions;
  const id = randomUUID();
  const data = {
    fromBranch: body.fromBranch,
    toBranch: body.toBranch,
    transferDate,
    expectedDelivery: body.expectedDelivery ? parseDateOnly(body.expectedDelivery) : null,
    carrier: body.carrier ?? null,
    reference: body.reference ?? null,
    description: body.description ?? null,
    quantity: body.quantity,
    weightKg: body.weightKg,
    dimensionLength: d?.length ?? null,
    dimensionWidth: d?.width ?? null,
    dimensionHeight: d?.height ?? null,
    dimensionUnit: d?.unit ?? null,
    remarks: body.remarks ?? null,
    assignedToId: body.assignedToId ?? null,
  };
  // The transfer, its shipments and the audit row commit together.
  const [t] = await prisma.$transaction([
    prisma.transfer.create({ data: { id, ...data, createdById: user.id, shipments: { create: shipmentIds.map((shipmentId) => ({ shipmentId })) } }, include }),
    audit(prisma, { actorId: user.id, action: "transfer_created", entityType: "transfer", entityId: id, after: { ...data, transferDate: transferDate.toISOString(), expectedDelivery: body.expectedDelivery ?? null, shipmentIds }, ip: req.ip }),
  ]);
  // Everyone at the destination branch is told, and who it is assigned to; the assignee gets it as their own.
  const detail = `From ${BRANCH_LABEL[t.fromBranch]} to ${BRANCH_LABEL[t.toBranch]} · ${pluralBoxes(t.quantity)}, ${Number(t.weightKg)} kg · dispatched by ${user.name}`;
  void notify({
    key: `transfer_created:${id}`,
    actorId: user.id,
    subject: { kind: "transfer", id, label: t.code, holderId: null },
    people: [{ id: t.assignedToId, say: { what: "Transfer assigned to you", detail } }],
    branch: { name: t.toBranch, say: { what: "New incoming transfer", detail: t.assignedTo ? `${detail} · assigned to ${t.assignedTo.name}` : detail } },
  });
  res.status(201).json(toTransfer(t, req));
});

// ---------- receive: accept, or reject / flag a discrepancy (destination branch only, while in transit) ----------
const acceptBody = z.object({ receivedQuantity: pattern(/^\d{1,6}$/, "Enter the number of boxes received").transform(Number).optional(), note: optText(1000) }).strict();
const rejectBody = z
  .object({ receivedQuantity: pattern(/^\d{1,6}$/, "Enter the number of boxes received").transform(Number).optional(), reason: z.string().trim().min(1, "Say why it is rejected or what was wrong").max(1000) })
  .strict();

async function receive(req: Request, outcome: "accepted" | "rejected", receivedQuantity: number | undefined, note: string | null) {
  const id = idParam(req);
  const user = me(req);
  const t = await prisma.transfer.findUnique({ where: { id }, select: { id: true, code: true, status: true, fromBranch: true, toBranch: true, quantity: true, createdById: true } });
  if (!t) throw notFound("Transfer");
  if (!branchesOf(req).includes(t.toBranch)) throw new AppError(403, "NOT_YOUR_BRANCH", `Only ${BRANCH_LABEL[t.toBranch]} can receive this transfer.`);
  const closed = () => new AppError(409, "TRANSFER_CLOSED", `${t.code} has already been ${t.status === "rejected" ? "rejected" : "accepted"}. Reload to see it.`);
  if (t.status !== "in_transit") throw closed();
  const received = receivedQuantity ?? (outcome === "accepted" ? t.quantity : null);
  if (outcome === "accepted" && received !== t.quantity && !note) throw invalid({ note: `Say what was different: ${received} of ${t.quantity} received` });

  const receivedAt = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    // Only while still in transit: of two people receiving it at once, one wins and the other is told.
    const { count } = await tx.transfer.updateMany({
      where: { id, status: "in_transit" },
      data: { status: outcome, receivedQuantity: received, receiptNote: note, receivedById: user.id, receivedAt },
    });
    if (!count) throw closed();
    await audit(tx, { actorId: user.id, action: `transfer_${outcome}`, entityType: "transfer", entityId: id, before: { status: "in_transit" }, after: { status: outcome, receivedQuantity: received, receiptNote: note }, ip: req.ip });
    return tx.transfer.findUniqueOrThrow({ where: { id }, include });
  });
  const at = `At ${BRANCH_LABEL[t.toBranch]} by ${user.name}`;
  const say: Say =
    outcome === "accepted"
      ? { what: "Transfer accepted", detail: `${at} · ${received} of ${pluralBoxes(t.quantity)} received` }
      : { what: "Transfer rejected", detail: `${at}: ${note}` };
  void notify({ key: `transfer_${outcome}:${id}`, actorId: user.id, subject: { kind: "transfer", id, label: t.code, holderId: null }, people: [{ id: t.createdById, say }], branch: { name: t.fromBranch, say } });
  return toTransfer(updated, req);
}

transfersRouter.post("/operations/transfers/:id/accept", requirePermission("transfers_accept"), async (req, res) => {
  const body = acceptBody.parse(req.body ?? {});
  res.json(await receive(req, "accepted", body.receivedQuantity, body.note ?? null));
});

transfersRouter.post("/operations/transfers/:id/reject", requirePermission("transfers_accept"), async (req, res) => {
  const body = rejectBody.parse(req.body ?? {});
  res.json(await receive(req, "rejected", body.receivedQuantity, body.reason));
});
