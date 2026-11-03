// Shared fixtures for the /care-plan/adime regression tests: a Supabase fake that serves the repo's own seed files.
import { readFileSync } from "node:fs";

const seedFile = (f) => JSON.parse(readFileSync(new URL(`../../scripts/${f}`, import.meta.url), "utf8"));
const BIOCHEM = [...seedFile("biochemistry_adult_reference_seed.json"), ...seedFile("biochemistry_paediatric_reference_seed.json")];
const REFEEDING = seedFile("refeeding_reference_seed.json");

// ncp_diagnosis_terms rows parsed from sql/017 so the diagnosis codes are validated against the real terminology.
function loadNcpTerms() {
  const sql = readFileSync(new URL("../../sql/017_add_ncp_diagnosis_terms.sql", import.meta.url), "utf8");
  const rows = [];
  for (const m of sql.matchAll(/^\s*\('((?:NI|NC|NB)-[\d.]+)', '((?:[^']|'')*)', '(intake|clinical|behavioral-environmental)', '(NI|NC|NB)', '(\d+)', '((?:[^']|'')*)', (?:null|'(?:[^']|'')*'), (?:null|'\d+'), (true|false), (true|false), (null|[^)]*)\)/gm)) {
    rows.push({ code: m[1], term: m[2].replace(/''/g, "'"), domain: m[3], domain_prefix: m[4], class_number: m[5], class_name: m[6], specify_required: m[7] === "true", use_with_caution: m[8] === "true", specify_options: null, edition: "2006" });
  }
  return rows;
}
export const NCP_TERMS = loadNcpTerms();

const json = (rows) => new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json", "Content-Range": `0-${Math.max(rows.length - 1, 0)}/${rows.length}` } });

/** Supabase fake. clinical_reference_values is filtered by the `condition=eq.<x>` the Worker sends. */
export function makeFetch({ refeeding = true, biochem = true, terms = true } = {}) {
  return async (input) => {
    const url = String(input);
    if (url.includes("/clinical_reference_values")) {
      const cond = /condition=eq\.([a-z_]+)/.exec(url)?.[1];
      if (cond === "refeeding") return refeeding ? json(REFEEDING) : new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
      if (cond && /^biochemistry/.test(cond)) return biochem ? json(BIOCHEM.filter((r) => r.condition === cond)) : new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
      if (!cond) return json(biochem ? BIOCHEM : []);
      return json([]);
    }
    if (url.includes("/ncp_diagnosis_terms")) return terms ? json(NCP_TERMS) : json([]);
    return json([]);
  };
}
