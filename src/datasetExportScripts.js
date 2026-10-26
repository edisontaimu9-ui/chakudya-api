// Output formats for the Research Dataset Export Engine (src/datasetExport.js): CSV, loader scripts for R, Python (pandas) and Stata,
// the Frictionless Data Package descriptor and the CSV data dictionary. Pure functions of the dictionary columns, no I/O.
//
// A dictionary column is { name, label, type, role, unit, levels, ... } with type one of:
//   string   free text codes (participant_id, qc_flags, kept text)         -> character / string / str#
//   category a coded string with a fixed level list (sex, bmi_category)    -> factor / Categorical / value-labelled numeric
//   number   a decimal                                                    -> numeric / float64 / double
//   integer  a whole number                                               -> integer / Int64 / long
//   boolean  stored as 0 / 1 in the file                                  -> logical / boolean / byte with a Yes/No label
// Missing is an empty field in every column, in every tool.
//
// Safety: anything that came from the caller (title, labels, column names) is cleaned before it is placed in a script. A line break in a
// title must never be able to start a new line of R, Python or Stata code, so comments are single-line and use a restricted character set.

// ─── CSV ────────────────────────────────────────────────────────────────────

/** One CSV field (RFC 4180 quoting). null and undefined are empty. */
export function csvField(v) {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows of arrays -> CSV text with LF line ends and a final newline. */
export function toCsv(header, rows) {
  const lines = [header.map(csvField).join(",")];
  for (const r of rows) lines.push(r.map(csvField).join(","));
  return `${lines.join("\n")}\n`;
}

// ─── Text safety for generated code ─────────────────────────────────────────

const ASCII_MAP = { "µ": "u", "μ": "u", "°": "deg ", "²": "2", "³": "3", "≥": ">=", "≤": "<=", "–": "-", "—": "-", "’": "'", "‘": "'", "“": "'", "”": "'", "×": "x", "é": "e", "è": "e", "ï": "i" };

/** Single-line text that is safe inside a comment in R, Python or Stata: no line breaks, no quotes, backticks, backslashes or dollar signs, no comment openers. */
export function safeText(s, max = 200) {
  return String(s ?? "")
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ")
    .replace(/["`\\$]/g, "'")
    .replace(/\/\*|\*\/|\/\//g, "/")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** The same, reduced to ASCII for Stata labels (older Stata versions do not read UTF-8 inside the do-file). */
export function asciiText(s, max = 80) {
  const mapped = [...safeText(s, 400)].map((ch) => ASCII_MAP[ch] ?? ch).join("");
  return mapped.replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}

const lit = (s) => JSON.stringify(String(s)); // a valid string literal in both R and Python for the text we emit

/** "Label [unit]" cut to max characters by shortening the label, so the unit is never the part that is lost. */
export function labelWithUnit(c, max = 80) {
  const label = asciiText(c.label, 400);
  if (!c.unit) return label.slice(0, max);
  const tail = ` [${asciiText(c.unit, 40)}]`;
  return label.length + tail.length <= max ? label + tail : `${label.slice(0, Math.max(10, max - tail.length - 3)).trimEnd()}...${tail}`;
}

// ─── Data dictionary as CSV ─────────────────────────────────────────────────

export const DICTIONARY_CSV_COLUMNS = ["name", "label", "type", "role", "unit", "levels", "variable", "derived", "loinc", "plausible_min", "plausible_max", "n_valid", "n_missing", "min", "max", "mean", "sd", "notes"];

export function dictionaryCsv(cols) {
  const rows = cols.map((c) => [
    c.name, c.label, c.type, c.role, c.unit ?? "", (c.levels ?? []).map((l) => `[${l.code}] ${l.label}`).join("|"), c.variable ?? "", c.derived ? "yes" : "no", c.loinc ?? "",
    c.plausible_range?.min ?? "", c.plausible_range?.max ?? "", c.n_valid ?? "", c.n_missing ?? "", c.min ?? "", c.max ?? "", c.mean ?? "", c.sd ?? "", c.notes ?? "",
  ]);
  return toCsv(DICTIONARY_CSV_COLUMNS, rows);
}

// ─── R ──────────────────────────────────────────────────────────────────────

const R_CLASS = { string: "character", category: "character", number: "numeric", integer: "integer", boolean: "integer" };

export function rScript({ dataFile, cols, title, exportId, sha256 }) {
  const L = [];
  L.push(`# Loader for ${safeText(dataFile)} (Chakudya Research Dataset Export Engine, export ${safeText(exportId)})`);
  if (title) L.push(`# Dataset: ${safeText(title)}`);
  L.push(`# data file SHA-256: ${sha256}`);
  L.push("# Run with the working directory set to the folder that holds the data file. Base R only, no packages needed.");
  L.push("# Missing values are empty fields in the file and NA in R.", "");
  L.push("col_classes <- c(", cols.map((c) => `  ${lit(c.name)} = ${lit(R_CLASS[c.type])}`).join(",\n"), ")", "");
  L.push(`dat <- read.csv(${lit(dataFile)}, colClasses = col_classes, na.strings = "", stringsAsFactors = FALSE, fileEncoding = "UTF-8", check.names = FALSE)`, "");
  const factors = cols.filter((c) => c.type === "category");
  if (factors.length) {
    L.push("# Coded variables become factors; the levels are the codes stored in the file (see the data dictionary for their meaning).");
    for (const c of factors) L.push(`dat[[${lit(c.name)}]] <- factor(dat[[${lit(c.name)}]], levels = c(${c.levels.map((l) => lit(l.code)).join(", ")}))`);
    L.push("");
  }
  const bools = cols.filter((c) => c.type === "boolean");
  if (bools.length) {
    L.push("# Yes/no variables are stored as 1 / 0 in the file.");
    for (const c of bools) L.push(`dat[[${lit(c.name)}]] <- as.logical(dat[[${lit(c.name)}]])`);
    L.push("");
  }
  L.push("# Variable labels and units are kept as attributes (read with attr(dat$weight, \"label\")).");
  L.push("var_labels <- c(", cols.map((c) => `  ${lit(c.name)} = ${lit(safeText(c.label, 300))}`).join(",\n"), ")");
  const withUnits = cols.filter((c) => c.unit);
  L.push("var_units <- c(", withUnits.map((c) => `  ${lit(c.name)} = ${lit(safeText(c.unit, 120))}`).join(",\n"), ")");
  L.push("for (v in names(var_labels)) attr(dat[[v]], \"label\") <- var_labels[[v]]");
  L.push("for (v in names(var_units)) attr(dat[[v]], \"units\") <- var_units[[v]]", "");
  L.push("str(dat)", "");
  return L.join("\n");
}

// ─── Python (pandas) ────────────────────────────────────────────────────────

const PY_DTYPE = { string: "string", category: "string", number: "float64", integer: "Int64", boolean: "Int64" };

export function pythonScript({ dataFile, cols, title, exportId, sha256 }) {
  const L = [];
  L.push(`# Loader for ${safeText(dataFile)} (Chakudya Research Dataset Export Engine, export ${safeText(exportId)})`);
  if (title) L.push(`# Dataset: ${safeText(title)}`);
  L.push(`# data file SHA-256: ${sha256}`);
  L.push("# Run from the folder that holds the data file. Needs a pandas with nullable dtypes (1.0 or later); tested with 3.0.", "");
  L.push("import pandas as pd", "");
  L.push("DTYPES = {", ...cols.map((c) => `    ${lit(c.name)}: ${lit(PY_DTYPE[c.type])},`), "}", "");
  L.push(`df = pd.read_csv(${lit(dataFile)}, dtype=DTYPES, na_values=[""], keep_default_na=False, encoding="utf-8")`, "");
  const cats = cols.filter((c) => c.type === "category");
  if (cats.length) {
    L.push("# Coded variables become categoricals; the categories are the codes stored in the file.");
    L.push("CATEGORIES = {", ...cats.map((c) => `    ${lit(c.name)}: [${c.levels.map((l) => lit(l.code)).join(", ")}],`), "}");
    L.push("for name, levels in CATEGORIES.items():", "    df[name] = pd.Categorical(df[name], categories=levels)", "");
  }
  const bools = cols.filter((c) => c.type === "boolean");
  if (bools.length) {
    L.push("# Yes/no variables are stored as 1 / 0 in the file.");
    L.push(`for name in [${bools.map((c) => lit(c.name)).join(", ")}]:`, "    df[name] = df[name].astype(\"boolean\")", "");
  }
  L.push("VARIABLE_LABELS = {", ...cols.map((c) => `    ${lit(c.name)}: ${lit(safeText(c.label, 300))},`), "}");
  L.push("UNITS = {", ...cols.filter((c) => c.unit).map((c) => `    ${lit(c.name)}: ${lit(safeText(c.unit, 120))},`), "}");
  L.push("df.attrs[\"variable_labels\"] = VARIABLE_LABELS", "df.attrs[\"units\"] = UNITS", "");
  L.push("print(df.dtypes)", "");
  return L.join("\n");
}

// ─── Stata ──────────────────────────────────────────────────────────────────

/** A value-label name that is valid in Stata (32 characters at most) and unique within the script. */
function labelName(varName, used) {
  let base = `${varName}_lbl`;
  if (base.length > 32) base = `${varName.slice(0, 28)}_lbl`;
  let n = base;
  for (let i = 2; used.has(n); i++) n = `${base.slice(0, 32 - String(i).length)}${i}`;
  used.add(n);
  return n;
}

export function stataScript({ dataFile, cols, title, exportId, sha256 }) {
  const L = [];
  L.push(`* Loader for ${asciiText(dataFile, 120)} (Chakudya Research Dataset Export Engine, export ${asciiText(exportId, 40)})`);
  if (title) L.push(`* Dataset: ${asciiText(title, 150)}`);
  L.push(`* data file SHA-256: ${sha256}`);
  L.push("* Run with the working directory set to the folder that holds the data file. Needs Stata 14 or later (import delimited with encoding()).");
  L.push("* Missing values are empty fields in the file and . in Stata.", "");
  const pos = (c) => cols.indexOf(c) + 1;
  const strCols = cols.filter((c) => c.type === "string" || c.type === "category").map(pos);
  const numCols = cols.filter((c) => c.type === "number" || c.type === "integer" || c.type === "boolean").map(pos);
  L.push(`import delimited using "${asciiText(dataFile, 120)}", varnames(1) encoding("UTF-8") clear${strCols.length ? ` stringcols(${strCols.join(" ")})` : ""}${numCols.length ? ` numericcols(${numCols.join(" ")})` : ""}`, "");
  if (cols.some((c) => c.type === "boolean")) L.push("label define yesno 0 \"No\" 1 \"Yes\"", "");
  const used = new Set();
  const cats = cols.filter((c) => c.type === "category");
  if (cats.length) L.push("* Coded variables become numeric with value labels. The label text is the code stored in the file.");
  for (const c of cats) {
    const lb = labelName(c.name, used);
    L.push(`label define ${lb} ${c.levels.map((l, i) => `${i + 1} "${asciiText(l.code, 60)}"`).join(" ")}`);
    L.push(`encode ${c.name}, generate(_enc) label(${lb})`, `order _enc, after(${c.name})`, `drop ${c.name}`, `rename _enc ${c.name}`);
  }
  if (cats.length) L.push("");
  L.push("* Variable labels (80 characters at most in Stata) and units.");
  for (const c of cols) L.push(`label variable ${c.name} "${labelWithUnit(c, 80)}"`);
  for (const c of cols.filter((x) => x.type === "boolean")) L.push(`label values ${c.name} yesno`);
  for (const c of cols.filter((x) => x.unit)) L.push(`notes ${c.name}: unit: ${asciiText(c.unit, 100)}`);
  L.push("", "describe", "* save \"" + asciiText(dataFile.replace(/\.csv$/i, ".dta"), 120) + "\", replace", "");
  return L.join("\n");
}

// ─── Frictionless Data Package ──────────────────────────────────────────────

const TS_TYPE = { string: "string", category: "string", number: "number", integer: "integer", boolean: "boolean" };

/** A tabular Data Package (Frictionless Data v1) for the data file. Plausibility limits are NOT constraints: values outside them are kept and flagged, so they would fail validation. */
export function dataPackage({ name, title, description, version, licences, dataFile, bytes, sha256, cols, sources, keywords }) {
  const fields = cols.map((c) => {
    const f = { name: c.name, title: c.label, type: TS_TYPE[c.type], description: [c.label, c.unit ? `Unit: ${c.unit}.` : "", c.notes ?? ""].filter(Boolean).join(" ") };
    if (c.type === "boolean") { f.trueValues = ["1"]; f.falseValues = ["0"]; }
    if (c.type === "category" && c.levels?.length) f.constraints = { enum: c.levels.map((l) => l.code) };
    if (c.unit) f.unit = c.unit;
    if (c.plausible_range) f.plausible_range = c.plausible_range;
    if (c.loinc) f.loinc = c.loinc;
    return f;
  });
  const pkg = {
    profile: "tabular-data-package", name, title: title ?? name,
    ...(description ? { description } : {}), ...(version ? { version } : {}),
    ...(licences?.length ? { licenses: licences.map((l) => ({ name: l })) } : {}),
    ...(keywords?.length ? { keywords } : {}),
    resources: [{
      name: "data", path: dataFile, profile: "tabular-data-resource", format: "csv", mediatype: "text/csv", encoding: "utf-8", bytes, hash: `sha256:${sha256}`,
      dialect: { delimiter: ",", header: true, lineTerminator: "\n", quoteChar: "\"", doubleQuote: true },
      schema: { fields, missingValues: [""] },
    }],
    ...(sources?.length ? { sources } : {}),
  };
  return pkg;
}

export { labelName };
