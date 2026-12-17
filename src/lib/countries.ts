import { createRequire } from "node:module";
import iso from "i18n-iso-countries";

// The countries and territories the CRM knows (rate cards' country groups, the calculator, leads' destinations, shipment
// imports): every ISO 3166-1 alpha-2 code i18n-iso-countries lists (the 249 ISO codes, and Kosovo, XK), by its English
// name from CLDR (Node's Intl data, 2026-11-13: the names the pickers offer and leads store), else the library's.
iso.registerLocale(createRequire(import.meta.url)("i18n-iso-countries/langs/en.json"));

const CLDR: readonly (readonly [code: string, name: string])[] = [
  ["AD", "Andorra"],
  ["AE", "United Arab Emirates"],
  ["AF", "Afghanistan"],
  ["AG", "Antigua & Barbuda"],
  ["AI", "Anguilla"],
  ["AL", "Albania"],
  ["AM", "Armenia"],
  ["AO", "Angola"],
  ["AQ", "Antarctica"],
  ["AR", "Argentina"],
  ["AS", "American Samoa"],
  ["AT", "Austria"],
  ["AU", "Australia"],
  ["AW", "Aruba"],
  ["AX", "Åland Islands"],
  ["AZ", "Azerbaijan"],
  ["BA", "Bosnia & Herzegovina"],
  ["BB", "Barbados"],
  ["BD", "Bangladesh"],
  ["BE", "Belgium"],
  ["BF", "Burkina Faso"],
  ["BG", "Bulgaria"],
  ["BH", "Bahrain"],
  ["BI", "Burundi"],
  ["BJ", "Benin"],
  ["BL", "St. Barthélemy"],
  ["BM", "Bermuda"],
  ["BN", "Brunei"],
  ["BO", "Bolivia"],
  ["BQ", "Caribbean Netherlands"],
  ["BR", "Brazil"],
  ["BS", "Bahamas"],
  ["BT", "Bhutan"],
  ["BV", "Bouvet Island"],
  ["BW", "Botswana"],
  ["BY", "Belarus"],
  ["BZ", "Belize"],
  ["CA", "Canada"],
  ["CC", "Cocos (Keeling) Islands"],
  ["CD", "Congo - Kinshasa"],
  ["CF", "Central African Republic"],
  ["CG", "Congo - Brazzaville"],
  ["CH", "Switzerland"],
  ["CI", "Côte d’Ivoire"],
  ["CK", "Cook Islands"],
  ["CL", "Chile"],
  ["CM", "Cameroon"],
  ["CN", "China"],
  ["CO", "Colombia"],
  ["CR", "Costa Rica"],
  ["CU", "Cuba"],
  ["CV", "Cape Verde"],
  ["CW", "Curaçao"],
  ["CX", "Christmas Island"],
  ["CY", "Cyprus"],
  ["CZ", "Czechia"],
  ["DE", "Germany"],
  ["DJ", "Djibouti"],
  ["DK", "Denmark"],
  ["DM", "Dominica"],
  ["DO", "Dominican Republic"],
  ["DZ", "Algeria"],
  ["EC", "Ecuador"],
  ["EE", "Estonia"],
  ["EG", "Egypt"],
  ["EH", "Western Sahara"],
  ["ER", "Eritrea"],
  ["ES", "Spain"],
  ["ET", "Ethiopia"],
  ["FI", "Finland"],
  ["FJ", "Fiji"],
  ["FK", "Falkland Islands"],
  ["FM", "Micronesia"],
  ["FO", "Faroe Islands"],
  ["FR", "France"],
  ["GA", "Gabon"],
  ["GB", "United Kingdom"],
  ["GD", "Grenada"],
  ["GE", "Georgia"],
  ["GF", "French Guiana"],
  ["GG", "Guernsey"],
  ["GH", "Ghana"],
  ["GI", "Gibraltar"],
  ["GL", "Greenland"],
  ["GM", "Gambia"],
  ["GN", "Guinea"],
  ["GP", "Guadeloupe"],
  ["GQ", "Equatorial Guinea"],
  ["GR", "Greece"],
  ["GS", "South Georgia & South Sandwich Islands"],
  ["GT", "Guatemala"],
  ["GU", "Guam"],
  ["GW", "Guinea-Bissau"],
  ["GY", "Guyana"],
  ["HK", "Hong Kong SAR China"],
  ["HM", "Heard & McDonald Islands"],
  ["HN", "Honduras"],
  ["HR", "Croatia"],
  ["HT", "Haiti"],
  ["HU", "Hungary"],
  ["ID", "Indonesia"],
  ["IE", "Ireland"],
  ["IL", "Israel"],
  ["IM", "Isle of Man"],
  ["IN", "India"],
  ["IO", "British Indian Ocean Territory"],
  ["IQ", "Iraq"],
  ["IR", "Iran"],
  ["IS", "Iceland"],
  ["IT", "Italy"],
  ["JE", "Jersey"],
  ["JM", "Jamaica"],
  ["JO", "Jordan"],
  ["JP", "Japan"],
  ["KE", "Kenya"],
  ["KG", "Kyrgyzstan"],
  ["KH", "Cambodia"],
  ["KI", "Kiribati"],
  ["KM", "Comoros"],
  ["KN", "St. Kitts & Nevis"],
  ["KP", "North Korea"],
  ["KR", "South Korea"],
  ["KW", "Kuwait"],
  ["KY", "Cayman Islands"],
  ["KZ", "Kazakhstan"],
  ["LA", "Laos"],
  ["LB", "Lebanon"],
  ["LC", "St. Lucia"],
  ["LI", "Liechtenstein"],
  ["LK", "Sri Lanka"],
  ["LR", "Liberia"],
  ["LS", "Lesotho"],
  ["LT", "Lithuania"],
  ["LU", "Luxembourg"],
  ["LV", "Latvia"],
  ["LY", "Libya"],
  ["MA", "Morocco"],
  ["MC", "Monaco"],
  ["MD", "Moldova"],
  ["ME", "Montenegro"],
  ["MF", "St. Martin"],
  ["MG", "Madagascar"],
  ["MH", "Marshall Islands"],
  ["MK", "North Macedonia"],
  ["ML", "Mali"],
  ["MM", "Myanmar (Burma)"],
  ["MN", "Mongolia"],
  ["MO", "Macao SAR China"],
  ["MP", "Northern Mariana Islands"],
  ["MQ", "Martinique"],
  ["MR", "Mauritania"],
  ["MS", "Montserrat"],
  ["MT", "Malta"],
  ["MU", "Mauritius"],
  ["MV", "Maldives"],
  ["MW", "Malawi"],
  ["MX", "Mexico"],
  ["MY", "Malaysia"],
  ["MZ", "Mozambique"],
  ["NA", "Namibia"],
  ["NC", "New Caledonia"],
  ["NE", "Niger"],
  ["NF", "Norfolk Island"],
  ["NG", "Nigeria"],
  ["NI", "Nicaragua"],
  ["NL", "Netherlands"],
  ["NO", "Norway"],
  ["NP", "Nepal"],
  ["NR", "Nauru"],
  ["NU", "Niue"],
  ["NZ", "New Zealand"],
  ["OM", "Oman"],
  ["PA", "Panama"],
  ["PE", "Peru"],
  ["PF", "French Polynesia"],
  ["PG", "Papua New Guinea"],
  ["PH", "Philippines"],
  ["PK", "Pakistan"],
  ["PL", "Poland"],
  ["PM", "St. Pierre & Miquelon"],
  ["PN", "Pitcairn Islands"],
  ["PR", "Puerto Rico"],
  ["PS", "Palestinian Territories"],
  ["PT", "Portugal"],
  ["PW", "Palau"],
  ["PY", "Paraguay"],
  ["QA", "Qatar"],
  ["RE", "Réunion"],
  ["RO", "Romania"],
  ["RS", "Serbia"],
  ["RU", "Russia"],
  ["RW", "Rwanda"],
  ["SA", "Saudi Arabia"],
  ["SB", "Solomon Islands"],
  ["SC", "Seychelles"],
  ["SD", "Sudan"],
  ["SE", "Sweden"],
  ["SG", "Singapore"],
  ["SH", "St. Helena"],
  ["SI", "Slovenia"],
  ["SJ", "Svalbard & Jan Mayen"],
  ["SK", "Slovakia"],
  ["SL", "Sierra Leone"],
  ["SM", "San Marino"],
  ["SN", "Senegal"],
  ["SO", "Somalia"],
  ["SR", "Suriname"],
  ["SS", "South Sudan"],
  ["ST", "São Tomé & Príncipe"],
  ["SV", "El Salvador"],
  ["SX", "Sint Maarten"],
  ["SY", "Syria"],
  ["SZ", "Eswatini"],
  ["TC", "Turks & Caicos Islands"],
  ["TD", "Chad"],
  ["TF", "French Southern Territories"],
  ["TG", "Togo"],
  ["TH", "Thailand"],
  ["TJ", "Tajikistan"],
  ["TK", "Tokelau"],
  ["TL", "Timor-Leste"],
  ["TM", "Turkmenistan"],
  ["TN", "Tunisia"],
  ["TO", "Tonga"],
  ["TR", "Türkiye"],
  ["TT", "Trinidad & Tobago"],
  ["TV", "Tuvalu"],
  ["TW", "Taiwan"],
  ["TZ", "Tanzania"],
  ["UA", "Ukraine"],
  ["UG", "Uganda"],
  ["UM", "U.S. Outlying Islands"],
  ["US", "United States"],
  ["UY", "Uruguay"],
  ["UZ", "Uzbekistan"],
  ["VA", "Vatican City"],
  ["VC", "St. Vincent & Grenadines"],
  ["VE", "Venezuela"],
  ["VG", "British Virgin Islands"],
  ["VI", "U.S. Virgin Islands"],
  ["VN", "Vietnam"],
  ["VU", "Vanuatu"],
  ["WF", "Wallis & Futuna"],
  ["WS", "Samoa"],
  ["YE", "Yemen"],
  ["YT", "Mayotte"],
  ["ZA", "South Africa"],
  ["ZM", "Zambia"],
  ["ZW", "Zimbabwe"],
];
const CLDR_NAME = new Map(CLDR);
export const COUNTRIES: readonly (readonly [code: string, name: string])[] = [
  ...CLDR,
  ...Object.keys(iso.getAlpha2Codes())
    .filter((code) => !CLDR_NAME.has(code))
    .map((code) => [code, iso.getName(code, "en") ?? code] as const),
];

