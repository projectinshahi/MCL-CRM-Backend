import { describe, expect, it } from "vitest";
import { breakdown, chargeableWeight, freightFor, type PriceEntry } from "../../src/modules/rates/calc.ts";
import { destKey, detectZoneList, readPrice, readTable, readWeightLabel, readZones, suggestTables, zoneKey } from "../../src/modules/rates/parse.ts";
import type { Cell } from "../../src/lib/excel.ts";

describe("rate card weight labels (as written on the client's cards)", () => {
  const read = (c: Cell, unit: "kg" | "lb" = "kg") => readWeightLabel(c, unit);
  it("reads flat slabs", () => {
    expect(read(0.5)).toMatchObject({ kind: "flat", toKg: "0.5" });
    expect(read("1 KG")).toMatchObject({ kind: "flat", toKg: "1" });
    expect(read("250 GM")).toMatchObject({ kind: "flat", toKg: "0.25" });
    expect(read("Upto 2 Kgs")).toMatchObject({ kind: "flat", toKg: "2" });
  });
  it("reads per-kg bands, open-ended bands and per-kg prices at one weight", () => {
    expect(read("20-44")).toMatchObject({ kind: "per_kg", fromKg: "20", toKg: "44", unitKg: "1" });
    expect(read("6 TO 11KG")).toMatchObject({ kind: "per_kg", fromKg: "6", toKg: "11" });
    expect(read("21 KG ABOVE")).toMatchObject({ kind: "per_kg", fromKg: "21", toKg: null });
    expect(read("6 KG ABOVE PER KG")).toMatchObject({ kind: "per_kg", fromKg: "6", toKg: null });
    expect(read("6  KG + PER KG")).toMatchObject({ kind: "per_kg", fromKg: "6", toKg: null });
    expect(read("6 PLUS PER KG")).toMatchObject({ kind: "per_kg", fromKg: "6", toKg: null });
    expect(read("11Kg++")).toMatchObject({ kind: "per_kg", fromKg: "11", toKg: null });
    expect(read("2 KG/kg")).toMatchObject({ kind: "per_kg", fromKg: "2", toKg: "2" });
    expect(read("3/ KG")).toMatchObject({ kind: "per_kg", fromKg: "3", toKg: "3" });
  });
  it("reads additional weight, pounds exactly, and leaves what it can't read to the administrator", () => {
    expect(read("Add'l 500 gm")).toMatchObject({ kind: "additional", unitKg: "0.5" });
    expect(read("Additional 0.5 Kg")).toMatchObject({ kind: "additional", unitKg: "0.5" });
    expect(read(2, "lb")).toMatchObject({ kind: "flat", toKg: "0.90718474" });
    expect(read("6 lbs +", "kg")).toMatchObject({ kind: "per_kg", fromKg: "2.72155422", unitKg: "0.45359237" });
    for (const label of ["Doc", "Weight (KG)", "NEED TO CHECK THE RATE", 0, null]) expect(read(label)).toBeNull();
  });
});

describe("rate card prices", () => {
  it("keep Excel's 15 significant digits: float noise goes, the client's figures stay", () => {
    expect(readPrice(2596.8900000000003)).toEqual({ price: "2596.89" });
    expect(readPrice(1066.6666666666667)).toEqual({ price: "1066.66666666667" });
    expect(readPrice(2765.2542637923534)).toEqual({ price: "2765.25426379235" });
    expect(readPrice("₹ 1,234.50")).toEqual({ price: "1234.5" });
  });
  it("are never made up: blanks and dashes have no rate; 0, text and errors are reported", () => {
    for (const c of [null, "-", "N/A"]) expect(readPrice(c)).toEqual({ skip: true });
    expect(readPrice(0)).toEqual({ problem: "0 isn't a price" });
    expect(readPrice("NEED TO CHECK THE RATE")).toHaveProperty("problem");
    expect(readPrice({ e: "#REF!" })).toHaveProperty("problem");
  });
});

