import { randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { storageConfigured } from "../../config/env.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { CustomerType, DimensionUnit } from "../../generated/prisma/enums.ts";
import { COUNTRIES } from "../../lib/countries.ts";
import { AppError, invalid, isUniqueViolation, notFound } from "../../lib/errors.ts";
import { checkFile, type FileKind } from "../../lib/files.ts";
import { addDays, todayIST, toMoney } from "../../lib/format.ts";
import { inBatches } from "../../lib/csv.ts";
import { addSheet, DATE_TIME_FORMAT, indiaTimeCell, sendXlsx, type XlsxColumn } from "../../lib/excel.ts";
import { audit } from "../../lib/audit.ts";
import { blankToNull, dateOnlyStr, email, idParam, listOf, money, optText, pageQuery, paged, phone, searchQ, text, weightKg } from "../../lib/http.ts";
import { notify, type Notice } from "../../lib/notify.ts";
import { prisma } from "../../lib/prisma.ts";
import * as storage from "../../lib/storage.ts";
import { discard, multipartFiles, originalSizes, streamAttachment, uploadAll, type Upload } from "../../lib/uploads.ts";
import { insertRows, updateWithHistory } from "../../lib/write.ts";
import { me, requirePermission, seesAll } from "../../middleware/auth.ts";
import { customerScope } from "../customers/routes.ts";
import { scheduleReminders } from "../notifications/reminders.ts";

const PRIORITIES = ["low", "medium", "high"] as const;
const SHIPMENT_TYPES = ["air", "water"] as const;
/** The customer types as people read them (the values are the CustomerType enum: the same as the rate types). */
export const CUSTOMER_TYPE_LABELS: Record<CustomerType, string> = { b2b: "B2B", dc: "DC", co_courier: "Co-Courier" };
const UNIT_LABELS: Record<DimensionUnit, string> = { cm: "cm", inch: "in" };

/**
 * A destination as the country list writes it (any case accepted), or the lead's current value kept exactly as it is:
 * older leads hold free text ("UK", "GCC") that stays until someone picks a country. undefined: unchanged; null: cleared.
 */
const COUNTRY_NAMES = new Map(COUNTRIES.map(([, name]) => [name.toLowerCase(), name]));
function destinationOf(value: string | null | undefined, current?: string | null) {
  if (value == null || value === current) return value;
  const name = COUNTRY_NAMES.get(value.toLowerCase());
  if (!name) throw invalid({ "shipment.destinationCountry": "Choose a country from the list" });
  return name;
}
const dayStart = (day: string) => new Date(`${day}T00:00:00+05:30`); // India keeps +05:30 all year

/** Leads the caller may see: not deleted, and owned by them unless their role has "all_records". */
export const leadScope = (req: Request): Prisma.LeadWhereInput => ({
  deletedAt: null,
  ...(seesAll(req) ? {} : { ownerId: me(req).id }),
});

export const leadInclude = {
  source: { select: { id: true, name: true } },
  status: { select: { id: true, name: true, isWon: true, isLost: true } },
  owner: { select: { id: true, name: true } },
  service: { select: { id: true, name: true } },
  customer: { select: { id: true, code: true, name: true, deletedAt: true } }, // set once the lead is converted
} satisfies Prisma.LeadInclude;
// The detail view (and a create's reply) also lists the lead's files; lists and the pipeline never load them.
const attachmentSelect = { id: true, fileName: true, mimeType: true, sizeBytes: true, originalSizeBytes: true, createdAt: true } as const;
export const detailInclude = { ...leadInclude, attachments: { select: attachmentSelect, orderBy: { createdAt: "asc" } } } satisfies Prisma.LeadInclude;
export type LeadRow = Prisma.LeadGetPayload<{ include: typeof leadInclude }> & Partial<Prisma.LeadGetPayload<{ include: typeof detailInclude }>>;

export const toLead = (l: LeadRow) => ({
  id: l.id,
  title: l.title,
  description: l.description,
  address: l.address,
  district: l.district,
  contact: { name: l.contactName, phone: l.contactPhone, email: l.contactEmail },
  customerType: l.customerType,
  company: { name: l.companyName, location: l.companyLocation, email: l.companyEmail },
  source: l.source,
  status: l.status,
  priority: l.priority,
  expectedValue: toMoney(l.expectedValue),
  rate: toMoney(l.rate),
  paymentStatus: l.paymentStatus,
  owner: l.owner,
  shipment: {
    destinationCountry: l.shipmentDestinationCountry,
    commodity: l.shipmentCommodity,
    shipmentType: l.shipmentType,
    weightKg: l.shipmentWeightKg == null ? null : Number(l.shipmentWeightKg.toFixed(3)),
    volume: l.shipmentVolume,
    pickupLocation: l.shipmentPickupLocation,
    deliveryLocation: l.shipmentDeliveryLocation,
  },
  service: l.service,
  quantity: l.quantity,
  // All four or none (the API never stores part of a set)
  dimensions:
    l.dimensionUnit && l.dimensionLength && l.dimensionWidth && l.dimensionHeight
      ? { length: Number(l.dimensionLength), width: Number(l.dimensionWidth), height: Number(l.dimensionHeight), unit: l.dimensionUnit }
      : null,
  // The customer this lead was converted into; `deleted` when that customer has since been deleted.
  customer: l.customer && { id: l.customer.id, code: l.customer.code, name: l.customer.name, deleted: l.customer.deletedAt !== null },
  convertedAt: l.convertedAt,
  version: l.version,
  createdAt: l.createdAt,
  updatedAt: l.updatedAt,
  ...(l.attachments && { attachments: l.attachments }),
});

/**
 * The customer a lead becomes: only what the lead holds, nothing invented. The customer's name is the contact's
 * name, or the company's when no contact was recorded. Deliberately not copied: the description (an internal deal
 * note, which Customers-only users must not read), and the deal itself — stage, priority, value, payment status,
 * shipment details and files — which stay on the lead and appear on the customer's page through the link.
 */
export function fromLead(l: Partial<Prisma.LeadGetPayload<object>>) {
  return {
    name: l.contactName?.trim() || l.companyName?.trim() || null,
    company: l.companyName ?? null,
    phone: l.contactPhone ?? null,
    email: l.contactEmail ?? null,
    address: l.address ?? null,
    district: l.district ?? null,
    companyLocation: l.companyLocation ?? null,
    companyEmail: l.companyEmail ?? null,
    type: l.customerType ?? null,
    sourceId: l.sourceId ?? null,
    assignedUserId: l.ownerId ?? null, // the salesperson keeps the customer (and sees it without "All records")
  };
}

const quantity = z
  .union([z.number(), z.string().trim()])
  .transform(String)
  .pipe(z.string().regex(/^[1-9]\d{0,5}$/, "Enter a whole number from 1 to 999999"))
  .transform(Number);
const size = z
  .union([z.number(), z.string().trim()])
  .transform(String)
  .pipe(z.string().regex(/^\d{1,6}(\.\d{1,2})?$/, "Enter a size with at most 2 decimals"))
  .refine((v) => Number(v) > 0, "Enter a size above 0");

// .strict() everywhere: unknown keys (paymentStatus, createdById, deletedAt…) are rejected, not silently stored.
const fields = {
  title: text(200),
  description: optText(2000),
  address: optText(500),
  district: optText(100),
  contact: z.object({ name: optText(120), phone: blankToNull(phone), email: blankToNull(email) }).strict().optional(),
  customerType: blankToNull(z.enum(CustomerType, "Choose B2B, DC or Co-Courier")),
  company: z.object({ name: optText(160), location: optText(160), email: blankToNull(email) }).strict().optional(),
  sourceId: blankToNull(z.uuid()),
  ownerId: z.uuid().optional(),
  statusId: z.uuid().optional(),
  priority: z.enum(PRIORITIES).optional(),
  expectedValue: blankToNull(money),
  rate: blankToNull(money),
  serviceId: blankToNull(z.uuid()),
  quantity: blankToNull(quantity),
  // null clears them; length, width, height and unit always travel together
  dimensions: z.object({ length: size, width: size, height: size, unit: z.enum(DimensionUnit, "Choose cm or inch") }).strict().nullable().optional(),
  shipment: z
    .object({
      destinationCountry: optText(80),
      commodity: optText(120),
      // "Air"/"AIR" from older callers are accepted and stored lower-case, like the other enums.
      shipmentType: blankToNull(z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : v), z.enum(SHIPMENT_TYPES, "Choose Air or Water"))),
      weightKg: blankToNull(weightKg),
      volume: optText(60),
      pickupLocation: optText(200),
      deliveryLocation: optText(200),
    })
    .strict()
    .optional(),
};
// id: chosen by the form, so a resubmit or a retry after a lost response finds the lead already saved (idempotent).
// customerId: an existing customer the new lead belongs to (repeat business), instead of a new customer made from it.
const createBody = z.object({ ...fields, id: z.uuid().optional(), customerId: z.uuid("Choose a customer").optional() }).strict();
const updateBody = z.object({ ...fields, title: fields.title.optional(), version: z.number().int().min(1).optional() }).strict();
type LeadInput = z.infer<typeof updateBody>;

