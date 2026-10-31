// Builds the NFPE (nutrition-focused physical examination) reference set from the data below and writes
//   scripts/nfpe_reference_seed.json and sql/048_add_nfpe_reference_values.sql
// Run: node scripts/build_nfpe_reference_sql.mjs
// Source: Krause's Food & the Nutrition Care Process, 16th ed., Appendix 11 "Nutrition-Focused Physical Assessment"
// (M. D. Litchford), pp. 1067-1075. Part 1 = site grading, Part 2 = Academy/ASPEN malnutrition characteristics, Part 3 = system findings.
import { writeFileSync } from "node:fs";

const COND = "nfpe";
const SRC = (p) => `Krause's Food & the Nutrition Care Process, 16th ed., Appendix 11 Nutrition-Focused Physical Assessment (Litchford), p.${p}`;
const rows = [];
let order = 0;
const add = (topic, item_key, value, source, notes = null) =>
  rows.push({ condition: COND, topic, item_key, band_min: null, band_max: null, min_inclusive: true, max_inclusive: true, value, unit: null, source, notes, sort_order: ++order });

add("meta", "disclaimer", { text: "Nutrition-focused physical examination reference from Krause's Food & the Nutrition Care Process, Appendix 11. The source states the chart is not a comprehensive list of nutritional or nonnutritional examples. A physical finding is a clue, not a diagnosis: nonnutritional causes must be excluded and findings confirmed with intake, anthropometry and biochemistry. Reference/educational use only." }, SRC("1067-1075"));

// ── Part 1: sites ────────────────────────────────────────────────────────────
const P1 = SRC("1067-1068");
const site = (key, domain, label, region, tip, severe, mild_moderate, well_nourished, notes) =>
  add("sites", key, { site: key, label, domain, region, tip, severe, mild_moderate, well_nourished }, P1, notes);
