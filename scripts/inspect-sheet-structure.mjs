/**
 * Read-only structural inspection of the Bajaj workbooks: header rows per tab,
 * how each tab differs from a reference tab, conditional-format rules, filters
 * and any formulas. Nothing is written.
 *
 *   node scripts/inspect-sheet-structure.mjs                 # header diff vs Sri Lanka
 *   node scripts/inspect-sheet-structure.mjs --rules         # conditional formats + filters
 *   node scripts/inspect-sheet-structure.mjs --sheet august --ref "Sri Lanka"
 */
import { readFileSync } from "node:fs";
import { createSign } from "node:crypto";
import path from "node:path";

const RW_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const WORK_ORDER_TABS = [
  "vipar", "rk", "sri lanka", "sri lanka parts and frames", "sri lanka parts and frams",
  "bangladesh", "triumph", "nigeria",
];

function loadEnvLocal() {
  try {
    for (const line of readFileSync(path.join(process.cwd(), ".env.local"), "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!process.env[m[1]]) process.env[m[1]] = v;
    }
  } catch { /* none */ }
}

const b64url = (i) => Buffer.from(i).toString("base64url");
const norm = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const normTab = (t) => norm(t).toLowerCase();
const key = (v) => norm(v).toUpperCase().replace(/['".\/_-]/g, " ").replace(/\s+/g, " ").trim();
function colLetter(i) {
  let s = "", n = i + 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

async function getToken() {
  const email = process.env.GOOGLE_SA_EMAIL;
  const pk = (process.env.GOOGLE_SA_PRIVATE_KEY ?? "").replace(/\\n/g, "\n").trim();
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: email, scope: RW_SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }))}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(pk, "base64url");
  const res = await fetch(TOKEN_URL, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }),
  });
  if (!res.ok) throw new Error(`Token exchange failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).access_token;
}

async function get(token, url) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function main() {
  loadEnvLocal();
  const argv = process.argv.slice(2);
  const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
  const showRules = argv.includes("--rules");
  const refName = val("--ref") ?? "Sri Lanka";

  const SHEETS = { july: process.env.BAJAJ_SHEET_ID, august: "1kyhxcIp4AzEQE1Tptioo-tgFpqgBCNeWbve01Kpq2RQ" };
  const sheetArg = val("--sheet");
  const targets = sheetArg ? [[sheetArg, SHEETS[sheetArg] ?? sheetArg]] : Object.entries(SHEETS).filter(([, v]) => v);

  const token = await getToken();

  for (const [label, id] of targets) {
    const meta = await get(token, `https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=properties.title,sheets(properties(sheetId,title,gridProperties),conditionalFormats,basicFilter,filterViews,protectedRanges(description,warningOnly))`);
    console.log(`\n═══════════ ${label.toUpperCase()}: ${meta.properties.title}`);

    // Header rows for every work-order tab
    const headers = {};
    for (const sh of meta.sheets ?? []) {
      const t = sh.properties.title;
      if (!WORK_ORDER_TABS.includes(normTab(t))) continue;
      const g = await get(token, `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(`'${t.replace(/'/g, "''")}'!A1:CZ1`)}`);
      headers[t] = (g.values?.[0] ?? []).map(norm);
    }

    const refTab = Object.keys(headers).find((t) => normTab(t) === normTab(refName));
    if (!refTab) { console.log(`  reference tab "${refName}" not found here`); }
    else {
      const ref = headers[refTab];
      console.log(`\n  reference: ${refTab} — ${ref.filter(Boolean).length} columns`);
      console.log(`  ${ref.map((h, i) => `${colLetter(i)}:${h}`).join(" | ")}`);

      for (const [t, hdr] of Object.entries(headers)) {
        if (t === refTab) continue;
        const same = hdr.length === ref.length && ref.every((h, i) => key(h) === key(hdr[i]));
        console.log(`\n  ── ${t} — ${hdr.filter(Boolean).length} columns — ${same ? "IDENTICAL to reference" : "DIFFERS"}`);
        if (same) continue;
        // position-by-position diff
        const maxLen = Math.max(ref.length, hdr.length);
        const diffs = [];
        for (let i = 0; i < maxLen; i++) {
          if (key(ref[i] ?? "") !== key(hdr[i] ?? "")) diffs.push(`${colLetter(i)}: ref="${ref[i] ?? "—"}" vs this="${hdr[i] ?? "—"}"`);
        }
        console.log(`     first differing positions:\n       ${diffs.slice(0, 12).join("\n       ")}${diffs.length > 12 ? `\n       … ${diffs.length - 12} more` : ""}`);
        const refKeys = new Set(ref.filter(Boolean).map(key));
        const myKeys = new Set(hdr.filter(Boolean).map(key));
        const missing = [...refKeys].filter((k) => !myKeys.has(k));
        const extra = [...myKeys].filter((k) => !refKeys.has(k));
        if (missing.length) console.log(`     missing vs reference: ${missing.join(", ")}`);
        if (extra.length) console.log(`     extra here: ${extra.join(", ")}`);
      }
    }

    if (showRules) {
      console.log(`\n  ── rules`);
      for (const sh of meta.sheets ?? []) {
        const t = sh.properties.title;
        if (!WORK_ORDER_TABS.includes(normTab(t))) continue;
        const cf = sh.conditionalFormats ?? [];
        const bf = sh.basicFilter;
        const frozen = sh.properties.gridProperties?.frozenRowCount ?? 0;
        console.log(`   ${t}: ${cf.length} conditional format(s), basic filter ${bf ? "present" : "none"}, frozen rows ${frozen}`);
        cf.forEach((r, n) => {
          const ranges = (r.ranges ?? []).map((g) => `${colLetter(g.startColumnIndex ?? 0)}${(g.startRowIndex ?? 0) + 1}:${colLetter((g.endColumnIndex ?? 1) - 1)}${g.endRowIndex ?? ""}`).join(",");
          const bc = r.booleanRule?.condition;
          const formula = bc?.values?.map((v) => v.userEnteredValue).filter(Boolean).join(" , ");
          console.log(`     [${n}] ${ranges} ${bc ? `${bc.type}${formula ? ` → ${formula}` : ""}` : "gradient"}`);
        });
        for (const fv of sh.filterViews ?? []) {
          const r = fv.range ?? {};
          console.log(`     filterView "${fv.title}" ${colLetter(r.startColumnIndex ?? 0)}${(r.startRowIndex ?? 0) + 1}:${colLetter((r.endColumnIndex ?? 1) - 1)}`
            + `${fv.sortSpecs?.length ? ` · SORTED by col ${fv.sortSpecs.map((x) => colLetter(x.dimensionIndex) + (x.sortOrder === "DESCENDING" ? "↓" : "↑")).join(",")}` : ""}`
            + `${fv.criteria ? ` · criteria on ${Object.keys(fv.criteria).map((k) => colLetter(Number(k))).join(",")}` : ""}`);
        }
        if (bf) {
          const r = bf.range ?? {};
          console.log(`     filter range ${colLetter(r.startColumnIndex ?? 0)}${(r.startRowIndex ?? 0) + 1}:${colLetter((r.endColumnIndex ?? 1) - 1)}${r.endRowIndex ?? ""}`
            + `${bf.sortSpecs?.length ? ` · sorted by col ${bf.sortSpecs.map((s) => colLetter(s.dimensionIndex)).join(",")}` : ""}`
            + `${bf.criteria ? ` · criteria on ${Object.keys(bf.criteria).map((k) => colLetter(Number(k))).join(",")}` : ""}`);
        }
      }
    }
  }
}

main().catch((e) => { console.error("\n❌", e.message); process.exit(1); });
