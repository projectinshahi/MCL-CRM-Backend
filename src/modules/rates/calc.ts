import { Prisma } from "../../generated/prisma/client.ts";

// The price of a shipment from a rate card, in exact decimals: the chargeable weight (the courier's weight rule), the
// card's country group for the destination (groupFor), that group's rate for the weight (freightFor) and surcharge
// (surchargeOf), then the card's FSC and GST (priceFor).

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

export type Rule = { useVolumetric: boolean; divisor: number | null; minChargeableKg: string | null; steps: { upToKg: number | null; stepKg: number }[] };
export type Dimensions = { lengthCm: string; widthCm: string; heightCm: string; pieces?: number };

export type Weight = { actualKg: string; volumetricKg: string | null; chargeableKg: string; notes: string[] };

/** The weight charged for: the greater of actual and dimensional weight, at least the minimum, rounded up to the band's step. */
export function chargeableWeight(actualKg: string, dims: Dimensions | null, rule: Rule | null): Weight {
  const actual = new D(actualKg);
  const notes: string[] = [];
  let volumetric: Decimal | null = null;
  if (rule?.useVolumetric && dims && rule.divisor)
    volumetric = new D(dims.lengthCm).mul(dims.widthCm).mul(dims.heightCm).mul(dims.pieces ?? 1).div(rule.divisor).toDecimalPlaces(3, D.ROUND_UP);
  else if (dims && !rule?.divisor) notes.push("No dimensional divisor is set for this card, so the dimensions aren't used.");
  let w = volumetric && volumetric.gt(actual) ? volumetric : actual;
  if (volumetric) notes.push(volumetric.gt(actual) ? `Dimensional weight ${volumetric} kg is more than the actual weight, so it is charged.` : `Actual weight is more than the dimensional weight (${volumetric} kg).`);
  if (rule?.minChargeableKg && w.lt(rule.minChargeableKg)) {
    w = new D(rule.minChargeableKg);
    notes.push(`The minimum chargeable weight is ${w} kg.`);
  }
  const band = rule?.steps.find((s) => s.upToKg === null || w.lte(s.upToKg));
  if (band && band.stepKg > 0) {
    const rounded = w.div(band.stepKg).ceil().mul(band.stepKg);
    if (!rounded.eq(w)) notes.push(`Rounded up to the next ${band.stepKg} kg.`);
    w = rounded;
  }
  if (!rule) notes.push("This card has no weight rule, so the weight is charged as entered.");
  return { actualKg: actual.toString(), volumetricKg: volumetric?.toString() ?? null, chargeableKg: w.toString(), notes };
}

export type PriceEntry = { kind: "flat" | "per_kg" | "additional"; fromKg: string; toKg: string | null; unitKg: string | null; price: string; label: string };
export type Freight = { amount: string; basis: string; entry: PriceEntry };

/**
 * The freight for a weight from one group's prices: the flat slab that covers it; above the largest flat slab, the
 * per-kg band it falls in (the one starting nearest below it); else the additional-weight price on top of the largest
 * flat slab. null when the card has no price for that weight: none is ever made up.
 */
export function freightFor(entries: PriceEntry[], kg: string): Freight | null {
  const w = new D(kg);
  const flats = entries.filter((e) => e.kind === "flat").sort((a, b) => new D(a.toKg!).cmp(b.toKg!));
  const flat = flats.find((e) => w.lte(e.toKg!));
  if (flat) return { amount: new D(flat.price).toString(), basis: `${flat.label}: flat ${flat.price}`, entry: flat };
  const perKg = entries
    .filter((e) => e.kind === "per_kg" && w.gte(e.fromKg) && (e.toKg === null || w.lte(e.toKg)))
    .sort((a, b) => new D(b.fromKg).cmp(a.fromKg))[0];
  if (perKg) {
    const unit = new D(perKg.unitKg ?? 1);
    const units = w.div(unit);
    const per = unit.eq(1) ? "kg" : unit.eq("0.45359237") ? "lb" : `${unit} kg`;
    return { amount: units.mul(perKg.price).toString(), basis: `${perKg.label}: ${units.toDecimalPlaces(3)} ${per} × ${perKg.price} per ${per}`, entry: perKg };
  }
  const add = entries.find((e) => e.kind === "additional" && w.gt(e.fromKg));
  const base = add && flats.find((e) => new D(e.toKg!).eq(add.fromKg));
  if (add && base) {
    const steps = w.minus(add.fromKg).div(add.unitKg!).ceil();
    return { amount: new D(base.price).plus(steps.mul(add.price)).toString(), basis: `${base.label}: ${base.price} + ${steps} × ${add.label} at ${add.price}`, entry: add };
  }
  return null;
}

/** A card's country group for a destination's country: the group listing it, else Rest of World (the one listing none). null: not on the card. */
export function groupFor<G extends { countries: string[] }>(groups: G[], country: string): G | null {
  return groups.find((g) => g.countries.includes(country)) ?? groups.find((g) => !g.countries.length) ?? null;
}

/** A group's surcharge (FedEx's demand surcharge, Aramex's ESS, a fixed ESS): ₹ per chargeable kg, at least its minimum. */
export function surchargeOf(g: { perKg: string | Decimal; minCharge: string | Decimal }, chargeableKg: string): string {
  const perKg = new D(g.perKg).mul(chargeableKg);
  return (perKg.lt(g.minCharge) ? new D(g.minCharge) : perKg).toString();
}

export type Pricing = { fscPercent: string; gstPercent: string; formulaMode: "ds" | "ess" | "rate_only" };
export type Price = { price: string; gstPercent: string; gst: string; total: string; breakdown: { rate: string; surcharge: string; fscPercent: string; fsc: string } };

const money = (d: Decimal) => d.toDecimalPlaces(2, D.ROUND_HALF_UP);

/**
 * The customer's price from the card's rate for the weight, the surcharge by destination and the card's FSC and GST:
 * FSC = (rate + surcharge) × FSC % (ds and ess: the surcharge called DS or ESS) or rate × FSC % (rate_only); price = rate + surcharge + FSC;
 * GST = price × GST %; total = price + GST. The price and GST are rounded to the paisa (half up), so price + GST is the
 * total shown. The breakdown (for administrators only) shows the rate to the paisa and the FSC that makes up the price.
 */
export function priceFor(rate: string, p: Pricing, surcharge = "0"): Price {
  const fsc = new D(p.fscPercent).div(100).plus(1);
  const price = money(p.formulaMode === "rate_only" ? new D(rate).mul(fsc).plus(surcharge) : new D(rate).plus(surcharge).mul(fsc));
  const gst = money(price.mul(p.gstPercent).div(100));
  const shownRate = money(new D(rate));
  return {
    price: price.toFixed(2),
    gstPercent: new D(p.gstPercent).toString(),
    gst: gst.toFixed(2),
    total: price.plus(gst).toFixed(2),
    breakdown: { rate: shownRate.toFixed(2), surcharge: new D(surcharge).toFixed(2), fscPercent: new D(p.fscPercent).toString(), fsc: price.minus(shownRate).minus(surcharge).toFixed(2) },
  };
}
