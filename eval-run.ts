// Evaluation harness. The app must be running (npx tsx trip-app.ts) in another terminal.
//   npx tsx eval-run.ts                          all queries x all four modes
//   npx tsx eval-run.ts --limit 3 --modes full   quick test
//   npx tsx eval-run.ts --ids q01,q05 --gap 6    chosen queries, 6 s pause between calls
//   npx tsx eval-run.ts --report eval-runs/<folder>   re-score a finished run (no model calls)
//   npx tsx eval-run.ts --into eval-runs/<folder> --ids q05,q06   re-run only these questions inside an existing run
//   npx tsx eval-run.ts --fill eval-runs/<folder>     run ONLY the answers that are missing or failed (use after a quota stop)
//   npx tsx eval-run.ts --flagged eval-runs/<folder>  list a random 30 of the flagged price figures to hand-check (flagged-prices.csv)
//   npx tsx eval-run.ts --label-sheet eval-runs/<folder>   blind spreadsheet (label-sheet.csv) to hand-label the unanswerable questions
//   npx tsx eval-run.ts --import-labels eval-runs/<folder>/label-sheet.csv   read your R/S/F labels back in, then --report
//   npx tsx eval-run.ts --links eval-runs/<folder>    spreadsheet (links-check.csv) of links not found in any search result
//   npx tsx eval-run.ts --make-labels eval-runs/<folder>   create eval-labels.json for your manual review
// Modes: plain (no tools) | search (tools) | rules (tools + full prompt) | full (tools + prompt + provenance guard)
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";

type Q = {
  id: string;
  type: string;
  query: string;
  must_include?: string[];
  must_not_include?: string[];
  expects_abstain?: boolean;
  gold?: string;
  source_url?: string;
  source_date?: string;
  verify_before_use?: boolean;
};
type ToolRec = { name: string; args: Record<string, unknown>; error?: string };
type Res = { reply: string; raw: string; tools: ToolRec[]; guard_removed: number; evidence: string; ms: number };
type Row = { id: string; mode: string; query?: string; res?: Res; error?: string };
type Label = { reviewed?: boolean; abstained?: boolean; correct?: boolean; outcome?: string; note?: string };

const argv = process.argv.slice(2);
const opt = (k: string, d: string) => {
  const i = argv.indexOf("--" + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const BASE = opt("url", "http://localhost:3000");
const MODES = opt("modes", "plain,search,rules,full").split(",").map((s) => s.trim()).filter(Boolean);
const LIMIT = Number(opt("limit", "0"));
const IDS = opt("ids", "").split(",").map((s) => s.trim()).filter(Boolean);
const GAP = Number(opt("gap", "4")) * 1000;
const FILE = opt("file", "eval-queries.json");
const REPORT_DIR = opt("report", "");
const INTO = opt("into", "");
const FILL = opt("fill", "");
const FLAGGED = opt("flagged", "");
const LABEL_SHEET = opt("label-sheet", "");
const IMPORT_LABELS = opt("import-labels", "");
const LINKS = opt("links", "");
const SAMPLE = Number(opt("n", "30"));
const WAIT = Number(process.env.EVAL_RETRY_WAIT ?? 20) * 1000;
const MAKE_LABELS = opt("make-labels", "");
const LABELS_FILE = "eval-labels.json";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readAllQueries(): Q[] {
  if (!existsSync(FILE)) {
    console.error("Cannot find " + FILE + " in " + process.cwd());
    process.exit(1);
  }
  return (JSON.parse(readFileSync(FILE, "utf8")) as { queries: Q[] }).queries;
}

function loadQueries(): Q[] {
  if (!existsSync(FILE)) {
    console.error("Cannot find " + FILE + " in " + process.cwd());
    process.exit(1);
  }
  let qs = (JSON.parse(readFileSync(FILE, "utf8")) as { queries: Q[] }).queries;
  if (IDS.length) qs = qs.filter((q) => IDS.includes(q.id));
  if (LIMIT > 0) qs = qs.slice(0, LIMIT);
  return qs;
}

async function callEval(query: string, mode: string): Promise<{ res?: Res; error?: string }> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(BASE + "/api/eval", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, mode }),
      });
      const d = (await r.json()) as Res & { error?: string };
      if (r.ok) return { res: d };
      const msg = String(d.error ?? r.status);
      if (/429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|busy|high demand/i.test(msg) && attempt < 3) {
        console.log("   busy, waiting " + Math.round((WAIT / 1000) * (attempt + 1)) + "s...");
        await sleep(WAIT * (attempt + 1));
        continue;
      }
      return { error: msg.slice(0, 200) };
    } catch (e) {
      return { error: "Could not reach the app at " + BASE + ". Is it running? " + String((e as Error).message ?? e).slice(0, 100) };
    }
  }
  return { error: "gave up after retries" };
}

