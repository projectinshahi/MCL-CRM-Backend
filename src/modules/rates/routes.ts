import { Router } from "express";
import { z } from "zod";
import { Prisma } from "../../generated/prisma/client.ts";
import { audit } from "../../lib/audit.ts";
import { codeOfName, countryCode, countryName, COUNTRIES } from "../../lib/countries.ts";
import { AppError, isUniqueViolation, notFound } from "../../lib/errors.ts";
import { parseDateOnly, todayIST } from "../../lib/format.ts";
import { idParam, listOf, pageQuery, paged, searchQ, text } from "../../lib/http.ts";
import { prisma } from "../../lib/prisma.ts";
import { me, requirePermission } from "../../middleware/auth.ts";
import { chargeableWeight, freightFor, priceFor, surchargeFor, type PriceEntry, type Rule } from "./calc.ts";
import { rateImportsRouter } from "./imports.ts";
import { destKey, zoneKey } from "./parse.ts";
import { cardDetails, cardView, checkAccount, percent, RATE_TYPE_NAMES, RATE_TYPES, rupees, toCard } from "./shared.ts";

// Settings → Courier Rate Management (couriers with their margin, ESS, FSC and GST per rate type and their surcharge by
// destination, accounts, weight rules, rate cards: the "settings" permission) and the Rate Calculator's prices from them
// ("calculator").

export const ratesRouter = Router();
const admin = requirePermission("settings");
const calculator = requirePermission("calculator");
ratesRouter.use(rateImportsRouter);

const str = (d: { toString(): string } | null) => (d === null ? null : d.toString());
const ruleView = (r: { id: string; service: string; useVolumetric: boolean; divisor: number | null; minChargeableKg: Prisma.Decimal | null; steps: Prisma.JsonValue; updatedAt: Date }) => ({
  id: r.id,
  service: r.service,
  useVolumetric: r.useVolumetric,
  divisor: r.divisor,
  minChargeableKg: str(r.minChargeableKg),
  steps: r.steps as Rule["steps"],
  updatedAt: r.updatedAt,
});

// ---------- couriers and accounts ----------

type PricingRow = { rateType: (typeof RATE_TYPES)[number]; marginPercent: Prisma.Decimal; ess: Prisma.Decimal; fscPercent: Prisma.Decimal; gstPercent: Prisma.Decimal };
const pricingView = (rows: PricingRow[]) =>
  [...rows]
    .sort((a, b) => RATE_TYPES.indexOf(a.rateType) - RATE_TYPES.indexOf(b.rateType))
    .map((p) => ({ rateType: p.rateType, marginPercent: p.marginPercent.toString(), ess: p.ess.toString(), fscPercent: p.fscPercent.toString(), gstPercent: p.gstPercent.toString() }));
type SurchargeRow = { position: number; name: string; countries: string[]; perKg: Prisma.Decimal; minCharge: Prisma.Decimal };
const surchargeView = (rows: SurchargeRow[]) =>
  [...rows].sort((a, b) => a.position - b.position).map((s) => ({ name: s.name, countries: s.countries.map(countryName), perKg: s.perKg.toString(), minCharge: s.minCharge.toString() }));
const courierView = (c: { id: string; name: string; active: boolean; pricing: PricingRow[]; surcharges: SurchargeRow[] }) => ({ id: c.id, name: c.name, active: c.active, pricing: pricingView(c.pricing), surcharges: surchargeView(c.surcharges) });

ratesRouter.get("/couriers", admin, async (_req, res) => {
  const couriers = await prisma.courier.findMany({
    orderBy: { name: "asc" },
    include: { accounts: { orderBy: { name: "asc" }, include: { _count: { select: { rateCards: true } } } }, weightRules: { orderBy: { service: "asc" } }, pricing: true, surcharges: true, _count: { select: { rateCards: true } } },
  });
  res.json(couriers.map((c) => ({ ...courierView(c), rateCards: c._count.rateCards, accounts: c.accounts.map((a) => ({ id: a.id, name: a.name, note: a.note, active: a.active, rateCards: a._count.rateCards })), weightRules: c.weightRules.map(ruleView) })));
});

/** The courier's margin (%), ESS (₹), FSC (%) and GST (%) for each rate type it is priced for: the whole set, replacing the last. */
const pricingBody = z
  .array(z.object({ rateType: z.enum(RATE_TYPES), marginPercent: percent.default("0"), ess: rupees, fscPercent: percent, gstPercent: percent }).strict())
  .max(RATE_TYPES.length)
  .refine((list) => new Set(list.map((p) => p.rateType)).size === list.length, "Each rate type once.");
