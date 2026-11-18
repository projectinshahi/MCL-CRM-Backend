import { Prisma } from "../../generated/prisma/client.ts";

// The price of a shipment from a rate card, in exact decimals: the chargeable weight (the courier's weight rule), the
// freight for it (the card's slabs), then the card's charges. Amounts are rounded to the paisa line by line, half up,
// and the total is the sum of the lines shown, so the breakdown always adds up.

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
  else if (dims && !rule?.divisor) notes.push("No dimensional divisor is set for this courier, so the dimensions aren't used.");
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
  if (!rule) notes.push("This courier has no weight rule, so the weight is charged as entered.");
  return { actualKg: actual.toString(), volumetricKg: volumetric?.toString() ?? null, chargeableKg: w.toString(), notes };
}

export type PriceEntry = { kind: "flat" | "per_kg" | "additional"; fromKg: string; toKg: string | null; unitKg: string | null; price: string; label: string; cell: string };
export type Freight = { amount: string; basis: string; entry: PriceEntry };

/**
 * The freight for a weight from one zone's prices: the flat slab that covers it; above the largest flat slab, the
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

export type Charge = { label: string; type: "fixed" | "percent"; value: string };
export type CardCharges = { fuelPercent: string | null; gstPercent: string | null; gstIncluded: boolean; charges: Charge[] };
export type Line = { label: string; rate: string | null; amount: string };

const money = (d: Decimal) => d.toDecimalPlaces(2, D.ROUND_HALF_UP);

/** The breakdown: freight, fuel surcharge (on the freight), other charges, GST (on all of those, unless included), total. */
export function breakdown(freight: string, card: CardCharges): { lines: Line[]; total: string } {
  const f = new D(freight);
  const lines: Line[] = [{ label: "Freight", rate: null, amount: money(f).toFixed(2) }];
  let subtotal = money(f);
  if (card.fuelPercent && !new D(card.fuelPercent).isZero()) {
    const fuel = money(f.mul(card.fuelPercent).div(100));
    lines.push({ label: "Fuel surcharge", rate: `${new D(card.fuelPercent)}%`, amount: fuel.toFixed(2) });
    subtotal = subtotal.plus(fuel);
  }
  for (const c of card.charges) {
    const amount = money(c.type === "percent" ? f.mul(c.value).div(100) : new D(c.value));
    lines.push({ label: c.label, rate: c.type === "percent" ? `${new D(c.value)}%` : null, amount: amount.toFixed(2) });
    subtotal = subtotal.plus(amount);
  }
  if (card.gstIncluded) lines.push({ label: "GST", rate: "included in the rates", amount: "0.00" });
  else if (card.gstPercent && !new D(card.gstPercent).isZero()) {
    const gst = money(subtotal.mul(card.gstPercent).div(100));
    lines.push({ label: "GST", rate: `${new D(card.gstPercent)}%`, amount: gst.toFixed(2) });
    subtotal = subtotal.plus(gst);
  }
  return { lines, total: subtotal.toFixed(2) };
}
