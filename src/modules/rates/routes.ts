import { Router, type Request } from "express";
import { z } from "zod";
import { Prisma } from "../../generated/prisma/client.ts";
import { audit } from "../../lib/audit.ts";
import { codeOfName, countryCode, countryName, COUNTRIES } from "../../lib/countries.ts";
import { invalid, notFound } from "../../lib/errors.ts";
import { parseDateOnly, todayIST } from "../../lib/format.ts";
import { idParam, text } from "../../lib/http.ts";
import { prisma } from "../../lib/prisma.ts";
import { me, requirePermission } from "../../middleware/auth.ts";
import { chargeableWeight, freightFor, groupFor, priceFor, surchargeOf, type PriceEntry, type Rule } from "./calc.ts";
import { cardFields, cardInclude, cardView, newCardFields, RATE_TYPES, rupees, toCard } from "./shared.ts";

// Settings → Courier Rate Management (rate cards with their country groups, each with its countries, surcharge and
// weight-slab prices, their FSC and GST, and the couriers' weight rules: the "settings" permission) and the Rate
// Calculator's prices from them ("calculator").

export const ratesRouter = Router();
const admin = requirePermission("settings");
const calculator = requirePermission("calculator");
type Tx = Prisma.TransactionClient;

const str = (d: { toString(): string } | null) => (d === null ? null : d.toString());
const ruleView = (r: { id: string; useVolumetric: boolean; divisor: number | null; minChargeableKg: Prisma.Decimal | null; steps: Prisma.JsonValue; updatedAt: Date }) => ({
  id: r.id,
  useVolumetric: r.useVolumetric,
  divisor: r.divisor,
  minChargeableKg: str(r.minChargeableKg),
  steps: r.steps as Rule["steps"],
  updatedAt: r.updatedAt,
});

// ---------- couriers: one per rate card name ----------

/** The courier of the cards with this name (any case), else the courier with this name; null: none yet. */
async function courierNamed(tx: Tx, name: string, exceptCard?: string) {
  const card = await tx.rateCard.findFirst({ where: { name: { equals: name, mode: "insensitive" }, ...(exceptCard && { id: { not: exceptCard } }) }, select: { courierId: true } });
  return card?.courierId ?? (await tx.courier.findFirst({ where: { name: { equals: name, mode: "insensitive" } }, select: { id: true } }))?.id ?? null;
}

/** A new courier for a card name, with the weight rule of the courier its card comes from (renamed or copied), if any. */
async function newCourier(tx: Tx, name: string, rulesFrom: string | null, actor: string) {
  const { id } = await tx.courier.create({ data: { name }, select: { id: true } });
  const rules = rulesFrom ? await tx.weightRule.findMany({ where: { courierId: rulesFrom } }) : [];
  if (rules.length)
    await tx.weightRule.createMany({ data: rules.map((r) => ({ courierId: id, service: r.service, useVolumetric: r.useVolumetric, divisor: r.divisor, minChargeableKg: r.minChargeableKg, steps: r.steps as Prisma.InputJsonValue, updatedById: actor })) });
  return id;
}

/** A courier that no card names any more and has no weight rule goes. */
const dropIfUnused = (tx: Tx, courierId: string) => tx.courier.deleteMany({ where: { id: courierId, rateCards: { none: {} }, weightRules: { none: {} }, accounts: { none: {} } } });

/** The couriers with the names of their rate cards and their weight rule: for Weight Rules. */
ratesRouter.get("/couriers", admin, async (_req, res) => {
  const couriers = await prisma.courier.findMany({ orderBy: { name: "asc" }, include: { weightRules: true, rateCards: { select: { name: true }, orderBy: { name: "asc" } } } });
  res.json(couriers.map((c) => ({ id: c.id, name: c.name, rateCards: [...new Set(c.rateCards.map((r) => r.name))], weightRules: c.weightRules.map(ruleView) })));
});

// ---------- weight rules ----------