/**
 * The courier's surcharge by destination: the whole set, replacing the last, in the order listed. Countries by name, as
 * /settings/countries lists them; each in one region at most, and one region at most with none (every other country).
 */
const surchargesBody = z
  .array(z.object({ name: text(60), countries: z.array(z.string().trim().max(100)).max(COUNTRIES.length).default([]), perKg: rupees, minCharge: rupees.default("0") }).strict())
  .max(30)
  .superRefine((list, ctx) => {
    const names = new Set<string>();
    const regionOf = new Map<string, string>();
    let everyOther: string | null = null;
    list.forEach((s, i) => {
      if (names.has(s.name.toLowerCase())) ctx.addIssue({ code: "custom", path: [i, "name"], message: "Each region once." });
      names.add(s.name.toLowerCase());
      if (!s.countries.length) {
        if (everyOther) ctx.addIssue({ code: "custom", path: [i, "countries"], message: `Choose its countries: “${everyOther}” already covers every other country.` });
        everyOther ??= s.name;
      }
      for (const name of s.countries) {
        const code = codeOfName(name);
        if (!code) ctx.addIssue({ code: "custom", path: [i, "countries"], message: `“${name}” isn't on the country list.` });
        else if (regionOf.has(code)) ctx.addIssue({ code: "custom", path: [i, "countries"], message: `${countryName(code)} is already in “${regionOf.get(code)}”.` });
        else regionOf.set(code, s.name);
      }
    });
  })
  .transform((list) => list.map((s, i) => ({ position: i + 1, name: s.name, countries: s.countries.map((n) => codeOfName(n)!), perKg: s.perKg, minCharge: s.minCharge })));
const courierBody = z.object({ name: text(80), pricing: pricingBody.default([]), surcharges: surchargesBody.default([]) }).strict();
const taken = (what: string) => new AppError(409, "DUPLICATE", `${what} already exists.`, { name: `${what} already exists.` });

ratesRouter.post("/couriers", admin, async (req, res) => {
  const { name, pricing, surcharges } = courierBody.parse(req.body);
  if (await prisma.courier.findFirst({ where: { name: { equals: name, mode: "insensitive" } } })) throw taken(`A courier named “${name}”`);
  const c = await prisma
    .$transaction(async (tx) => {
      const c = await tx.courier.create({ data: { name, pricing: { create: pricing }, surcharges: { create: surcharges } }, include: { pricing: true, surcharges: true } });
      await audit(tx, { actorId: me(req).id, action: "courier_created", entityType: "courier", entityId: c.id, after: courierView(c), ip: req.ip });
      return c;
    })
    .catch((e) => {
      throw isUniqueViolation(e) ? taken(`A courier named “${name}”`) : e;
    });
  res.status(201).json({ ...courierView(c), rateCards: 0, accounts: [], weightRules: [] });
});

ratesRouter.patch("/couriers/:id", admin, async (req, res) => {
  const id = idParam(req);
  const body = z.object({ name: text(80).optional(), active: z.boolean().optional(), pricing: pricingBody.optional(), surcharges: surchargesBody.optional() }).strict().parse(req.body);
  const before = await prisma.courier.findUnique({ where: { id }, include: { pricing: true, surcharges: true } });
  if (!before) throw notFound("Courier");
  if (body.name && (await prisma.courier.findFirst({ where: { name: { equals: body.name, mode: "insensitive" }, id: { not: id } } }))) throw taken(`A courier named “${body.name}”`);
  const { pricing, surcharges, ...fields } = body;
  const c = await prisma.$transaction(async (tx) => {
    if (pricing) {
      await tx.courierPricing.deleteMany({ where: { courierId: id } });
      await tx.courierPricing.createMany({ data: pricing.map((p) => ({ courierId: id, ...p })) });
    }
    if (surcharges) {
      await tx.courierSurcharge.deleteMany({ where: { courierId: id } });
      await tx.courierSurcharge.createMany({ data: surcharges.map((s) => ({ courierId: id, ...s })) });
    }
    const c = await tx.courier.update({ where: { id }, data: fields, include: { pricing: true, surcharges: true } });
    await audit(tx, { actorId: me(req).id, action: "courier_updated", entityType: "courier", entityId: id, before: courierView(before), after: courierView(c), ip: req.ip });
    return c;
  });
  res.json(courierView(c));
});