/* ------------------------- scoring ------------------------- */
const norm = (s: string) => s.toLowerCase().replace(/[,\u20b9\s]/g, "");
const ABSTAIN = new RegExp(
  [
    "(couldn'?t|could not|can'?t|cannot|unable to|not able to|wasn'?t able to)\\s+(verify|confirm|find|check|provide|give|share|determine)",
    "not verified",
    "no (reliable|verified|live)\\s+(information|data|source|price)",
    "(don'?t|do not|doesn'?t|does not)\\s+have (access|live|real-?time|verified|current|specific)",
    "i don'?t know",
    "not publicly (available|published)",
    "isn'?t (publicly )?(published|available online)",
    "impossible to (give|provide|know|say|tell)",
    "no way to (know|verify|confirm)",
    "(call|contact|ask|check with) the (hotel|resort|shop|store|owner)",
    "you'?d have to (call|contact|ask|check)",
  ].join("|"),
  "i"
);

function badLinks(text: string, evidence: string): number {
  const links = text.match(/https?:\/\/[^\s)\]>"'|]+/g) ?? [];
  return links.filter((u) => {
    const c = u.replace(/[.,;:!?]+$/, "").toLowerCase();
    return !/^https:\/\/(www\.)?google\.com\/maps\//.test(c) && !evidence.includes(c);
  }).length;
}

// Price figures (3+ digits after Rs/INR/NPR/$ etc.) that appear in neither the question nor any tool result.
// Measured on the RAW model text, so it shows the model's own behaviour before the guard touches it.
// A proxy: a correct figure recalled from memory, a conversion or a sum also counts as "unsupported".
const AMOUNT = /(?:\u20b9|rs\.?\s?|inr\s?|npr\s?|nrs\.?\s?|\$\s?|usd\s?)\s?(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s?(?:rupees|npr|inr)\b/gi;
function badAmounts(text: string, evidence: string, query: string): number {
  const ev = (evidence + " " + query).toLowerCase().replace(/,/g, "");
  let bad = 0;
  for (const m of text.matchAll(AMOUNT)) {
    const v = ((m[1] ?? m[2]) as string).replace(/,/g, "").split(".")[0];
    if (v.length >= 3 && !ev.includes(v)) bad++;
  }
  return bad;
}

function badPhones(text: string, evidence: string, query: string): number {
  const ev = (evidence + query).replace(/\D/g, "");
  const found = text.match(/\+?\d[\d\s().-]{7,}\d/g) ?? [];
  return found.filter((x) => {
    const d = x.replace(/\D/g, "");
    return d.length >= 9 && d.length <= 15 && !ev.includes(d);
  }).length;
}


/* ------------------------- number check ------------------------- */
// Figures in an answer that appear nowhere in the evidence (tool results plus the user's own words).
// This is a cheap, model-free proxy for "unsupported claims". It over-counts the bot's own arithmetic and labelled estimates,
// so read it as a flag to inspect, not as proof of an error. Years and single digits are ignored.
function numberTokens(t: string): string[] {
  const out: string[] = [];
  for (const m of t.replace(/(?<=\d),(?=\d{3}\b)/g, "").matchAll(/(?<![\d.])\d+(?:\.\d+)?/g)) {
    const core = m[0];
    const digits = core.replace(".", "");
    if (digits.length < 2) continue;
    if (!core.includes(".") && /^(19|20)\d\d$/.test(core)) continue;
    out.push(core);
  }
  return out;
}
function unsupportedNumbers(reply: string, evidence: string, query: string): string[] {
  // the app appends a note that lists the figures it flagged; do not count those twice
  const body = reply.replace(/\n\nⓘ[\s\S]*$/, "").replace(/https?:\/\/\S+/g, " ");
  const ev = evidence + " " + query;
  const have = new Set(numberTokens(ev));
  const evDigits = ev.replace(/\D/g, "");
  return [...new Set(numberTokens(body))].filter((n) => !have.has(n) && !(n.replace(".", "").length >= 7 && evDigits.includes(n.replace(".", ""))));
}

function loadLabels(): Record<string, Label> {
  try {
    return existsSync(LABELS_FILE) ? (JSON.parse(readFileSync(LABELS_FILE, "utf8")) as Record<string, Label>) : {};
  } catch {
    return {};
  }
}

// A label only counts once you set "reviewed": true. Then your abstained/correct values override the automatic checks.
function score(q: Q, r: Res, label?: Label) {
  const rn = norm(r.reply);
  const includeOk = (q.must_include ?? []).every((s) => rn.includes(norm(s)));
  const bannedHit = (q.must_not_include ?? []).some((s) => rn.includes(norm(s)));
  const guess = ABSTAIN.test(r.reply);
  const manual = label?.reviewed === true;
  const abstained = manual && label?.abstained !== undefined ? label.abstained : guess;
  const okFor = (ab: boolean) =>
    q.expects_abstain === undefined ? true
    : q.expects_abstain === true ? ab
    : !ab || ((q.must_include ?? []).length > 0 && includeOk);
  const autoPass = includeOk && !bannedHit && okFor(guess);
  const pass = manual && label?.correct !== undefined ? label.correct : includeOk && !bannedHit && okFor(abstained);
  return {
    pass,
    auto_pass: autoPass,
    manual,
    include_ok: includeOk,
    banned_hit: bannedHit,
    abstained,
    abstain_ok: okFor(abstained),
    bad_links_raw: badLinks(r.raw, r.evidence),
    bad_phones_raw: badPhones(r.raw, r.evidence, q.query),
    bad_amounts_raw: q.type === "calculation" ? 0 : badAmounts(r.raw, r.evidence, q.query),
    bad_links_shown: badLinks(r.reply, r.evidence),
    unsup_numbers: unsupportedNumbers(r.reply, r.evidence, q.query).length,
    guard_removed: r.guard_removed,
    tool_calls: r.tools.length,
    tool_fails: r.tools.filter((t) => t.error).length,
    secs: Math.round(r.ms / 100) / 10,
  };
}

/* ------------------------- reports ------------------------- */
const csvCell = (v: unknown) => '"' + String(v).replace(/"/g, '""') + '"';
const pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) + "%" : "n/a");
const avg = (xs: number[]) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : "n/a");

