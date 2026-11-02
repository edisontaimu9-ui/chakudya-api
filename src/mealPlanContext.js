// Seasonal availability and cultural context for the meal plan generator (src/mealPlan.js). Pure data and small functions, no I/O.
//
// IMPORTANT: the foods table has no seasonality column, so the calendar below is a compiled approximation from published sources, not
// a measured dataset. Availability varies by district, altitude, irrigation and year. The generator only HARD-excludes the few foods
// whose season is clearly short (mango, masuku, rainy-season amaranth, green maize); everything else is a soft preference for the
// months when a food is at its peak. Foods with no rule are treated as available all year. Review and correct this table with local
// knowledge (extension officers, FEWS NET, the household itself).
//
// Sources used
//   FEWS NET Malawi seasonal calendar and outlooks: rains mid-October to April, planting November to January, lean season usually from
//     November (earlier in poor years) with the peak in January to March, new harvest from late March and April.
//   Starfish Malawi, "Everyday food in Malawi": monthly crops (January: pumpkin leaves, okra, beans, bean leaves, Chinese cabbage, mango;
//     February the same without mango; from late March new pumpkin, green maize, sweet potato, Irish potato, cassava, groundnuts; mango again
//     from September), bananas, tomatoes and onions all year, maize stored all year, meal names, nsima at lunch and supper, Chichewa words.
//   IITA Bulletin (2012): amaranth (bonongwe) and Ethiopian rape (kamganje) are normally available only in the rainy season unless irrigated.
//   Malawi seasons from a Malawian seasonal food availability calendar study (bioRxiv 607606): hot wet November to April, cool dry May to August,
//     hot dry September to October.
//   The Nation (Malawi) and trade reports: mango season about mid-October to mid-December (to January in some areas); masuku in season at that time.
//   CorpsAfrica Malawi: flying termites and other insects appear in the rainy season and are stored for the dry season.
//   Regional staples: IFPRI/FAO and Nation reports: cassava (kondowole) is mainly a northern and central lakeshore staple (Karonga, Rumphi, Nkhata Bay,
//     Nkhotakota); maize nsima is eaten nearly everywhere; kondowole is usually eaten with fish.

const clean = (s) => String(s ?? "").toLowerCase();

// ── Months and seasons ────────────────────────────────────────────────────────────────────────────

export const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** A month number 1-12 from a number, "11", "nov" or "November". Null when it is not one. */
export function parseMonth(v) {
  if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 12) return v;
  if (typeof v !== "string") return null;
  const t = v.trim().toLowerCase();
  if (/^\d{1,2}$/.test(t)) { const n = Number(t); return n >= 1 && n <= 12 ? n : null; }
  const i = MONTH_NAMES.findIndex((m) => t.length >= 3 && m.toLowerCase().startsWith(t));
  return i >= 0 ? i + 1 : null;
}

/** Malawian season, lean-season position and harvest status for a month (typical year). */
export function seasonOfMonth(m) {
  const season = [11, 12, 1, 2, 3, 4].includes(m) ? "rainy (hot, wet)" : [5, 6, 7, 8].includes(m) ? "cool dry" : "hot dry";
  const lean = [1, 2, 3].includes(m) ? "peak lean season" : [11, 12].includes(m) ? "lean season" : m === 10 ? "lean season starts early in poor years" : "not lean season";
  const harvest = m === 3 ? "new harvest starts late in the month" : [4, 5, 6].includes(m) ? "harvest and good stocks" : [7, 8, 9].includes(m) ? "stocks from the harvest" : "stocks running down";
  return { month: m, month_name: MONTH_NAMES[m - 1], season, lean_season: lean, harvest };
}

// ── Seasonal availability ─────────────────────────────────────────────────────────────────────────
// hard: months the food is available (outside them it is left out, unless dried or otherwise preserved). peak: months it is best and most
// plentiful (soft preference). yearRound: listed as available all year. First matching rule wins, so specific rules come first.