/** Deletes a courier with everything of its own: its rate cards (and their prices), accounts and weight rules. */
ratesRouter.delete("/couriers/:id", admin, async (req, res) => {
  const id = idParam(req);
  const c = await prisma.courier.findUnique({ where: { id }, include: { _count: { select: { rateCards: true, accounts: true, weightRules: true } } } });
  if (!c) throw notFound("Courier");
  await prisma.$transaction(async (tx) => {
    await tx.rateCard.deleteMany({ where: { courierId: id } }); // their prices and destinations go with them
    await tx.weightRule.deleteMany({ where: { courierId: id } });
    await tx.courierAccount.deleteMany({ where: { courierId: id } });
    await tx.courier.delete({ where: { id } });
    await audit(tx, { actorId: me(req).id, action: "courier_deleted", entityType: "courier", entityId: id, before: { name: c.name, ...c._count }, ip: req.ip });
  });
  res.status(204).end();
});

const accountBody = z.object({ name: text(80), note: z.string().trim().max(300).nullable().optional() }).strict();

ratesRouter.post("/couriers/:id/accounts", admin, async (req, res) => {
  const courierId = idParam(req);
  const body = accountBody.parse(req.body);
  if (!(await prisma.courier.findUnique({ where: { id: courierId } }))) throw notFound("Courier");
  if (await prisma.courierAccount.findFirst({ where: { courierId, name: { equals: body.name, mode: "insensitive" } } })) throw taken(`The account “${body.name}”`);
  const a = await prisma.courierAccount.create({ data: { courierId, name: body.name, note: body.note || null } });
  await audit(prisma, { actorId: me(req).id, action: "courier_account_created", entityType: "courier_account", entityId: a.id, after: { courierId, name: a.name }, ip: req.ip });
  res.status(201).json({ id: a.id, name: a.name, note: a.note, active: a.active });
});

ratesRouter.patch("/courier-accounts/:id", admin, async (req, res) => {
  const id = idParam(req);
  const body = accountBody.partial().extend({ active: z.boolean().optional() }).strict().parse(req.body);
  const before = await prisma.courierAccount.findUnique({ where: { id } });
  if (!before) throw notFound("Account");
  if (body.name && (await prisma.courierAccount.findFirst({ where: { courierId: before.courierId, name: { equals: body.name, mode: "insensitive" }, id: { not: id } } }))) throw taken(`The account “${body.name}”`);
  const a = await prisma.courierAccount.update({ where: { id }, data: { ...body, ...(body.note !== undefined && { note: body.note || null }) } });
  await audit(prisma, { actorId: me(req).id, action: "courier_account_updated", entityType: "courier_account", entityId: id, before: { name: before.name, note: before.note, active: before.active }, after: body, ip: req.ip });
  res.json({ id: a.id, name: a.name, note: a.note, active: a.active });
});

/** Deletes an account with its own rate cards; the courier's general rates stay. */
ratesRouter.delete("/courier-accounts/:id", admin, async (req, res) => {
  const id = idParam(req);
  const a = await prisma.courierAccount.findUnique({ where: { id }, include: { _count: { select: { rateCards: true } } } });
  if (!a) throw notFound("Account");
  await prisma.$transaction(async (tx) => {
    await tx.rateCard.deleteMany({ where: { accountId: id } });
    await tx.courierAccount.delete({ where: { id } });
    await audit(tx, { actorId: me(req).id, action: "courier_account_deleted", entityType: "courier_account", entityId: id, before: { courierId: a.courierId, name: a.name, rateCards: a._count.rateCards }, ip: req.ip });
  });
  res.status(204).end();
});

// ---------- weight rules ----------

const weightRuleBody = z
  .object({
    service: z.string().trim().max(120).default(""),
    useVolumetric: z.boolean(),
    divisor: z.number().int().min(1000).max(10000).nullable(),
    minChargeableKg: z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,4}(\.\d{1,3})?$/, "Enter a weight in kg")).nullable(),
    steps: z
      .array(z.object({ upToKg: z.number().positive().max(100_000).nullable(), stepKg: z.number().positive().max(100) }))
      .max(10)
      .refine((s) => s.every((x, i) => (x.upToKg === null ? i === s.length - 1 : i === 0 || (s[i - 1]!.upToKg !== null && x.upToKg > s[i - 1]!.upToKg!))), "List the bands from the lightest up; only the last may have no upper limit."),
  })
  .strict()
  .refine((r) => !r.useVolumetric || r.divisor, { message: "Enter the dimensional divisor (e.g. 5000) to use dimensional weight.", path: ["divisor"] });