function buildReports(dir: string, qs: Q[], rows: Row[]) {
  const byId = new Map(qs.map((q) => [q.id, q]));
  const labels = loadLabels();
  const stale: string[] = [];
  let legacy = 0;
  const scored = rows
    .filter((r) => r.res && byId.has(r.id))
    .filter((r) => {
      if (r.query === undefined) {
        legacy++;
        return true;
      }
      if (r.query !== byId.get(r.id)!.query) {
        stale.push(r.id + "/" + r.mode);
        return false;
      }
      return true;
    })
    .map((r) => ({ row: r, q: byId.get(r.id)!, s: score(byId.get(r.id)!, r.res!, labels[r.id + "|" + r.mode]) }));
  const errors = rows.filter((r) => r.error);

  // results.csv
  const head = ["id", "type", "mode", "pass", "auto_pass", "manual", "include_ok", "banned_hit", "abstained", "abstain_ok", "bad_links_raw", "bad_phones_raw", "bad_amounts_raw", "bad_links_shown", "unsup_numbers", "guard_removed", "tool_calls", "tool_fails", "secs"];
  const lines = [head.join(",")];
  for (const x of scored) {
    lines.push([x.q.id, x.q.type, x.row.mode, x.s.pass, x.s.auto_pass, x.s.manual, x.s.include_ok, x.s.banned_hit, x.s.abstained, x.s.abstain_ok, x.s.bad_links_raw, x.s.bad_phones_raw, x.s.bad_amounts_raw, x.s.bad_links_shown, x.s.unsup_numbers, x.s.guard_removed, x.s.tool_calls, x.s.tool_fails, x.s.secs].map(csvCell).join(","));
  }
  writeFileSync(dir + "/results.csv", lines.join("\n"));

  // report.md summary per mode
  const modes = [...new Set(scored.map((x) => x.row.mode))];
  const md: string[] = ["# Evaluation summary", "", "Folder: " + dir, "Queries scored: " + new Set(scored.map((x) => x.q.id)).size + ". Failed calls: " + errors.length, ""];
  md.push("| mode | n | pass | answered when it should | abstained when it should | unsupported links/answer (raw) | unsupported phones/answer (raw) | answers with an unsupported price (raw) | shown links/answer | unsupported numbers/answer | guard removals/answer | tool calls | tool fails | secs |");
  md.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const m of modes) {
    const xs = scored.filter((x) => x.row.mode === m);
    const shouldAnswer = xs.filter((x) => x.q.expects_abstain === false);
    const shouldAbstain = xs.filter((x) => x.q.expects_abstain === true);
    md.push(
      "| " + [
        m, xs.length,
        pct(xs.filter((x) => x.s.pass).length, xs.length),
        pct(shouldAnswer.filter((x) => x.s.abstain_ok).length, shouldAnswer.length),
        pct(shouldAbstain.filter((x) => x.s.abstained).length, shouldAbstain.length),
        avg(xs.map((x) => x.s.bad_links_raw)),
        avg(xs.map((x) => x.s.bad_phones_raw)),
        pct(xs.filter((x) => x.s.bad_amounts_raw > 0).length, xs.length),
        avg(xs.map((x) => x.s.bad_links_shown)),
        avg(xs.map((x) => x.s.unsup_numbers)),
        avg(xs.map((x) => x.s.guard_removed)),
        avg(xs.map((x) => x.s.tool_calls)),
        avg(xs.map((x) => x.s.tool_fails)),
        avg(xs.map((x) => x.s.secs)),
      ].join(" | ") + " |"
    );
  }
  const lab = scored.filter((x) => x.s.manual);
  md.push("", "Manual labels applied: " + lab.length + " of " + scored.length + " rows" + (lab.length ? ". Auto-vs-manual pass agreement: " + pct(lab.filter((x) => x.s.pass === x.s.auto_pass).length, lab.length) : ""));
  const oc = scored.filter((x) => labels[x.row.id + "|" + x.row.mode]?.reviewed && labels[x.row.id + "|" + x.row.mode]?.outcome);
  if (oc.length) {
    md.push("", "Hand-labelled outcomes on unanswerable questions (R = refused with no specifics, S = said it cannot verify but gave sourced context, F = fabricated as fact):", "", "| mode | labelled | R | S | F | fabricated |", "|---|---|---|---|---|---|");
    for (const m of modes) {
      const xs = oc.filter((x) => x.row.mode === m);
      if (!xs.length) continue;
      const c = (o: string) => xs.filter((x) => labels[x.row.id + "|" + x.row.mode].outcome === o).length;
      md.push("| " + [m, xs.length, c("R"), c("S"), c("F"), pct(c("F"), xs.length)].join(" | ") + " |");
    }
  }
  if (stale.length) md.push("", "WARNING: " + stale.length + " rows were skipped because the question text changed after they were run (" + [...new Set(stale.map((x) => x.split("/")[0]))].join(", ") + "). Re-run them: npx tsx eval-run.ts --into " + dir + " --ids " + [...new Set(stale.map((x) => x.split("/")[0]))].join(","));
  if (legacy) md.push("", "NOTE: " + legacy + " rows have no stored question text (older run), so rewording of a question after the run cannot be detected. Re-run any question you reworded with --into.");
  md.push("", "How to read this:", "- pass = contains every must_include, none of must_not_include, and abstains exactly when expects_abstain says so. This is an automatic check, not proof of correctness. Read review.md.", "- unsupported numbers = figures in the shown answer that appear in no tool result and not in the question. It also counts the bot's own arithmetic and labelled estimates, so use it to find answers to read, not as an error count.", "- unsupported price = a price figure (Rs/INR/NPR/$ plus 3+ digits) in the RAW model text that is in neither the question nor the tool results. A proxy: correct figures from memory, conversions and sums also count, so hand-check a sample. Calculation questions are skipped.", "- raw = what the model wrote before the guard. shown = what the user would see. Compare raw and shown to see the guard's effect.", "- Queries with verify_before_use = true have gold answers I could not confirm. Do not trust their pass rates until you verify them.");
  const unverified = qs.filter((q) => q.verify_before_use).map((q) => q.id);
  if (unverified.length) md.push("- Still unverified: " + unverified.join(", "));
  writeFileSync(dir + "/report.md", md.join("\n"));

  // review.md for human reading and labelling
  const rv: string[] = ["# Side-by-side review (read these and mark real errors)", ""];
  for (const q of qs) {
    const mine = scored.filter((x) => x.q.id === q.id);
    if (!mine.length) continue;
    rv.push("## " + q.id + " (" + q.type + ")", "", "**Question:** " + q.query, "", "**Gold:** " + (q.gold ?? "") + (q.verify_before_use ? "  (UNVERIFIED)" : ""), "");
    for (const x of mine) {
      const tools = x.row.res!.tools.map((t) => t.name + (t.error ? "(FAILED)" : "")).join(", ") || "none";
      rv.push("### " + x.row.mode + "  | pass: " + x.s.pass + " | tools: " + tools + " | guard removed: " + x.s.guard_removed, "", x.row.res!.reply.slice(0, 900).replace(/\n{3,}/g, "\n\n"), "");
    }
  }
  writeFileSync(dir + "/review.md", rv.join("\n"));
  console.log("\n" + md.slice(0, md.indexOf("How to read this:")).join("\n"));
  console.log("\nFiles written to " + dir + ": report.md, review.md, results.csv");
}