// API shape → columns. undefined = leave unchanged, null = clear.
function toColumns(b: LeadInput) {
  const cols = {
    title: b.title,
    description: b.description,
    address: b.address,
    district: b.district,
    customerType: b.customerType,
    sourceId: b.sourceId,
    ownerId: b.ownerId,
    statusId: b.statusId,
    priority: b.priority,
    expectedValue: b.expectedValue,
    rate: b.rate,
    serviceId: b.serviceId,
    quantity: b.quantity,
    ...(b.dimensions !== undefined && {
      dimensionLength: b.dimensions?.length ?? null,
      dimensionWidth: b.dimensions?.width ?? null,
      dimensionHeight: b.dimensions?.height ?? null,
      dimensionUnit: b.dimensions?.unit ?? null,
    }),
    contactName: b.contact?.name,
    contactPhone: b.contact?.phone,
    contactEmail: b.contact?.email,
    companyName: b.company?.name,
    companyLocation: b.company?.location,
    companyEmail: b.company?.email,
    shipmentDestinationCountry: b.shipment?.destinationCountry,
    shipmentCommodity: b.shipment?.commodity,
    shipmentType: b.shipment?.shipmentType,
    shipmentWeightKg: b.shipment?.weightKg,
    shipmentVolume: b.shipment?.volume,
    shipmentPickupLocation: b.shipment?.pickupLocation,
    shipmentDeliveryLocation: b.shipment?.deliveryLocation,
  };
  return Object.fromEntries(Object.entries(cols).filter(([, v]) => v !== undefined)) as Prisma.LeadUncheckedUpdateInput;
}

type Refs = { sourceId?: string | null; statusId?: string; ownerId?: string; serviceId?: string | null };

/** The references named, loaded in parallel (one round trip); the status and owner as a lead includes them. */
async function loadReferences(refs: Refs) {
  const [source, status, owner, service] = await Promise.all([
    refs.sourceId ? prisma.leadSource.findUnique({ where: { id: refs.sourceId }, select: { active: true } }) : null,
    refs.statusId ? prisma.leadStatus.findUnique({ where: { id: refs.statusId }, select: leadInclude.status.select }) : null,
    refs.ownerId ? prisma.user.findUnique({ where: { id: refs.ownerId }, select: { id: true, name: true, status: true } }) : null,
    refs.serviceId ? prisma.service.findUnique({ where: { id: refs.serviceId }, select: { active: true } }) : null,
  ]);
  return { source, status, owner, service };
}

