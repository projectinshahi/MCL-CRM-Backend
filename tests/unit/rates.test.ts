import { describe, expect, it } from "vitest";
import { COUNTRIES, countryCode } from "../../src/lib/countries.ts";
import { chargeableWeight, freightFor, groupFor, priceFor, surchargeOf, type PriceEntry } from "../../src/modules/rates/calc.ts";

describe("pricing a shipment", () => {
  const e = (kind: PriceEntry["kind"], fromKg: string, toKg: string | null, price: string, label: string, unitKg: string | null = kind === "per_kg" ? "1" : null): PriceEntry => ({ kind, fromKg, toKg, unitKg, price, label });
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

  const card = { fscPercent: "0", gstPercent: "0", formulaMode: "ds" } as const;
  const only = (p: ReturnType<typeof priceFor>) => ({ price: p.price, gstPercent: p.gstPercent, gst: p.gst, total: p.total });
  it("prices = rate + surcharge + FSC (% of both, or of the rate only), then GST on the price, to the paisa", () => {
    // FSC 29% of (2596.89 + 150) = 796.5981; price 3543.4881; GST 18% of 3543.49 = 637.8282
    expect(priceFor("2596.89", { ...card, fscPercent: "29", gstPercent: "18" }, "150")).toEqual({
      price: "3543.49", gstPercent: "18", gst: "637.83", total: "4181.32",
      breakdown: { rate: "2596.89", surcharge: "150.00", fscPercent: "29", fsc: "796.60" },
    });
    // FSC on the rate only: 29% of 2596.89 = 753.0981; + 150 = 3499.9881
    expect(priceFor("2596.89", { ...card, fscPercent: "29", gstPercent: "18", formulaMode: "rate_only" }, "150")).toEqual({
      price: "3499.99", gstPercent: "18", gst: "630.00", total: "4129.99",
      breakdown: { rate: "2596.89", surcharge: "150.00", fscPercent: "29", fsc: "753.10" },
    });
    // RATE + ESS + FSC + GST is the same sum as RATE + DS + FSC + GST: only the surcharge's name differs
    expect(priceFor("2596.89", { ...card, fscPercent: "29", gstPercent: "18", formulaMode: "ess" }, "150")).toEqual(priceFor("2596.89", { ...card, fscPercent: "29", gstPercent: "18" }, "150"));
    expect(only(priceFor("1555", card))).toEqual({ price: "1555.00", gstPercent: "0", gst: "0.00", total: "1555.00" });
    // A per-lb rate keeps its 4 decimals until the price is rounded: 4005.0296 + 400.50296 = 4405.53256; the breakdown's
    // rate is shown to the paisa and its FSC makes up the price
    expect(priceFor("4005.0296", { ...card, fscPercent: "10", gstPercent: "18.5" })).toEqual({
      price: "4405.53", gstPercent: "18.5", gst: "815.02", total: "5220.55",
      breakdown: { rate: "4005.03", surcharge: "0.00", fscPercent: "10", fsc: "400.50" },
    });
  });

  // The client's rules (2026-12-12): FedEx's demand surcharge and Aramex's ESS by destination
  const fedex = [
    { name: "US, MX & Canada", countries: ["CA", "MX", "PR", "US", "VI"], perKg: "120", minCharge: "61" },
    { name: "Europe", countries: ["DE", "FR", "GB"], perKg: "93", minCharge: "61" },
    { name: "Israel", countries: ["IL"], perKg: "282", minCharge: "92" },
    { name: "APAC (excl. AU & NZ)", countries: ["JP", "SG"], perKg: "33", minCharge: "61" },
    { name: "Rest of World", countries: [], perKg: "73", minCharge: "61" },
  ];
  const aramex = [
    { name: "USA", countries: ["US"], perKg: "340", minCharge: "0" },
    { name: "UAE, KSA, Oman, Bahrain, Kuwait", countries: ["AE", "BH", "KW", "OM", "SA"], perKg: "100", minCharge: "0" },
    { name: "Rest of the Countries", countries: [], perKg: "15", minCharge: "0" },
  ];
  // The destination's country group and its surcharge
  const surcharge = (groups: typeof fedex, country: string, kg: string) => {
    const g = groupFor(groups, country);
    return g && { group: g.name, amount: surchargeOf(g, kg) };
  };
  it("finds the country's group, else Rest of World, and its surcharge: ₹ per chargeable kg, at least the minimum", () => {
    expect(surcharge(fedex, "US", "4")).toEqual({ group: "US, MX & Canada", amount: "480" });
    expect(surcharge(fedex, "DE", "0.5")).toEqual({ group: "Europe", amount: "61" }); // 46.5 is under the minimum
    expect(surcharge(fedex, "IL", "0.5")).toEqual({ group: "Israel", amount: "141" });
    expect(surcharge(fedex, "IL", "0.3")).toEqual({ group: "Israel", amount: "92" });
    expect(surcharge(fedex, "BR", "2")).toEqual({ group: "Rest of World", amount: "146" });
    expect(surcharge(aramex, "US", "2")).toEqual({ group: "USA", amount: "680" });
    expect(surcharge(aramex, "QA", "3")).toEqual({ group: "Rest of the Countries", amount: "45" }); // Qatar isn't in the client's list
    expect(surcharge(fedex.slice(0, 2), "BR", "2")).toBeNull(); // no Rest of World group: not on the card
    expect(surcharge([{ name: "Zone G", countries: ["US"], perKg: "0", minCharge: "998" }], "US", "2")).toEqual({ group: "Zone G", amount: "998" }); // a fixed ESS
    expect(surcharge([{ name: "India", countries: ["IN"], perKg: "0", minCharge: "0" }], "IN", "2")).toEqual({ group: "India", amount: "0" }); // none
  });
  it("prices the client's examples: FedEx RATE + DS + FSC 59% + GST, Aramex RATE + ESS + FSC 46% + GST", () => {
    const fedexCard = { fscPercent: "59", gstPercent: "18", formulaMode: "ds" } as const;
    const aramexCard = { fscPercent: "46", gstPercent: "18", formulaMode: "ess" } as const;
    // FedEx → USA, 4 kg, rate 2000: DS 480; FSC 59% of 2480 = 1463.20; 3943.20 + GST 709.776
    expect(only(priceFor("2000", fedexCard, surcharge(fedex, "US", "4")!.amount))).toEqual({ price: "3943.20", gstPercent: "18", gst: "709.78", total: "4652.98" });
    // FedEx → Israel, 0.3 kg, rate 1093.54: DS at its ₹92 minimum; FSC 59% of 1185.54 = 699.4686; GST 18% of 1885.01
    expect(only(priceFor("1093.54", fedexCard, surcharge(fedex, "IL", "0.3")!.amount))).toEqual({ price: "1885.01", gstPercent: "18", gst: "339.30", total: "2224.31" });
    // FedEx → Germany, 0.5 kg: DS at its ₹61 minimum
    expect(only(priceFor("1093.54", fedexCard, surcharge(fedex, "DE", "0.5")!.amount))).toEqual({ price: "1835.72", gstPercent: "18", gst: "330.43", total: "2166.15" });
    // Aramex → USA, 2 kg, rate 1500: ESS 340/kg = 680; FSC 46% of 2180 = 1002.80; 3182.80 + GST 572.904
    expect(only(priceFor("1500", aramexCard, surcharge(aramex, "US", "2")!.amount))).toEqual({ price: "3182.80", gstPercent: "18", gst: "572.90", total: "3755.70" });
  });
});

