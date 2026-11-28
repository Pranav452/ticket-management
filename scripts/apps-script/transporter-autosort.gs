/**
 * Bajaj ops workbook — auto-sort by TRANSPORTER, then VSL NAME.
 *
 * When a TRANSPORTER (or VSL NAME) cell is filled on a country tab, that tab
 * re-sorts with a two-key sort:
 *   1. TRANSPORTER  (ascending — blanks fall to the bottom)
 *   2. VSL NAME     (ascending — within each transporter, group by vessel)
 * so a row lands next to the other loads going on the same vessel.
 *
 * Paste this into Extensions > Apps Script in EACH monthly workbook (July,
 * August, and every new month), replacing the previous version.
 *
 * Columns are looked up BY HEADER NAME on every run, so the sort keeps working
 * no matter how the columns are rearranged. VSL NAME is matched exactly so it
 * never grabs the "FINAL VSL SOB" column.
 */

/** Tabs to keep sorted. Names are matched loosely, so "frams" vs "frames" both work. */
var COUNTRY_TABS = [
  'Vipar',
  'RK',
  'Sri Lanka',
  'Sri Lanka parts and frames',
  'Sri Lanka parts and frams',
  'Bangladesh',
  'Triumph',
  'Nigeria'
];

/**
 * Sort keys in priority order. Each key lists the header spellings it accepts
 * (exact, case/space-insensitive). The first key (TRANSPORTER) is required;
 * later keys are added to the sort only when their header exists on the tab.
 */
var SORT_KEYS = [
  { label: 'TRANSPORTER', aliases: ['TRANSPORTER'] },
  { label: 'VSL NAME',    aliases: ['VSL NAME', 'VESSEL NAME', 'VSL', 'VESSEL'] }
];

/* ─────────────────────────────────────────────────────────────────────────── */

function normalise_(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toUpperCase();
}

function isCountryTab_(name) {
  var n = normalise_(name);
  for (var i = 0; i < COUNTRY_TABS.length; i++) {
    if (normalise_(COUNTRY_TABS[i]) === n) return true;
  }
  return false;
}

/**
 * 1-based index of the first column whose header matches any of `aliases`
 * (exact match after normalising), or 0 when none is present. Read fresh each
 * time — that is what makes column moves harmless.
 */
function headerColumn_(sheet, aliases) {
  var headerRow = sheet.getFrozenRows() || 1;
  var lastCol = sheet.getLastColumn();
  if (lastCol < 1) return 0;

  var headers = sheet.getRange(headerRow, 1, 1, lastCol).getValues()[0];
  for (var i = 0; i < headers.length; i++) {
    var h = normalise_(headers[i]);
    for (var a = 0; a < aliases.length; a++) {
      if (h === normalise_(aliases[a])) return i + 1;
    }
  }
  return 0;
}

/** Column index of the primary (TRANSPORTER) sort key, or 0. */
function transporterColumn_(sheet) {
  return headerColumn_(sheet, SORT_KEYS[0].aliases);
}

/**
 * Build the multi-key sort spec [{column, ascending}] from SORT_KEYS — only the
 * keys whose header is present. Empty when even TRANSPORTER is missing.
 */
function buildSortSpec_(sheet) {
  var spec = [];
  for (var i = 0; i < SORT_KEYS.length; i++) {
    var col = headerColumn_(sheet, SORT_KEYS[i].aliases);
    if (col) spec.push({ column: col, ascending: true });
  }
  // A spec that does not start with TRANSPORTER means TRANSPORTER was missing.
  if (!spec.length || spec[0].column !== transporterColumn_(sheet)) return [];
  return spec;
}

function sortCountryTab_(sheet) {
  var spec = buildSortSpec_(sheet);
  if (!spec.length) return false;

  var headerRows = sheet.getFrozenRows() || 1;
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow <= headerRows) return false;

  // Two-key sort: TRANSPORTER first (blanks sink), then VSL NAME within each
  // transporter so matching vessels sit together.
  sheet.getRange(headerRows + 1, 1, lastRow - headerRows, lastCol).sort(spec);
  return true;
}

/** Simple trigger: fires on every edit, does nothing unless it matters. */
function onEdit(e) {
  if (!e || !e.range) return;

  var sheet = e.range.getSheet();
  if (!isCountryTab_(sheet.getName())) return;

  var transporterCol = transporterColumn_(sheet);
  if (!transporterCol) return;
  var vesselCol = headerColumn_(sheet, SORT_KEYS[1].aliases);

  // Ignore edits to the header row itself.
  var headerRows = sheet.getFrozenRows() || 1;
  if (e.range.getLastRow() <= headerRows) return;

  // Re-sort only when the edit touches TRANSPORTER or VSL NAME.
  var c0 = e.range.getColumn(), c1 = e.range.getLastColumn();
  var touchesTransporter = c0 <= transporterCol && c1 >= transporterCol;
  var touchesVessel = vesselCol && c0 <= vesselCol && c1 >= vesselCol;
  if (!touchesTransporter && !touchesVessel) return;

  sortCountryTab_(sheet);
}

/**
 * Run once from the editor to authorise the script and to sort every tab now.
 * Also useful after a bulk paste, since pasting does not always fire onEdit.
 */
function sortAllCountrySheets() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var report = [];

  ss.getSheets().forEach(function (sheet) {
    var name = sheet.getName();
    if (!isCountryTab_(name)) return;

    var tCol = transporterColumn_(sheet);
    if (!tCol) { report.push(name + ': no TRANSPORTER header found — skipped'); return; }

    sortCountryTab_(sheet);
    var vCol = headerColumn_(sheet, SORT_KEYS[1].aliases);
    report.push(name + ': sorted by ' + columnLetter_(tCol) +
      (vCol ? ' then ' + columnLetter_(vCol) : ' (no VSL NAME column)'));
  });

  var message = report.length ? report.join('\n') : 'No country tabs found in this workbook.';
  Logger.log(message);
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(message, 'Transporter + vessel sort', 8);
  } catch (err) { /* toast is unavailable when run headless */ }
}

/** Shows where TRANSPORTER and VSL NAME sit on each tab, without changing anything. */
function checkTransporterColumns() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var report = [];

  ss.getSheets().forEach(function (sheet) {
    if (!isCountryTab_(sheet.getName())) return;
    var tCol = transporterColumn_(sheet);
    var vCol = headerColumn_(sheet, SORT_KEYS[1].aliases);
    report.push(sheet.getName() + ': TRANSPORTER ' + (tCol ? columnLetter_(tCol) : 'MISSING') +
      ' · VSL NAME ' + (vCol ? columnLetter_(vCol) : 'MISSING'));
  });

  Logger.log(report.join('\n'));
  try {
    SpreadsheetApp.getUi().alert('Sort columns per tab', report.join('\n'), SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (err) { /* no UI when run headless */ }
}

function columnLetter_(index) {
  var s = '', n = index;
  while (n > 0) {
    var r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/*
 * NOTE — the old `moveDoEtdColumns()` helper has been left out on purpose.
 * It was a one-off migration that inserted a column after column 9 and copied
 * column 29 onto column 10. Running it again would insert another column and
 * overwrite live data, so it should not stay in the workbook.
 */