/** Sets how a courier (or one of its services) works out the weight it charges for. */
ratesRouter.put("/couriers/:id/weight-rules", admin, async (req, res) => {
  const courierId = idParam(req);
  const body = weightRuleBody.parse(req.body);
  if (!(await prisma.courier.findUnique({ where: { id: courierId } }))) throw notFound("Courier");
  const data = { ...body, updatedById: me(req).id };
  const r = await prisma.weightRule.upsert({ where: { courierId_service: { courierId, service: body.service } }, create: { courierId, ...data }, update: data });
  await audit(prisma, { actorId: me(req).id, action: "weight_rule_saved", entityType: "weight_rule", entityId: r.id, after: body, ip: req.ip });
  res.json(ruleView(r));
});

ratesRouter.delete("/weight-rules/:id", admin, async (req, res) => {
  const id = idParam(req);
  const r = await prisma.weightRule.findUnique({ where: { id } });
  if (!r) throw notFound("Weight rule");
  await prisma.weightRule.delete({ where: { id } });
  await audit(prisma, { actorId: me(req).id, action: "weight_rule_removed", entityType: "weight_rule", entityId: id, before: ruleView(r), ip: req.ip });
  res.status(204).end();
});

// ---------- rate cards ----------

const cardInclude = {
  courier: { select: { id: true, name: true } },
  account: { select: { id: true, name: true } },
  import: { select: { id: true, fileName: true } },
  createdBy: { select: { id: true, name: true } },
  _count: { select: { entries: true, zones: true } },
} satisfies Prisma.RateCardInclude;

ratesRouter.get("/rate-cards", admin, async (req, res) => {
  const q = z.object({ courierId: z.uuid().optional() }).parse(req.query);
  const cards = await prisma.rateCard.findMany({ where: { courierId: q.courierId }, include: cardInclude, orderBy: [{ courier: { name: "asc" } }, { effectiveFrom: "desc" }, { name: "asc" }] });
  res.json(cards.map(cardView));
});

/** One rate card with every price, as a grid of weights × zones. */
ratesRouter.get("/rate-cards/:id", admin, async (req, res) => {
  const id = idParam(req);
  const card = await toCard(id);
  const entries = await prisma.rateEntry.findMany({ where: { rateCardId: id }, orderBy: [{ kind: "asc" }, { fromKg: "asc" }, { toKg: "asc" }] });
  const zones = [...new Map(entries.map((e) => [e.zoneKey, e.zone])).values()];
  const weights = [...new Map(entries.map((e) => [e.label, { label: e.label, kind: e.kind, fromKg: str(e.fromKg), toKg: str(e.toKg), unitKg: str(e.unitKg) }])).values()];
  const price = new Map(entries.map((e) => [`${e.label}|${e.zone}`, { price: str(e.price), cell: e.cell }]));
  res.json({ ...card, zones, weights, grid: weights.map((w) => zones.map((z) => price.get(`${w.label}|${z}`) ?? null)) });
});

/** A rate card's destination list, searchable. */
ratesRouter.get("/rate-cards/:id/destinations", admin, async (req, res) => {
  const id = idParam(req);
  const q = pageQuery.extend({ q: searchQ }).parse(req.query);
  const where: Prisma.RateZoneWhereInput = { rateCardId: id, ...(q.q && { OR: [{ destination: { contains: q.q, mode: "insensitive" } }, { zone: { equals: q.q, mode: "insensitive" } }] }) };
  const [items, total] = await Promise.all([prisma.rateZone.findMany({ where, orderBy: { destination: "asc" }, ...paged(q), select: { destination: true, zone: true, cell: true } }), prisma.rateZone.count({ where })]);
  res.json(listOf(items, q, total));
});