// A FedEx-like sheet: a title, a stacked "Pak" table, then the "Package" table with per-kg bands and a stray note
const fedex: Cell[][] = [
  ["Weight", "FedEx International Priority"],
  [],
  [null, "Zone A", "Zone B"],
  [null, "INR", "INR"],
  ["Doc", 1093.54, 1063.58],
  [],
  ["Weight (KG)", "Package"],
  [null, "Zone A", "Zone B"],
  [null, "INR", "INR"],
  [0.5, 1093.54, 1155.6000000000001],
  [1, 1251.9, 1233.71],
  [20, 8466.91, 11944.41],
  ["20-44", 451.54, 590.64, null, "DE"],
  ["45-70", 371.29, "-"],
  ["TERMS & CONDITIONS"],
];
const zoneSheet: Cell[][] = [
  [],
  ["Destination", "Zone", "Destination", "Zone"],
  ["Germany", "A", "U.A.E.", "B"],
  ["Destination", "Zone", "Destination", "Zone"],
  ["Japan", "B", "Germany", "B"],
];

describe("reading a rate table", () => {
  it("finds the table (not the notes or the one it can't read) and reads every price with its cell", () => {
    const [t] = suggestTables(fedex, 0);
    expect(t).toMatchObject({ orientation: "weights_down", headerRow: 8, labelColumn: 1, lastColumn: 3, firstRow: 10, lastRow: 14 });
    const r = readTable(fedex, "RATE SHEET", t!);
    expect(r.zones.map((z) => z.key)).toEqual(["a", "b"]);
    expect(r.entries).toHaveLength(9); // 5 weights × 2 zones, less the "-"
    expect(r.empty).toBe(1);
    expect(r.entries[1]).toMatchObject({ zone: "Zone B", label: "0.5", price: "1155.6", cell: "RATE SHEET!C10", slab: { kind: "flat", fromKg: "0", toKg: "0.5" } });
    expect(r.entries.find((e) => e.label === "20-44" && e.zone === "Zone A")).toMatchObject({ slab: { kind: "per_kg", fromKg: "20", toKg: "44" }, price: "451.54" });
    expect(r.problems.filter((p) => p.level === "error")).toEqual([]);
  });

  it("needs the administrator for a weight it can't read, and takes their reading", () => {
    const layout = { sheet: 0, orientation: "weights_down" as const, headerRow: 3, labelColumn: 1, lastColumn: 3, firstRow: 5, lastRow: 5, unit: "kg" as const };
    expect(readTable(fedex, "S", layout).problems).toContainEqual(expect.objectContaining({ level: "error", message: expect.stringContaining("“Doc” can't be read") }));
    const set = readTable(fedex, "S", { ...layout, readings: { Doc: { kind: "flat", fromKg: "0", toKg: "0.5", unitKg: null } } });
    expect(set.problems).toEqual([]);
    expect(set.entries.map((e) => [e.zone, e.price])).toEqual([["Zone A", "1093.54"], ["Zone B", "1063.58"]]);
  });

  it("reads weights across the top too, and refuses a destination listed twice with different prices", () => {
    const uk: Cell[][] = [["UK SELF RATE"], ["Destination", null, "1 KG", "2 KG", "6 KG ABOVE PER KG"], ["ENGLAND", null, 1555, 2150, 785], ["SCOTLAND", null, 2040, 1860, 1168.2], ["England", null, 1, 2, 3]];
    const [t] = suggestTables(uk, 0);
    expect(t).toMatchObject({ orientation: "weights_across", headerRow: 2, labelColumn: 1, lastColumn: 5, firstRow: 3, lastRow: 5 });
    const r = readTable(uk, "UK", t!);
    expect(r.problems).toContainEqual(expect.objectContaining({ level: "error", message: expect.stringContaining("listed twice with different prices") }));
    const ok = readTable(uk, "UK", { ...t!, lastRow: 4 });
    expect(ok.entries.find((e) => e.zone === "SCOTLAND" && e.label === "6 KG ABOVE PER KG")).toMatchObject({ price: "1168.2", slab: { kind: "per_kg", fromKg: "6", toKg: null } });
  });

  it("reads a destination list laid out side by side, skipping repeated headers and pointing out conflicts", () => {
    const z = detectZoneList(zoneSheet, 1);
    expect(z).toEqual({ sheet: 1, headerRow: 2, pairs: [{ key: 1, zone: 2 }, { key: 3, zone: 4 }] });
    const r = readZones(zoneSheet, "ZONE", z!);
    expect(r.zones.map((x) => [x.destination, x.zone])).toEqual([["Germany", "A"], ["Japan", "B"], ["U.A.E.", "B"]]);
    expect(r.problems[0]!.message).toContain("“Germany” is in zone A");
    expect([destKey(" U.A.E. "), zoneKey("ZONE 1"), zoneKey("Zone A"), zoneKey("A")]).toEqual(["uae", "1", "a", "a"]);
  });
});