/** Refuses the references in `refs` that are unknown or inactive; pass only those being set or changed. */
function refuseBadReferences(refs: Refs, found: Awaited<ReturnType<typeof loadReferences>>) {
  const problems: Record<string, string> = {};
  if (refs.sourceId && !found.source?.active) problems.sourceId = "Unknown or inactive lead source";
  if (refs.statusId && !found.status) problems.statusId = "Unknown lead status";
  if (refs.ownerId && found.owner?.status !== "active") problems.ownerId = "Owner must be an active user";
  if (refs.serviceId && !found.service?.active) problems.serviceId = "Unknown or inactive service";
  if (Object.keys(problems).length) throw invalid(problems);
}

/** Validates only the references being set or changed (an existing lead may keep a since-deactivated source). */
async function checkReferences(refs: Refs) {
  refuseBadReferences(refs, await loadReferences(refs));
}

const stale = () => new AppError(409, "STALE_VERSION", "This lead was changed by someone else. Reload it and try again.");

/** Whether a sent value differs from the stored one: amounts as numbers ("249000.50" = 249000.5), blank = null. */
function differs(sent: unknown, stored: unknown) {
  if (sent == null || stored == null) return (sent == null) !== (stored == null) && String(sent ?? stored) !== "";
  return typeof stored === "object" && "toFixed" in stored ? Number(sent) !== Number(stored) : String(sent) !== String(stored);
}

/** A lead handed to someone (lib/notify.ts): they hear it is theirs now, administrators that it moved. */
const assigned = (req: Request, lead: { id: string; title: string }, owner: { id: string; name: string }, version: number): Notice => ({
  key: `lead_assigned:${lead.id}:${version}`,
  actorId: me(req).id,
  subject: { kind: "lead", id: lead.id, label: lead.title, holderId: owner.id },
  admins: { what: "Lead reassigned", detail: `${me(req).name} assigned it to ${owner.name}` },
  people: [{ id: owner.id, say: { what: "Lead assigned to you", detail: `Assigned by ${me(req).name}` } }],
});

/**
 * Business rule (owner's decision, 17 Oct 2026): a reassigned lead takes the customer created from it along to its
 * new owner, unless that customer had already been given to someone else, who keeps it. A clause of the lead's own
 * update statement (lib/write.ts `also`): both change, or neither. The move is in the audit trail.
 */
const customerFollows = (req: Request, leadId: string, from: string | null, to: string) => {
  const now = new Date();
  return Prisma.sql`, moved AS (
      UPDATE customers SET assigned_user_id = ${to}::uuid, updated_at = ${now}
      WHERE lead_id = ${leadId}::uuid AND deleted_at IS NULL AND assigned_user_id IS NOT DISTINCT FROM ${from}::uuid AND EXISTS (SELECT FROM upd)
      RETURNING id
    ), moved_audit AS (
      INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, before, after, ip, created_at)
      SELECT ${me(req).id}::uuid, 'customer_assigned', 'customer', moved.id::text, ${JSON.stringify({ assignedUserId: from })}::jsonb,
             ${JSON.stringify({ assignedUserId: to, withLead: leadId })}::jsonb, ${req.ip ?? null}, ${now} FROM moved
    )`;
};

async function findLead(req: Request, id: string) {
  const lead = await prisma.lead.findFirst({ where: { id, ...leadScope(req) }, include: leadInclude });
  if (!lead) throw notFound("Lead"); // outside the caller's scope looks exactly like "does not exist"
  return lead;
}

const listFilters = z.object({
  q: searchQ,
  sourceId: z.union([z.uuid(), z.literal("none")]).optional(), // "none": leads without a source
  statusId: z.uuid().optional(),
  stage: z.enum(["active", "won", "lost"]).optional(), // active: in a stage neither won nor lost (as the dashboard counts)
  priority: z.enum(PRIORITIES).optional(),
  serviceId: z.uuid().optional(),
  customerType: z.enum(CustomerType).optional(),
  from: dateOnlyStr.optional(), // created on or after this India day…
  to: dateOnlyStr.optional(), // …and on or before this one
});

function filterWhere(req: Request, f: z.infer<typeof listFilters>): Prisma.LeadWhereInput {
  const contains = { contains: f.q, mode: "insensitive" } as const;
  const priority = PRIORITIES.find((p) => p === f.q?.toLowerCase());
  return {
    ...leadScope(req),
    sourceId: f.sourceId === "none" ? null : f.sourceId,
    statusId: f.statusId,
    ...(f.stage && { status: f.stage === "won" ? { isWon: true } : f.stage === "lost" ? { isLost: true } : { isWon: false, isLost: false } }),
    priority: f.priority,
    serviceId: f.serviceId,
    customerType: f.customerType,
    ...((f.from || f.to) && { createdAt: { ...(f.from && { gte: dayStart(f.from) }), ...(f.to && { lt: dayStart(addDays(f.to, 1)) }) } }),
    ...(f.q && {
      OR: [
        { title: contains },
        { contactName: contains },
        { companyName: contains },
        { source: { name: contains } },
        { status: { name: contains } },
        { owner: { name: contains } },
        ...(priority ? [{ priority }] : []),
      ],
    }),
  };
}

const SORTS = {
  newest: { createdAt: "desc" },
  oldest: { createdAt: "asc" },
  value_desc: { expectedValue: { sort: "desc", nulls: "last" } },
  value_asc: { expectedValue: { sort: "asc", nulls: "last" } },
  rate_desc: { rate: { sort: "desc", nulls: "last" } },
  rate_asc: { rate: { sort: "asc", nulls: "last" } },
  title: { title: "asc" },
} satisfies Record<string, Prisma.LeadOrderByWithRelationInput>;

