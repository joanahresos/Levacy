/**
 * Levacy Legal — real-time Quo call log for Google Sheets.
 *
 * Quo sends a webhook to this script the moment a call ends
 * (call.completed) and again when the AI call summary is ready
 * (call.summary.completed). Each call becomes one row in the
 * "Jo- ALL CALLS TRACKER" tab;
 * the summary is filled into the same row when it arrives.
 *
 * Setup steps are in README.md next to this file.
 */

// ---------------------------------------------------------------- settings --

const CONFIG = {
  // Only calls on this Quo line are logged: Levacy Legal (813) 553-2699.
  INBOX_PHONE_NUMBER: '+18135532699',
  INBOX_PHONE_NUMBER_ID: 'PNNpJDAU61',

  TIME_ZONE: 'America/New_York',

  LOG_SHEET: 'Jo- ALL CALLS TRACKER',
  CONTACTS_SHEET: 'Quo Contacts',
  DEBUG_SHEET: 'Quo Webhook Log', // raw events, kept for troubleshooting

  // Second place to look up names: this tab's "Full Name" and "Phone" columns.
  LEADS_SHEET: 'Lead Tracker',
  LEADS_NAME_HEADER: 'Full Name',
  LEADS_PHONE_HEADER: 'Phone',
  DEBUG_MAX_ROWS: 500,

  // Quo user IDs -> names, for the "Handled By" column.
  USERS: {
    USOah7GscY: 'Bishoy Habib',
    USw12QhZDr: 'Tyra Read',
    US0KQTDeFX: 'Jessica Moses',
  },
};

const HEADERS = [
  'Date / Time (ET)',
  'Phone Number',
  'Contact Name',
  'Direction',
  'Answered / Missed',
  'Duration',
  'Handled By',
  'Call Summary',
  'Call ID',
];
const COL = {}; // header name -> 1-based column number
HEADERS.forEach((h, i) => (COL[h] = i + 1));

// ---------------------------------------------------------------- webhook ---

/** Quo POSTs every event here. */
function doPost(e) {
  // Apps Script cannot read request headers, so the webhook URL carries a
  // secret token instead (?token=...). Requests without it are ignored.
  const expected = PropertiesService.getScriptProperties().getProperty('WEBHOOK_TOKEN');
  if (!expected || !e || !e.parameter || e.parameter.token !== expected) {
    return reply_('ignored');
  }

  let event;
  try {
    event = JSON.parse(e.postData.contents);
  } catch (err) {
    return reply_('bad json');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    logRaw_(event);
    handleEvent_(event);
  } catch (err) {
    logRaw_({ type: 'script-error', error: String(err && err.stack || err) });
  } finally {
    lock.releaseLock();
  }
  return reply_('ok');
}

/** Lets you open the web app URL in a browser to confirm it is deployed. */
function doGet() {
  return reply_('Levacy call log webhook is running.');
}

function handleEvent_(event) {
  const type = event.type || '';
  // Quo app webhooks put the record in data.object; API-created (versioned)
  // webhooks put it in data.resource. Accept either.
  const obj = (event.data && (event.data.object || event.data.resource)) || {};

  if (type === 'call.completed') {
    if (!isOurLine_(obj)) return;
    addCallRow_(obj);
  } else if (type === 'call.summary.completed') {
    addSummary_(obj);
  }
}

// ---------------------------------------------------------------- calls -----

function isOurLine_(call) {
  if (call.phoneNumberId) return call.phoneNumberId === CONFIG.INBOX_PHONE_NUMBER_ID;
  const nums = [].concat(call.from || [], call.to || []).map(normalize_);
  return nums.indexOf(normalize_(CONFIG.INBOX_PHONE_NUMBER)) !== -1;
}