site("orbital_fat", "fat", "Orbital region (fat)", "Subcutaneous fat loss: surrounding the eye", "View patient standing directly in front of them, gently touch above cheekbone, below the lower eyelid, and the supraorbital area above the eye below the eyebrow", "Hollow look, depressions, dark circles, loose skin, no evidence of fat pads below the lower eyelid or below the eyebrow", "Slightly dark circles, somewhat hollow look", "Slightly bulged fat pads. Fluid retention may mask loss");
site("upper_arm_fat", "fat", "Upper arm region: triceps/biceps (fat)", "Subcutaneous fat loss", "Arm bent, roll skin between fingers, do not include muscle in pinch", "Very little space between folds, fingers touch", "Some depth pinch but not ample", "Ample fat tissue obvious between folds of skin");
site("thoracic_lumbar_fat", "fat", "Thoracic and lumbar region: ribs, lower back, midaxillary line (fat)", "Subcutaneous fat loss", "Have patient press hands hard against a solid object", "Depression between the ribs very apparent. Iliac crest very prominent", "Ribs apparent, depressions between them less pronounced. Iliac crest somewhat prominent", "Chest is full, ribs do not show. Slight to no protrusion of the iliac crest");
site("temporalis_muscle", "muscle", "Temple region: temporalis muscle", "Muscle loss", "View patient standing directly in front of them; ask patient to turn head side to side; gently palpate the temple region", "Hollowing, scooping, depression", "Slight depression", "Can see/feel well-defined muscle");
site("masseter_muscle", "muscle", "Jaw region: masseter muscle", "Muscle loss", "View patient standing directly in front of him or her; ask patient to clench teeth and move jaw from side to side. Palpate the masseter muscle while the jaw is in motion", "Patient is unable to clench teeth or move jaw from side to side. Note: this may be due to a medication condition unrelated to malnutrition", "Patient demonstrates moderate ability to clench teeth", "Patient demonstrates strong ability to clench teeth");
site("clavicle_bone", "muscle", "Clavicle bone region: pectoralis major, deltoid, trapezius", "Muscle loss", "Look for prominent bone. Make sure patient is not hunched forward", "Protruding, prominent bone", "Visible in male, some protrusion in female", "Not visible in male, visible but not prominent in female");
site("clavicle_acromion", "muscle", "Clavicle and acromion bone region: deltoid muscle", "Muscle loss", "Patient arms at side; observe shape", "Shoulder to arm joint looks square. Bones prominent. Acromion protrusion very prominent", "Acromion process may slightly protrude", "Rounded, curves at arm/shoulder/neck");
site("scapular_bone", "muscle", "Scapular bone region: trapezius, supraspinatus, infraspinatus", "Muscle loss", "Ask patient to extend hands straight out, push against solid object", "Prominent, visible bones, depressions between ribs/scapula or shoulder/spine", "Mild depression or bone may show slightly", "Bones not prominent, no significant depressions");
site("interosseous_muscle", "muscle", "Dorsal hand: interosseous muscle", "Muscle loss", "Look at thumb side of hand; look at pads of thumb when tip of forefinger touching tip of thumb", "Depressed area between thumb and forefinger", "Slightly depressed", "Muscle bulges, could be flat in some well-nourished people");
site("patellar_muscle", "muscle", "Patellar region: quadriceps muscles", "Lower body, less sensitive to change", "Ask patient to sit with leg propped up, bent at knee", "Bones prominent, little sign of muscle around knee", "Kneecap less prominent, more rounded", "Muscles protrude, bones not prominent");
site("anterior_thigh_muscle", "muscle", "Anterior thigh region: quadriceps muscles", "Lower body, less sensitive to change", "Ask patient to sit, prop leg up on low furniture. Palpate quads to differentiate amount of muscle tissue from fat tissue", "Depression/line on thigh, obviously thin", "Mild depression on inner thigh", "Well rounded, well developed");
site("posterior_calf_muscle", "muscle", "Posterior calf region: gastrocnemius muscle", "Lower body, less sensitive to change", "Palpate the calf muscle to determine amount of tissue", "Thin, minimal to no muscle definition; may feel stringy", "Not well developed", "Well-developed bulb of muscle");
site("edema", "fluid", "Edema (ankles and hands)", "Fluid accumulation", "Rule out other causes of edema, patient at dry weight. View and palpate ankles and hands for evidence of edema", "Deep to very deep pitting, depression lasts a short to moderate time (31-60 s), extremity looks swollen (3-4+ s)", "Mild to moderate pitting, slight swelling of the extremity, indentation subsides quickly (0-30 s)", "No sign of fluid accumulation");
add("sites", "procedure_notes", { text: "Introduce yourself to the patient/family; provide rationale for the examination request; ask the patient for permission to examine him or her; wash/dry hands thoroughly and wear gloves; use standard precautions to prevent disease transmission." }, P1, "Examination etiquette printed under Part 1 of the chart");