export const leadsRouter = Router();

leadsRouter.get("/leads", requirePermission("leads"), async (req, res) => {
  const q = pageQuery.extend(listFilters.shape).extend({ sort: z.enum(Object.keys(SORTS) as [keyof typeof SORTS]).default("newest") }).parse(req.query);
  const where = filterWhere(req, q);
  const [rows, total] = await Promise.all([
    prisma.lead.findMany({ where, include: leadInclude, orderBy: [SORTS[q.sort], { id: "asc" }], ...paged(q) }),
    prisma.lead.count({ where }),
  ]);
  res.json(listOf(rows.map(toLead), q, total));
});

// The Report button: every lead the list would show for this search, filter and sort (all pages), as CSV.
leadsRouter.get("/leads/export", requirePermission("leads"), async (req, res) => {
  const q = listFilters.extend({ sort: z.enum(Object.keys(SORTS) as [keyof typeof SORTS]).default("newest") }).parse(req.query);
  const where = filterWhere(req, q);
  // An Excel workbook (owner's choice, 4 Dec 2026): amounts and quantities are numbers, and the last column is each
  // lead's own creation moment (created_at: set once, never changed by an edit) as a real date-time in India time.
  const columns: XlsxColumn[] = [
    { header: "Title", width: 32 }, { header: "Stage" }, { header: "Priority" }, { header: "Expected value (INR)", numFmt: "0.00" }, { header: "Rate (INR)", numFmt: "0.00" },
    { header: "Payment" }, { header: "Source" }, { header: "Owner" }, { header: "Contact name" }, { header: "Contact phone", numFmt: "@" }, { header: "Contact email" },
    { header: "Company" }, { header: "Customer type" }, { header: "Destination" }, { header: "Service" }, { header: "Quantity" }, { header: "Dimensions" },
    { header: "District" }, { header: "Customer ID" }, { header: "Lead Created Date & Time", width: 26, numFmt: DATE_TIME_FORMAT },
  ];
  const amount = (d: Prisma.Decimal | null) => (d == null ? null : Number(d));
  let rows = 0;
  await sendXlsx(res, "leads", async (wb) => {
    const ws = addSheet(wb, "Leads", columns);
    for await (const batch of inBatches((page) => prisma.lead.findMany({ where, include: leadInclude, orderBy: [SORTS[q.sort], { id: "asc" }], ...page }))) {
      for (const l of batch) {
        ws.addRow([
          l.title, l.status.name, l.priority, amount(l.expectedValue), amount(l.rate), l.paymentStatus, l.source?.name ?? null, l.owner?.name ?? null, l.contactName, l.contactPhone, l.contactEmail, l.companyName,
          l.customerType && CUSTOMER_TYPE_LABELS[l.customerType], l.shipmentDestinationCountry, l.service?.name ?? null, l.quantity,
          l.dimensionUnit && `${Number(l.dimensionLength)} × ${Number(l.dimensionWidth)} × ${Number(l.dimensionHeight)} ${UNIT_LABELS[l.dimensionUnit]}`,
          l.district, l.customer?.code ?? null, indiaTimeCell(l.createdAt),
        ]).commit();
        rows++;
      }
    }
    ws.commit();
  });
  // Who took a copy of which records (filter names only, never the search text).
  await audit(prisma, { actorId: me(req).id, action: "leads_exported", entityType: "lead", after: { rows, filters: Object.keys(q).filter((k) => q[k as keyof typeof q] && k !== "sort") }, ip: req.ip });
});

/**
 * A dashboard report's breakdown: the leads this search and these filters cover (the same as the list and its
 * export), by stage and by source, with their expected value and rate totals. Exact decimals.
 */
leadsRouter.get("/leads/breakdown", requirePermission("leads"), async (req, res) => {
  const where = filterWhere(req, listFilters.parse(req.query));
  const [statuses, sources, byStatus, bySource] = await Promise.all([
    prisma.leadStatus.findMany({ orderBy: { sortOrder: "asc" }, select: leadInclude.status.select }),
    prisma.leadSource.findMany({ select: { id: true, name: true } }),
    prisma.lead.groupBy({ by: ["statusId"], where, _count: { _all: true }, _sum: { expectedValue: true, rate: true, quantity: true } }),
    prisma.lead.groupBy({ by: ["sourceId"], where, _count: { _all: true }, _sum: { expectedValue: true } }),
  ]);
  const zero = new Prisma.Decimal(0);
  const total = (key: "expectedValue" | "rate") => toMoney(byStatus.reduce((sum, g) => sum.plus(g._sum[key] ?? zero), zero));
  res.json({
    count: byStatus.reduce((n, g) => n + g._count._all, 0),
    value: total("expectedValue"),
    rate: total("rate"),
    quantity: byStatus.reduce((n, g) => n + (g._sum.quantity ?? 0), 0),
    byStage: statuses.flatMap((status) => {
      const g = byStatus.find((x) => x.statusId === status.id);
      return g ? [{ status, count: g._count._all, value: toMoney(g._sum.expectedValue ?? zero) }] : [];
    }),
    bySource: bySource
      .map((g) => ({ source: sources.find((x) => x.id === g.sourceId) ?? null, count: g._count._all, value: toMoney(g._sum.expectedValue ?? zero) }))
      .sort((a, b) => b.count - a.count),
  });
});

