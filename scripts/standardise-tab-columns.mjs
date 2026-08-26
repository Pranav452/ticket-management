/**
 * Bring every country tab onto one column layout, moving each column WITH its
 * data (insertDimension / moveDimension), so values, formats, notes and data
 * validation stay attached to their own header. Renaming headers alone would
 * silently mislabel every column after the first difference.
 *
 * Reference layout = the Sri Lanka tab's columns A..FOR HBL, with C restored to
 * "Country". Sri Lanka's trailing extras (blank headers, 40'HC, PULSAR…, CH01)
 * stay local to that tab and are never copied.
 *
 *   node scripts/standardise-tab-columns.mjs                      # dry run: the plan
 *   node scripts/standardise-tab-columns.mjs --backup             # save current values to disk
 *   node scripts/standardise-tab-columns.mjs --apply --tab RK     # one tab
 *   node scripts/standardise-tab-columns.mjs --apply              # every country tab
 *   ... --sheet july|august|<id>
 *
 * Always --backup before --apply. Needs the service account to have EDITOR access.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createSign } from "node:crypto";
import path from "node:path";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const RW_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const REF_TAB = "Sri Lanka";
const BACKUP_DIR = path.join(process.cwd(), "backups");

/** Tabs that carry work orders. Sri Lanka is the reference and is left alone. */
const WORK_ORDER_TABS = [
  "vipar", "rk", "sri lanka parts and frames", "sri lanka parts and frams",
  "bangladesh", "triumph", "nigeria",
];

/** Sri Lanka header cells we never copy outward (junk / blanks / local extras). */
const LOCAL_ONLY = new Set(["", "40'HC", "40 HC", "PULSAR NS 200 FI DC ABS", "CH01"]);
/** Sri Lanka calls Country "F"; every other tab already says Country. */
const RENAMES = { F: "Country" };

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
  if (!email || !pk) throw new Error("GOOGLE_SA_EMAIL / GOOGLE_SA_PRIVATE_KEY missing");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: email, scope: RW_SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }))}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(pk, "base64url");
  const res = await fetch(TOKEN_URL, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }),
  });
  if (!res.ok) throw new Error(`Token exchange failed (${res.status})`);
  return (await res.json()).access_token;
}

async function api(token, url, init = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const body = await res.text();
  if (!res.ok) throw new Error(`Sheets API ${res.status}: ${body.slice(0, 300)}`);
  return body ? JSON.parse(body) : {};
}

const readRange = (token, id, range) =>
  api(token, `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(range)}?majorDimension=ROWS`);
const batch = (token, id, requests) =>
  api(token, `https://sheets.googleapis.com/v4/spreadsheets/${id}:batchUpdate`, { method: "POST", body: JSON.stringify({ requests }) });

/**
 * Plan the moves that turn `current` into `target`, mirroring how the API
 * mutates the sheet so the plan and the sheet never drift apart.
 *
 * Duplicated header names (this layout has two "Type" and two "DO ETD") are
 * matched by occurrence, so the second "Type" cannot steal the first one's spot.
 */
function planMoves(current, target) {
  const live = current.slice();          // mirrors the sheet as we go
  const steps = [];

  const findFrom = (name, occurrence, from) => {
    let seen = 0;
    for (let i = 0; i < live.length; i++) {
      if (key(live[i]) === key(name)) {
        if (i >= from) { if (seen >= occurrence) return i; }
        seen++;
      }
    }
    // fall back: any match at or after `from`
    for (let i = from; i < live.length; i++) if (key(live[i]) === key(name)) return i;
    return -1;
  };

  const seenCount = new Map();
  target.forEach((want, pos) => {
    const occ = seenCount.get(key(want)) ?? 0;
    seenCount.set(key(want), occ + 1);

    if (key(live[pos] ?? "") === key(want)) return;      // already correct

    const at = findFrom(want, 0, pos);
    if (at === -1) {
      steps.push({ type: "insert", index: pos, header: want });
      live.splice(pos, 0, want);
      return;
    }
    steps.push({ type: "move", from: at, to: pos, header: want });
    const [moved] = live.splice(at, 1);
    live.splice(pos, 0, moved);
  });

  return { steps, resulting: live };
}

/**
 * Minimal plan: put MQ in place starting at `start`, leaving every other column
 * where it is. Missing headers are inserted blank; misplaced ones are moved.
 */
function planMq(current, mq, start) {
  const live = current.slice();
  const steps = [];

  mq.forEach((want, n) => {
    const pos = start + n;
    if (key(live[pos] ?? "") === key(want)) return;

    const at = live.findIndex((h, i) => i !== pos && key(h) === key(want));
    if (at === -1) {
      steps.push({ type: "insert", index: pos, header: want });
      live.splice(pos, 0, want);
      return;
    }
    steps.push({ type: "move", from: at, to: pos, header: want });
    const [moved] = live.splice(at, 1);
    live.splice(pos, 0, moved);
  });

  return { steps, resulting: live };
}