// ── Part 2: Academy/ASPEN characteristics ───────────────────────────────────
// The printed table's column headings list social/environmental first, but its values match the ASPEN consensus order
// (acute illness, chronic illness, social/environmental). Rows are stored by the values, not by the printed headings.
const P2 = SRC("1068-1069");
const NOTE_ORDER = "The printed table lists the social/environmental column first, but its values match the ASPEN consensus (White 2012) acute-illness, chronic-illness, social/environmental order, which is how they are stored here.";
add("aspen", "energy_intake", {
  characteristic: "Energy intake",
  note: "Recent intake compared with estimated energy requirement, reported as a percentage over time.",
  contexts: {
    acute: { non_severe: { pct_lt: 75, days_gt: 7, text: "<75% of estimated energy requirement for >7 days" }, severe: { pct_lte: 50, days_gte: 5, text: "≤50% of estimated energy requirement for ≥5 days" } },
    chronic: { non_severe: { pct_lt: 75, days_gte: 30, text: "<75% of estimated energy requirement for ≥1 month" }, severe: { pct_lte: 75, days_gte: 30, text: "≤75% of estimated energy requirement for ≥1 month" } },
    social: { non_severe: { pct_lt: 75, days_gte: 90, text: "<75% of estimated energy requirement for ≥3 months" }, severe: { pct_lte: 50, days_gte: 30, text: "≤50% of estimated energy requirement for ≥1 month" } },
  },
}, P2, NOTE_ORDER);
const W = (pct, days, text) => ({ pct, days, text });
add("aspen", "weight_loss", {
  characteristic: "Interpretation of weight loss",
  note: "Percent of usual weight lost over the stated time. Usual weight is needed; consider hydration. A loss counts if it reached the percentage within the band's time or less.",
  contexts: {
    acute: { non_severe: [W(1, 7, "1-2% in 1 week"), W(5, 30, "5% in 1 month"), W(7.5, 90, "7.5% in 3 months")], severe: [W(2, 7, ">2% in 1 week"), W(5, 30, ">5% in 1 month"), W(7.5, 90, ">7.5% in 3 months")] },
    chronic: { non_severe: [W(5, 30, "5% in 1 month"), W(7.5, 90, "7.5% in 3 months"), W(10, 180, "10% in 6 months"), W(20, 365, "20% in 1 year")], severe: [W(5, 30, ">5% in 1 month"), W(7.5, 90, ">7.5% in 3 months"), W(10, 180, ">10% in 6 months"), W(20, 365, ">20% in 1 year")] },
    social: { non_severe: [W(5, 30, "5% in 1 month"), W(7.5, 90, "7.5% in 3 months"), W(10, 180, "10% in 6 months"), W(20, 365, "20% in 1 year")], severe: [W(5, 30, ">5% in 1 month"), W(7.5, 90, ">7.5% in 3 months"), W(10, 180, ">10% in 6 months"), W(20, 365, ">20% in 1 year")] },
  },
}, P2, NOTE_ORDER);
const phys = (characteristic, note, acute, chronic, social) => ({
  characteristic, note,
  contexts: { acute, chronic, social },
});
add("aspen", "body_fat", phys("Body fat", "Loss of subcutaneous fat (e.g., orbital, triceps, fat overlying the ribs).",
  { non_severe: "Mild", severe: "Moderate", severe_grades: ["moderate", "severe"] },
  { non_severe: "Mild", severe: "Severe", severe_grades: ["severe"] },
  { non_severe: "Mild", severe: "Severe", severe_grades: ["severe"] }), P2, NOTE_ORDER);
add("aspen", "muscle_mass", phys("Muscle mass", "Muscle loss (e.g., wasting of the temples [temporalis], clavicles [pectoralis and deltoids], shoulders [deltoids], interosseous muscles, scapula [latissimus dorsi, trapezius, deltoids], thigh [quadriceps], and calf [gastrocnemius]).",
  { non_severe: "Mild", severe: "Moderate", severe_grades: ["moderate", "severe"] },
  { non_severe: "Mild", severe: "Severe", severe_grades: ["severe"] },
  { non_severe: "Mild", severe: "Severe", severe_grades: ["severe"] }), P2, NOTE_ORDER);
add("aspen", "fluid_accumulation", phys("Fluid accumulation", "Generalized or localized fluid accumulation evident on examination (extremities or ascites). Weight loss is often masked by generalized fluid retention (edema), and weight gain may be observed.",
  { non_severe: "Mild", severe: "Moderate to severe", severe_grades: ["moderate", "severe"] },
  { non_severe: "Mild", severe: "Severe", severe_grades: ["severe"] },
  { non_severe: "Mild", severe: "Severe", severe_grades: ["severe"] }), P2, NOTE_ORDER);
add("aspen", "grip_strength", {
  characteristic: "Reduced grip strength",
  note: "Consult normative standards supplied by the manufacturer of the measurement device. Not applicable to non-severe malnutrition.",
  contexts: { acute: { non_severe: "N/A", severe: "Measurably reduced" }, chronic: { non_severe: "N/A", severe: "Measurably reduced" }, social: { non_severe: "N/A", severe: "Measurably reduced" } },
}, P2, NOTE_ORDER);
add("aspen", "rule", {
  text: "A minimum of two of the six characteristics is recommended for diagnosis of either severe or non-severe malnutrition.",
  contexts: { acute: "Malnutrition in the context of acute illness or injury", chronic: "Malnutrition in the context of chronic illness", social: "Malnutrition in the context of social or environmental circumstances" },
  notes: "Serum proteins such as albumin and prealbumin are not defining characteristics of malnutrition because recent evidence shows they do not change in response to changes in nutrient intake. Height and weight should be measured rather than estimated for BMI. Usual weight is needed to interpret weight loss. The NCHS defines chronic as a disease/condition lasting 3 months or longer.",
}, P2);