const MAX_MONTHS = 120; // one grouped query per month: a range of up to ten years
const monthsIn = (from: string, to: string) => (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;

/**
 * Leads → Monthly Reports: each month from `from` to `to` (India days, both included: a whole year, or a custom
 * range whose first and last months are cut to it, 15 Oct – 20 Nov → 15–31 Oct and 1–20 Nov), up to the current
 * month, the leads created in it, by the group of their current stage (converted = a won stage, lost = a lost stage,
 * active = neither, as the dashboard counts), with their expected value, the expected value of the converted ones,
 * and their rate and quantity totals. A month is the list's own from/to filter, with its other filters and record
 * scope, so its figures are exactly the leads the table, the pipeline and the export show for it. The database
 * counts (one grouped query per month).
 */
leadsRouter.get("/leads/monthly", requirePermission("leads"), async (req, res) => {
  const q = listFilters
    .extend({ from: dateOnlyStr, to: dateOnlyStr })
    .refine((f) => f.from <= f.to, { path: ["to"], message: "The end date is before the start date" })
    .refine((f) => monthsIn(f.from, f.to) <= MAX_MONTHS, { path: ["to"], message: `Pick a range of up to ${MAX_MONTHS} months` })
    .parse(req.query);
  const thisMonth = todayIST().slice(0, 7);
  const months: { month: string; from: string; to: string }[] = [];
  for (let start = `${q.from.slice(0, 7)}-01`; start <= q.to && start.slice(0, 7) <= thisMonth; ) {
    const [y, m] = [Number(start.slice(0, 4)), Number(start.slice(5, 7))];
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    const end = addDays(next, -1);
    months.push({ month: start.slice(0, 7), from: start < q.from ? q.from : start, to: end > q.to ? q.to : end });
    start = next;
  }
  const [statuses, groups] = await Promise.all([
    prisma.leadStatus.findMany({ select: { id: true, isWon: true, isLost: true } }),
    Promise.all(
      months.map((m) =>
        prisma.lead.groupBy({ by: ["statusId"], where: filterWhere(req, { ...q, from: m.from, to: m.to }), _count: { _all: true }, _sum: { expectedValue: true, rate: true, quantity: true } }),
      ),
    ),
  ]);
  const zero = new Prisma.Decimal(0);
  const empty = () => ({ count: 0, active: 0, won: 0, lost: 0, value: zero, wonValue: zero, rate: zero, quantity: 0 });
  const shown = (s: ReturnType<typeof empty>) => ({ ...s, value: toMoney(s.value)!, wonValue: toMoney(s.wonValue)!, rate: toMoney(s.rate)! });
  const total = empty();
  const rows = months.map((m, i) => {
    const sum = empty();
    for (const g of groups[i]!) {
      const status = statuses.find((s) => s.id === g.statusId);
      const n = g._count._all;
      const value = g._sum.expectedValue ?? zero;
      for (const s of [sum, total]) {
        s.count += n;
        s.value = s.value.plus(value);
        s.rate = s.rate.plus(g._sum.rate ?? zero);
        s.quantity += g._sum.quantity ?? 0;
        if (status?.isWon) (s.won += n), (s.wonValue = s.wonValue.plus(value));
        else if (status?.isLost) s.lost += n;
        else s.active += n;
      }
    }
    return { ...m, ...shown(sum) };
  });
  res.json({ from: q.from, to: q.to, months: rows, total: shown(total) });
});

leadsRouter.get("/leads/pipeline", requirePermission("leads"), async (req, res) => {
  const q = listFilters.omit({ statusId: true }).extend({ perColumn: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query);
  const where = filterWhere(req, q);
  // One round trip: each stage comes with its newest `perColumn` cards (joined in SQL, limited per stage) while the
  // totals run alongside. Stages first and then a query per column took two sequential round trips (~0.3 s each on Neon).
  const [statuses, totals] = await Promise.all([
    prisma.leadStatus.findMany({
      relationLoadStrategy: "join",
      orderBy: { sortOrder: "asc" },
      select: {
        id: true,
        name: true,
        isWon: true,
        isLost: true,
        leads: { where, include: leadInclude, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: q.perColumn },
      },
    }),
    prisma.lead.groupBy({ by: ["statusId"], where, _count: { _all: true }, _sum: { expectedValue: true } }),
  ]);
  const columns = statuses.map(({ leads, ...status }) => {
    const t = totals.find((g) => g.statusId === status.id);
    return { status, count: t?._count._all ?? 0, totalValue: toMoney(t?._sum.expectedValue ?? null) ?? 0, items: leads.map(toLead) };
  });
  res.json({ columns });
});

// ---------- Create, with optional attachments ----------
// JSON as before, or multipart/form-data: "lead" (the same JSON), "files" (up to MAX_FILES) and "originalSizes"
// (JSON array: a file's size before in-browser compression, or null). Order of work, so a failure leaves nothing
// half-done: check every field and file → upload the files → one transaction saves the lead and its attachment rows.
// A PostgreSQL rollback cannot undo an upload, so files of a failed save are deleted from Cloudinary again.
function formBody(req: Request) {
  if (!req.is("multipart/form-data")) return req.body;
  try {
    return JSON.parse(String(req.body?.lead ?? ""));
  } catch {
    throw new AppError(400, "MALFORMED_JSON", "Request body is not valid JSON.");
  }
}

/** The existing customer a new lead is created for: one the caller may see (Customers access, within their scope). */
async function linkableCustomer(req: Request, id: string) {
  if (!req.auth!.permissions.has("customers")) throw new AppError(403, "FORBIDDEN", "You need Customers access to add a lead to an existing customer.");
  const customer = await prisma.customer.findFirst({ where: { id, ...customerScope(req) }, select: { id: true, code: true } });
  if (!customer) throw invalid({ customerId: "This customer doesn't exist or isn't yours" });
  return customer;
}

/**
 * The lead a repeated create already saved, if the caller created it; an id used by anyone else is refused. A lead
 * made for a colleague is outside its creator's scope, so it is recognised only shortly after (a retry): refusing
 * it made the form say "could not be created", and trying again saved a second lead and customer.
 */
async function alreadyCreated(req: Request, id: string) {
  const recent = { createdAt: { gte: new Date(Date.now() - 10 * 60_000) } };
  const lead = await prisma.lead.findFirst({
    where: { id, createdById: me(req).id, deletedAt: null, ...(seesAll(req) ? {} : { OR: [{ ownerId: me(req).id }, recent] }) },
    include: detailInclude,
  });
  if (lead) return lead;
  if (await prisma.lead.count({ where: { id } })) throw new AppError(409, "LEAD_ID_TAKEN", "This lead could not be created. Close the form and try again.");
  return null;
}

leadsRouter.post("/leads", requirePermission("leads"), multipartFiles, async (req, res) => {
  const body = createBody.parse(formBody(req));
  // An existing customer it is for (repeat business): one the caller may see, which needs Customers access.
  const linkTo = body.customerId ? await linkableCustomer(req, body.customerId) : null;
  // Otherwise its new customer is named after its contact, or its company (never an invented name), so one is needed.
  if (!linkTo && !body.contact?.name && !body.company?.name) throw invalid({ "contact.name": "Enter the customer's name, or a company name for a B2B lead" });
  if (body.shipment) body.shipment.destinationCountry = destinationOf(body.shipment.destinationCountry);
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  // Every file is checked (by content, not just its name) before anything is uploaded or saved.
  const kinds = files.map((f) => checkFile(f.originalname, f.buffer));
  const refused = kinds.find((k): k is { error: string } => "error" in k);
  if (refused) throw invalid({ attachments: refused.error });
  if (files.length && !storageConfigured)
    throw new AppError(503, "UPLOADS_UNAVAILABLE", "File uploads aren't set up on the server yet. Remove the files to create the lead without them.");

  const [, firstStatus, done] = await Promise.all([
    checkReferences({ sourceId: body.sourceId, statusId: body.statusId, ownerId: body.ownerId, serviceId: body.serviceId }),
    body.statusId ? null : prisma.leadStatus.findFirst({ orderBy: { sortOrder: "asc" }, select: { id: true } }),
    body.id && files.length ? alreadyCreated(req, body.id) : null, // checked first so a retry does not upload again
  ]);
  if (done) return void res.status(200).json(toLead(done));
  const statusId = body.statusId ?? firstStatus?.id;
  if (!statusId) throw new AppError(409, "NO_STATUSES", "Add a lead status in Settings before creating leads.");

  const id = body.id ?? randomUUID();
  const sizes = originalSizes(req, files);
  const uploads: Upload[] = files.map((file, i) => {
    const kind = kinds[i] as FileKind;
    const attachmentId = randomUUID();
    return { attachmentId, stored: storage.storedFile(`leads/${id}`, attachmentId, kind), file, mime: kind.mime, original: sizes[i]! };
  });
  await uploadAll(uploads);

  // The lead, its files' rows, its customer and the lead's first activity entries are ONE statement: all saved or
  // none (like a transaction, and the links between them are checked at its end), in a single round trip. The
  // Prisma transaction it replaces took five (begin, insert, read, history, commit); the reply is read after it.
  // The customer: linked both ways (customers.lead_id is unique, so a lead can never get a second one), its code
  // (CU-00001…) from the customer_code sequence, named after the contact or company. It belongs to the lead's
  // owner, like a converted one; the creator needs no Customers access for it to be made.
  const filedAt = Date.now();
  const now = new Date(filedAt);
  const ownerId = body.ownerId ?? me(req).id; // defaults to the creator so the lead stays visible to them
  const customerId = linkTo?.id ?? randomUUID();
  const columns = toColumns(body);
  const { name, ...c } = fromLead({ ...(columns as Partial<Prisma.LeadGetPayload<object>>), ownerId });
  const leadRow = { ...columns, id, statusId, ownerId, createdBy: me(req).id, customerId, createdAt: now, updatedAt: now };
  // 1 ms apart, so the files keep the order they were attached in (one shared timestamp would not).
  const fileRows = uploads.map((u, i) => ({
    id: u.attachmentId,
    leadId: id,
    publicId: u.stored.publicId,
    resourceType: u.stored.resourceType,
    fileName: u.file.originalname,
    mimeType: u.mime,
    sizeBytes: u.file.size,
    originalSizeBytes: u.original,
    uploadedBy: me(req).id,
    createdAt: new Date(filedAt + i),
  }));
  const withFiles = uploads.length ? ` with ${uploads.length} file${uploads.length === 1 ? "" : "s"}` : "";
  try {
    await prisma.$queryRaw`
      WITH l AS (${insertRows("leads", [leadRow])}),
      ${fileRows.length ? Prisma.sql`f AS (${insertRows("lead_attachments", fileRows)}),` : Prisma.empty}
      c AS (${
        linkTo
          ? Prisma.sql`SELECT code FROM customers WHERE id = ${customerId}::uuid` // an existing customer: left exactly as it is
          : Prisma.sql`
        INSERT INTO customers (id, name, company, phone, email, address, district, company_location, company_email, type, source_id, assigned_user_id, lead_id, created_at, updated_at)
        VALUES (${customerId}::uuid, ${name}, ${c.company}, ${c.phone}, ${c.email}, ${c.address}, ${c.district}, ${c.companyLocation}, ${c.companyEmail}, ${c.type},
                ${c.sourceId}::uuid, ${c.assignedUserId}::uuid, ${id}::uuid, ${now}::timestamptz, ${now}::timestamptz)
        RETURNING code`
      }), h AS (
        INSERT INTO lead_activities (id, lead_id, actor_id, type, message, data, created_at)
        SELECT ${randomUUID()}::uuid, ${id}::uuid, ${me(req).id}::uuid, 'created', ${`Lead created by ${me(req).name}${withFiles}`}, NULL::jsonb, ${now}::timestamptz FROM c
        UNION ALL -- 1 ms later, so the activity list (newest first) shows it above "Lead created"
        SELECT ${randomUUID()}::uuid, ${id}::uuid, ${me(req).id}::uuid, ${linkTo ? "customer_linked" : "customer_created"},
               ${linkTo ? "Linked to existing customer " : "Customer "} || code || ${linkTo ? "" : " created"}, ${JSON.stringify({ customerId })}::jsonb, ${new Date(filedAt + 1)}::timestamptz FROM c
      )
      SELECT code FROM c`;
  } catch (err) {
    await discard(uploads); // nothing was saved; the files must go too
    const replay = isUniqueViolation(err) && (await alreadyCreated(req, id));
    if (replay) return void res.status(200).json(toLead(replay));
    throw err;
  }
  // Saved (a replayed create returned above, so a retry never notifies twice): administrators hear of every new lead,
  // its owner too when someone else created it for them.
  void notify({
    key: `lead_created:${id}`,
    actorId: me(req).id,
    subject: { kind: "lead", id, label: body.title, holderId: ownerId },
    admins: { what: "New lead", detail: `Created by ${me(req).name}, ${linkTo ? `for customer ${linkTo.code}` : "together with its customer"}` },
    people: [{ id: ownerId, say: { what: "Lead assigned to you", detail: `Created by ${me(req).name}` } }],
  });
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id }, include: detailInclude, relationLoadStrategy: "join" });
  res.status(201).json(toLead(lead));
});