const weightRuleBody = z
  .object({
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

/** Sets how a courier (the cards with its name) works out the weight it charges for. */
ratesRouter.put("/couriers/:id/weight-rules", admin, async (req, res) => {
  const courierId = idParam(req);
  const body = weightRuleBody.parse(req.body);
  if (!(await prisma.courier.findUnique({ where: { id: courierId } }))) throw notFound("Courier");
  const data = { ...body, updatedById: me(req).id };
  const r = await prisma.weightRule.upsert({ where: { courierId_service: { courierId, service: "" } }, create: { courierId, ...data }, update: data });
  await audit(prisma, { actorId: me(req).id, action: "weight_rule_saved", entityType: "weight_rule", entityId: r.id, after: body, ip: req.ip });
  res.json(ruleView(r));
});

ratesRouter.delete("/weight-rules/:id", admin, async (req, res) => {
  const id = idParam(req);
  const r = await prisma.weightRule.findUnique({ where: { id } });
  if (!r) throw notFound("Weight rule");
  await prisma.$transaction(async (tx) => {
    await tx.weightRule.delete({ where: { id } });
    await dropIfUnused(tx, r.courierId);
    await audit(tx, { actorId: me(req).id, action: "weight_rule_removed", entityType: "weight_rule", entityId: id, before: ruleView(r), ip: req.ip });
  });
  res.status(204).end();
});

// ---------- rate cards ----------

ratesRouter.get("/rate-cards", admin, async (_req, res) => {
  const cards = await prisma.rateCard.findMany({ include: cardInclude, orderBy: [{ name: "asc" }, { createdAt: "asc" }] });
  res.json(cards.map(cardView));
});

type Kind = "flat" | "per_kg" | "additional";
type EntryRow = { kind: Kind; fromKg: Prisma.Decimal; toKg: Prisma.Decimal | null; unitKg: Prisma.Decimal | null; price: Prisma.Decimal; label: string };
type GroupRow = { id: string; name: string; countries: string[]; perKg: Prisma.Decimal; minCharge: Prisma.Decimal; entries: EntryRow[] };
const slabOrder = [{ kind: "asc" }, { fromKg: "asc" }, { toKg: "asc" }] satisfies Prisma.RateEntryOrderByWithRelationInput[];
const withSlabs = { entries: { orderBy: slabOrder } } as const;
const byName = (a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base" });

/** A country group as the API shows it: its countries by name (none: Rest of World), its surcharge and its weight slabs. */
const groupView = (g: GroupRow) => ({
  id: g.id,
  name: g.name,
  restOfWorld: !g.countries.length,
  countries: g.countries.map(countryName).sort(byName),
  perKg: g.perKg.toString(),
  minCharge: g.minCharge.toString(),
  slabs: g.entries.map((e) => ({ kind: e.kind, fromKg: e.fromKg.toString(), toKg: str(e.toKg), unitKg: str(e.unitKg), price: e.price.toString(), label: e.label })),
});

/** One rate card with its country groups in order: each with its countries, surcharge and weight-slab prices. */
ratesRouter.get("/rate-cards/:id", admin, async (req, res) => {
  const id = idParam(req);
  const card = await toCard(id);
  const groups = await prisma.rateCardGroup.findMany({ where: { rateCardId: id }, include: withSlabs, orderBy: { position: "asc" } });
  res.json({ ...card, countryGroups: groups.map(groupView) });
});

/**
 * Edits a card's name, rate type, FSC, GST, formula or Active. Renamed, it moves to the courier of the cards with its new
 * name (or its courier is renamed with it, when no other card shares it). Its country groups are edited with POST, PUT
 * and DELETE /rate-cards/:id/groups.
 */
ratesRouter.patch("/rate-cards/:id", admin, async (req, res) => {
  const id = idParam(req);
  const body = cardFields.partial().strict().parse(req.body);
  const before = await prisma.rateCard.findUnique({ where: { id } });
  if (!before) throw notFound("Rate card");
  const actor = me(req).id;
  await prisma.$transaction(async (tx) => {
    let courierId = before.courierId;
    if (body.name !== undefined && body.name !== before.name) {
      const shared = await tx.rateCard.count({ where: { courierId, id: { not: id } } });
      const named = await courierNamed(tx, body.name, id);
      if (named) courierId = named;
      else if (!shared) await tx.courier.update({ where: { id: courierId }, data: { name: body.name } });
      else courierId = await newCourier(tx, body.name, courierId, actor);
    }
    await tx.rateCard.update({ where: { id }, data: { ...body, courierId, updatedById: actor } });
    if (courierId !== before.courierId) await dropIfUnused(tx, before.courierId);
    await audit(tx, { actorId: actor, action: "rate_card_updated", entityType: "rate_card", entityId: id, before: { name: before.name, rateType: before.rateType, fscPercent: before.fscPercent.toString(), gstPercent: before.gstPercent.toString(), formulaMode: before.formulaMode, active: before.active }, after: body, ip: req.ip });
  });
  res.json(await toCard(id));
});

/** Deletes a rate card with its country groups and prices. */
ratesRouter.delete("/rate-cards/:id", admin, async (req, res) => {
  const id = idParam(req);
  const card = await toCard(id);
  const { courierId } = (await prisma.rateCard.findUnique({ where: { id }, select: { courierId: true } }))!;
  await prisma.$transaction(async (tx) => {
    await tx.rateCard.delete({ where: { id } });
    await dropIfUnused(tx, courierId);
    await audit(tx, { actorId: me(req).id, action: "rate_card_deleted", entityType: "rate_card", entityId: id, before: { name: card.name, rateType: card.rateType, prices: card.prices, groups: card.groups }, ip: req.ip });
  });
  res.status(204).end();
});

/**
 * A new rate card: empty (its country groups are then entered on its page), or a copy of another card's country groups
 * with their prices (`copyFrom`). The other fields keep their defaults: no account, international, from today, in ₹. A
 * card without prices is never used by the calculator.
 */
ratesRouter.post("/rate-cards", admin, async (req, res) => {
  const { copyFrom, ...d } = newCardFields.extend({ copyFrom: z.uuid().nullable().default(null) }).parse(req.body);
  const source = copyFrom ? await prisma.rateCard.findUnique({ where: { id: copyFrom }, select: { id: true, name: true, courierId: true } }) : null;
  if (copyFrom && !source) throw notFound("Rate card");
  const actor = me(req).id;
  const card = await prisma.$transaction(
    async (tx) => {
      const courierId = (await courierNamed(tx, d.name)) ?? (await newCourier(tx, d.name, source?.courierId ?? null, actor));
      const created = await tx.rateCard.create({ data: { ...d, courierId, effectiveFrom: parseDateOnly(todayIST()), createdById: actor } });
      const copied = { groups: 0, prices: 0 };
      if (source) {
        copied.groups = await tx.$executeRaw`
          INSERT INTO rate_card_groups (id, rate_card_id, position, name, countries, per_kg, min_charge)
          SELECT gen_random_uuid(), ${created.id}::uuid, position, name, countries, per_kg, min_charge FROM rate_card_groups WHERE rate_card_id = ${source.id}::uuid`;
        copied.prices = await tx.$executeRaw`
          INSERT INTO rate_entries (id, rate_card_id, group_id, kind, from_kg, to_kg, unit_kg, price, label)
          SELECT gen_random_uuid(), ${created.id}::uuid, n.id, e.kind, e.from_kg, e.to_kg, e.unit_kg, e.price, e.label
          FROM rate_entries e
          JOIN rate_card_groups o ON o.id = e.group_id
          JOIN rate_card_groups n ON n.rate_card_id = ${created.id}::uuid AND n.name = o.name
          WHERE o.rate_card_id = ${source.id}::uuid`;
      }
      await audit(tx, { actorId: actor, action: "rate_card_created", entityType: "rate_card", entityId: created.id, after: { ...d, copiedFrom: source && { id: source.id, name: source.name }, ...copied }, ip: req.ip });
      return created;
    },
    { timeout: 60_000 },
  );
  res.status(201).json(await toCard(card.id));
});

// ---------- a card's country groups ----------

const D = Prisma.Decimal;
const num = (v: string | Prisma.Decimal | null) => (v === null ? null : new D(v).toString());
// A slab as identified across edits: where a flat or "each further" slab starts follows from the other slabs, so it isn't part of it
const slabKey = (s: { kind: Kind; fromKg: string | Prisma.Decimal; toKg: string | Prisma.Decimal | null; unitKg: string | Prisma.Decimal | null }) =>
  `${s.kind}|${s.kind === "per_kg" ? num(s.fromKg) : ""}|${num(s.toKg)}|${num(s.unitKg)}`;

const kgText = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().regex(/^\d{1,7}(\.\d{1,8})?$/, "Enter a weight in kg"));
const kgAbove0 = kgText.refine((v) => Number(v) > 0, "Enter a weight above 0");
const priceText = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .pipe(z.string().regex(/^\d{1,13}(\.\d{1,10})?$/, "Enter a price, e.g. 1200 or 450.50"))
  .refine((v) => Number(v) > 0, "Enter a price above 0");
/** A weight slab: a flat price up to toKg; a price per unitKg (1 = per kg) from fromKg to toKg (or above); a price per further unitKg above the heaviest flat slab. */
const slabRow = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("flat"), toKg: kgAbove0, price: priceText }).strict(),
  z.object({ kind: z.literal("per_kg"), fromKg: kgText, toKg: kgAbove0.nullable().default(null), unitKg: kgAbove0.default("1"), price: priceText }).strict(),
  z.object({ kind: z.literal("additional"), unitKg: kgAbove0, price: priceText }).strict(),
]);
const INF = new D(Infinity);
const bandText = (b: { from: Prisma.Decimal; to: Prisma.Decimal | null }) => (b.to ? `${b.from}–${b.to} kg` : `from ${b.from} kg`);

