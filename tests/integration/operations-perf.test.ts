import ExcelJS from "exceljs";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { SHIPMENT_FIELDS } from "../../src/modules/operations/fields.ts";
import { API, hasDb, prisma, resetDb, signedIn } from "../helpers.ts";

// Large files end to end: N rows imported, then imported again in update mode with every tenth row changed. For each
// step it prints the time and the number of SQL statements sent to PostgreSQL (counted at the driver, so raw queries,
// transactions and locks all count). Opt-in, it takes a while on purpose:
//   OPS_PERF=1 OPS_PERF_ROWS=2000,6000,20000 npx vitest run tests/integration/operations-perf.test.ts
const SIZES = (process.env.OPS_PERF_ROWS ?? "20000").split(",").map(Number).filter((n) => n > 0);
const HEADERS = SHIPMENT_FIELDS.map((f) => f.header);

let statements = 0;
const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  statements++;
  return (query as (...a: unknown[]) => unknown).apply(this, args);
} as typeof query;

async function bigWorkbook(rows: number, changed: boolean) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Shipments");
  ws.addRow(HEADERS);
  for (let i = 1; i <= rows; i++) {
    const status = changed && i % 10 === 0 ? "Delivered" : "In Transit";
    ws.addRow([`P${String(i).padStart(7, "0")}`, "Booked", "02/11/2026", `D${i}`, `F${i}`, "Shahi Exports", `Customer ${i % 500}`, (i % 300) / 10 + 0.5, null, "Kochi", "Dubai", "Express", "Picked", "Complete", status, "Raised", "Pending", null, 9876543210, `IMD-${i}`]);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe.skipIf(!hasDb || !process.env.OPS_PERF)("operations: large imports", () => {
  for (const ROWS of SIZES)
    it(`imports ${ROWS.toLocaleString("en-IN")} rows, then updates every tenth`, { timeout: 20 * 60_000 }, async () => {
      await resetDb();
      const { agent } = await signedIn(["operations"]);
      let peak = 0;
      const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 100);
      const step = async <T>(label: string, run: () => Promise<T>) => {
        const [t, q] = [Date.now(), statements];
        const r = await run();
        console.log(`${ROWS} rows · ${label}: ${((Date.now() - t) / 1000).toFixed(1)} s, ${statements - q} SQL statements`);
        return r;
      };
      for (const [mode, changed] of [["add", false], ["update", true]] as const) {
        const bytes = await bigWorkbook(ROWS, changed);
        const up = await step(`${mode} upload`, () => agent.post(`${API}/operations/imports`).attach("file", bytes, "big.xlsx"));
        expect(up.status).toBe(201);
        expect(up.body.rowCount).toBe(ROWS);
        const checked = await step(`${mode} check`, () => agent.post(`${API}/operations/imports/${up.body.id}/validate`).send({ mapping: up.body.mapping, matchKey: "awbNumber", mode }));
        expect(checked.status).toBe(200);
        const done = await step(`${mode} import`, () => agent.post(`${API}/operations/imports/${up.body.id}/commit`).send({}));
        expect(done.status).toBe(200);
        if (mode === "add") expect(done.body.totals).toMatchObject({ created: ROWS, updated: 0, invalid: 0, duplicate: 0 });
        else expect(done.body.totals).toMatchObject({ created: 0, updated: ROWS / 10, unchanged: ROWS - ROWS / 10, invalid: 0, duplicate: 0 });
      }
      clearInterval(sample);
      console.log(`${ROWS} rows · peak memory (test process incl. the API): ${Math.round(peak / 1024 / 1024)} MB`);
      // Accuracy: one shipment per AWB, exactly the tenth rows changed, the rest as first imported
      expect(await prisma.shipment.count()).toBe(ROWS);
      const [dupes] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM (SELECT awb_number FROM shipments GROUP BY awb_number HAVING count(*) > 1) d`;
      expect(dupes!.n).toBe(0);
      expect(await prisma.shipment.count({ where: { shipmentStatus: "Delivered", version: 2 } })).toBe(ROWS / 10);
      expect(await prisma.shipment.count({ where: { shipmentStatus: "In Transit", version: 1 } })).toBe(ROWS - ROWS / 10);
      const tenth = await prisma.shipment.findFirstOrThrow({ where: { awbNumber: "P0000010" } });
      expect([tenth.shipmentStatus, tenth.weightKg?.toFixed(3), tenth.contactNumber, tenth.awbNo]).toEqual(["Delivered", "1.500", "9876543210", "D10"]);
    });
});