describe("pricing a shipment", () => {
  const e = (kind: PriceEntry["kind"], fromKg: string, toKg: string | null, price: string, label: string, unitKg: string | null = kind === "per_kg" ? "1" : null): PriceEntry => ({ kind, fromKg, toKg, unitKg, price, label, cell: "x" });
  const zoneA = [e("flat", "0", "0.5", "1093.54", "0.5"), e("flat", "0.5", "1", "1251.9", "1"), e("flat", "19.5", "20", "8466.91", "20"), e("per_kg", "20", "44", "451.54", "20-44"), e("per_kg", "45", "70", "371.29", "45-70")];
  const fedexRule = { useVolumetric: true, divisor: 5000, minChargeableKg: null, steps: [{ upToKg: 20, stepKg: 0.5 }, { upToKg: null, stepKg: 1 }] };

  it("charges the greater of actual and dimensional weight, rounded up to the courier's step", () => {
    expect(chargeableWeight("0.3", null, fedexRule).chargeableKg).toBe("0.5");
    expect(chargeableWeight("20.2", null, fedexRule).chargeableKg).toBe("21");
    const dims = chargeableWeight("2", { lengthCm: "40", widthCm: "30", heightCm: "20" }, fedexRule); // 24000 / 5000 = 4.8
    expect(dims).toMatchObject({ volumetricKg: "4.8", chargeableKg: "5" });
    expect(chargeableWeight("0.2", null, { ...fedexRule, minChargeableKg: "0.5", steps: [] }).chargeableKg).toBe("0.5");
    expect(chargeableWeight("1.37", null, null)).toMatchObject({ chargeableKg: "1.37", notes: [expect.stringContaining("no weight rule")] });
  });

  it("uses the slab that covers the weight, the per-kg band above, and never makes a price up", () => {
    expect(freightFor(zoneA, "0.5")).toMatchObject({ amount: "1093.54" });
    expect(freightFor(zoneA, "0.7")).toMatchObject({ amount: "1251.9" });
    expect(freightFor(zoneA, "21")).toMatchObject({ amount: "9482.34" }); // 21 × 451.54
    expect(freightFor(zoneA, "45")).toMatchObject({ amount: "16708.05" }); // 45 × 371.29
    expect(freightFor(zoneA, "44.5")).toBeNull(); // between the card's bands
    expect(freightFor(zoneA, "71")).toBeNull(); // above the card
  });

  it("prices additional weight on the largest slab, and per-lb rates per lb", () => {
    const dtdc = [e("flat", "0", "0.25", "45", "250 g"), e("flat", "0.25", "0.5", "60", "500 g"), { ...e("additional", "0.5", null, "38", "Add'l 500 g"), unitKg: "0.5" }];
    expect(freightFor(dtdc, "0.5")).toMatchObject({ amount: "60" });
    expect(freightFor(dtdc, "1.2")).toMatchObject({ amount: "136" }); // 60 + 2 × 38 (0.7 kg more = two 500 g steps)
    const canada = [e("per_kg", "0.90718474", "0.90718474", "2002.5148", "2", "0.45359237")];
    expect(freightFor(canada, "0.90718474")).toMatchObject({ amount: "4005.0296" }); // 2 lb × 2002.5148
  });

  it("adds fuel on the freight and GST on the whole, line by line to the paisa", () => {
    const b = breakdown("2596.89", { fuelPercent: "29", gstPercent: "18", gstIncluded: false, charges: [{ label: "Remote area", type: "fixed", value: "150" }] });
    expect(b.lines).toEqual([
      { label: "Freight", rate: null, amount: "2596.89" },
      { label: "Fuel surcharge", rate: "29%", amount: "753.10" }, // 753.0981
      { label: "Remote area", rate: null, amount: "150.00" },
      { label: "GST", rate: "18%", amount: "630.00" }, // 18% of 3499.99 = 629.9982
    ]);
    expect(b.total).toBe("4129.99");
    expect(breakdown("1555", { fuelPercent: null, gstPercent: "18", gstIncluded: true, charges: [] })).toEqual({ lines: [{ label: "Freight", rate: null, amount: "1555.00" }, { label: "GST", rate: "included in the rates", amount: "0.00" }], total: "1555.00" });
  });
});