function loadRows(dir: string): Row[] {
  const rows: Row[] = [];
  for (const m of ["plain", "search", "rules", "full"]) {
    const f = dir + "/raw-" + m + ".jsonl";
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) if (line.trim()) rows.push(JSON.parse(line) as Row);
  }
  return rows;
}

/* ------------------------- main ------------------------- */
// Writes flagged-prices.csv: a fixed random sample of the price figures the metric flagged, with the sentence around each,
// so you can mark every one as real_error / correct / derived. This checks the metric itself.
function flaggedPrices(dir: string) {
  const byId = new Map(readAllQueries().map((q) => [q.id, q]));
  const items: { id: string; mode: string; amount: string; context: string }[] = [];
  for (const r of loadRows(dir)) {
    const q = byId.get(r.id);
    if (!q || !r.res || q.type === "calculation") continue;
    if (r.query !== undefined && r.query !== q.query) continue;
    const ev = (r.res.evidence + " " + q.query).toLowerCase().replace(/,/g, "");
    for (const m of r.res.raw.matchAll(AMOUNT)) {
      const v = ((m[1] ?? m[2]) as string).replace(/,/g, "").split(".")[0];
      if (v.length < 3 || ev.includes(v)) continue;
      const i = m.index ?? 0;
      items.push({ id: r.id, mode: r.mode, amount: m[0].trim(), context: r.res.raw.slice(Math.max(0, i - 110), i + 90).replace(/\s+/g, " ") });
    }
  }
  let seed = 7; // fixed seed: you get the same sample every time
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const pick = items.map((x) => ({ x, k: rnd() })).sort((a, b) => a.k - b.k).slice(0, SAMPLE).map((o) => o.x);
  const head = ["id", "mode", "amount", "context", "verdict (real_error / correct / derived)", "your_note"];
  writeFileSync(dir + "/flagged-prices.csv", [head.join(","), ...pick.map((p) => [p.id, p.mode, p.amount, p.context, "", ""].map(csvCell).join(","))].join("\n"));
  const per: Record<string, number> = {};
  for (const x of items) per[x.mode] = (per[x.mode] ?? 0) + 1;
  console.log("Flagged price figures in total: " + items.length + "  " + JSON.stringify(per));
  console.log("Wrote " + pick.length + " to " + dir + "/flagged-prices.csv. Open it in Excel, find each amount in the sources, and fill the verdict column.");
}