const RAINY = [11, 12, 1, 2, 3, 4];
const HARVEST = [3, 4, 5, 6, 7, 8];
export const SEASONAL_RULES = [
  { id: "mango", re: /\bmango(es)?\b/, hard: [9, 10, 11, 12, 1], peak: [10, 11, 12], confidence: "medium", note: "Mango season is about mid-October to mid-December, from September to January in some places." },
  { id: "masuku", re: /\b(masuku|uapaca)\b/, hard: [10, 11, 12], peak: [10, 11, 12], confidence: "medium", note: "Wild fruit in season in the hot dry months before the rains." },
  { id: "amaranth_leaves", re: /\b(amaranth\w*|bonongwe)\b/, hard: RAINY, peak: [12, 1, 2, 3], confidence: "medium", note: "Normally a rainy-season vegetable; in the dry season only where irrigated, or dried." },
  { id: "pumpkin_leaves", re: /leaves?,?\s*pumpkin|pumpkin\s+leaves|\b(nkhwani|mkhwani)\b/, peak: RAINY, confidence: "medium", note: "Most plentiful in the rains; also found in the dry season." },
  { id: "cassava_leaves", re: /leaves?,?\s*cassava|cassava\s+leaves|\b(ntapasha|chigwada)\b/, peak: RAINY, confidence: "medium" },
  { id: "bean_leaves", re: /leaves?,?\s*(bean|cowpea)|(bean|cowpea)\s+leaves|\b(nkhwanya|khwanya)\b/, peak: [12, 1, 2, 3, 4], confidence: "medium" },
  { id: "okra", re: /\b(okra|thelele|therere)\b/, peak: [12, 1, 2, 3, 4], confidence: "medium", note: "A rainy-season crop." },
  { id: "mustard_chinese_cabbage", re: /\b(mustard|mpiru|chinese cabbage|chayinizi)\b/, peak: [5, 6, 7, 8, 9, 10], confidence: "medium", note: "Common in dry-season gardens." },
  { id: "green_maize", re: /\b(green maize|maize,?\s*green|fresh maize|sweet corn)\b/, hard: [3, 4, 5, 6], peak: [3, 4, 5], confidence: "medium", note: "Fresh maize from the new harvest." },
  { id: "fresh_groundnuts", re: /groundnuts?,?\s*(fresh|boiled|green)/, peak: HARVEST, confidence: "medium", note: "Fresh groundnuts follow the harvest; roasted and dried groundnuts keep all year." },
  { id: "termites", re: /\b(flying termites?|termites?|ngumbi|inswa)\b/, peak: [11, 12, 1], confidence: "medium", note: "Appear with the first rains and are stored dried." },
  { id: "insects", re: /\b(caterpillars?|mphalabungu|crickets?|grasshoppers?|insects?)\b/, peak: [11, 12, 1, 2, 3], confidence: "low", note: "Rainy-season foods that are dried and stored." },
  { id: "mushrooms", re: /\b(mushrooms?|bowa)\b/, peak: [12, 1, 2, 3], confidence: "low", note: "Wild mushrooms come with the rains." },
  { id: "pumpkin", re: /\b(pumpkin|squash|dzungu)\b/, peak: HARVEST, confidence: "medium", note: "New harvest from late March." },
  { id: "potatoes", re: /\b(sweet potato(es)?|irish potato(es)?|potato(es)?|mbatata)\b/, not: /leaves?/, peak: HARVEST, confidence: "medium", note: "New harvest from late March; stored or dry-season crops are found at other times." },
  { id: "cassava_root", re: /\b(cassava|chinangwa|kondowole)\b/, not: /leaves?/, yearRound: true, confidence: "medium" },
  { id: "banana_tomato_onion", re: /\b(banana|tomato|tomatoes|onion|onions)\b/, yearRound: true, confidence: "medium", note: "Grown in dambos and gardens all year." },
];

const PRESERVED = /\b(dried|sun-dried|smoked|flour|powder|stored)\b/;

/** { status, listed, rule, confidence, note }. status: peak | in_season | available | out_of_season. Unlisted foods are "available". */
export function availability(foodName, month) {
  const n = clean(foodName);
  if (!month) return { status: "available", listed: false, rule: null };
  const rule = SEASONAL_RULES.find((r) => r.re.test(n) && !(r.not && r.not.test(n)));
  if (!rule) return { status: "available", listed: false, rule: null };
  const base = { listed: true, rule: rule.id, confidence: rule.confidence, note: rule.note || null };
  if (rule.hard && !rule.hard.includes(month) && !PRESERVED.test(n)) return { ...base, status: "out_of_season" };
  if (rule.peak && rule.peak.includes(month)) return { ...base, status: "peak" };
  if (rule.hard && rule.hard.includes(month)) return { ...base, status: "in_season" };
  return { ...base, status: "available" };
}

