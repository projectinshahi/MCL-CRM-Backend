import { describe, expect, it } from "vitest";
import { attachmentHeader, fileStamp, stampedName } from "../../src/lib/filename.ts";

const AT = new Date("2026-12-04T05:25:30.900Z"); // 10:55:30 in India

describe("fileStamp", () => {
  it("is the India date and time, 24-hour, seconds included", () => {
    expect(fileStamp(AT)).toBe("2026-12-04_10-55-30");
    expect(fileStamp(new Date("2026-12-03T18:30:00Z"))).toBe("2026-12-04_00-00-00"); // midnight in India, not UTC
    expect(fileStamp(new Date("2026-12-04T12:00:05Z"))).toBe("2026-12-04_17-30-05");
  });
});

describe("stampedName", () => {
  it("puts the time before the extension, keeping the name and extension as they are", () => {
    expect(stampedName("customer_report.xlsx", AT)).toBe("customer_report_2026-12-04_10-55-30.xlsx");
    expect(stampedName("Rate card – Dubai.pdf", AT)).toBe("Rate card – Dubai_2026-12-04_10-55-30.pdf");
    expect(stampedName("scan.final.v2.JPG", AT)).toBe("scan.final.v2_2026-12-04_10-55-30.JPG"); // only the last extension
  });
  it("never doubles an extension; a name without one gets the time at the end", () => {
    expect(stampedName("notes", AT)).toBe("notes_2026-12-04_10-55-30");
    expect(stampedName(".env", AT)).toBe("env_2026-12-04_10-55-30");
    expect(stampedName("", AT)).toBe("download_2026-12-04_10-55-30");
  });
  it("replaces characters Windows forbids in file names", () => {
    expect(stampedName('a/b\\c:d*e?f"g<h>i|j.csv', AT)).toBe("a_b_c_d_e_f_g_h_i_j_2026-12-04_10-55-30.csv");
    expect(stampedName("  trailing dots. ", AT)).toBe("trailing dots_2026-12-04_10-55-30");
  });
  it("keeps very long names to a sane length, extension intact", () => {
    const name = stampedName(`${"x".repeat(400)}.pdf`, AT);
    expect(name).toBe(`${"x".repeat(150)}_2026-12-04_10-55-30.pdf`);
  });
});

describe("attachmentHeader", () => {
  it("gives a plain-ASCII name and the exact UTF-8 one", () => {
    expect(attachmentHeader("Rate card – Dubai_2026-12-04_10-55-30.pdf")).toBe(
      `attachment; filename="Rate card _ Dubai_2026-12-04_10-55-30.pdf"; filename*=UTF-8''${encodeURIComponent("Rate card – Dubai_2026-12-04_10-55-30.pdf")}`,
    );
  });
});
