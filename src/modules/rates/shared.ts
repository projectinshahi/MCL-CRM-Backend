import { z } from "zod";
import { notFound } from "../../lib/errors.ts";
import { text } from "../../lib/http.ts";
import { prisma } from "../../lib/prisma.ts";

export const RATE_TYPES = ["b2b", "dc", "co_courier"] as const;
/** The calculation equation: RATE + DS + FSC + GST, RATE + ESS + FSC + GST (both FSC on the rate and surcharge), or FSC on the rate only. */
export const FORMULA_MODES = ["ds", "ess", "rate_only"] as const;

/** A percentage as exact text: 0 to 100, up to 3 decimals. */
export const percent = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .pipe(z.string().regex(/^\d{1,3}(\.\d{1,3})?$/, "Enter a percentage, e.g. 18 or 27.75"))
  .refine((v) => Number(v) <= 100, "Enter at most 100");
/** Rupees as exact text, up to 2 decimals. */
export const rupees = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, "Enter an amount in ₹, e.g. 150"));

/**
 * What is entered for a rate card: its name (the courier is the one named like it), rate type, FSC and GST, its
 * calculation equation (formulaMode), and whether the calculator uses it. No defaults here: an edit changes only what
 * it sends (zod applies defaults inside .partial()); a new card's are in newCardFields.
 */
export const cardFields = z
  .object({
    name: text(120),
    rateType: z.enum(RATE_TYPES),
    fscPercent: percent,
    gstPercent: percent,
    formulaMode: z.enum(FORMULA_MODES),
    active: z.boolean(),
  })
  .strict();
/** A new card: B2B, RATE + DS + FSC + GST and Active unless given. */
export const newCardFields = cardFields.extend({
  rateType: cardFields.shape.rateType.default("b2b"),
  formulaMode: cardFields.shape.formulaMode.default("ds"),
  active: cardFields.shape.active.default(true),
});

export const cardInclude = { createdBy: { select: { id: true, name: true } }, _count: { select: { entries: true, groups: true } } } as const;

/** A rate card as the API shows it (without its country groups): how many groups and prices it has. */
export async function toCard(id: string) {
  const c = await prisma.rateCard.findUnique({ where: { id }, include: cardInclude });
  if (!c) throw notFound("Rate card");
  return cardView(c);
}

type CardRow = NonNullable<Awaited<ReturnType<typeof prisma.rateCard.findFirst<{ include: typeof cardInclude }>>>>;

export const cardView = (c: CardRow) => ({
  id: c.id,
  name: c.name,
  rateType: c.rateType,
  fscPercent: c.fscPercent.toString(),
  gstPercent: c.gstPercent.toString(),
  formulaMode: c.formulaMode,
  active: c.active,
  groups: c._count.groups,
  prices: c._count.entries,
  createdBy: c.createdBy,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});
