import { Router } from "express";
import { z } from "zod";
import { audit } from "../../lib/audit.ts";
import { COUNTRIES, COUNTRY_LOOKUP } from "../../lib/countries.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { idParam, text } from "../../lib/http.ts";
import { prisma } from "../../lib/prisma.ts";
import { me, requireAuth, requirePermission } from "../../middleware/auth.ts";

const nameBody = z.object({ name: text(60) }).strict();
const duplicate = () => new AppError(409, "DUPLICATE_NAME", "This name already exists.", { name: "Already exists" });

export const settingsRouter = Router();

// ---------- Lead sources (/settings) ----------

// Any signed-in user: lead forms and filters need the list.
settingsRouter.get("/settings/lead-sources", requireAuth, async (_req, res) => {
  res.json(
    await prisma.leadSource.findMany({
      select: { id: true, name: true, active: true },
      orderBy: [{ createdAt: "asc" }, { name: "asc" }],
    }),
  );
});

settingsRouter.post("/settings/lead-sources", requirePermission("settings"), async (req, res) => {
  const { name } = nameBody.parse(req.body);
  const existing = await prisma.leadSource.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
  if (existing?.active) throw duplicate();
  // Re-adding a source that was deactivated (because leads used it) brings it back rather than failing.
  const source = existing
    ? await prisma.leadSource.update({ where: { id: existing.id }, data: { active: true } })
    : await prisma.leadSource.create({ data: { name } });
  await audit(prisma, { actorId: me(req).id, action: "lead_source_added", entityType: "lead_source", entityId: source.id, after: { name: source.name }, ip: req.ip });
  res.status(201).json({ id: source.id, name: source.name, active: source.active });
});

// Rename: leads keep the source (they hold its id), now shown with the new name.
settingsRouter.patch("/settings/lead-sources/:id", requirePermission("settings"), async (req, res) => {
  const id = idParam(req);
  const { name } = nameBody.parse(req.body);
  const [source, clash] = await Promise.all([
    prisma.leadSource.findUnique({ where: { id } }),
    prisma.leadSource.findFirst({ where: { id: { not: id }, name: { equals: name, mode: "insensitive" } }, select: { id: true } }),
  ]);
  if (!source?.active) throw notFound("Lead source");
  if (clash) throw duplicate();
  if (source.name === name) return void res.json({ id, name, active: true });
  await prisma.$transaction([
    prisma.leadSource.update({ where: { id }, data: { name } }),
    audit(prisma, { actorId: me(req).id, action: "lead_source_renamed", entityType: "lead_source", entityId: id, before: { name: source.name }, after: { name }, ip: req.ip }),
  ]);
  res.json({ id, name, active: true });
});

// In use → deactivated (hidden from new leads, kept on old ones); unused → deleted.
settingsRouter.delete("/settings/lead-sources/:id", requirePermission("settings"), async (req, res) => {
  const id = idParam(req);
  const source = await prisma.leadSource.findUnique({ where: { id } });
  if (!source) throw notFound("Lead source");
  const [leads, customers] = await Promise.all([
    prisma.lead.count({ where: { sourceId: id } }),
    prisma.customer.count({ where: { sourceId: id } }),
  ]);
  const inUse = leads + customers > 0;
  await prisma.$transaction([
    inUse ? prisma.leadSource.update({ where: { id }, data: { active: false } }) : prisma.leadSource.delete({ where: { id } }),
    audit(prisma, { actorId: me(req).id, action: inUse ? "lead_source_deactivated" : "lead_source_deleted", entityType: "lead_source", entityId: id, before: { name: source.name }, ip: req.ip }),
  ]);
  res.status(204).end();
});

// ---------- Services (/settings/services): what a lead is for, managed like the lead sources ----------

// Any signed-in user: lead forms and filters need the list.
settingsRouter.get("/settings/services", requireAuth, async (_req, res) => {
  res.json(await prisma.service.findMany({ select: { id: true, name: true, active: true }, orderBy: [{ createdAt: "asc" }, { name: "asc" }] }));
});

settingsRouter.post("/settings/services", requirePermission("settings"), async (req, res) => {
  const { name } = nameBody.parse(req.body);
  const existing = await prisma.service.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
  if (existing?.active) throw duplicate();
  // Re-adding a service that was deactivated (because leads used it) brings it back rather than making a second one.
  const service = existing ? await prisma.service.update({ where: { id: existing.id }, data: { active: true } }) : await prisma.service.create({ data: { name } });
  await audit(prisma, { actorId: me(req).id, action: "service_added", entityType: "service", entityId: service.id, after: { name: service.name }, ip: req.ip });
  res.status(201).json({ id: service.id, name: service.name, active: service.active });
});