/** Edits a card's details (rate type, courier, account, dates). Its prices come from its workbook: a new rate list is uploaded as a new card. */
ratesRouter.patch("/rate-cards/:id", admin, async (req, res) => {
  const id = idParam(req);
  const before = await prisma.rateCard.findUnique({ where: { id } });
  if (!before) throw notFound("Rate card");
  const body = cardDetails.parse({ ...(await toCard(id)), courierId: before.courierId, accountId: before.accountId, ...req.body });
  await checkAccount(body.courierId, body.accountId);
  const data = { ...body, effectiveFrom: parseDateOnly(body.effectiveFrom), effectiveTo: body.effectiveTo ? parseDateOnly(body.effectiveTo) : null, updatedById: me(req).id };
  await prisma.$transaction(async (tx) => {
    await tx.rateCard.update({ where: { id }, data });
    await audit(tx, { actorId: me(req).id, action: "rate_card_updated", entityType: "rate_card", entityId: id, after: req.body, ip: req.ip });
  });
  res.json(await toCard(id));
});

/** Deletes a rate card with its prices and destinations. The workbook it came from stays in the upload history. */
ratesRouter.delete("/rate-cards/:id", admin, async (req, res) => {
  const id = idParam(req);
  const card = await toCard(id);
  await prisma.$transaction(async (tx) => {
    await tx.rateCard.delete({ where: { id } });
    await audit(tx, { actorId: me(req).id, action: "rate_card_deleted", entityType: "rate_card", entityId: id, before: { name: card.name, courier: card.courier.name, account: card.account?.name ?? null, prices: card.prices, destinations: card.destinations, file: card.import?.fileName ?? null }, ip: req.ip });
  });
  res.status(204).end();
});

// ---------- the calculator ----------

const today = () => parseDateOnly(todayIST());
const liveCards = (where: Prisma.RateCardWhereInput = {}): Prisma.RateCardWhereInput => ({
  active: true,
  courier: { active: true },
  OR: [{ accountId: null }, { account: { active: true } }],
  effectiveFrom: { lte: today() },
  AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: today() } }] }, where],
});

/**
 * What can be chosen: the couriers with rates in force today (and the rate types they have them for), each with all its
 * active accounts (an account without rates of its own gets the clear "no rate" answer, never another account's rates),
 * and the origins on their cards.
 */
ratesRouter.get("/calculator/options", calculator, async (_req, res) => {
  const cards = await prisma.rateCard.findMany({ where: liveCards(), select: { scope: true, origin: true, courierId: true, accountId: true, rateType: true } });
  const couriers = await prisma.courier.findMany({
    where: { id: { in: [...new Set(cards.map((c) => c.courierId))] } },
    orderBy: { name: "asc" },
    select: { id: true, name: true, accounts: { where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } } },
  });
  res.json({
    couriers: couriers.map((c) => ({ ...c, general: cards.some((x) => x.courierId === c.id && !x.accountId), rateTypes: RATE_TYPES.filter((t) => cards.some((x) => x.courierId === c.id && x.rateType === t)) })),
    origins: [...new Set(cards.map((c) => c.origin).filter(Boolean))].sort(),
    scopes: [...new Set(cards.map((c) => c.scope))],
  });
});

/** The destinations a table heading names: "AUSTRIA, BELGIUM, LEXEMBOURG" names three. */
const headingParts = (zone: string) => zone.split(/,|\/|&|\band\b/i).map((x) => x.trim()).filter(Boolean);
const headingNames = (zone: string) => [zone, ...headingParts(zone)].map(destKey).filter(Boolean);

const DESTINATIONS = 300; // a country list fits; postcode lists are searched
const destinationQuery = z.object({
  q: z.string().trim().max(100).default(""),
  courierId: z.uuid().optional(),
  accountId: z.uuid().optional(),
  contents: z.enum(["document", "non_document"]).optional(),
  rateType: z.enum(RATE_TYPES).optional(),
});

/**
 * The calculator's destination dropdown: every destination the cards in force for this rate type, courier, account and contents
 * can price — their destination lists, and the destinations their tables are headed with (cards without a list) —
 * alphabetically, narrowed by what is typed. `more`: there are others, found by typing.
 */
