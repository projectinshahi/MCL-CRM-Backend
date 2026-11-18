import { describe, expect, it } from "vitest";
import { columnLetter } from "../../src/lib/excel.ts";
import { cellText, columnNames, headerScore, normHeader, SHIPMENT_FIELDS, suggestMapping, toDate, toId, toText, toWeight } from "../../src/modules/operations/fields.ts";

describe("shipment columns", () => {
  it("are the client's 20 columns in their order, AWB Number and AWB No. kept apart", () => {
    expect(SHIPMENT_FIELDS.map((f) => f.header)).toEqual([
      "AWB Number", "Status", "Booking Date", "AWB No.", "Forwarding No.", "Client Name (for courier)", "Customer Name", "Weight/KG",
      "Sales Executive", "Origin", "Destination", "Service Type", "Pickup Status", "Documentation Status", "Shipment Status", "Invoice",
      "Payment", "Assigned Operator", "Contact Number", "IMD Invoice",
    ]);
    expect(normHeader("AWB Number")).not.toBe(normHeader("AWB No."));
  });

  it("match headers exactly (case, spaces and punctuation aside), never by similarity", () => {
    expect(suggestMapping(["awb no", "AWB  NUMBER", "Weight / KG", "weight", "Customer", "Remarks"])).toEqual(["awbNo", "awbNumber", "weightKg", "extra", "extra", "extra"]);
  });

  it("use each field once: a second column with the same name is kept as an extra field", () => {
    expect(suggestMapping(["Status", "Status (column C)", "status"])).toEqual(["status", "extra", "extra"]);
  });

  it("follow a saved mapping where it names the header", () => {
    expect(suggestMapping(["AWB Number", "Remarks"], { remarks: "skip", awbnumber: "awbNo" })).toEqual(["awbNo", "skip"]);
  });

  it("score header rows by known column names, and name blank or repeated headers", () => {
    expect(headerScore(["MCL register", null])).toBe(0);
    expect(headerScore(["AWB No.", "Booking Date", "Remarks", 5])).toBe(2);
    expect(columnNames(["AWB No.", null, "Status", "status"], 5, columnLetter)).toEqual(["AWB No.", "Column B", "Status", "status (column D)", "Column E"]);
  });
});

describe("cell values", () => {
  it("keep identifiers exactly: digits from number cells, text as written, refusing numbers Excel has rounded", () => {
    expect(toId(123456789012, "AWB")).toEqual({ value: "123456789012" });
    expect(toId(" 000123 ", "AWB")).toEqual({ value: "000123" });
    expect(toId(1234567890123456800, "AWB")).toHaveProperty("error");
    expect(toId({ d: "2026-11-02" }, "AWB")).toHaveProperty("error");
    expect(toId(null, "AWB")).toEqual({ value: null });
  });

  it("read dates day first, from date cells, typed text or lost-format serial numbers", () => {
    expect(toDate({ d: "2026-11-02" }, "Booking Date")).toEqual({ value: "2026-11-02" });
    expect(toDate("02/11/2026", "Booking Date")).toEqual({ value: "2026-11-02" });
    expect(toDate("2-11-26", "Booking Date")).toEqual({ value: "2026-11-02" });
    expect(toDate("02.11.2026", "Booking Date")).toEqual({ value: "2026-11-02" });
    expect(toDate("2 Nov 2026", "Booking Date")).toEqual({ value: "2026-11-02" });
    expect(toDate("02-November-2026", "Booking Date")).toEqual({ value: "2026-11-02" });
    expect(toDate("2026-11-02", "Booking Date")).toEqual({ value: "2026-11-02" });
    expect(toDate(46328, "Booking Date")).toEqual({ value: "2026-11-02" }); // Excel serial
    for (const bad of ["31/02/2026", "13/13/2026", "next week", "2026/13/01", 12, true]) expect(toDate(bad, "Booking Date")).toHaveProperty("error");
  });

  it("keep weights to the gram, never rounding the client's figure", () => {
    expect(toWeight(2.5, "Weight/KG")).toEqual({ value: "2.500" });
    expect(toWeight(0.1 + 0.2, "Weight/KG")).toEqual({ value: "0.300" }); // float noise, not a 4th decimal
    expect(toWeight("2.5 kg", "Weight/KG")).toEqual({ value: "2.500" });
    expect(toWeight("12 KGS", "Weight/KG")).toEqual({ value: "12.000" });
    expect(toWeight(0, "Weight/KG")).toEqual({ value: "0.000" });
    for (const bad of [2.3456, -1, "2,5", "500 g", "heavy", 1e8]) expect(toWeight(bad, "Weight/KG")).toHaveProperty("error");
  });

  it("tidy text and read cells the way Excel shows them", () => {
    expect(toText("  Delivered   to  Dubai ", "Status")).toEqual({ value: "Delivered to Dubai" });
    expect(toText({ e: "#N/A" }, "Status")).toHaveProperty("error");
    expect(toText("x".repeat(501), "Remarks")).toHaveProperty("error");
    expect(cellText({ d: "2026-11-02" })).toBe("02/11/2026");
    expect(cellText(9876543210)).toBe("9876543210");
    expect(cellText(true)).toBe("TRUE");
  });
});