// Rename: leads keep the service (they hold its id), now shown with the new name.
settingsRouter.patch("/settings/services/:id", requirePermission("settings"), async (req, res) => {
  const id = idParam(req);
  const { name } = nameBody.parse(req.body);
  const [service, clash] = await Promise.all([
    prisma.service.findUnique({ where: { id } }),
    prisma.service.findFirst({ where: { id: { not: id }, name: { equals: name, mode: "insensitive" } }, select: { id: true } }),
  ]);
  if (!service?.active) throw notFound("Service");
  if (clash) throw duplicate();
  if (service.name === name) return void res.json({ id, name, active: true });
  await prisma.$transaction([
    prisma.service.update({ where: { id }, data: { name } }),
    audit(prisma, { actorId: me(req).id, action: "service_renamed", entityType: "service", entityId: id, before: { name: service.name }, after: { name }, ip: req.ip }),
  ]);
  res.json({ id, name, active: true });
});

// In use → deactivated (hidden from new leads, kept on old ones); unused → deleted.
settingsRouter.delete("/settings/services/:id", requirePermission("settings"), async (req, res) => {
  const id = idParam(req);
  const service = await prisma.service.findUnique({ where: { id } });
  if (!service) throw notFound("Service");
  const inUse = (await prisma.lead.count({ where: { serviceId: id } })) > 0;
  await prisma.$transaction([
    inUse ? prisma.service.update({ where: { id }, data: { active: false } }) : prisma.service.delete({ where: { id } }),
    audit(prisma, { actorId: me(req).id, action: inUse ? "service_deactivated" : "service_deleted", entityType: "service", entityId: id, before: { name: service.name }, ip: req.ip }),
  ]);
  res.status(204).end();
});

// ---------- Countries: the Destination dropdown of the lead forms ----------

const COUNTRY_NAMES = COUNTRIES.map(([, name]) => name).sort((a, b) => a.localeCompare(b, "en"));
settingsRouter.get("/settings/countries", requireAuth, (_req, res) => {
  res.json(COUNTRY_NAMES);
});
// How the rate cards' country picker reads typed or pasted countries: folded name, alias, ISO code or region → name(s)
settingsRouter.get("/settings/countries/lookup", requireAuth, (_req, res) => {
  res.json(COUNTRY_LOOKUP);
});

// ---------- Lead statuses (/settings/lead-status) = pipeline columns ----------

settingsRouter.get("/settings/lead-statuses", requireAuth, async (_req, res) => {
  res.json(
    await prisma.leadStatus.findMany({
      select: { id: true, name: true, sortOrder: true, isWon: true, isLost: true },
      orderBy: { sortOrder: "asc" },
    }),
  );
});

settingsRouter.post("/settings/lead-statuses", requirePermission("settings"), async (req, res) => {
  const { name } = nameBody.parse(req.body);
  if (await prisma.leadStatus.findFirst({ where: { name: { equals: name, mode: "insensitive" } } })) throw duplicate();
  const last = await prisma.leadStatus.findFirst({ orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
  const status = await prisma.leadStatus.create({ data: { name, sortOrder: (last?.sortOrder ?? 0) + 1 } });
  await audit(prisma, { actorId: me(req).id, action: "lead_status_added", entityType: "lead_status", entityId: status.id, after: { name }, ip: req.ip });
  res.status(201).json({ id: status.id, name: status.name, sortOrder: status.sortOrder, isWon: status.isWon, isLost: status.isLost });
});

// Rename: the pipeline column and every lead in it show the new name (leads hold the status id).
settingsRouter.patch("/settings/lead-statuses/:id", requirePermission("settings"), async (req, res) => {
  const id = idParam(req);
  const { name } = nameBody.parse(req.body);
  const [status, clash] = await Promise.all([
    prisma.leadStatus.findUnique({ where: { id } }),
    prisma.leadStatus.findFirst({ where: { id: { not: id }, name: { equals: name, mode: "insensitive" } }, select: { id: true } }),
  ]);
  if (!status) throw notFound("Lead status");
  if (clash) throw duplicate();
  const reply = { id, name, sortOrder: status.sortOrder, isWon: status.isWon, isLost: status.isLost };
  if (status.name === name) return void res.json(reply);
  await prisma.$transaction([
    prisma.leadStatus.update({ where: { id }, data: { name } }),
    audit(prisma, { actorId: me(req).id, action: "lead_status_renamed", entityType: "lead_status", entityId: id, before: { name: status.name }, after: { name }, ip: req.ip }),
  ]);
  res.json(reply);
});

settingsRouter.delete("/settings/lead-statuses/:id", requirePermission("settings"), async (req, res) => {
  const id = idParam(req);
  const status = await prisma.leadStatus.findUnique({ where: { id } });
  if (!status) throw notFound("Lead status");
  if (await prisma.lead.count({ where: { statusId: id } }))
    throw new AppError(409, "STATUS_IN_USE", "Leads still use this status. Move them to another status first.");
  if ((await prisma.leadStatus.count()) <= 1) throw new AppError(409, "LAST_STATUS", "At least one lead status must remain.");
  await prisma.$transaction([
    prisma.leadStatus.delete({ where: { id } }),
    audit(prisma, { actorId: me(req).id, action: "lead_status_deleted", entityType: "lead_status", entityId: id, before: { name: status.name }, ip: req.ip }),
  ]);
  res.status(204).end();
});