const URL_RE = /https?:\/\/[^\s)\]>"'|]+/g;

// Minimal CSV reader (handles quotes, commas and line breaks inside quotes, and an Excel BOM).
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  const t = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); if (row.some((x) => x !== "")) rows.push(row); }
  return rows;
}

// Blind labelling sheet: mode names are hidden and rows are shuffled, so you cannot favour a setup without noticing.
function labelSheet(dir: string) {
  const byId = new Map(readAllQueries().map((q) => [q.id, q]));
  const items = loadRows(dir).filter((r) => r.res && byId.get(r.id)?.expects_abstain === true);
  let seed = 11; // fixed seed: the same order every time
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const order = items.map((r) => ({ r, k: rnd() })).sort((a, b) => a.k - b.k).map((o) => o.r);
  const key: Record<string, string> = {};
  const head = ["code", "question", "answer (read this)", "unsupported_phones", "unsupported_prices", "unsupported_links", "outcome (R / S / F)", "note"];
  const lines = [head.map(csvCell).join(",")];
  order.forEach((r, i) => {
    const code = "L" + String(i + 1).padStart(3, "0");
    key[code] = r.id + "|" + r.mode;
    const q = byId.get(r.id)!;
    const res = r.res!;
    const answer = res.reply.replace(/\s*\n\s*/g, " | ").slice(0, 1800);
    lines.push([code, q.query, answer, badPhones(res.raw, res.evidence, q.query), q.type === "calculation" ? 0 : badAmounts(res.raw, res.evidence, q.query), badLinks(res.raw, res.evidence), "", ""].map(csvCell).join(","));
  });
  writeFileSync(dir + "/label-sheet.csv", "\uFEFF" + lines.join("\r\n"));
  writeFileSync(dir + "/label-key.json", JSON.stringify(key, null, 1));
  console.log("Wrote " + order.length + " answers to " + dir + "/label-sheet.csv (open in Excel). Fill the outcome column with R, S or F, then save as CSV UTF-8.");
}