// ── Part 3: system findings ──────────────────────────────────────────────────
const P3 = (p) => SRC(p);
const sysNormal = {};
const sysPage = {};
const seen = new Map();
const slug = (s) => s.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 48);
function system(key, label, normal, page) { sysNormal[key] = { label, normal }; sysPage[key] = page; }
function finding(sys, abnormal, nutr, non, page) {
  const base = `${sys}.${slug(abnormal)}`;
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  const key = n === 1 ? base : `${base}_${n}`;
  add("findings", key, { system: sys, abnormal_finding: abnormal, nutrition_etiologies: nutr, nonnutritional_etiologies: non }, P3(page ?? sysPage[sys]));
}

system("general", "Body habitus / general survey", "Weight for height appropriate, well-nourished, alert, and cooperative with good stamina", "1070");
const gen = ["Suboptimal energy and protein intakes", "Nonsevere malnutrition", "Severe malnutrition"];
const genNon = ["Endocrine disorders", "Osteogenic disorders", "Menopausal disorders secondary to estrogen depletion", "Sarcopenia related to decreased physical activity, increased cytokine (interleukin-6) and decreased levels of growth hormone and insulin-like growth factor"];
finding("general", "Loss of weight, muscle mass, and fat stores: skeletal muscle wasting (hands, face, quadriceps, deltoids), subcutaneous fat loss (face, triceps, thighs, waist) or overall weight loss (loss of lean body mass in older adults). See Part 1", gen, genNon);
finding("general", "Growth retardation in children", gen, genNon);
finding("general", "Inappropriate rates of height and weight gain in children and adolescents", gen, genNon);

system("skin", "Skin", "Healthy color, soft, moist turgor with instant recoil, smooth appearance", "1070-1071");
finding("skin", "Excess fat stores", ["Excess energy intake"], ["Diabetes", "Steroids"]);
finding("skin", "Poor or delayed wound healing, pressure ulcers", ["Protein deficiency", "Vitamin C deficiency", "Zinc deficiency"], ["Poor vascular perfusion"]);
finding("skin", "Dry with fine lines and shedding, scaly (xerosis)", ["Essential fat deficiency", "Vitamin A deficiency"], ["Environmental or hygiene factors"]);
finding("skin", "Spine-like plaques around hair follicles on buttocks, thighs, or knees (follicular hyperkeratosis)", ["Vitamin A deficiency", "Essential fat deficiency"], []);
finding("skin", "Pellagrous dermatitis (hyperpigmentation of skin exposed to sunlight)", ["Niacin deficiency", "Tryptophan deficiency"], ["Thermal, sun, or chemical burns", "Addison disease"]);
finding("skin", "Pallor", ["Iron deficiency", "Folic acid deficiency", "Vitamin B12 deficiency"], ["Skin pigmentation disorders", "Hemorrhage", "Low volume", "Low perfusion state"], "1071");
finding("skin", "Generalized dermatitis", ["Zinc deficiency", "Essential fatty acid deficiency"], ["Atopic dermatitis", "Contact dermatitis", "Allergic or medication rash", "Psoriasis", "Connective tissue disease"], "1071");
finding("skin", "Yellow pigmentation", ["Carotene excess", "Vitamin B12 deficiency"], ["Jaundice"], "1071");
finding("skin", "Poor skin turgor", ["Fluid loss"], ["Aging process"], "1071");
finding("skin", "Petechiae, ecchymoses", ["Vitamin K deficiency", "Vitamin C deficiency"], ["Aspirin overdose", "Liver disease", "Trauma"], "1071");

system("nails", "Nails", "Smooth, translucent, slightly curved surface and firmly attached to nail bed; nail beds with brisk capillary refill", "1071");
finding("nails", "Spoon-shaped (koilonychia)", ["Iron deficiency", "Nonsevere malnutrition", "Severe malnutrition"], ["COPD", "Heart disease", "Aortic stenosis", "Diabetes", "Lupus", "Chemotherapy"]);
finding("nails", "Dull, lackluster", ["Protein deficiency", "Iron deficiency"], ["Chemical effects"]);
finding("nails", "Pale, mottled, poor blanching", ["Vitamin A deficiency", "Vitamin C deficiency"], ["Infection", "Chemical effects"]);
finding("nails", "Ridging, transverse, more than one extremity", ["Protein deficiency"], ["Beau lines, grooves caused by trauma", "Coronary occlusion", "Skin disease", "Transient illness"]);