leadsRouter.get("/leads/:id", requirePermission("leads"), async (req, res) => {
  const lead = await prisma.lead.findFirst({ where: { id: idParam(req), ...leadScope(req) }, include: detailInclude });
  if (!lead) throw notFound("Lead");
  res.json(toLead(lead));
});

// The file itself, streamed by the API with its original name: only for callers who can see the lead, and the
// private Cloudinary link (valid for a minute) never leaves the server.
leadsRouter.get("/leads/:id/attachments/:attachmentId", requirePermission("leads"), async (req, res) => {
  const attachmentId = z.uuid().safeParse(req.params.attachmentId);
  const a =
    attachmentId.success &&
    (await prisma.leadAttachment.findFirst({ where: { id: attachmentId.data, lead: { id: idParam(req), ...leadScope(req) } } }));
  if (!a) throw notFound("Attachment");
  await streamAttachment(res, a);
});

// A pipeline move is { statusId, version }: three round trips in all (session, lead + new stage, the write).
leadsRouter.patch("/leads/:id", requirePermission("leads"), async (req, res) => {
  const id = idParam(req);
  const { version, ...body } = updateBody.parse(req.body);
  // The lead and the references the edit names load together; only those it changes are then checked.
  const [current, found] = await Promise.all([findLead(req, id), loadReferences(body)]);
  if (version !== undefined && version !== current.version) throw stale();
  const changed = {
    sourceId: body.sourceId !== current.sourceId ? body.sourceId : undefined,
    statusId: body.statusId !== current.statusId ? body.statusId : undefined,
    ownerId: body.ownerId !== current.ownerId ? body.ownerId : undefined,
    serviceId: body.serviceId !== current.serviceId ? body.serviceId : undefined,
  };
  refuseBadReferences(changed, found);
  if (body.shipment) body.shipment.destinationCountry = destinationOf(body.shipment.destinationCountry, current.shipmentDestinationCountry);
  const columns = toColumns(body);

  const activities: Prisma.LeadActivityCreateManyInput[] = [];
  const actor = { leadId: id, actorId: me(req).id };
  if (changed.statusId) activities.push({ ...actor, type: "status_changed", message: `Status changed from ${current.status.name} to ${found.status!.name}` });
  if (changed.ownerId) activities.push({ ...actor, type: "assigned", message: `Assigned to ${found.owner!.name}` });
  const other = Object.keys(columns).filter((k) => k !== "statusId" && k !== "ownerId");
  if (other.length) activities.push({ ...actor, type: "updated", message: "Lead details updated", data: { fields: other } });
  const audits = changed.ownerId
    ? [{ actorId: me(req).id, action: "lead_assigned", entityType: "lead", entityId: id, before: { ownerId: current.ownerId }, after: { ownerId: changed.ownerId }, ip: req.ip }]
    : [];

  // One statement; optimistic lock: the row must still be at the version read above.
  const saved = await updateWithHistory("leads", id, {
    version: current.version,
    set: columns,
    history: [{ table: "lead_activities", rows: activities }, { table: "audit_logs", rows: audits }],
    also: changed.ownerId ? [customerFollows(req, id, current.ownerId, changed.ownerId)] : [],
  });
  if (!saved) throw stale();
  // Administrators hear of a stage move or a new owner; the owner of any change someone else made to their lead. A new
  // owner hears "assigned to you" alone, not each change that came with it. Keys carry the new version: one per edit.
  const subject = { kind: "lead" as const, id, label: body.title ?? current.title, holderId: changed.ownerId ?? current.ownerId };
  const owner = (say: { what: string; detail: string }) => (changed.ownerId ? [] : [{ id: current.ownerId, say }]);
  const stage = found.status && { what: `Lead moved to ${found.status.name}`, detail: `${me(req).name} moved it from ${current.status.name} to ${found.status.name}` };
  const notices: Notice[] = [];
  if (changed.ownerId) notices.push(assigned(req, { id, title: subject.label }, found.owner!, saved.version!));
  if (changed.statusId && stage) notices.push({ key: `lead_stage:${id}:${saved.version}`, actorId: me(req).id, subject, admins: stage, people: owner(stage) });
  // The edit form sends every field, so only values that really changed make an edit worth telling the owner about.
  const values = columns as Record<string, unknown>;
  const stored = current as unknown as Record<string, unknown>;
  if (other.some((k) => differs(values[k], stored[k])))
    notices.push({ key: `lead_updated:${id}:${saved.version}`, actorId: me(req).id, subject, people: owner({ what: "Lead updated", detail: `${me(req).name} changed its details` }) });
  void notify(...notices);
  // Only the stage and/or owner changed (a pipeline move): that is the lead as read, plus what changed — exact,
  // since the version check proves nothing else changed in between. Any other edit is read back (one round trip).
  if (!other.length) {
    const next = { ...current, updatedAt: saved.updatedAt, version: saved.version!, statusId: body.statusId ?? current.statusId, status: found.status ?? current.status };
    return void res.json(toLead(changed.ownerId ? { ...next, ownerId: changed.ownerId, owner: { id: found.owner!.id, name: found.owner!.name } } : next));
  }
  res.json(toLead(await prisma.lead.findUniqueOrThrow({ where: { id }, include: leadInclude })));
});