// ── Region, staples and dietary rules ─────────────────────────────────────────────────────────────

export const REGIONS = {
  north: { staples: ["cassava", "maize"], fish_first: true, note: "Cassava (kondowole) and maize nsima are both common in the north, and kondowole is usually eaten with fish." },
  lakeshore: { staples: ["cassava", "maize"], fish_first: true, note: "Along the lake, cassava (kondowole) and maize nsima are both eaten, with lake fish as the usual relish." },
  central: { staples: ["maize"], fish_first: false, note: "Maize nsima is the usual staple in the central region." },
  south: { staples: ["maize"], fish_first: false, note: "Maize nsima is the usual staple in the south; cassava, sweet potato and sorghum or millet are eaten in some areas." },
};

export const STAPLE_PREFERENCES = ["maize", "cassava", "sorghum_millet", "mixed"];
export const STAPLE_PATTERNS = {
  maize: /\b(maize|ufa|mgaiwa|galamilu|chimanga)\b/i,
  cassava: /\b(cassava|kondowole|chinangwa)\b/i,
  sorghum_millet: /\b(sorghum|millet|mapira|mawere)\b/i,
};

export const DIETARY_RULES = {
  halal: { re: /\b(pork|pig|ham|bacon|lard|warthog|gelatin|gelatine|alcohol|beer|wine|blood)\b/, note: "Pork, alcohol, gelatine and blood are left out. The food table cannot show how an animal was slaughtered, so confirm that meat and fish sources are halal with the household." },
  no_pork: { re: /\b(pork|pig|ham|bacon|lard|warthog)\b/, note: "Pork and pig products are left out." },
  no_beef: { re: /\b(beef|veal|oxtail|tripe|ng'ombe)\b/, note: "Beef is left out. Milk is still used." },
};

export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

// ── Labels ────────────────────────────────────────────────────────────────────────────────────────
// Chichewa meal names are from Starfish Malawi "Everyday food in Malawi" (chakudya cha m'mawa, cha masana, cha madzulo); the snack word is the
// usual dictionary translation. Have a Chichewa speaker check these before they reach patients.

export const MEAL_LABELS = {
  en: { breakfast: "Breakfast", morning_snack: "Morning snack", lunch: "Lunch", afternoon_snack: "Afternoon snack", dinner: "Dinner", suhoor: "Suhoor (before dawn)", iftar: "Iftar (breaking the fast)", late_snack: "Late snack" },
  ny: { breakfast: "Chakudya cha m'mawa", morning_snack: "Zokhwasula-khwasula (m'mawa)", lunch: "Chakudya cha masana", afternoon_snack: "Zokhwasula-khwasula (masana)", dinner: "Chakudya cha madzulo", suhoor: "Suhoor (chakudya cha m'bandakucha)", iftar: "Iftar (kutsiriza kusala)", late_snack: "Zokhwasula-khwasula (usiku)" },
};

/** The local name in the last pair of brackets of a foods row name: "Cassava thick porridge, (Nsima ya kondowole)" gives "Nsima ya kondowole". */
export function localName(foodName) {
  const groups = [...String(foodName ?? "").matchAll(/\(([^()]+)\)/g)].map((m) => m[1].trim()).filter(Boolean);
  const last = groups[groups.length - 1];
  return last && !/^calculated$/i.test(last) ? last : null;
}

export const ASK_THE_PERSON = [
  "Which staple does your household usually eat (maize nsima, cassava kondowole, sorghum or millet, rice), and how often a day?",
  "Are there foods you avoid for religion, custom, health beliefs, or because of pregnancy or childhood customs?",
  "Do you fast at certain times (for example Ramadan, Lent or on set days)?",
  "What can you grow, find or afford this month, and are there relief foods or supplements in the household?",
  "Who cooks, and do children share a plate? Make sure the youngest children get enough of the protein and vegetable relish.",
];

export const CULTURE_NOTES = [
  "Nsima is the centre of the meal at lunch and supper for most households, so the plan keeps nsima with a relish (ndiwo) at both unless staple_pattern is set to varied.",
  "Cassava, sorghum, millet, sweet potato and indigenous vegetables are nutritious local foods. The plan treats them as equal choices, not as second best.",
  "Regional staple defaults are broad tendencies, not rules about any person. The person's own answer always comes first.",
];