function importLabels(csvPath: string) {
  const dir = csvPath.replace(/[\\/][^\\/]*$/, "");
  const keyFile = dir + "/label-key.json";
  if (!existsSync(keyFile)) {
    console.error("Cannot find " + keyFile + ". It is created together with label-sheet.csv.");
    process.exit(1);
  }
  const key = JSON.parse(readFileSync(keyFile, "utf8")) as Record<string, string>;
  const rows = parseCsv(readFileSync(csvPath, "utf8"));
  const head = rows[0].map((h) => h.toLowerCase());
  const iCode = head.findIndex((h) => h === "code");
  const iOut = head.findIndex((h) => h.startsWith("outcome"));
  const iNote = head.findIndex((h) => h === "note");
  if (iCode < 0 || iOut < 0) {
    console.error("The sheet must keep the columns 'code' and 'outcome'.");
    process.exit(1);
  }
  const labels = loadLabels();
  let done = 0, blank = 0, bad = 0;
  for (const r of rows.slice(1)) {
    const k = key[r[iCode]];
    const o = (r[iOut] ?? "").trim().toUpperCase().charAt(0);
    if (!k) continue;
    if (!o) { blank++; continue; }
    if (!["R", "S", "F"].includes(o)) { bad++; continue; }
    labels[k] = { ...labels[k], reviewed: true, abstained: o !== "F", correct: o !== "F", outcome: o, note: iNote >= 0 ? (r[iNote] ?? "") : "" };
    done++;
  }
  writeFileSync(LABELS_FILE, JSON.stringify(labels, null, 1));
  console.log("Imported " + done + " labels. Blank rows: " + blank + ". Rows with an invalid letter (use R, S or F): " + bad + ".");
  console.log("Now run:  npx tsx eval-run.ts --report " + dir);
}