system("scalp", "Scalp", "Pink, no lesions, tenderness; fontanels without softening, bulging", "1071");
finding("scalp", "Softening or craniotabes", ["Vitamin D deficiency"], []);
finding("scalp", "Open anterior fontanel (usually closes by <18 months of age)", ["Vitamin D deficiency"], ["Hydrocephalus"]);

system("hair", "Hair", "Natural shine, consistency in color and quantity, fine to coarse texture", "1071");
const hairNon = ["Hypothyroidism", "Chemotherapy", "Psoriasis", "Color treatment"];
finding("hair", "Lack of shine and luster, thin, sparse", ["Protein deficiency", "Zinc deficiency", "Biotin deficiency", "Linoleic acid deficiency"], hairNon);
finding("hair", "Easily pluckable", ["Protein deficiency", "Biotin deficiency"], hairNon);
finding("hair", "Alternating bands of light and dark hair in young children (flag sign)", ["Protein deficiency"], ["Chemically processed or bleached hair"]);
finding("hair", "\"Corkscrew\" hair", ["Copper deficiency", "Vitamin C deficiency"], ["Menkes disease", "Chemical alteration"]);
finding("hair", "Premature whitening", ["Selenium deficiency", "Vitamin B12 deficiency"], ["Graves disease", "Medications"]);

system("face", "Face", "Skin warm, smooth, dry, soft, moist with instant recoil", "1071");
finding("face", "Diffuse depigmentation, swollen", ["Protein deficiency"], ["Steroids and other medications"]);
finding("face", "Pallor", ["Iron deficiency", "Folic acid deficiency", "Vitamin B12 deficiency"], ["Low-perfusion, low-volume states"]);
finding("face", "Moon face", ["Protein deficiency"], ["Cushing disease", "Steroids"]);
finding("face", "Bilateral temporal wasting. See Part 1", ["Protein deficiency", "Energy deficit"], ["Neuromuscular disorders"]);
finding("face", "Undifferentiated mucocutaneous border", ["Riboflavin deficiency"], []);

system("eyes", "Eyes", "Evenly distributed brows, lids, lashes; conjunctiva pink without discharge; sclerae without spots; cornea clear; skin without cracks or lesions", "1071-1072");
finding("eyes", "Pale conjunctiva", ["Iron deficiency", "Folate deficiency", "Vitamin B12 deficiency"], ["Low output states"]);
finding("eyes", "Night blindness", ["Vitamin A deficiency"], []);
finding("eyes", "Dry, grayish, yellow, or white foamy spots on whites of eyes (Bitot spots)", ["Vitamin A deficiency"], ["Pterygium", "Gaucher disease"]);
finding("eyes", "Dull, milky, or opaque cornea (corneal xerosis)", ["Vitamin A deficiency"], []);
finding("eyes", "Dull, dry, rough appearance to whites of eyes and inner lids (conjunctival xerosis)", ["Vitamin A deficiency"], ["Chemical", "Environmental"]);
finding("eyes", "Softening of cornea (keratomalacia)", ["Vitamin A deficiency"], []);
finding("eyes", "Cracked and reddened corners of eyes (angular palpebritis)", ["Riboflavin deficiency", "Niacin deficiency"], ["Infection", "Foreign objects"]);

system("nose", "Nose", "Uniform shape, septum slightly to left of midline, nares patent bilaterally, mucosa pink and moist, able to identify aromas", "1072");
finding("nose", "Scaly, greasy, with gray or yellowish material around nares (nasolabial seborrhea)", ["Riboflavin deficiency", "Niacin deficiency", "Pyridoxine deficiency"], []);
finding("nose", "Inflammation, redness of sinus tract, discharge, obstruction or polyps", ["Irritation of skin membranes"], ["Need to reconsider if placing nasoenteric feeding tube; evaluate for nonfood allergies"]);