describe("countries as rate cards write them", () => {
  it("lists every ISO 3166-1 country and territory once, Kosovo included", () => {
    const codes = new Set(COUNTRIES.map(([code]) => code));
    const names = new Set(COUNTRIES.map(([, name]) => name.toLowerCase()));
    expect([COUNTRIES.length, codes.size, names.size, codes.has("XK"), codes.has("AQ"), codes.has("UM")]).toEqual([250, 250, 250, true, true, true]);
  });
  it("knows every country by its own name, and the names on the client's FedEx and Aramex sheets", () => {
    for (const [code, name] of COUNTRIES) expect(countryCode(name), name).toBe(code);
    const sheets: [string, string][] = [
      ["U.S.A -REST OF COUNTRY", "US"], ["U.S.A.        -        REST OF COUNTRY", "US"], ["U.S. (Western Region)", "US"], ["Puerto Rico - Aguadilla         -", "PR"],
      ["United Kingdom (G B)", "GB"], ["United Kingdom (Great Britain)", "GB"], ["Hong Kong SAR, China", "HK"], ["Macau SAR, China", "MO"], ["Turkey", "TR"],
      ["Czech Republic", "CZ"], ["Russian Federation", "RU"], ["Côte D'ivoire (Ivory Coast)", "CI"], ["Congo", "CG"], ["Democratic Republic of the Congo", "CD"],
      ["St. Kitts and Nevis", "KN"], ["Saint Lucia", "LC"], ["St. Vincent & the Grenadines", "VC"], ["St. Maarten", "SX"], ["Bosnia-Herzegovina", "BA"],
      ["Phillipines", "PH"], ["Myanmar", "MM"], ["East Timor", "TL"], ["Swaziland", "SZ"], ["Curacao", "CW"], ["UAE", "AE"], ["KSA", "SA"], ["germany", "DE"],
      // Names only the ISO list (i18n-iso-countries) gives
      ["Korea, Republic of", "KR"], ["Virgin Islands, British", "VG"], ["Holy See (Vatican City State)", "VA"], ["Lao People's Democratic Republic", "LA"], ["Brunei Darussalam", "BN"], ["Kosovo", "XK"],
    ];
    for (const [name, code] of sheets) expect(countryCode(name), name).toBe(code);
  });
  it("never guesses: a place that isn't a country has none", () => {
    for (const name of ["Metro", "Rest of India", "Mars", "Korea", ""]) expect(countryCode(name), name).toBeNull();
  });
});