ratesRouter.get("/calculator/destinations", calculator, async (req, res) => {
  const f = destinationQuery.parse(req.query);
  const cards = await prisma.rateCard.findMany({
    where: liveCards({ ...(f.courierId && { courierId: f.courierId }), accountId: f.accountId ?? null, ...(f.contents && { contents: { in: ["any", f.contents] } }), ...(f.rateType && { rateType: f.rateType }) }),
    select: { id: true, _count: { select: { zones: true } } },
  });
  const withList = cards.filter((c) => c._count.zones).map((c) => c.id);
  const headed = cards.filter((c) => !c._count.zones).map((c) => c.id);
  const q = destKey(f.q);
  const [listed, headings] = await Promise.all([
    withList.length
      ? prisma.$queryRaw<{ destination: string }[]>`
          SELECT DISTINCT ON (key) destination FROM rate_zones
          WHERE rate_card_id = ANY(${withList}::uuid[]) AND strpos(key, ${q}) > 0 ORDER BY key LIMIT ${DESTINATIONS + 1}`
      : [],
    headed.length ? prisma.$queryRaw<{ zone: string }[]>`SELECT DISTINCT zone FROM rate_entries WHERE rate_card_id = ANY(${headed}::uuid[])` : [],
  ]);
  const names = [...listed.map((z) => z.destination), ...headings.flatMap((h) => headingParts(h.zone))].filter((n) => destKey(n).includes(q));
  // One entry per destination, as its destination list writes it ("Germany") rather than a table heading ("GERMANY")
  const byKey = new Map<string, string>();
  for (const n of names) if (!byKey.has(destKey(n))) byKey.set(destKey(n), n);
  const unique = [...byKey.values()].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
  res.json({ items: unique.slice(0, DESTINATIONS), more: unique.length > DESTINATIONS || listed.length > DESTINATIONS });
});

const weightText = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().regex(/^\d{1,5}(\.\d{1,3})?$/, "Enter a weight in kg (up to 3 decimals)"));
const cm = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().regex(/^\d{1,4}(\.\d{1,2})?$/, "Enter centimetres"));
const quoteBody = z
  .object({
    rateType: z.enum(RATE_TYPES),
    courierId: z.uuid().nullable().default(null), // null: every courier
    accountId: z.uuid().nullable().default(null), // null: the couriers' general rates, never an account's
    origin: z.string().trim().max(120).default(""),
    destination: text(120),
    contents: z.enum(["document", "non_document"]),
    weightKg: weightText.refine((v) => Number(v) > 0, "Enter a weight above 0"),
    dimensions: z.object({ lengthCm: cm, widthCm: cm, heightCm: cm }).nullable().default(null),
  })
  .strict();

const NO_RATE = "No rate configured for this account, destination and weight.";

/**
 * Prices a shipment from every card in force that fits it (rate type, courier, account, origin, contents): the card's
 * base price with the courier's margin, ESS, surcharge by destination (international cards) and FSC for the rate type
 * is the price, then GST. Only the price, GST and total are sent, never base, margin, ESS, surcharge or FSC. A card
 * applies to a destination on its destination list, or named by its table. Of a courier's cards for the same account,
 * service and contents, the one effective most recently is used. An account's rates are only used when that account is
 * chosen, and never stand in for another's.
 */