system("lips_mouth", "Oral cavity: lips, mouth", "Pink, symmetric, smooth intact", "1072");
finding("lips_mouth", "Angular stomatitis (bilateral cracks, redness of lips)", ["Riboflavin deficiency", "Niacin deficiency", "Pyridoxine deficiency", "Dehydration"], ["Poor-fitting dentures", "Herpes", "Syphilis", "HIV", "Environmental exposure"]);
finding("lips_mouth", "Cheilosis (vertical cracks of lips or fissuring)", ["Riboflavin deficiency", "Niacin deficiency", "Dehydration"], ["HIV (Kaposi sarcoma)", "Environmental exposure"]);
finding("lips_mouth", "Chapped or peeling", ["Dehydration"], ["Environmental exposure"]);
finding("lips_mouth", "General inflammation", ["Protein, energy, folic acid"], ["Xerostomia"]);

system("tongue", "Oral cavity: tongue", "Pink, moist, midline, symmetric with rough texture", "1072-1073");
finding("tongue", "Magenta (purplish-red color), inflammation of the tongue (glossitis)", ["Riboflavin deficiency", "Vitamin B6 deficiency", "Niacin deficiency", "Folate deficiency", "Vitamin B12 deficiency", "Iron deficiency"], ["Crohn disease", "Uremia", "Infectious disease state", "Antibiotics", "Malignancy", "Irritants (excess tobacco, alcohol, spices)", "Generalized skin disorder"]);
finding("tongue", "Smooth, slick, loss of papillae (atrophic filiform papillae)", ["Folate deficiency", "Niacin deficiency", "Riboflavin deficiency", "Iron deficiency", "Vitamin B12 deficiency", "Nonsevere malnutrition", "Severe malnutrition"], []);
finding("tongue", "Distorted taste (dysgeusia)", ["Zinc deficiency"], ["Cancer therapy", "Medications", "Advanced age", "Trauma", "Syphilis", "Xerostomia", "Poor-fitting dentures", "Poor hygiene"]);
finding("tongue", "Decreased taste (hypogeusia)", ["Zinc deficiency", "Vitamin A deficiency"], ["Cancer therapy", "Advanced age", "Medications", "Xerostomia"], "1073");

system("gums", "Gums", "Pink, moist without sponginess", "1073");
finding("gums", "Spongy, bleeding, receding", ["Vitamin C deficiency", "Riboflavin deficiency"], ["Dilantin and other medication", "Poor hygiene", "Lymphoma", "Polycythemia", "Thrombocytopenia"]);
finding("gums", "Red, swollen interdental gingival hypertrophy", ["Vitamin C deficiency", "Folic acid deficiency", "Vitamin B12 deficiency"], ["Dilantin", "Poor oral hygiene", "Lymphoma", "Vitamin A toxicity"]);

system("teeth", "Teeth", "Repaired, no loose teeth; color may be various shades of white", "1073");
finding("teeth", "Missing, poor repair, caries, loose teeth", ["Excess sugar intake"], ["Trauma", "Syphilis", "Aging", "Poor dental hygiene"]);
finding("teeth", "White or brownish patches (mottled)", ["Excess fluoride"], ["Enamel hypoplasia", "Erosion"]);

system("cranial_nerves", "Cranial nerves", "Intact", "1073");
finding("cranial_nerves", "Abnormal cranial nerve function", ["Feeding route"], []);
system("gag_reflex", "Gag reflex", "Intact", "1073");
finding("gag_reflex", "Absent gag reflex", ["Route of feeding"], []);
system("jaw", "Jaw", "Proper alignment, movement from side to side", "1073");
finding("jaw", "Improper alignment and movement", ["Ability to chew properly"], []);
system("parotid", "Parotid gland", "Located anterior to earlobe, no enlargement", "1073");
finding("parotid", "Bilateral enlargement", ["Nonsevere malnutrition", "Severe malnutrition"], ["Bulimia", "Cysts", "Tumors", "Hyperparathyroidism"]);
system("neck", "Neck nodules", "Trachea midline, freely movable without enlargement or nodules", "1073");
finding("neck", "Enlarged thyroid", ["Iodine deficiency"], ["Cancer", "Allergy", "Cold infection"]);