async function main() {
  loadEnvLocal();
  const argv = process.argv.slice(2);
  const has = (f) => argv.includes(f);
  const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
  const apply = has("--apply");
  const doBackup = has("--backup");
  const onlyTab = val("--tab") ? normTab(val("--tab")) : null;
  // --mq-only: touch nothing except the M..Q window, so a tab with its own
  // layout elsewhere keeps it. This is what the country tabs actually need.
  const mqOnly = has("--mq-only");
  const MQ = ["DO RECEIVE DATE", "BOOKING NO", "TRANSPORTER", "Type", "Plant"];
  const MQ_START = 12; // column M

  const SHEETS = { july: process.env.BAJAJ_SHEET_ID, august: "1kyhxcIp4AzEQE1Tptioo-tgFpqgBCNeWbve01Kpq2RQ" };
  const sheetArg = val("--sheet");
  const targets = sheetArg ? [[sheetArg, SHEETS[sheetArg] ?? sheetArg]] : Object.entries(SHEETS).filter(([, v]) => v);

  const token = await getToken();

  for (const [label, id] of targets) {
    const meta = await api(token, `https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=properties.title,sheets.properties(sheetId,title,gridProperties)`);
    console.log(`\n═══ ${label.toUpperCase()}: ${meta.properties.title}`);

    // Reference layout, trimmed of Sri Lanka's local-only columns.
    const refSheet = (meta.sheets ?? []).find((s) => normTab(s.properties.title) === normTab(REF_TAB));
    if (!refSheet) { console.log(`  no "${REF_TAB}" tab — skipped`); continue; }
    const refRow = (await readRange(token, id, `'${REF_TAB}'!A1:CZ1`)).values?.[0] ?? [];
    const target = [];
    for (const cell of refRow) {
      const h = norm(cell);
      if (LOCAL_ONLY.has(h.toUpperCase()) || LOCAL_ONLY.has(h)) continue;
      target.push(RENAMES[h] ?? h);
    }
    console.log(`  reference layout (${target.length} cols): ${target.join(" | ")}`);

    for (const sh of meta.sheets ?? []) {
      const title = sh.properties.title;
      if (!WORK_ORDER_TABS.includes(normTab(title))) continue;
      if (onlyTab && normTab(title) !== onlyTab) continue;

      const rows = (await readRange(token, id, `'${title.replace(/'/g, "''")}'!A1:CZ`)).values ?? [];
      const current = (rows[0] ?? []).map(norm);
      const dataRows = Math.max(0, rows.length - 1);

      if (doBackup) {
        mkdirSync(BACKUP_DIR, { recursive: true });
        const file = path.join(BACKUP_DIR, `cols-${label}-${normTab(title).replace(/\s+/g, "-")}-${new Date().toISOString().slice(0, 10)}.json`);
        writeFileSync(file, JSON.stringify({ sheet: meta.properties.title, tab: title, savedAt: new Date().toISOString(), values: rows }, null, 1));
        console.log(`  💾 ${title}: ${dataRows} data rows backed up → ${path.basename(file)}`);
      }

      const { steps, resulting } = mqOnly
        ? planMq(current, MQ, MQ_START)
        : planMoves(current, target);
      const ok = mqOnly
        ? MQ.every((t, i) => key(t) === key(resulting[MQ_START + i] ?? ""))
        : target.every((t, i) => key(t) === key(resulting[i] ?? ""));
      console.log(`\n  ── ${title} (${current.filter(Boolean).length} cols, ${dataRows} rows) — ${steps.length} change(s)${ok ? "" : "  ⚠ PLAN DOES NOT REACH TARGET"}`);
      for (const s of steps) {
        console.log(s.type === "insert"
          ? `     insert blank column at ${colLetter(s.index)} → "${s.header}"`
          : `     move ${colLetter(s.from)} → ${colLetter(s.to)}  ("${s.header}")`);
      }
      if (!steps.length) { console.log("     already matches the reference layout"); continue; }
      if (!ok) { console.log("     refusing to apply this tab — the planned steps do not produce the target order"); continue; }

      if (!apply) continue;

      // Apply one step at a time: each request shifts the columns that follow,
      // and the plan was built against exactly that behaviour.
      for (const s of steps) {
        if (s.type === "insert") {
          await batch(token, id, [{
            insertDimension: {
              range: { sheetId: sh.properties.sheetId, dimension: "COLUMNS", startIndex: s.index, endIndex: s.index + 1 },
              inheritFromBefore: false,
            },
          }]);
          await api(token, `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(`'${title.replace(/'/g, "''")}'!${colLetter(s.index)}1`)}?valueInputOption=RAW`,
            { method: "PUT", body: JSON.stringify({ values: [[s.header]] }) });
        } else {
          // destinationIndex is expressed in pre-move coordinates: moving right
          // needs +1 because the source is removed before the insert lands.
          const destination = s.to > s.from ? s.to + 1 : s.to;
          await batch(token, id, [{
            moveDimension: {
              source: { sheetId: sh.properties.sheetId, dimension: "COLUMNS", startIndex: s.from, endIndex: s.from + 1 },
              destinationIndex: destination,
            },
          }]);
        }
      }

      const after = ((await readRange(token, id, `'${title.replace(/'/g, "''")}'!A1:CZ1`)).values?.[0] ?? []).map(norm);
      const good = mqOnly
        ? MQ.every((t, i) => key(t) === key(after[MQ_START + i] ?? ""))
        : target.every((t, i) => key(t) === key(after[i] ?? ""));
      console.log(good
        ? `     ✅ ${title} now matches the reference layout`
        : `     ❌ ${title} MISMATCH after apply — got: ${after.slice(0, 20).join(" | ")}`);
    }
  }

  if (!apply) console.log("\n(dry run — nothing changed. Re-run with --backup --apply)");
}

main().catch((e) => { console.error("\n❌", e.message); process.exit(1); });