const NAME_OF = new Map(COUNTRIES.map(([code, name]) => [code, name]));
/** The CLDR name of an ISO code ("DE" → "Germany"). */
export const countryName = (code: string) => NAME_OF.get(code) ?? code;
/** The ISO code of a CLDR name exactly as listed (case aside): what /settings/countries offers. */
export const codeOfName = (name: string) => COUNTRIES.find(([, n]) => n.toLowerCase() === name.trim().toLowerCase())?.[0] ?? null;

/** Names compared loosely: accents, case, "&" / "and", "St." / "Saint" and punctuation aside. */
const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\bst\b\.?/g, "saint")
    .replace(/['’.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// How courier rate sheets write countries that CLDR names otherwise (the client's FedEx and Aramex sheets, 2026-12)
const ALIASES: Record<string, string> = {
  US: "usa|us|united states of america|america",
  GB: "uk|great britain|britain|england",
  AE: "uae",
  SA: "ksa",
  BS: "bahama",
  BQ: "bonaire|bonaire sint eustatius and saba",
  BA: "bosnia herzegovina|bosnia",
  CG: "congo|republic of the congo",
  CD: "democratic republic of the congo|dr congo|drc",
  CI: "ivory coast",
  CZ: "czech republic",
  TL: "east timor",
  FO: "faeroe islands",
  HK: "hong kong",
  MO: "macau sar china|macau|macao",
  MK: "macedonia",
  MS: "monserrat",
  MM: "myanmar|burma",
  PS: "palestinian territory|palestine|palestine autonomous",
  PH: "phillipines",
  MD: "republic of moldova",
  RU: "russian federation",
  KR: "republic of korea",
  SX: "saint maarten",
  VC: "saint vincent and the grenadines",
  SZ: "swaziland",
  SY: "syrian arab republic",
  TR: "turkey",
  TZ: "united republic of tanzania",
  VN: "viet nam",
};
const BY_NAME = new Map<string, string>([
  ...COUNTRIES.map(([code, name]) => [fold(name), code] as const),
  ...Object.entries(ALIASES).flatMap(([code, names]) => names.split("|").map((n) => [fold(n), code] as const)),
]);
// Every English name i18n-iso-countries gives a country ("Korea, Republic of", "Virgin Islands, British", "The Gambia"),
// for names the two lists above don't know. null: it gives the name to two countries ("Congo"), so it isn't used.
const ISO_NAMES = new Map<string, string | null>();
for (const [code, names] of Object.entries(iso.getNames("en", { select: "all" }) as unknown as Record<string, string[]>))
  for (const key of names.map(fold)) ISO_NAMES.set(key, ISO_NAMES.has(key) && ISO_NAMES.get(key) !== code ? null : code);

/**
 * The ISO code of a country as a rate card writes it: "Germany", "U.S.A -REST OF COUNTRY", "United Kingdom (G B)",
 * "Hong Kong SAR, China", "Puerto Rico - Aguadilla", "Korea, Republic of". The CLDR names and courier aliases first,
 * then the library's names. null when it isn't a country this knows: never a guess.
 */
export function countryCode(destination: string): string | null {
  // Without what follows the name: "(G B)", " - REST OF COUNTRY"
  const head = destination.split(/\(|\s-/)[0]!;
  return BY_NAME.get(fold(destination)) ?? BY_NAME.get(fold(head)) ?? ISO_NAMES.get(fold(destination)) ?? ISO_NAMES.get(fold(head)) ?? null;
}

// Rows of the client's rate sheets that name several countries at once (2026-12-16): FedEx's "GCC" and Aramex's
// "Europe / UK" (the user's list of 45, the UK included)
const REGIONS: Record<string, string[]> = {
  gcc: ["AE", "BH", "JO", "KW", "OM", "SA", "QA"],
  europe: "AL AD AT BY BE BA BG HR CY CZ DK EE FI FR DE GR HU IS IE IT XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO SM RS SK SI ES SE CH UA GB VA".split(" "),
};

/**
 * What the rate cards' country picker matches typed or pasted text against (2026-12-16): every way of writing a country
 * this knows, folded like `fold` (the front end folds the same way), to its name: the CLDR names, the courier aliases
 * ("UK", "UAE", "KSA", "USA"), the library's English names, ISO alpha-2 and alpha-3 codes ("AE", "ARE": lower case, not
 * folded, so "ST" stays São Tomé & Príncipe and isn't read as "Saint"), and the sheets' regions ("GCC", "Europe": several
 * names). The first way listed wins a key; a name two countries share isn't one.
 */
export const COUNTRY_LOOKUP: Readonly<Record<string, string[]>> = (() => {
  const out: Record<string, string[]> = {};
  const add = (key: string, codes: string[]) => {
    if (key && !(key in out)) out[key] = codes.map(countryName);
  };
  for (const [key, code] of BY_NAME) add(key, [code]);
  for (const [key, code] of ISO_NAMES) if (code) add(key, [code]);
  for (const [code] of COUNTRIES) add(code.toLowerCase(), [code]);
  for (const [alpha3, code] of Object.entries(iso.getAlpha3Codes())) if (NAME_OF.has(code)) add(alpha3.toLowerCase(), [code]);
  for (const [key, codes] of Object.entries(REGIONS)) add(key, codes);
  return out;
})();
