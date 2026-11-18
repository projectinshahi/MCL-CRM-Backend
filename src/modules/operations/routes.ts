import { Router } from "express";
import { z } from "zod";
import { Prisma } from "../../generated/prisma/client.ts";
import { audit } from "../../lib/audit.ts";
import { inBatches } from "../../lib/csv.ts";
import { AppError, invalid, notFound } from "../../lib/errors.ts";
import { addSheet, sendXlsx } from "../../lib/excel.ts";
import { dateOnly, parseDateOnly } from "../../lib/format.ts";
import { dateOnlyStr, idParam, listOf, pageQuery, paged, searchQ } from "../../lib/http.ts";
import { prisma } from "../../lib/prisma.ts";
import { me, requirePermission } from "../../middleware/auth.ts";
import { FIELD_KEYS, fieldOf, MATCH_KEYS, nameKey, SHIPMENT_FIELDS, toDate, toId, toText, toWeight, type FieldKey } from "./fields.ts";
import { importsRouter } from "./imports.ts";

// Operations → All Operations: the shipments list (search, filters, Excel export), one shipment, and editing it.
// Everyone with the Operations permission sees every shipment (operations work isn't owned per person).

const include = {
  customer: { select: { id: true, code: true, name: true } },
  salesExecutiveBy: { select: { id: true, name: true } },
  operator: { select: { id: true, name: true } },
} satisfies Prisma.ShipmentInclude;
type Row = Prisma.ShipmentGetPayload<{ include: typeof include }>;

const fieldValue = (s: Row, f: FieldKey) => {
  const v = s[f];
  if (v === null) return null;
  if (v instanceof Date) return dateOnly(v);
  if (typeof v === "object") return Number((v as Prisma.Decimal).toFixed(3)); // weight
  return v;
};