// Soft delete: follow-ups, activity and any linked customer are kept.
leadsRouter.delete("/leads/:id", requirePermission("leads"), async (req, res) => {
  const id = idParam(req);
  const current = await findLead(req, id);
  const saved = await updateWithHistory("leads", id, {
    set: { deletedAt: new Date() },
    history: [
      { table: "lead_activities", rows: [{ leadId: id, actorId: me(req).id, type: "deleted", message: `Lead deleted by ${me(req).name}` }] },
      { table: "audit_logs", rows: [{ actorId: me(req).id, action: "lead_deleted", entityType: "lead", entityId: id, before: { title: current.title }, ip: req.ip }] },
    ],
  });
  if (!saved) throw notFound("Lead"); // deleted by someone else meanwhile
  const say = { what: "Lead deleted", detail: `Deleted by ${me(req).name}` };
  void notify({ key: `lead_deleted:${id}`, actorId: me(req).id, subject: { kind: "lead", id, label: current.title, holderId: current.ownerId, gone: true }, admins: say, people: [{ id: current.ownerId, say }] });
  res.status(204).end();
});

leadsRouter.post("/leads/:id/assign", requirePermission("leads"), async (req, res) => {
  const id = idParam(req);
  const { ownerId } = z.object({ ownerId: z.uuid("Select a user") }).strict().parse(req.body);
  const [current, found] = await Promise.all([findLead(req, id), loadReferences({ ownerId })]);
  if (current.ownerId === ownerId) return void res.json(toLead(current));
  refuseBadReferences({ ownerId }, found);

  // At the version read above: the reply is that read plus the new owner, which must not hide someone else's edit
  // made in between (the client would hold stale fields at the latest version, and its next save would undo it).
  const saved = await updateWithHistory("leads", id, {
    version: current.version,
    set: { ownerId },
    history: [
      { table: "lead_activities", rows: [{ leadId: id, actorId: me(req).id, type: "assigned", message: `Assigned to ${found.owner!.name}` }] },
      { table: "audit_logs", rows: [{ actorId: me(req).id, action: "lead_assigned", entityType: "lead", entityId: id, before: { ownerId: current.ownerId }, after: { ownerId }, ip: req.ip }] },
    ],
    also: [customerFollows(req, id, current.ownerId, ownerId)],
  });
  if (!saved) throw stale(); // changed or deleted meanwhile
  void notify(assigned(req, current, found.owner!, saved.version!));
  res.json(toLead({ ...current, updatedAt: saved.updatedAt, version: saved.version!, ownerId, owner: { id: found.owner!.id, name: found.owner!.name } }));
});