function addCallRow_(call) {
  const callId = call.id;
  if (!callId) return;
  const sheet = getLogSheet_();
  if (findRowByCallId_(sheet, callId)) return; // Quo retried; already logged

  const direction = String(call.direction || '').toLowerCase(); // incoming | outgoing
  const ours = normalize_(CONFIG.INBOX_PHONE_NUMBER);
  const parties = (direction === 'outgoing' ? [].concat(call.to || []) : [].concat(call.from || []))
    .concat([].concat(call.from || [], call.to || []))
    .filter((n) => n && normalize_(n) !== ours);
  const otherParty = parties.length ? parties[0] : '';

  const answered = !!call.answeredAt;
  let outcome;
  if (answered) outcome = 'Answered';
  else if (direction === 'outgoing') outcome = 'No answer';
  else outcome = call.voicemail ? 'Missed (voicemail)' : 'Missed';

  const seconds = durationSeconds_(call);
  const handledBy = answered || direction === 'outgoing'
    ? CONFIG.USERS[call.answeredBy || call.userId] || call.answeredBy || call.userId || ''
    : '';

  const when = new Date(call.createdAt || Date.now());

  const row = [];
  // Written as Eastern wall-clock time; Sheets reads it as a date/time value
  // without the workbook's own time zone setting being changed.
  row[COL['Date / Time (ET)'] - 1] = Utilities.formatDate(when, CONFIG.TIME_ZONE, 'yyyy-MM-dd HH:mm:ss');
  row[COL['Phone Number'] - 1] = formatPhone_(otherParty);
  row[COL['Contact Name'] - 1] = lookupContact_(otherParty);
  row[COL['Direction'] - 1] = direction === 'outgoing' ? 'Outbound' : 'Inbound';
  row[COL['Answered / Missed'] - 1] = outcome;
  row[COL['Duration'] - 1] = seconds == null ? '' : formatDuration_(seconds);
  row[COL['Handled By'] - 1] = handledBy;
  row[COL['Call Summary'] - 1] = takePendingSummary_(callId) || '';
  row[COL['Call ID'] - 1] = callId;

  sheet.appendRow(row);
  const r = sheet.getLastRow();
  sheet.getRange(r, COL['Date / Time (ET)']).setNumberFormat('yyyy-mm-dd h:mm am/pm');
  sheet.getRange(r, COL['Phone Number']).setNumberFormat('@'); // keep as text
}

function durationSeconds_(call) {
  if (typeof call.duration === 'number') return call.duration;
  if (call.answeredAt && call.completedAt) {
    return Math.max(0, Math.round((new Date(call.completedAt) - new Date(call.answeredAt)) / 1000));
  }
  return call.answeredAt ? null : 0;
}

// ---------------------------------------------------------------- summaries -

function addSummary_(obj) {
  const callId = obj.callId || obj.id;
  if (!callId) return;
  const status = obj.status || obj.processingStatus;
  if (status && status !== 'completed') return;

  const text = formatSummary_(obj);
  if (!text) return;

  const sheet = getLogSheet_();
  const row = findRowByCallId_(sheet, callId);
  if (row) {
    sheet.getRange(row, COL['Call Summary']).setValue(text);
  } else {
    // The summary can arrive before the call event; hold it until the row exists.
    // (Summaries for calls on other lines are also held and simply never used.)
    PropertiesService.getScriptProperties().setProperty('summary_' + callId, text);
  }
}

function formatSummary_(obj) {
  const lines = [];
  const summary = [].concat(obj.summary || []);
  const nextSteps = [].concat(obj.nextSteps || []);
  summary.forEach((s) => lines.push('• ' + s));
  if (nextSteps.length) {
    lines.push('Next steps:');
    nextSteps.forEach((s) => lines.push('• ' + s));
  }
  return lines.join('\n');
}

function takePendingSummary_(callId) {
  const props = PropertiesService.getScriptProperties();
  const key = 'summary_' + callId;
  const text = props.getProperty(key);
  if (text) props.deleteProperty(key);
  return text;
}

// ---------------------------------------------------------------- contacts --

/**
 * Looks the number up in the "Quo Contacts" tab (column A phone, column B
 * name), then in the Lead Tracker's Phone / Full Name columns.
 */
function lookupContact_(phone) {
  if (!phone) return '';
  const target = normalize_(phone);
  const ss = SpreadsheetApp.getActive();

  const contacts = ss.getSheetByName(CONFIG.CONTACTS_SHEET);
  if (contacts && contacts.getLastRow() >= 2) {
    const values = contacts.getRange(2, 1, contacts.getLastRow() - 1, 2).getValues();
    for (const [num, name] of values) {
      if (num && name && normalize_(num) === target) return name;
    }
  }

  const leads = ss.getSheetByName(CONFIG.LEADS_SHEET);
  if (leads && leads.getLastRow() >= 2) {
    const data = leads.getDataRange().getValues();
    const header = data[0].map((h) => String(h).trim());
    const nameCol = header.indexOf(CONFIG.LEADS_NAME_HEADER);
    const phoneCol = header.indexOf(CONFIG.LEADS_PHONE_HEADER);
    if (nameCol !== -1 && phoneCol !== -1) {
      // Newest leads are lower down, so search from the bottom.
      for (let i = data.length - 1; i >= 1; i--) {
        const num = data[i][phoneCol];
        const name = data[i][nameCol];
        if (num && name && normalize_(num) === target) return name;
      }
    }
  }
  return '';
}

