import { describe, expect, it } from "vitest";
import { COUNTRIES, COUNTRY_LOOKUP as l } from "../../src/lib/countries.ts";

describe("the country picker's lookup (2026-12-16)", () => {
  it("reads names, courier aliases, ISO alpha-2 and alpha-3 codes", () => {
    expect([l.uae, l.ksa, l.uk, l.usa, l.are, l.gbr, l.de, l.sau, l.xk]).toEqual([["United Arab Emirates"], ["Saudi Arabia"], ["United Kingdom"], ["United States"], ["United Arab Emirates"], ["United Kingdom"], ["Germany"], ["Saudi Arabia"], ["Kosovo"]]);
    // folded: "&" / "and", "St." / "Saint", accents and case aside
    expect([l["bosnia and herzegovina"], l["saint kitts and nevis"], l["sao tome and principe"], l["korea republic of"]]).toEqual([["Bosnia & Herzegovina"], ["St. Kitts & Nevis"], ["São Tomé & Príncipe"], ["South Korea"]]);
    for (const [code, name] of COUNTRIES) expect(l[code.toLowerCase()], code).toEqual([name]);
  });

  it("knows the sheets' GCC and Europe / UK rows, and never a name two countries share", () => {
    expect(l.gcc).toEqual(["United Arab Emirates", "Bahrain", "Jordan", "Kuwait", "Oman", "Saudi Arabia", "Qatar"]);
    const europe = l.europe ?? [];
    expect([europe.length, ["Kosovo", "San Marino", "Vatican City", "United Kingdom"].every((n) => europe.includes(n)), europe.includes("Russia")]).toEqual([45, true, false]);
    expect(Object.values(l).filter((names) => names.length > 1).length).toBe(2);
    expect(l.korea).toBeUndefined();
  });
});
