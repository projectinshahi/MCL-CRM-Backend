-- One list of country groups per rate card (2026-12-14): each group holds its countries (none: every country not in
-- another group, Rest of World), its surcharge and its weight-slab prices, replacing the card's freight zones and their
-- destination list beside its surcharge groups. Every destination is quoted as it is today:
--  1. Each zone becomes a group with its destinations' countries, its prices and the surcharge those countries pay (their
--     surcharge group's ₹/kg and minimum; on a card without surcharge groups, none). A zone whose countries pay different
--     surcharges is split, each part with a copy of the zone's prices. On a card with more than one surcharge group a
--     group is named after its zone and surcharge group ("Zone G · USA"), otherwise after its zone.
--  2. Destinations as written ("U.S.A -REST OF COUNTRY", "Bahama", Puerto Rico's cities) become ISO codes through the
--     lookup below: the app's country matcher (src/lib/countries.ts countryCode) for every name on the cards on
--     2026-12-14, and every name the country picker offers.
--  3. Dropped: rate_zones, rate_entries.zone / zone_key.

-- Each destination's country (by rate_zones.key: lower case, no dots, single spaces) and the surcharge it pays
CREATE TEMP TABLE "unify_country" ("key" TEXT PRIMARY KEY, "code" TEXT NOT NULL);
INSERT INTO "unify_country" ("key", "code") VALUES
('afghanistan', 'AF'),
('albania', 'AL'),
('algeria', 'DZ'),
('american samoa', 'AS'),
('andorra', 'AD'),
('angola', 'AO'),
('anguilla', 'AI'),
('antarctica', 'AQ'),
('antigua & barbuda', 'AG'),
('argentina', 'AR'),
('armenia', 'AM'),
('aruba', 'AW'),
('australia', 'AU'),
('austria', 'AT'),
('azerbaijan', 'AZ'),
('bahama', 'BS'),
('bahamas', 'BS'),
('bahrain', 'BH'),
('bangladesh', 'BD'),
('barbados', 'BB'),
('belarus', 'BY'),
('belgium', 'BE'),
('belize', 'BZ'),
('benin', 'BJ'),
('bermuda', 'BM'),
('bhutan', 'BT'),
('bolivia', 'BO'),
('bonaire sint eustatius and saba', 'BQ'),
('bosnia & herzegovina', 'BA'),
('bosnia-herzegovina', 'BA'),
('botswana', 'BW'),
('bouvet island', 'BV'),
('brazil', 'BR'),
('british indian ocean territory', 'IO'),
('british virgin islands', 'VG'),
('brunei', 'BN'),
('bulgaria', 'BG'),
('burkina faso', 'BF'),
('burundi', 'BI'),
('cambodia', 'KH'),
('cameroon', 'CM'),
('canada', 'CA'),
('cape verde', 'CV'),
('caribbean netherlands', 'BQ'),
('cayman islands', 'KY'),
('central african republic', 'CF'),
('chad', 'TD'),
('chile', 'CL'),
('china', 'CN'),
('christmas island', 'CX'),
('cocos (keeling) islands', 'CC'),
('colombia', 'CO'),
('comoros', 'KM'),
('congo', 'CG'),
('congo - brazzaville', 'CG'),
('congo - kinshasa', 'CD'),
('cook islands', 'CK'),
('costa rica', 'CR'),
('croatia', 'HR'),
('cuba', 'CU'),
('curacao', 'CW'),
('curaçao', 'CW'),
('cyprus', 'CY'),
('czech republic', 'CZ'),
('czechia', 'CZ'),
('côte d''ivoire (ivory coast)', 'CI'),
('côte d’ivoire', 'CI'),
('democratic republic of the congo', 'CD'),
('denmark', 'DK'),
('djibouti', 'DJ'),
('dominica', 'DM'),
('dominican republic', 'DO'),
('east timor', 'TL'),
('ecuador', 'EC'),
('egypt', 'EG'),
('el salvador', 'SV'),
('equatorial guinea', 'GQ'),
('eritrea', 'ER'),
('estonia', 'EE'),
('eswatini', 'SZ'),
('ethiopia', 'ET'),
('faeroe islands', 'FO'),
('falkland islands', 'FK'),
('faroe islands', 'FO'),
('fiji', 'FJ'),
('finland', 'FI'),
('france', 'FR'),
('french guiana', 'GF'),
('french polynesia', 'PF'),
('french southern territories', 'TF'),
('gabon', 'GA'),
('gambia', 'GM'),
('georgia', 'GE'),
('germany', 'DE'),
('ghana', 'GH'),
('gibraltar', 'GI'),
('greece', 'GR'),
('greenland', 'GL'),
('grenada', 'GD'),
('guadeloupe', 'GP'),
('guam', 'GU'),
('guatemala', 'GT'),
('guernsey', 'GG'),
('guinea', 'GN'),
('guinea-bissau', 'GW'),
('guyana', 'GY'),
('haiti', 'HT'),
('heard & mcdonald islands', 'HM'),
('honduras', 'HN'),
('hong kong sar china', 'HK'),
('hong kong sar, china', 'HK'),
('hungary', 'HU'),
('iceland', 'IS'),
('india', 'IN'),
('indonesia', 'ID'),
('iran', 'IR'),
('iraq', 'IQ'),
('ireland', 'IE'),
('isle of man', 'IM'),
('israel', 'IL'),
('italy', 'IT'),
('jamaica', 'JM'),
('japan', 'JP'),
('jersey', 'JE'),
('jordan', 'JO'),
('kazakhstan', 'KZ'),
('kenya', 'KE'),
('kiribati', 'KI'),
('kuwait', 'KW'),
('kyrgyzstan', 'KG'),
('laos', 'LA'),
('latvia', 'LV'),
('lebanon', 'LB'),
('lesotho', 'LS'),
('liberia', 'LR'),
('libya', 'LY'),
('liechtenstein', 'LI'),
('lithuania', 'LT'),
('luxembourg', 'LU'),
('macao sar china', 'MO'),
('macau sar, china', 'MO'),
('macedonia', 'MK'),
('madagascar', 'MG'),
('malawi', 'MW'),
('malaysia', 'MY'),
('maldives', 'MV'),
('mali', 'ML'),
('malta', 'MT'),
('marshall islands', 'MH'),
('martinique', 'MQ'),
('mauritania', 'MR'),
('mauritius', 'MU'),
('mayotte', 'YT'),
('mexico', 'MX'),
('micronesia', 'FM'),
('moldova', 'MD'),
('monaco', 'MC'),
('mongolia', 'MN'),
('monserrat', 'MS'),
('montenegro', 'ME'),
('montserrat', 'MS'),
('morocco', 'MA'),
('mozambique', 'MZ'),
('myanmar', 'MM'),
('myanmar (burma)', 'MM'),
('namibia', 'NA'),
('nauru', 'NR'),
('nepal', 'NP'),
('netherlands', 'NL'),
('new caledonia', 'NC'),
('new zealand', 'NZ'),
('nicaragua', 'NI'),
('niger', 'NE'),
('nigeria', 'NG'),
('niue', 'NU'),
('norfolk island', 'NF'),
('north korea', 'KP'),
('north macedonia', 'MK'),
('northern mariana islands', 'MP'),
('norway', 'NO'),
('oman', 'OM'),
('pakistan', 'PK'),
('palau', 'PW'),
('palestinian territories', 'PS'),
('palestinian territory', 'PS'),
('panama', 'PA'),
('papua new guinea', 'PG'),
('paraguay', 'PY'),
('peru', 'PE'),
('philippines', 'PH'),
('phillipines', 'PH'),
('pitcairn islands', 'PN'),
('poland', 'PL'),
('portugal', 'PT'),
('puerto rico', 'PR'),
('puerto rico - aguadilla -', 'PR'),
('puerto rico - arecibo -', 'PR'),
('puerto rico - carolina (faj)', 'PR'),
('puerto rico - carolina (nrr)', 'PR'),
('qatar', 'QA'),
('republic of moldova', 'MD'),
('romania', 'RO'),
('russia', 'RU'),
('russian federation', 'RU'),
('rwanda', 'RW'),
('réunion', 'RE'),
('saint lucia', 'LC'),
('samoa', 'WS'),
('san marino', 'SM'),
('saudi arabia', 'SA'),
('senegal', 'SN'),
('serbia', 'RS'),
('seychelles', 'SC'),
('sierra leone', 'SL'),
('singapore', 'SG'),
('sint maarten', 'SX'),
('slovakia', 'SK'),
('slovenia', 'SI'),
('solomon islands', 'SB'),
('somalia', 'SO'),
('south africa', 'ZA'),
('south georgia & south sandwich islands', 'GS'),
('south korea', 'KR'),
('south sudan', 'SS'),
('spain', 'ES'),
('sri lanka', 'LK'),
('st barthélemy', 'BL'),
('st helena', 'SH'),
('st kitts & nevis', 'KN'),
('st kitts and nevis', 'KN'),
('st lucia', 'LC'),
('st maarten', 'SX'),
('st martin', 'MF'),
('st pierre & miquelon', 'PM'),
('st vincent & grenadines', 'VC'),
('st vincent & the grenadines', 'VC'),
('sudan', 'SD'),
('suriname', 'SR'),
('svalbard & jan mayen', 'SJ'),
('swaziland', 'SZ'),
('sweden', 'SE'),
('switzerland', 'CH'),
('syria', 'SY'),
('syrian arab republic', 'SY'),
('são tomé & príncipe', 'ST'),
('taiwan', 'TW'),
('tajikistan', 'TJ'),
('tanzania', 'TZ'),
('thailand', 'TH'),
('timor-leste', 'TL'),
('togo', 'TG'),
('tokelau', 'TK'),
('tonga', 'TO'),
('trinidad & tobago', 'TT'),
('tunisia', 'TN'),
('turkey', 'TR'),
('turkmenistan', 'TM'),
('turks & caicos islands', 'TC'),
('tuvalu', 'TV'),
('türkiye', 'TR'),
('uganda', 'UG'),
('ukraine', 'UA'),
('united arab emirates', 'AE'),
('united kingdom', 'GB'),
('united kingdom (g b)', 'GB'),
('united republic of tanzania', 'TZ'),
('united states', 'US'),
('uruguay', 'UY'),
('us outlying islands', 'UM'),
('us virgin islands', 'VI'),
('usa -rest of country', 'US'),
('uzbekistan', 'UZ'),
('vanuatu', 'VU'),
('vatican city', 'VA'),
('venezuela', 'VE'),
('vietnam', 'VN'),
('wallis & futuna', 'WF'),
('western sahara', 'EH'),
('yemen', 'YE'),
('zambia', 'ZM'),
('zimbabwe', 'ZW'),
('åland islands', 'AX');

CREATE TEMP TABLE "unify_dest" AS
SELECT z."rate_card_id", z."destination", z."zone", z."zone_key", c."code", g."name" AS "group_name", g."position" AS "group_position", g."per_kg", g."min_charge"
FROM "rate_zones" z
LEFT JOIN "unify_country" c ON c."key" = z."key"
LEFT JOIN LATERAL (
  SELECT x."name", x."position", x."per_kg", x."min_charge" FROM "rate_card_groups" x
  WHERE x."rate_card_id" = z."rate_card_id" AND (c."code" = ANY (x."countries") OR cardinality(x."countries") = 0)
  ORDER BY cardinality(x."countries") = 0, x."position"
  LIMIT 1
) g ON true;

-- The groups: one per zone and surcharge, in zone order
CREATE TEMP TABLE "unify_group" AS
SELECT gen_random_uuid() AS "id", d."rate_card_id", d."zone_key",
  COALESCE((SELECT min(e."zone") FROM "rate_entries" e WHERE e."rate_card_id" = d."rate_card_id" AND e."zone_key" = d."zone_key"), min(d."zone")) AS "zone",
  COALESCE(d."per_kg", 0) AS "per_kg", COALESCE(d."min_charge", 0) AS "min_charge",
  array_agg(DISTINCT d."code" ORDER BY d."code") AS "countries",
  string_agg(DISTINCT d."group_name", ' / ' ORDER BY d."group_name") AS "group_names",
  min(d."group_position") AS "group_position"
FROM "unify_dest" d
GROUP BY d."rate_card_id", d."zone_key", COALESCE(d."per_kg", 0), COALESCE(d."min_charge", 0);

CREATE TEMP TABLE "unify_named" AS
SELECT u.*,
  CASE WHEN (SELECT count(*) FROM "rate_card_groups" x WHERE x."rate_card_id" = u."rate_card_id") > 1 THEN u."zone" || ' · ' || u."group_names" ELSE u."zone" END AS "name",
  row_number() OVER (PARTITION BY u."rate_card_id" ORDER BY length(u."zone"), u."zone", u."group_position") AS "position"
FROM "unify_group" u;

-- Refused, changing nothing, where a destination couldn't be quoted as it is today
DO $$
DECLARE bad TEXT;
BEGIN
  SELECT string_agg(DISTINCT "destination", ', ') INTO bad FROM "unify_dest" WHERE "code" IS NULL;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Destinations that aren''t a known country: %', bad; END IF;
  SELECT string_agg(DISTINCT d."destination", ', ') INTO bad FROM "unify_dest" d
  WHERE d."group_name" IS NULL AND EXISTS (SELECT 1 FROM "rate_card_groups" x WHERE x."rate_card_id" = d."rate_card_id");
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Destinations in none of their card''s surcharge groups (not quoted): %', bad; END IF;
  SELECT string_agg(DISTINCT e."zone", ', ') INTO bad FROM "rate_entries" e
  WHERE NOT EXISTS (SELECT 1 FROM "rate_zones" z WHERE z."rate_card_id" = e."rate_card_id" AND z."zone_key" = e."zone_key");
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Zones priced without a destination list (found by their own name): %', bad; END IF;
  SELECT string_agg(DISTINCT d."code", ', ') INTO bad FROM "unify_dest" d
  WHERE EXISTS (SELECT 1 FROM "unify_dest" o WHERE o."rate_card_id" = d."rate_card_id" AND o."code" = d."code" AND o."zone_key" <> d."zone_key");
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Countries a card splits between zones: %', bad; END IF;
  SELECT string_agg(DISTINCT "name", ', ') INTO bad FROM (SELECT "name" FROM "unify_named" GROUP BY "rate_card_id", "name" HAVING count(*) > 1) n;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Group names made twice: %', bad; END IF;
END $$;

-- The new groups replace the surcharge groups of the cards with zones; each gets its zone's prices
ALTER TABLE "rate_entries" ADD COLUMN "group_id" UUID;

DELETE FROM "rate_card_groups" g WHERE EXISTS (SELECT 1 FROM "rate_zones" z WHERE z."rate_card_id" = g."rate_card_id");

INSERT INTO "rate_card_groups" ("id", "rate_card_id", "position", "name", "countries", "per_kg", "min_charge")
SELECT "id", "rate_card_id", "position", "name", "countries", "per_kg", "min_charge" FROM "unify_named";

INSERT INTO "rate_entries" ("id", "rate_card_id", "group_id", "zone", "zone_key", "kind", "from_kg", "to_kg", "unit_kg", "price", "label")
SELECT gen_random_uuid(), e."rate_card_id", u."id", e."zone", e."zone_key", e."kind", e."from_kg", e."to_kg", e."unit_kg", e."price", e."label"
FROM "rate_entries" e JOIN "unify_named" u ON u."rate_card_id" = e."rate_card_id" AND u."zone_key" = e."zone_key"
WHERE e."group_id" IS NULL;

DELETE FROM "rate_entries" WHERE "group_id" IS NULL;

DROP TABLE "unify_named", "unify_group", "unify_dest", "unify_country";

-- What is replaced
-- DropForeignKey
ALTER TABLE "rate_zones" DROP CONSTRAINT "rate_zones_rate_card_id_fkey";

-- DropIndex
DROP INDEX "rate_entries_rate_card_id_zone_key_idx";

-- AlterTable
ALTER TABLE "rate_card_groups" ALTER COLUMN "per_kg" SET DEFAULT 0;

-- AlterTable
ALTER TABLE "rate_entries" DROP COLUMN "zone",
DROP COLUMN "zone_key",
ALTER COLUMN "group_id" SET NOT NULL;

-- DropTable
DROP TABLE "rate_zones";

-- CreateIndex
CREATE INDEX "rate_entries_rate_card_id_idx" ON "rate_entries"("rate_card_id");

-- CreateIndex
CREATE INDEX "rate_entries_group_id_idx" ON "rate_entries"("group_id");

-- AddForeignKey
ALTER TABLE "rate_entries" ADD CONSTRAINT "rate_entries_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "rate_card_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;