system("chest_lungs", "Cardiopulmonary: chest, lungs", "Anterior and posterior thorax; adequate muscle and fat stores, respirations even and unlabored, symmetric rise and fall of chest during inspiration and expiration, lung sounds clear", "1073");
finding("chest_lungs", "Somatic muscle- and fat-wasting; labored respirations; breath sounds such as crackles, rhonchi, and wheezing: evaluate for fluid status vs tenacious secretions that may labor breathing and increase energy expenditure; also consider increased rate and depth, decreased rate and depth", ["Nonsevere malnutrition", "Severe malnutrition", "Metabolic acidosis", "Metabolic alkalosis"], ["Respiratory disease (e.g., COPD)"]);
system("heart", "Cardiopulmonary: heart", "Rhythm regular and rate within normal range; S1 and S2 heart sounds", "1073");
finding("heart", "Irregular rhythm", ["Potassium deficiency or excess", "Calcium deficiency", "Magnesium deficiency or excess", "Phosphorus deficiency"], ["Cardiopulmonary disease states", "Stress"]);
finding("heart", "Enlarged heart", ["Thiamin deficiency associated with anemia and beriberi"], []);
finding("heart", "Pitting edema", ["Retention of sodium chloride, which causes the body to retain water", "Edema-associated disease of heart, liver, kidneys", "Fluid leaking into the interstitial tissue spaces"], []);
system("vascular_access", "Vascular access devices", "No swelling, redness, drainage", "1073");
finding("vascular_access", "Purulent drainage, swelling, excessive redness", ["Nutrition effects if device has to be removed"], []);

system("abdomen", "Abdomen", "Soft, nondistended, symmetric, bilateral without masses, umbilicus in midline, no ascites, bowel sounds present and normoactive; tympanic on percussion; feeding device intact without redness, swelling", "1074");
finding("abdomen", "Generalized symmetric distention", ["Obesity"], ["Enlarged organs, fluid, or gas", "Ileus from other disease"]);
finding("abdomen", "Protruding, everted umbilicus; tight glistening appearance (ascites)", ["Effects on protein, fluid, sodium concerns of feeding"], []);
finding("abdomen", "Scaphoid appearance", ["Nonsevere malnutrition", "Severe malnutrition"], []);
finding("abdomen", "Increased bowel sounds", ["Nutrition effects in gastroenteritis (normal if hunger pains)"], []);
finding("abdomen", "High-pitched tinkling", ["Nutrition effects if intestinal fluid and air present, indicating early obstruction"], []);
finding("abdomen", "Decreased bowel sounds", ["Nutrition effects if peritonitis or paralytic ileus present"], []);

system("urinary", "Kidney, ureter, bladder", "Urine golden yellow (ranges from pale yellow to deep gold), clear without cloudiness, adequate output", "1074");
finding("urinary", "Decreased output, extremely dark, concentrated", ["Dehydration"], []);

system("musculoskeletal", "Musculoskeletal", "Full range of motion without joint swelling or pain, adequate muscle strength", "1074");
finding("musculoskeletal", "Inability to flex, extend, and rotate neck adequately", ["Interference with ability to feed or make hand-to-mouth contact"], []);
finding("musculoskeletal", "Decreased range of motion, swelling, impaired joint mobility of upper extremities; muscle wasting on arms, legs; skin folding on buttocks", ["Nonsevere malnutrition", "Severe malnutrition"], []);
finding("musculoskeletal", "Swollen, painful joints", ["Vitamin C deficiency", "Vitamin D deficiency"], ["Connective tissue disease"]);
finding("musculoskeletal", "Bone tenderness", ["Vitamin A deficiency"], []);
finding("musculoskeletal", "Enlargement of epiphyses at wrist, ankle, or knees", ["Vitamin D deficiency", "Vitamin C deficiency"], ["Trauma, deformity, or congenital cause"]);
finding("musculoskeletal", "Bowed legs", ["Vitamin D deficiency", "Calcium deficiency"], []);
finding("musculoskeletal", "Beading of ribs", ["Vitamin D deficiency", "Calcium deficiency"], ["Renal rickets", "Malabsorption"]);
finding("musculoskeletal", "Pain in calves, thighs", ["Thiamin deficiency"], ["Deep vein thrombosis", "Other neuropathy"]);