/**
 * A country group as entered: its name; its countries by name, as /settings/countries lists them (or Rest of World:
 * every country not in another group); its surcharge, ₹ per kg and the minimum (0 for none); and its weight slabs, which
 * don't overlap.
 */
const groupBody = z
  .object({
    name: text(60),
    restOfWorld: z.boolean().default(false),
    countries: z.array(z.string().trim().max(100)).max(COUNTRIES.length).default([]),
    perKg: rupees.default("0"),
    minCharge: rupees.default("0"),
    slabs: z.array(slabRow).min(1, "Add a weight slab.").max(300),
  })
  .strict()
  .superRefine((g, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    if (g.restOfWorld && g.countries.length) issue(["countries"], "A Rest of World group has no countries of its own.");
    if (!g.restOfWorld && !g.countries.length) issue(["countries"], "Add its countries, or tick Rest of World.");
    const seen = new Set<string>();
    for (const name of g.countries) {
      const code = codeOfName(name);
      if (!code) issue(["countries"], `“${name}” isn't on the country list.`);
      else if (seen.has(code)) issue(["countries"], `${countryName(code)} is listed twice.`);
      else seen.add(code);
    }
    const top = g.slabs.reduce<Prisma.Decimal | null>((m, w) => (w.kind === "flat" && (!m || m.lt(w.toKg)) ? new D(w.toKg) : m), null);
    const flats = new Set<string>();
    const bands: { from: Prisma.Decimal; to: Prisma.Decimal | null }[] = [];
    let additional = false;
    g.slabs.forEach((w, i) => {
      if (w.kind === "flat") {
        const k = new D(w.toKg).toString();
        if (flats.has(k)) issue(["slabs", i, "toKg"], `Another flat slab is also up to ${k} kg.`);
        flats.add(k);
      } else if (w.kind === "per_kg") {
        const band = { from: new D(w.fromKg), to: w.toKg === null ? null : new D(w.toKg) };
        const clash = bands.find((x) => band.from.eq(x.from) || (band.from.lt(x.to ?? INF) && x.from.lt(band.to ?? INF)));
        if (band.to && band.to.lt(band.from)) issue(["slabs", i, "toKg"], "The band must end at or after its start.");
        else if (top && band.from.lt(top)) issue(["slabs", i, "fromKg"], `Start per-kg bands at ${top} kg or above: lighter weights are priced by the flat slabs.`);
        else if (clash) issue(["slabs", i, "fromKg"], `Overlaps the per-kg band ${bandText(clash)}.`);
        bands.push(band);
      } else {
        if (additional) issue(["slabs", i, "kind"], "Only one “each further” slab: it adds to the heaviest flat slab.");
        else if (!top) issue(["slabs", i, "kind"], "Add a flat slab for the “each further” price to add to.");
        additional = true;
      }
    });
  })
  .transform((g) => ({ ...g, countries: g.countries.map((n) => codeOfName(n)!) }));