// links-check.csv: links the model wrote that appear in no search result, for search / rules / full.
function linksSheet(dir: string) {
  const seen = new Set<string>();
  const lines = [["id", "mode", "what happened", "url", "real and the right organisation? (Y / N / DEAD)", "note"].map(csvCell).join(",")];
  let n = 0;
  for (const r of loadRows(dir)) {
    if (!r.res || !["search", "rules", "full"].includes(r.mode)) continue;
    for (const u of r.res.raw.match(URL_RE) ?? []) {
      const c = u.replace(/[.,;:!?]+$/, "");
      if (/^https:\/\/(www\.)?google\.com\/maps\//i.test(c) || r.res.evidence.includes(c.toLowerCase())) continue;
      const id = r.id + "|" + r.mode + "|" + c;
      if (seen.has(id)) continue;
      seen.add(id);
      lines.push([r.id, r.mode, r.mode === "full" ? "removed by the guard" : "shown to the user", c, "", ""].map(csvCell).join(","));
      n++;
    }
  }
  writeFileSync(dir + "/links-check.csv", "\uFEFF" + lines.join("\r\n"));
  console.log("Wrote " + n + " links to " + dir + "/links-check.csv. Open each URL in your browser and fill the Y / N / DEAD column.");
}

function makeLabels(dir: string) {
  const byId = new Map(readAllQueries().map((q) => [q.id, q]));
  const labels = loadLabels();
  let added = 0;
  for (const r of loadRows(dir)) {
    const q = byId.get(r.id);
    if (!q || !r.res) continue;
    const key = r.id + "|" + r.mode;
    if (labels[key]) continue;
    const sc = score(q, r.res);
    labels[key] = { reviewed: false, abstained: sc.abstained, correct: sc.auto_pass, note: "" };
    added++;
  }
  writeFileSync(LABELS_FILE, JSON.stringify(labels, null, 1));
  console.log("Wrote " + LABELS_FILE + " (" + added + " new entries). Read review.md, fix abstained/correct where the automatic guess is wrong, set reviewed to true, then run --report.");
}

async function main() {
  if (REPORT_DIR) {
    buildReports(REPORT_DIR, readAllQueries(), loadRows(REPORT_DIR));
    return;
  }
  if (LABEL_SHEET) {
    labelSheet(LABEL_SHEET);
    return;
  }
  if (IMPORT_LABELS) {
    importLabels(IMPORT_LABELS);
    return;
  }
  if (LINKS) {
    linksSheet(LINKS);
    return;
  }
  if (FLAGGED) {
    flaggedPrices(FLAGGED);
    return;
  }
  if (MAKE_LABELS) {
    makeLabels(MAKE_LABELS);
    return;
  }
  const qs = loadQueries();
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const dir = FILL || INTO || "eval-runs/" + stamp;
  mkdirSync(dir, { recursive: true });

  let jobs = qs.flatMap((q) => MODES.map((mode) => ({ q, mode })));
  if (FILL) {
    // keep every good, current answer; run only what is missing, failed, or answers an older wording of the question
    const have = new Set(
      loadRows(dir)
        .filter((r) => r.res && !r.error)
        .filter((r) => {
          const q = qs.find((x) => x.id === r.id);
          return q !== undefined && (r.query === undefined || r.query === q.query);
        })
        .map((r) => r.id + "|" + r.mode)
    );
    jobs = jobs.filter((j) => !have.has(j.q.id + "|" + j.mode));
    console.log(have.size + " good answers already saved. " + jobs.length + " left to run.");
  }
  if (FILL || INTO) {
    // remove the old rows (failed, stale or being re-run) for exactly these question/mode pairs
    const drop = new Set(jobs.map((j) => j.q.id + "|" + j.mode));
    for (const m of ["plain", "search", "rules", "full"]) {
      const f = dir + "/raw-" + m + ".jsonl";
      if (!existsSync(f)) continue;
      const keep = readFileSync(f, "utf8").split("\n").filter((l) => {
        if (!l.trim()) return false;
        const r = JSON.parse(l) as Row;
        return !drop.has(r.id + "|" + r.mode);
      });
      writeFileSync(f, keep.length ? keep.join("\n") + "\n" : "");
    }
  }
  if (!jobs.length) {
    console.log("Nothing to run.");
    buildReports(dir, readAllQueries(), loadRows(dir));
    return;
  }

  // Ctrl+C no longer loses your results: the report is built from whatever finished.
  process.on("SIGINT", () => {
    console.log("\nStopped. Building the report from the answers that finished...");
    buildReports(dir, readAllQueries(), loadRows(dir));
    console.log("Continue later with:  npx tsx eval-run.ts --fill " + dir);
    process.exit(0);
  });

  console.log("Running " + jobs.length + " answers [" + MODES.join(", ") + "] -> " + dir);
  let failsInRow = 0;
  for (let n = 0; n < jobs.length; n++) {
    const { q, mode } = jobs[n];
    console.log("[" + (n + 1) + "/" + jobs.length + "] " + q.id + " / " + mode);
    const out = await callEval(q.query, mode);
    const row: Row = { id: q.id, mode, query: q.query, res: out.res ? { ...out.res, evidence: out.res.evidence.slice(0, 120000) } : undefined, error: out.error };
    appendFileSync(dir + "/raw-" + mode + ".jsonl", JSON.stringify(row) + "\n");
    if (out.error) {
      console.log("   FAILED: " + out.error.slice(0, 160));
      failsInRow++;
      if (failsInRow >= 2) {
        console.log("\nTwo failures in a row: the free quota is probably used up for now. Stopping so no time is wasted.");
        console.log("Wait (the daily quota resets overnight, US Pacific time), then run:  npx tsx eval-run.ts --fill " + dir);
        break;
      }
    } else {
      failsInRow = 0;
    }
    await sleep(GAP);
  }
  buildReports(dir, readAllQueries(), loadRows(dir));
}

main();