/**
 * Bajaj ops workbook — auto-sort by TRANSPORTER.
 *
 * When a TRANSPORTER cell is filled on a country tab, that tab re-sorts so rows
 * with a transporter rise to the top and blank ones fall to the bottom.
 *
 * Paste this into Extensions > Apps Script in EACH monthly workbook (July,
 * August, and every new month), replacing the previous version.
 *
 * Why this replaces the old script: the old one hardcoded column 13 (M) as
 * TRANSPORTER. That column has since moved — it is O on most tabs and P on
 * "Sri Lanka parts and frames" — so it was silently sorting by Agent or by
 * DO RECEIVE DATE instead. This version looks the column up BY HEADER NAME on
 * every run, so it keeps working no matter how the columns are rearranged.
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

/** The header whose column drives the sort. */
var SORT_HEADER = 'TRANSPORTER';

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
 * 1-based index of the TRANSPORTER column on this sheet, or 0 when the header
 * is missing. Read fresh each time — that is what makes column moves harmless.
 */
function transporterColumn_(sheet) {
  var headerRow = sheet.getFrozenRows() || 1;
  var lastCol = sheet.getLastColumn();
  if (lastCol < 1) return 0;

  var headers = sheet.getRange(headerRow, 1, 1, lastCol).getValues()[0];
  for (var i = 0; i < headers.length; i++) {
    if (normalise_(headers[i]) === SORT_HEADER) return i + 1;
  }
  return 0;
}

function sortByTransporter_(sheet) {
  var col = transporterColumn_(sheet);
  if (!col) return false;

  var headerRows = sheet.getFrozenRows() || 1;
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow <= headerRows) return false;

  // Ascending: Sheets always pushes blank cells to the bottom, so filled
  // transporters end up on top, alphabetically.
  sheet.getRange(headerRows + 1, 1, lastRow - headerRows, lastCol)
       .sort({ column: col, ascending: true });
  return true;
}

/** Simple trigger: fires on every edit, does nothing unless it matters. */
function onEdit(e) {
  if (!e || !e.range) return;

  var sheet = e.range.getSheet();
  if (!isCountryTab_(sheet.getName())) return;

  var col = transporterColumn_(sheet);
  if (!col) return;

  // Ignore edits that do not touch the TRANSPORTER column.
  if (e.range.getColumn() > col || e.range.getLastColumn() < col) return;

  // Ignore edits to the header row itself.
  var headerRows = sheet.getFrozenRows() || 1;
  if (e.range.getLastRow() <= headerRows) return;

  sortByTransporter_(sheet);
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

    var col = transporterColumn_(sheet);
    if (!col) { report.push(name + ': no TRANSPORTER header found — skipped'); return; }

    sortByTransporter_(sheet);
    report.push(name + ': sorted by column ' + columnLetter_(col));
  });

  var message = report.length ? report.join('\n') : 'No country tabs found in this workbook.';
  Logger.log(message);
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(message, 'Transporter sort', 8);
  } catch (err) { /* toast is unavailable when run headless */ }
}

/** Shows where TRANSPORTER sits on each tab, without changing anything. */
function checkTransporterColumns() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var report = [];

  ss.getSheets().forEach(function (sheet) {
    if (!isCountryTab_(sheet.getName())) return;
    var col = transporterColumn_(sheet);
    report.push(sheet.getName() + ': ' + (col ? columnLetter_(col) : 'HEADER MISSING'));
  });

  Logger.log(report.join('\n'));
  try {
    SpreadsheetApp.getUi().alert('TRANSPORTER column per tab', report.join('\n'), SpreadsheetApp.getUi().ButtonSet.OK);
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