system("neurologic", "Neurologic", "Alert, oriented, hand-to-mouth coordination; no weakness or tremors. Cranial nerves intact: primary nutritionally focused ones include trigeminal, facial, glossopharyngeal, vagus, and hypoglossal. Reflexes (biceps, brachioradialis, patella, and Achilles common in examination) functioning within normal range of 2+", "1075");
finding("neurologic", "Decreased or absent mental alertness; inadequate or absent hand-to-mouth coordination", ["Interference with the ability to eat or make hand-to-mouth contact"], []);
finding("neurologic", "Psychomotor changes, cognitive and sensory deficits, memory loss, confusion, peripheral neuropathy", ["Nonsevere malnutrition", "Severe malnutrition", "Thiamin deficiency", "Pyridoxine deficiency", "Vitamin B12 deficiency"], ["Trauma", "Neurologic disease", "Brain injury", "Brain tumor", "Chemotherapy"]);
finding("neurologic", "Dementia", ["Thiamin deficiency", "Niacin deficiency", "Vitamin B12 deficiency"], ["Trauma", "Neurologic disease", "Vascular disease", "Brain injury", "Brain tumor", "Chemotherapy"]);
finding("neurologic", "Tetany", ["Calcium deficiency", "Magnesium deficiency"], []);
finding("neurologic", "Paresthesia or numbness in stocking-glove distribution", ["Vitamin B12 deficiency", "Thiamin deficiency"], ["Diabetic neuropathy"]);
finding("neurologic", "Hyperactive reflexes", ["Hypocalcemia"], ["Tetany", "Upper motor neuron disease"]);
finding("neurologic", "Hypoactive reflexes", ["Hypokalemia"], ["Associated with metabolic diseases such as diabetes mellitus and hypothyroidism"]);
finding("neurologic", "Hypoactive Achilles, patellar reflex", ["Thiamin deficiency", "Vitamin B12 deficiency"], ["Neurologic disorder"]);

for (const [k, v] of Object.entries(sysNormal)) add("systems", k, { system: k, label: v.label, normal_findings: v.normal }, P3(sysPage[k]));

// ── write ────────────────────────────────────────────────────────────────────
writeFileSync(new URL("./nfpe_reference_seed.json", import.meta.url), JSON.stringify(rows, null, 1) + "\n");
const q = (s) => (s === null || s === undefined ? "null" : `$q$${s}$q$`);
const n = (x) => (x === null || x === undefined ? "null" : String(x));
const line = (r) => `('${r.condition}', '${r.topic}', '${r.item_key}', ${n(r.band_min)}, ${n(r.band_max)}, ${r.min_inclusive}, ${r.max_inclusive}, $q$${JSON.stringify(r.value)}$q$::jsonb, ${q(r.unit)}, ${q(r.source)}, ${q(r.notes)}, ${r.sort_order})`;
const sql = `-- 048: nutrition-focused physical examination (NFPE) reference, condition = 'nfpe'.
-- Part 1 site grading (sites), Part 2 Academy/ASPEN malnutrition characteristics (aspen), Part 3 system findings with possible nutrition and nonnutritional etiologies (systems, findings).
-- Source: Krause's Food & the Nutrition Care Process, 16th ed., Appendix 11 (Litchford), pp. 1067-1075.
-- Needs sql/039 (creates clinical_reference_values) to have been run first.
-- Run in the Supabase SQL editor. Safe to re-run: rows that already exist are left alone, so edits you make in the table survive.
-- To put one row back to its seed value, delete that row and run this file again.
--
-- Generated from scripts/nfpe_reference_seed.json by scripts/build_nfpe_reference_sql.mjs. Do not edit the INSERT block by hand;
-- change the builder and rerun it, or edit the rows in Supabase.
--
-- Read by GET/POST /nfpe/* (src/nfpe.js).

insert into public.clinical_reference_values
  (condition, topic, item_key, band_min, band_max, min_inclusive, max_inclusive, value, unit, source, notes, sort_order)
values
${rows.map(line).join(",\n")}
on conflict (condition, topic, item_key) do nothing;

notify pgrst, 'reload schema';
`;
writeFileSync(new URL("../sql/048_add_nfpe_reference_values.sql", import.meta.url), sql);
const by = {};
for (const r of rows) by[r.topic] = (by[r.topic] ?? 0) + 1;
console.log(`wrote seed + sql/048 (${rows.length} rows)`, by);