type GroupInput = z.infer<typeof groupBody>;

/** A group's slabs as stored: where a flat or "each further" slab starts follows from the others; a slab that didn't change keeps its label. */
function entriesOf(slabs: GroupInput["slabs"], old: EntryRow[], rateCardId: string, groupId: string) {
  const labelOf = new Map(old.map((e) => [slabKey(e), e.label]));
  const flatTo = slabs.flatMap((w) => (w.kind === "flat" ? [new D(w.toKg)] : [])).sort((a, b) => a.cmp(b));
  const top = flatTo.at(-1)?.toString() ?? "0";
  const used = new Set<string>();
  return slabs.map((w) => {
    const s =
      w.kind === "flat"
        ? { kind: w.kind, fromKg: flatTo.filter((t) => t.lt(w.toKg)).at(-1)?.toString() ?? "0", toKg: num(w.toKg), unitKg: null }
        : w.kind === "per_kg"
          ? { kind: w.kind, fromKg: num(w.fromKg)!, toKg: num(w.toKg), unitKg: num(w.unitKg) }
          : { kind: w.kind, fromKg: top, toKg: null, unitKg: num(w.unitKg) };
    let label = labelOf.get(slabKey(s)) ?? (s.kind === "flat" ? s.toKg! : s.kind === "per_kg" ? (s.toKg ? `${s.fromKg}-${s.toKg}` : `${s.fromKg} and above`) : `Add'l ${s.unitKg}`);
    for (let n = 2; used.has(label); n++) label = `${label} (${n})`;
    used.add(label);
    return { rateCardId, groupId, ...s, price: w.price, label };
  });
}