/**
 * Optional: refills the "Contacts" tab from Quo. Needs a Quo API key saved as
 * the script property QUO_API_KEY. Run it once by hand, then add a daily
 * time-driven trigger for it (see README).
 */
function syncContactsFromQuo() {
  const key = PropertiesService.getScriptProperties().getProperty('QUO_API_KEY');
  if (!key) throw new Error('Save your Quo API key as the script property QUO_API_KEY first.');

  const rows = [];
  let pageToken = '';
  do {
    const url = 'https://api.openphone.com/v1/contacts?maxResults=50' +
      (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    const res = UrlFetchApp.fetch(url, { headers: { Authorization: key }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) {
      throw new Error('Quo API returned ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300));
    }
    const body = JSON.parse(res.getContentText());
    (body.data || []).forEach((c) => {
      const f = c.defaultFields || c;
      const name = [f.firstName, f.lastName].filter(Boolean).join(' ') || f.company || '';
      const label = f.company && name !== f.company ? name + ' — ' + f.company : name;
      (f.phoneNumbers || []).forEach((p) => {
        if (p && p.value) rows.push([p.value, label]);
      });
    });
    pageToken = body.nextPageToken || '';
  } while (pageToken);

  const sheet = getOrCreate_(CONFIG.CONTACTS_SHEET);
  sheet.clearContents();
  sheet.getRange(1, 1, 1, 2).setValues([['Phone', 'Name']]).setFontWeight('bold');
  if (rows.length) {
    sheet.getRange(2, 1, rows.length, 1).setNumberFormat('@');
    sheet.getRange(2, 1, rows.length, 2).setValues(rows);
  }
  fillMissingContactNames();
}

/** Fills blank "Contact Name" cells in the log from the Contacts tab. */
function fillMissingContactNames() {
  const sheet = getLogSheet_();
  const last = sheet.getLastRow();
  if (last < 2) return;
  const range = sheet.getRange(2, 1, last - 1, HEADERS.length);
  const values = range.getValues();
  values.forEach((row, i) => {
    if (!row[COL['Contact Name'] - 1] && row[COL['Phone Number'] - 1]) {
      const name = lookupContact_(row[COL['Phone Number'] - 1]);
      if (name) sheet.getRange(i + 2, COL['Contact Name']).setValue(name);
    }
  });
}

// ---------------------------------------------------------------- setup -----

/**
 * Run once from the Apps Script editor. Creates the tabs and headers and
 * generates the secret token for the webhook URL.
 */
function setup() {
  const log = getLogSheet_();
  log.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
  log.setFrozenRows(1);
  log.setColumnWidth(COL['Call Summary'], 420);
  log.getRange(1, COL['Call Summary'], log.getMaxRows(), 1).setWrap(true);

  const contacts = getOrCreate_(CONFIG.CONTACTS_SHEET);
  if (contacts.getLastRow() === 0) {
    contacts.getRange(1, 1, 1, 2).setValues([['Phone', 'Name']]).setFontWeight('bold');
  }

  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('WEBHOOK_TOKEN');
  if (!token) {
    token = Utilities.getUuid().replace(/-/g, '');
    props.setProperty('WEBHOOK_TOKEN', token);
  }
  Logger.log('Setup done. After deploying as a web app, your Quo webhook URL is:\n' +
    '<WEB APP URL>?token=' + token);
}

// ---------------------------------------------------------------- helpers ---

function getLogSheet_() {
  const sheet = getOrCreate_(CONFIG.LOG_SHEET);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function getOrCreate_(name) {
  const ss = SpreadsheetApp.getActive();
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

function findRowByCallId_(sheet, callId) {
  const last = sheet.getLastRow();
  if (last < 2) return 0;
  const found = sheet.getRange(2, COL['Call ID'], last - 1, 1)
    .createTextFinder(callId).matchEntireCell(true).findNext();
  return found ? found.getRow() : 0;
}

function normalize_(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 10 ? '1' + digits : digits;
}

function formatPhone_(phone) {
  const d = normalize_(phone);
  if (d.length === 11 && d[0] === '1') {
    return '(' + d.slice(1, 4) + ') ' + d.slice(4, 7) + '-' + d.slice(7);
  }
  return phone || '';
}

function formatDuration_(s) {
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}

function logRaw_(event) {
  const sheet = getOrCreate_(CONFIG.DEBUG_SHEET);
  sheet.appendRow([new Date(), event.type || '', JSON.stringify(event).slice(0, 45000)]);
  const extra = sheet.getLastRow() - CONFIG.DEBUG_MAX_ROWS;
  if (extra > 0) sheet.deleteRows(1, extra);
}

function reply_(text) {
  return ContentService.createTextOutput(text);
}