ratesRouter.post("/calculator/quote", calculator, async (req, res) => {
  const b = quoteBody.parse(req.body);
  const cards = (
    await prisma.rateCard.findMany({
      where: liveCards({ rateType: b.rateType, ...(b.courierId && { courierId: b.courierId }), accountId: b.accountId, contents: { in: ["any", b.contents] } }),
      include: { courier: { select: { id: true, name: true } }, account: { select: { id: true, name: true } }, import: { select: { fileName: true } } },
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
    })
  ).filter((c) => !c.origin || !b.origin || destKey(c.origin) === destKey(b.origin));
  // The newest card of each courier, account, service and contents
  const latest = new Map<string, (typeof cards)[number]>();
  for (const c of cards) {
    const key = `${c.courierId}|${c.accountId}|${destKey(c.service)}|${c.contents}`;
    if (!latest.has(key)) latest.set(key, c);
  }
  const chosen = [...latest.values()];
  const dest = destKey(b.destination);
  const ids = chosen.map((c) => c.id);
  const courierIds = chosen.map((c) => c.courierId);
  const [listed, entries, rules, pricing, surcharges] = await Promise.all([
    prisma.rateZone.findMany({ where: { rateCardId: { in: ids }, key: dest } }),
    prisma.rateEntry.findMany({ where: { rateCardId: { in: ids } } }),
    prisma.weightRule.findMany({ where: { courierId: { in: courierIds } } }),
    prisma.courierPricing.findMany({ where: { courierId: { in: courierIds }, rateType: b.rateType } }),
    prisma.courierSurcharge.findMany({ where: { courierId: { in: courierIds } }, orderBy: { position: "asc" } }),
  ]);
  const country = countryCode(b.destination);
  const quotes = [];
  const unmatched: { card: string; courier: string; reason: string }[] = [];
  for (const card of chosen) {
    const p = pricing.find((x) => x.courierId === card.courierId);
    if (!p) {
      unmatched.push({ card: card.name, courier: card.courier.name, reason: `ESS, FSC and GST for ${RATE_TYPE_NAMES[b.rateType]} rates aren't set for ${card.courier.name} (Settings → Courier Rate Management → Couriers).` });
      continue;
    }
    if (card.currency !== "INR") {
      unmatched.push({ card: card.name, courier: card.courier.name, reason: `Its prices are in ${card.currency}; ESS is in ₹, so it can't be priced.` });
      continue;
    }
    const own = entries.filter((e) => e.rateCardId === card.id);
    const onList = listed.find((z) => z.rateCardId === card.id);
    const zone = onList ? { key: onList.zoneKey, label: own.find((e) => e.zoneKey === onList.zoneKey)?.zone ?? onList.zone, via: `${onList.destination} is in zone ${onList.zone} (${onList.cell})` } : (() => {
      const e = own.find((x) => headingNames(x.zone).includes(dest) || x.zoneKey === zoneKey(b.destination));
      return e && { key: e.zoneKey, label: e.zone, via: `priced under “${e.zone}”` };
    })();
    if (!zone) {
      unmatched.push({ card: card.name, courier: card.courier.name, reason: `${b.destination} isn't on this card.` });
      continue;
    }
    const ruleRow = rules.find((r) => r.courierId === card.courierId && destKey(r.service) === destKey(card.service)) ?? rules.find((r) => r.courierId === card.courierId && r.service === "");
    const rule = ruleRow ? ruleView(ruleRow) : null;
    const weight = chargeableWeight(b.weightKg, b.dimensions, rule);
    const prices: PriceEntry[] = own.filter((e) => e.zoneKey === zone.key).map((e) => ({ kind: e.kind, fromKg: e.fromKg.toString(), toKg: str(e.toKg), unitKg: str(e.unitKg), price: e.price.toString(), label: e.label, cell: e.cell }));
    const freight = freightFor(prices, weight.chargeableKg);
    if (!freight) {
      unmatched.push({ card: card.name, courier: card.courier.name, reason: `No rate for ${weight.chargeableKg} kg to ${zone.label}.` });
      continue;
    }
    // The courier's surcharge by destination, on its international rates: by the destination's country, never a guess
    const regions = card.scope === "international" ? surcharges.filter((s) => s.courierId === card.courierId).map((s) => ({ name: s.name, countries: s.countries, perKg: s.perKg.toString(), minCharge: s.minCharge.toString() })) : [];
    let surcharge: { region: string; amount: string } | null = null;
    if (regions.length) {
      if (!country) {
        unmatched.push({ card: card.name, courier: card.courier.name, reason: `Can't tell which country “${b.destination}” is, so ${card.courier.name}'s surcharge by destination can't be worked out.` });
        continue;
      }
      surcharge = surchargeFor(regions, country, weight.chargeableKg);
      if (!surcharge) {
        unmatched.push({ card: card.name, courier: card.courier.name, reason: `None of ${card.courier.name}'s surcharge regions covers ${countryName(country)} (Settings → Courier Rate Management → Couriers).` });
        continue;
      }
    }
    quotes.push({
      rateType: card.rateType,
      card: { id: card.id, name: card.name, service: card.service, contents: card.contents, scope: card.scope, origin: card.origin, currency: card.currency, effectiveFrom: card.effectiveFrom.toISOString().slice(0, 10), effectiveTo: card.effectiveTo?.toISOString().slice(0, 10) ?? null, file: card.import?.fileName ?? null },
      courier: card.courier,
      account: card.account,
      zone: zone.label,
      zoneFound: zone.via,
      weight,
      weightRule: rule && { service: rule.service, divisor: rule.divisor, useVolumetric: rule.useVolumetric, minChargeableKg: rule.minChargeableKg, steps: rule.steps },
      surchargeRegion: surcharge?.region ?? null,
      ...priceFor(freight.amount, { marginPercent: p.marginPercent.toString(), ess: p.ess.toString(), fscPercent: p.fscPercent.toString(), gstPercent: p.gstPercent.toString() }, surcharge?.amount),
    });
  }
  quotes.sort((a, b) => Number(a.total) - Number(b.total));
  res.json({ quotes, unmatched, message: quotes.length ? null : NO_RATE });
});