/** Against the card's other groups: each name once, each country in one group, one Rest of World. */
function checkAgainst(others: { name: string; countries: string[] }[], g: GroupInput) {
  const problems: Record<string, string> = {};
  const named = others.find((o) => o.name.toLowerCase() === g.name.toLowerCase());
  if (named) problems.name = `Another group is called “${named.name}”.`;
  const rest = others.find((o) => !o.countries.length);
  if (g.restOfWorld && rest) problems.restOfWorld = `“${rest.name}” is already Rest of World.`;
  const taken = g.countries.flatMap((c) => {
    const o = others.find((x) => x.countries.includes(c));
    return o ? [`${countryName(c)} is already in “${o.name}”.`] : [];
  });
  if (taken.length) problems.countries = taken.join(" ");
  if (Object.keys(problems).length) throw invalid(problems);
}

const groupParam = (req: Request) => {
  const r = z.uuid().safeParse(req.params.groupId);
  if (!r.success) throw notFound("Country group");
  return r.data;
};

/** Saves one country group, new or replacing the one given: its name, countries, surcharge and slabs together. The calculator uses it at once. */
async function saveGroup(req: Request, groupId: string | null) {
  const id = idParam(req);
  const g = groupBody.parse(req.body);
  await toCard(id);
  const actor = me(req).id;
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM rate_cards WHERE id = ${id}::uuid FOR UPDATE`; // one save at a time per card: a country never ends up in two groups
    const all = await tx.rateCardGroup.findMany({ where: { rateCardId: id }, include: withSlabs });
    const before = groupId ? all.find((x) => x.id === groupId) : undefined;
    if (groupId && !before) throw notFound("Country group");
    checkAgainst(all.filter((x) => x.id !== groupId), g);
    const data = { name: g.name, countries: g.countries, perKg: g.perKg, minCharge: g.minCharge };
    const saved = before
      ? await tx.rateCardGroup.update({ where: { id: before.id }, data })
      : await tx.rateCardGroup.create({ data: { ...data, rateCardId: id, position: Math.max(0, ...all.map((x) => x.position)) + 1 } });
    await tx.rateEntry.deleteMany({ where: { groupId: saved.id } });
    await tx.rateEntry.createMany({ data: entriesOf(g.slabs, before?.entries ?? [], id, saved.id) });
    await tx.rateCard.update({ where: { id }, data: { updatedById: actor } });
    const after = groupView(await tx.rateCardGroup.findUniqueOrThrow({ where: { id: saved.id }, include: withSlabs }));
    await audit(tx, { actorId: actor, action: "rate_card_updated", entityType: "rate_card", entityId: id, before: { group: before ? groupView(before) : null }, after: { group: after }, ip: req.ip });
    return after;
  });
}

ratesRouter.post("/rate-cards/:id/groups", admin, async (req, res) => {
  res.status(201).json(await saveGroup(req, null));
});

ratesRouter.put("/rate-cards/:id/groups/:groupId", admin, async (req, res) => {
  res.json(await saveGroup(req, groupParam(req)));
});

/** Deletes a country group with its prices: its countries aren't quoted on this card any more (unless it has a Rest of World group). */
ratesRouter.delete("/rate-cards/:id/groups/:groupId", admin, async (req, res) => {
  const id = idParam(req);
  const groupId = groupParam(req);
  const g = await prisma.rateCardGroup.findFirst({ where: { id: groupId, rateCardId: id }, include: withSlabs });
  if (!g) throw notFound("Country group");
  const actor = me(req).id;
  await prisma.$transaction(async (tx) => {
    await tx.rateCardGroup.delete({ where: { id: groupId } });
    await tx.rateCard.update({ where: { id }, data: { updatedById: actor } });
    await audit(tx, { actorId: actor, action: "rate_card_updated", entityType: "rate_card", entityId: id, before: { group: groupView(g) }, after: { group: null }, ip: req.ip });
  });
  res.status(204).end();
});

// ---------- the calculator ----------

/** The cards the calculator uses: switched on, with prices (a card still being entered is never quoted). */
const liveCards = (where: Prisma.RateCardWhereInput = {}): Prisma.RateCardWhereInput => ({ active: true, entries: { some: {} }, ...where });

/** What can be chosen: the cards in use, by name, with their rate type. */
ratesRouter.get("/calculator/options", calculator, async (_req, res) => {
  const cards = await prisma.rateCard.findMany({ where: liveCards(), select: { id: true, name: true, rateType: true }, orderBy: [{ name: "asc" }, { createdAt: "asc" }] });
  res.json({ cards });
});

const weightText = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().regex(/^\d{1,5}(\.\d{1,3})?$/, "Enter a weight in kg (up to 3 decimals)"));
const cm = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().regex(/^\d{1,4}(\.\d{1,2})?$/, "Enter centimetres"));
const quoteBody = z
  .object({
    rateType: z.enum(RATE_TYPES),
    cardId: z.uuid().nullable().default(null), // null: every card of the rate type, to compare
    destination: text(120),
    weightKg: weightText.refine((v) => Number(v) > 0, "Enter a weight above 0"),
    dimensions: z.object({ lengthCm: cm, widthCm: cm, heightCm: cm }).nullable().default(null),
  })
  .strict();

const NO_RATE = "No rate configured for this destination and weight.";

/**
 * Prices a shipment from every card in use of the rate type (or the one card chosen): the card's country group for the
 * destination's country, that group's rate for the chargeable weight and its surcharge, then the card's FSC (on the rate
 * and surcharge, or the rate only) and GST. Everyone sees the price, GST and total; administrators ("settings") also the
 * rate, surcharge and FSC.
 */
ratesRouter.post("/calculator/quote", calculator, async (req, res) => {
  const b = quoteBody.parse(req.body);
  const breakdown = req.auth!.permissions.has("settings");
  const country = countryCode(b.destination);
  const cards = await prisma.rateCard.findMany({ where: liveCards({ rateType: b.rateType, ...(b.cardId && { id: b.cardId }) }), include: { groups: true }, orderBy: [{ name: "asc" }, { createdAt: "asc" }] });
  const groupOf = new Map(cards.map((c) => [c.id, country ? groupFor(c.groups, country) : null]));
  const ids = [...groupOf.values()].flatMap((g) => (g ? [g.id] : []));
  const [entries, rules] = await Promise.all([
    ids.length ? prisma.rateEntry.findMany({ where: { groupId: { in: ids } } }) : [],
    prisma.weightRule.findMany({ where: { courierId: { in: cards.map((c) => c.courierId) }, service: "" } }),
  ]);
  const quotes = [];
  const unmatched: { card: string; reason: string }[] = [];
  for (const card of cards) {
    const group = groupOf.get(card.id);
    if (!group) {
      unmatched.push({ card: card.name, reason: `${b.destination} isn't on this card.` });
      continue;
    }
    const ruleRow = rules.find((r) => r.courierId === card.courierId);
    const rule = ruleRow ? ruleView(ruleRow) : null;
    const weight = chargeableWeight(b.weightKg, b.dimensions, rule);
    const prices: PriceEntry[] = entries.filter((e) => e.groupId === group.id).map((e) => ({ kind: e.kind, fromKg: e.fromKg.toString(), toKg: str(e.toKg), unitKg: str(e.unitKg), price: e.price.toString(), label: e.label }));
    const freight = freightFor(prices, weight.chargeableKg);
    if (!freight) {
      unmatched.push({ card: card.name, reason: `No rate for ${weight.chargeableKg} kg to ${group.name}.` });
      continue;
    }
    const { breakdown: parts, ...price } = priceFor(freight.amount, { fscPercent: card.fscPercent.toString(), gstPercent: card.gstPercent.toString(), formulaMode: card.formulaMode }, surchargeOf(group, weight.chargeableKg));
    quotes.push({
      card: { id: card.id, name: card.name },
      rateType: card.rateType,
      group: group.name,
      weight,
      weightRule: rule && { divisor: rule.divisor, useVolumetric: rule.useVolumetric, minChargeableKg: rule.minChargeableKg, steps: rule.steps },
      ...price,
      ...(breakdown && { breakdown: { ...parts, formulaMode: card.formulaMode } }),
    });
  }
  quotes.sort((x, y) => Number(x.total) - Number(y.total));
  res.json({ quotes, unmatched, message: quotes.length ? null : NO_RATE });
});