const toShipment = (s: Row) => ({
  id: s.id,
  ...Object.fromEntries(FIELD_KEYS.map((f) => [f, fieldValue(s, f)])),
  extra: s.extra as Record<string, string>,
  customer: s.customer,
  salesExecutiveUser: s.salesExecutiveBy,
  operatorUser: s.operator,
  importId: s.importId,
  version: s.version,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

// The list-like columns the list filters by (each dropdown offers the values the shipments hold)
const FILTERS = ["status", "destination", "serviceType", "shipmentStatus", "pickupStatus", "documentationStatus", "invoice", "payment", "assignedOperator"] as const;
const listFilters = z.object({
  q: searchQ,
  bookingFrom: dateOnlyStr.optional(),
  bookingTo: dateOnlyStr.optional(),
  importId: z.uuid().optional(),
  ...Object.fromEntries(FILTERS.map((f) => [f, z.string().trim().max(200).optional()])),
}) as z.ZodType<{ q?: string; bookingFrom?: string; bookingTo?: string; importId?: string } & Partial<Record<(typeof FILTERS)[number], string>>>;

function filterWhere(f: z.infer<typeof listFilters>): Prisma.ShipmentWhereInput {
  const contains = { contains: f.q, mode: "insensitive" } as const;
  return {
    ...(f.q && { OR: [{ awbNumber: contains }, { awbNo: contains }, { forwardingNo: contains }, { customerName: contains }, { clientName: contains }] }),
    ...((f.bookingFrom || f.bookingTo) && { bookingDate: { ...(f.bookingFrom && { gte: parseDateOnly(f.bookingFrom) }), ...(f.bookingTo && { lte: parseDateOnly(f.bookingTo) }) } }),
    ...Object.fromEntries(FILTERS.filter((k) => f[k]).map((k) => [k, f[k]])),
    importId: f.importId,
  };
}

const ORDER: Prisma.ShipmentOrderByWithRelationInput[] = [{ bookingDate: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }, { id: "asc" }];

export const operationsRouter = Router();
const ops = requirePermission("operations");
operationsRouter.use(importsRouter);

operationsRouter.get("/operations/shipments", ops, async (req, res) => {
  const q = pageQuery.and(listFilters).parse(req.query);
  const where = filterWhere(q);
  const [rows, total] = await Promise.all([prisma.shipment.findMany({ where, include, orderBy: ORDER, ...paged(q) }), prisma.shipment.count({ where })]);
  res.json(listOf(rows.map(toShipment), q, total));
});

/** For the filters: the values each list-like column holds, and the extra columns any shipment has. */
operationsRouter.get("/operations/shipments/options", ops, async (_req, res) => {
  const [values, extra] = await Promise.all([
    prisma.$queryRaw<{ f: string; v: string }[]>`
      ${Prisma.join(
        FILTERS.map((f) => Prisma.sql`(SELECT DISTINCT ${f}::text AS f, ${Prisma.raw(`"${f.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}"`)} AS v FROM shipments WHERE ${Prisma.raw(`"${f.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}"`)} IS NOT NULL ORDER BY v LIMIT 300)`),
        " UNION ALL ",
      )}`,
    prisma.$queryRaw<{ k: string }[]>`SELECT DISTINCT jsonb_object_keys(extra) AS k FROM shipments ORDER BY k LIMIT 200`,
  ]);
  const options = Object.fromEntries(FILTERS.map((f) => [f, values.filter((r) => r.f === f).map((r) => r.v)]));
  res.json({ ...options, extraColumns: extra.map((r) => r.k) });
});

/** Excel export: every shipment matching the search and filters (all pages), the client's columns then the extras. */
operationsRouter.get("/operations/shipments/export", ops, async (req, res) => {
  const q = listFilters.parse(req.query);
  const where = filterWhere(q);
  const extraColumns = (await prisma.$queryRaw<{ k: string }[]>`SELECT DISTINCT jsonb_object_keys(extra) AS k FROM shipments ORDER BY k LIMIT 200`).map((r) => r.k);
  const FORMAT: Partial<Record<string, string>> = { id: "@", phone: "@", date: "dd/mm/yyyy", weight: "0.000" };
  let rows = 0;
  await sendXlsx(res, "shipments", async (wb) => {
    const ws = addSheet(wb, "Shipments", [...SHIPMENT_FIELDS.map((f) => ({ header: f.header, numFmt: FORMAT[f.type] })), ...extraColumns.map((h) => ({ header: h }))]);
    for await (const batch of inBatches((page) => prisma.shipment.findMany({ where, include, orderBy: ORDER, ...page }))) {
      for (const s of batch) {
        const extra = s.extra as Record<string, string>;
        ws.addRow([
          ...SHIPMENT_FIELDS.map((f) => {
            const v = s[f.key];
            if (v === null) return null;
            if (v instanceof Date) return new Date(`${dateOnly(v)}T00:00:00.000Z`);
            if (typeof v === "object") return Number((v as Prisma.Decimal).toFixed(3));
            return v;
          }),
          ...extraColumns.map((h) => extra[h] ?? null),
        ]).commit();
      }
      rows += batch.length;
    }
    ws.commit();
  });
  await audit(prisma, { actorId: me(req).id, action: "shipments_exported", entityType: "shipment", after: { rows, filters: Object.keys(q).filter((k) => q[k as keyof typeof q]) }, ip: req.ip });
});

operationsRouter.get("/operations/shipments/:id", ops, async (req, res) => {
  const s = await prisma.shipment.findUnique({
    where: { id: idParam(req) },
    include: { ...include, lastImport: { select: { id: true, fileName: true, importedAt: true } }, createdBy: { select: { id: true, name: true } }, updatedBy: { select: { id: true, name: true } } },
  });
  if (!s) throw notFound("Shipment");
  res.json({ ...toShipment(s), source: s.source, lastImport: s.lastImport, createdBy: s.createdBy, updatedBy: s.updatedBy });
});

const editBody = z
  .object({
    version: z.number().int().min(1),
    fields: z.partialRecord(z.enum(FIELD_KEYS), z.string().max(2000).nullable()).default({}),
    extra: z.record(z.string().min(1).max(200), z.string().max(2000).nullable()).default({}),
  })
  .strict();

/** A form value for a field: the same rules as the import, except that an empty value clears it. */
function formValue(key: FieldKey, v: string | null) {
  if (v === null || !v.trim()) return { value: null };
  const f = fieldOf(key);
  if (f.type === "id") return toId(v, f.header);
  if (f.type === "date") return toDate(v, f.header);
  if (f.type === "weight") return toWeight(v, f.header);
  return toText(v, f.header, f.type === "phone" ? 40 : f.type === "text" ? 500 : 200);
}

/** Edit: changes only what the form changed; the imported source row is kept as it was. */
operationsRouter.patch("/operations/shipments/:id", ops, async (req, res) => {
  const id = idParam(req);
  const body = editBody.parse(req.body);
  const current = await prisma.shipment.findUnique({ where: { id }, include });
  if (!current) throw notFound("Shipment");
  if (current.version !== body.version) throw new AppError(409, "STALE_SHIPMENT", "Someone changed this shipment meanwhile. Reopen it to see the latest details.");

  const problems: Record<string, string> = {};
  const set: Record<string, string | null> = {};
  for (const [k, raw] of Object.entries(body.fields) as [FieldKey, string | null][]) {
    const r = formValue(k, raw);
    if ("error" in r) problems[k] = r.error;
    else if (r.value !== fieldValue(current, k) && !(k === "weightKg" && r.value !== null && Number(r.value) === fieldValue(current, k))) set[k] = r.value;
  }
  if (Object.keys(problems).length) throw invalid(problems);

  // The identifying columns stay unique among shipments
  for (const k of MATCH_KEYS) {
    if (!set[k]) continue;
    const other = await prisma.shipment.findFirst({ where: { [k]: set[k], id: { not: id } }, select: { id: true } });
    if (other) throw new AppError(409, "DUPLICATE_SHIPMENT", `Another shipment already has ${fieldOf(k).header} “${set[k]}”.`, { [k]: `Another shipment already has this ${fieldOf(k).header}.` });
  }
  const extra = { ...(current.extra as Record<string, string>) };
  const extraBefore: Record<string, string | null> = {};
  for (const [h, v] of Object.entries(body.extra)) {
    const value = v?.trim() || null;
    if ((extra[h] ?? null) === value) continue;
    extraBefore[h] = extra[h] ?? null;
    if (value === null) delete extra[h];
    else extra[h] = value;
  }
  if (!Object.keys(set).length && !Object.keys(extraBefore).length) return void res.json(toShipment(current));

  // A changed name is linked again: to the one CRM record with it, or to none
  const links: Prisma.ShipmentUncheckedUpdateInput = {};
  const users = async (name: string) => (await prisma.user.findMany({ select: { id: true, name: true } })).filter((u) => nameKey(u.name) === nameKey(name));
  if ("customerName" in set) {
    const match = set.customerName ? (await prisma.customer.findMany({ where: { deletedAt: null }, select: { id: true, name: true } })).filter((c) => nameKey(c.name) === nameKey(set.customerName!)) : [];
    links.customerId = match.length === 1 ? match[0]!.id : null;
  }
  if ("salesExecutive" in set) {
    const match = set.salesExecutive ? await users(set.salesExecutive) : [];
    links.salesExecutiveId = match.length === 1 ? match[0]!.id : null;
  }
  if ("assignedOperator" in set) {
    const match = set.assignedOperator ? await users(set.assignedOperator) : [];
    links.assignedOperatorId = match.length === 1 ? match[0]!.id : null;
  }
  const data: Prisma.ShipmentUncheckedUpdateManyInput = {
    ...Object.fromEntries(Object.entries(set).map(([k, v]) => [k, k === "bookingDate" && v ? parseDateOnly(v) : v])),
    ...links,
    ...(Object.keys(extraBefore).length && { extra }),
    updatedById: me(req).id,
    version: { increment: 1 },
  };
  await prisma.$transaction(async (tx) => {
    const r = await tx.shipment.updateMany({ where: { id, version: body.version }, data });
    if (!r.count) throw new AppError(409, "STALE_SHIPMENT", "Someone changed this shipment meanwhile. Reopen it to see the latest details.");
    await audit(tx, {
      actorId: me(req).id,
      action: "shipment_updated",
      entityType: "shipment",
      entityId: id,
      before: { ...Object.fromEntries(Object.keys(set).map((k) => [k, fieldValue(current, k as FieldKey)])), ...(Object.keys(extraBefore).length && { extra: extraBefore }) },
      after: { ...set, ...(Object.keys(extraBefore).length && { extra: Object.fromEntries(Object.keys(extraBefore).map((h) => [h, extra[h] ?? null])) }) },
      ip: req.ip,
    });
  });
  const saved = await prisma.shipment.findUnique({ where: { id }, include });
  res.json(toShipment(saved!));
});
