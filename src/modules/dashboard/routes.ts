import { Router } from "express";
import { z } from "zod";
import { Prisma } from "../../generated/prisma/client.ts";
import { addDays, parseDateOnly, todayIST, toMoney } from "../../lib/format.ts";
import { dateOnlyStr } from "../../lib/http.ts";
import { prisma } from "../../lib/prisma.ts";
import { requirePermission } from "../../middleware/auth.ts";
import { customerScope } from "../customers/routes.ts";
import { followUpScope } from "../follow-ups/routes.ts";
import { leadScope } from "../leads/routes.ts";

// KPI definitions are the report's proposals (section 5, F23) and still need business sign-off:
//   new = leads in the first status (lowest sort order) · active = neither won nor lost
//   openLeadValue = Σ expected value of active leads · convertedValue = Σ expected value of won leads
//   conversionRate = won ÷ all leads × 100 (one decimal) · due today / overdue use the Asia/Kolkata date
// Every figure obeys the same record scope as the lists ("all_records" or own records).
const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

// The lead figures (counts, stages, sources, values, rate) can cover only the leads created in a period of India days:
// ?days=7 or ?days=30 is today and the 6 or 29 days before it; ?from=YYYY-MM-DD&to=YYYY-MM-DD includes both days.
// Neither: all time. Customers and follow-ups are figures for today, whatever the period.
const periodQuery = z
  .object({ days: z.enum(["7", "30"], "Use 7 or 30").optional(), from: dateOnlyStr.optional(), to: dateOnlyStr.optional() })
  .superRefine((q, ctx) => {
    if (q.days && (q.from || q.to)) ctx.addIssue({ code: "custom", path: ["days"], message: "Use either days or from and to" });
    else if (q.from && !q.to) ctx.addIssue({ code: "custom", path: ["to"], message: "Pick an end date" });
    else if (q.to && !q.from) ctx.addIssue({ code: "custom", path: ["from"], message: "Pick a start date" });
    else if (q.from && q.to && q.from > q.to) ctx.addIssue({ code: "custom", path: ["from"], message: "The start date is after the end date" });
  });
// India keeps +05:30 all year (no daylight saving), so a day starts at the same instant every time.
const dayStart = (day: string) => new Date(`${day}T00:00:00+05:30`);

export const dashboardRouter = Router();

dashboardRouter.get("/dashboard/summary", requirePermission("dashboard"), async (req, res) => {
  const q = periodQuery.parse(req.query);
  const period = q.days ? { from: addDays(todayIST(), 1 - Number(q.days)), to: todayIST() } : q.from && q.to ? { from: q.from, to: q.to } : null;
  const leads: Prisma.LeadWhereInput = {
    ...leadScope(req),
    ...(period && { createdAt: { gte: dayStart(period.from), lt: dayStart(addDays(period.to, 1)) } }),
  };
  const followUps = followUpScope(req);
  const today = parseDateOnly(todayIST());

  const [statuses, sources, byStatus, bySource, activeCustomers, followUpsDueToday, followUpsOverdue] = await Promise.all([
    prisma.leadStatus.findMany({ orderBy: { sortOrder: "asc" }, select: { id: true, name: true, isWon: true, isLost: true } }),
    prisma.leadSource.findMany({ select: { id: true, name: true } }),
    prisma.lead.groupBy({ by: ["statusId"], where: leads, _count: { _all: true }, _sum: { expectedValue: true } }),
    prisma.lead.groupBy({ by: ["sourceId"], where: leads, _count: { _all: true } }),
    prisma.customer.count({ where: { ...customerScope(req), status: "active" } }),
    prisma.followUp.count({ where: { ...followUps, status: "pending", dueDate: today } }),
    prisma.followUp.count({ where: { ...followUps, status: "pending", dueDate: { lt: today } } }),
  ]);

  let totalLeads = 0, convertedLeads = 0, lostLeads = 0;
  let openLeadValue = new Prisma.Decimal(0), convertedValue = new Prisma.Decimal(0); // decimal maths, no float drift
  for (const g of byStatus) {
    const status = statuses.find((s) => s.id === g.statusId);
    const value = g._sum.expectedValue ?? new Prisma.Decimal(0);
    totalLeads += g._count._all;
    if (status?.isWon) (convertedLeads += g._count._all), (convertedValue = convertedValue.plus(value));
    else if (status?.isLost) lostLeads += g._count._all;
    else openLeadValue = openLeadValue.plus(value);
  }
  const countFor = (statusId?: string) => byStatus.find((g) => g.statusId === statusId)?._count._all ?? 0;

  res.json({
    period, // the days the lead figures cover, null = all time
    kpis: {
      totalLeads,
      newLeads: countFor(statuses[0]?.id),
      activeLeads: totalLeads - convertedLeads - lostLeads,
      convertedLeads,
      lostLeads,
      activeCustomers,
      followUpsDueToday,
      followUpsOverdue,
      openLeadValue: toMoney(openLeadValue),
      convertedValue: toMoney(convertedValue),
      conversionRate: pct(convertedLeads, totalLeads),
    },
    byStatus: statuses.map((s) => ({ status: s, count: countFor(s.id) })),
    bySource: bySource
      .map((g) => ({
        source: sources.find((s) => s.id === g.sourceId) ?? null, // null = leads with no source
        count: g._count._all,
        share: pct(g._count._all, totalLeads),
      }))
      .sort((a, b) => b.count - a.count),
  });
});