leadsRouter.get("/leads/:id/activities", requirePermission("leads"), async (req, res) => {
  const id = idParam(req);
  const q = pageQuery.parse(req.query);
  const where = { leadId: id };
  // The access check runs alongside the reads (one round trip); nothing is sent unless it passes.
  const [, rows, total] = await Promise.all([
    findLead(req, id),
    prisma.leadActivity.findMany({
      where,
      include: { actor: { select: { id: true, name: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      ...paged(q),
    }),
    prisma.leadActivity.count({ where }),
  ]);
  const items = rows.map((a) => ({ id: a.id, type: a.type, text: a.message, actor: a.actor, createdAt: a.createdAt }));
  res.json(listOf(items, q, total));
});

// Delivered at dueAt as a notification to its creator and the lead's owner (modules/notifications/reminders.ts).
leadsRouter.post("/leads/:id/reminders", requirePermission("leads"), async (req, res) => {
  const id = idParam(req);
  const body = z
    .object({ title: text(200), dueAt: z.iso.datetime({ offset: true, message: "Use an ISO 8601 date-time with a time zone" }), notes: optText(2000) })
    .strict()
    .parse(req.body);
  if (new Date(body.dueAt) <= new Date()) throw invalid({ dueAt: "Must be in the future" });
  await findLead(req, id);

  const reminder = await prisma.$transaction(async (tx) => {
    const r = await tx.reminder.create({
      data: { leadId: id, title: body.title, dueAt: new Date(body.dueAt), notes: body.notes ?? null, createdById: me(req).id },
    });
    await tx.leadActivity.create({ data: { leadId: id, actorId: me(req).id, type: "reminder_scheduled", message: `Reminder scheduled: ${body.title}` } });
    return r;
  });
  scheduleReminders(reminder.dueAt.getTime()); // the reminder timer wakes up for it, if it falls due before the next run
  res.status(201).json({ id: reminder.id, title: reminder.title, dueAt: reminder.dueAt, notes: reminder.notes, createdAt: reminder.createdAt });
});
