import { z } from "zod";
import { invalid, notFound } from "../../lib/errors.ts";
import { dateOnly } from "../../lib/format.ts";
import { dateOnlyStr, text } from "../../lib/http.ts";
import { prisma } from "../../lib/prisma.ts";

/** A percentage as exact text: 0 to 100, up to 3 decimals. Empty means "not on this card". */
const percent = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .pipe(z.string().regex(/^\d{1,3}(\.\d{1,3})?$/, "Enter a percentage, e.g. 18 or 27.75"))
  .refine((v) => Number(v) <= 100, "Enter at most 100");
const amount = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().regex(/^\d{1,9}(\.\d{1,4})?$/, "Enter an amount, e.g. 150"));

/** A rate card's details: who it is for, when it applies, and the charges on top of its prices. */
export const cardDetails = z
  .object({
    courierId: z.uuid(),
    accountId: z.uuid().nullable().default(null),
    name: text(120),
    scope: z.enum(["domestic", "international"]),
    service: z.string().trim().max(120).default(""),
    contents: z.enum(["any", "document", "non_document"]).default("any"),
    origin: z.string().trim().max(120).default(""),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "A 3-letter currency code, e.g. INR").default("INR"),
    effectiveFrom: dateOnlyStr,
    effectiveTo: dateOnlyStr.nullable().default(null),
    active: z.boolean().default(true),
    fuelPercent: percent.nullable().default(null),
    gstPercent: percent.nullable().default(null),
    gstIncluded: z.boolean().default(false),
    charges: z.array(z.object({ label: text(80), type: z.enum(["fixed", "percent"]), value: amount })).max(20).default([]),
  })
  .refine((d) => !d.effectiveTo || d.effectiveTo >= d.effectiveFrom, { message: "The expiry date must be on or after the effective date.", path: ["effectiveTo"] })
  .refine((d) => !(d.gstIncluded && d.gstPercent), { message: "Leave the GST % empty when the prices include GST.", path: ["gstPercent"] });

/** The courier exists, and the account (if any) is one of its accounts. */
export async function checkAccount(courierId: string, accountId: string | null) {
  const courier = await prisma.courier.findUnique({ where: { id: courierId }, select: { id: true } });
  if (!courier) throw invalid({ courierId: "Choose a courier." });
  if (accountId) {
    const account = await prisma.courierAccount.findUnique({ where: { id: accountId }, select: { courierId: true } });
    if (!account || account.courierId !== courierId) throw invalid({ accountId: "This account isn't one of the courier's accounts." });
  }
}

const str = (d: { toString(): string } | null) => (d === null ? null : d.toString());

/** A rate card as the API shows it (without its prices). */
export async function toCard(id: string) {
  const c = await prisma.rateCard.findUnique({
    where: { id },
    include: {
      courier: { select: { id: true, name: true } },
      account: { select: { id: true, name: true } },
      import: { select: { id: true, fileName: true } },
      createdBy: { select: { id: true, name: true } },
      _count: { select: { entries: true, zones: true } },
    },
  });
  if (!c) throw notFound("Rate card");
  return cardView(c);
}

type CardRow = NonNullable<Awaited<ReturnType<typeof prisma.rateCard.findFirst<{ include: { courier: { select: { id: true; name: true } }; account: { select: { id: true; name: true } }; import: { select: { id: true; fileName: true } }; createdBy: { select: { id: true; name: true } }; _count: { select: { entries: true; zones: true } } } }>>>>;

export const cardView = (c: CardRow) => ({
  id: c.id,
  name: c.name,
  courier: c.courier,
  account: c.account,
  scope: c.scope,
  service: c.service,
  contents: c.contents,
  origin: c.origin,
  currency: c.currency,
  effectiveFrom: dateOnly(c.effectiveFrom),
  effectiveTo: c.effectiveTo && dateOnly(c.effectiveTo),
  active: c.active,
  fuelPercent: str(c.fuelPercent),
  gstPercent: str(c.gstPercent),
  gstIncluded: c.gstIncluded,
  charges: c.charges,
  prices: c._count.entries,
  destinations: c._count.zones,
  import: c.import,
  layout: c.layout,
  createdBy: c.createdBy,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});
