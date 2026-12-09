/**
 * Levacy Legal — Quo call log for Google Sheets.
 *
 * Live: Quo sends a webhook to this script the moment a call ends
 * (call.completed) and again when the AI call summary is ready
 * (call.summary.completed). Each call becomes one row in the
 * "Jo- ALL CALLS TRACKER" tab, newest at the top; the summary is filled into
 * the same row when it arrives.
 *
 * Past calls: run startBackfill() once (needs a Quo API key). It loads every
 * call since BACKFILL_START in batches, then keeps the tab sorted newest first.
 *
 * Every year gets its own file, with no code changes: the script lives in the
 * file whose name has a year in it (e.g. "Levacy Legal Lead Tracker 2026"),
 * and each call goes to the file with the call's year in that same name
 * ("... 2027", "... 2028"). If that file doesn't exist yet when the year's
 * first call comes in, the script makes it next to this one as a copy of
 * the template file (CONFIG.TEMPLATE_NAME), with an empty calls tab.
 *
 * Setup steps are in README.md next to this file.
 */

// ---------------------------------------------------------------- settings --

const CONFIG = {
  // Only calls on this Quo line are logged: Levacy Legal (813) 553-2699.
  INBOX_PHONE_NUMBER: '+18135532699',
  INBOX_PHONE_NUMBER_ID: 'PNNpJDAU61',

  TIME_ZONE: 'America/New_York',

  // The calls tab. A file uses whichever of these two it already has; a new
  // year's file without either gets NEW_LOG_SHEET (this file gets LOG_SHEET).
  LOG_SHEET: 'Jo- ALL CALLS TRACKER',
  NEW_LOG_SHEET: 'Inbound/Outbound Call Tracker',

  // Each new year's file is a copy of this template file (found in the same
  // folder as this one, or anywhere in Drive). Without it, a blank file is made.
  TEMPLATE_NAME: 'Levacy Legal Lead Tracker - template for next yrs',
  CONTACTS_SHEET: 'Quo Contacts',
  DEBUG_SHEET: 'Quo Webhook Log', // raw events, kept for troubleshooting
  DEBUG_MAX_ROWS: 500,
  QUEUE_SHEET: 'Quo Backfill Queue', // hidden, removed when the backfill ends

  // Second place to look up names: this tab's "Full Name" and "Phone" columns.
  LEADS_SHEET: 'Lead Tracker',
  LEADS_NAME_HEADER: 'Full Name',
  LEADS_PHONE_HEADER: 'Phone',

  // Past calls are loaded from this moment on (midnight June 1, 2026, Eastern).
  BACKFILL_START: '2026-06-01T04:00:00Z',

  QUO_API: 'https://api.openphone.com/v1',

  // Quo user IDs -> names, for the "Handled By" column.
  USERS: {
    USOah7GscY: 'Bishoy Habib',
    USw12QhZDr: 'Tyra Read',
    US0KQTDeFX: 'Jessica Moses',
  },

  // Quo users whose login several people share. Quo puts nearly every call
  // under Bishoy, whoever was really on the phone, so for these users
  // "Handled By" comes only from the call transcript, never from Quo.
  SHARED_USERS: ['USOah7GscY'],

  // The firm's attorney: shown when our side says "I'm an attorney" or
  // "as their attorney" without saying a name.
  ATTORNEY_NAME: 'Bishoy Habib',

  // Shown in "Handled By" when the transcript never says who was on our side.
  UNKNOWN_HANDLER: 'Unknown',

  // Our team, for "Handled By": a name as it is spoken or mis-transcribed
  // (lowercase, one word) -> the name to show. The transcript is searched for
  // our side introducing themselves ("This is Taylor speaking", "It's Carrie
  // from Levacy Legal", "This is attorney Bishoy Habib") or the caller
  // greeting them by name ("Thanks, Taylor"). Only names listed here count,
  // so a client's or another firm's name is never taken for ours. Someone not
  // listed is still picked up if they say "<name> from Levacy Legal".
  ANSWERER_NAMES: {
    bishoy: 'Bishoy Habib',
    pishoy: 'Bishoy Habib', // mis-transcriptions
    pashoa: 'Bishoy Habib',
    bishoa: 'Bishoy Habib',
    bishop: 'Bishoy Habib',
    shoaibb: 'Bishoy Habib',
    deshoy: 'Bishoy Habib',
    deshore: 'Bishoy Habib',
    habib: 'Bishoy Habib',
    taylor: 'Taylor',
    carrie: 'Carrie',
    kerry: 'Carrie',
    montana: 'Montana',
    jordan: 'Jordan',
    melanie: 'Melanie',
    tyra: 'Tyra Read',
    jessica: 'Jessica Moses',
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
// Row 2 is kept empty as a spacer; calls start on row 3, newest first.
const FIRST_ROW = 3;
const COL = {}; // header name -> 1-based column number
HEADERS.forEach((h, i) => (COL[h] = i + 1));

// ---------------------------------------------------------------- webhook ---

/** Quo POSTs every event here. */
function doPost(e) {
  // Apps Script cannot read request headers, so the webhook URL carries a
  // secret token instead, either as .../exec?token=TOKEN or .../exec/TOKEN
  // (some senders drop the ?... part). Requests without it are ignored.
  const expected = PropertiesService.getScriptProperties().getProperty('WEBHOOK_TOKEN');
  const given = (e && e.parameter && e.parameter.token) ||
    (e && e.pathInfo ? String(e.pathInfo).replace(/^\/+|\/+$/g, '') : '');
  if (!expected || given !== expected) {
    // Note the rejected request (never the token itself), so a wrong or
    // missing ?token= in Quo's webhook URL shows up in the log tab.
    try {
      logRaw_({
        type: 'rejected',
        reason: !expected ? 'setup not run (no WEBHOOK_TOKEN)'
          : !given ? 'URL has no token (end it with /exec/TOKEN or ?token=TOKEN)'
          : 'wrong token in URL',
      });
    } catch (err) { /* logging must never break the reply */ }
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
    logRaw_({ type: 'script-error', error: String((err && err.stack) || err) });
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
    if (!isOurLine_(obj) || !obj.id) return;
    const sheet = getLogSheet_(yearOf_(obj.createdAt));
    if (findRowByCallId_(sheet, obj.id)) return; // Quo retried; already logged
    const held = takeHeld_(obj.id);
    const row = buildRow_(obj, held.summary || '');
    if (held.answerer && obj.answeredAt) row[COL['Handled By'] - 1] = held.answerer;
    if (held.contact && !row[COL['Contact Name'] - 1]) row[COL['Contact Name'] - 1] = held.contact;
    insertAtTop_(sheet, [row]);
  } else if (type === 'call.summary.completed') {
    addSummary_(obj);
  } else if (type === 'call.transcript.completed') {
    const callId = obj.callId || obj.id;
    const name = answererFromDialogue_(obj.dialogue || []);
    if (callId && name) setOrHold_(callId, 'answerer', name);
    const contact = contactFromDialogue_(obj.dialogue || []);
    if (callId && contact) setOrHold_(callId, 'contact', contact);
  }
}

// ---------------------------------------------------------------- rows ------

function isOurLine_(call) {
  if (call.phoneNumberId) return call.phoneNumberId === CONFIG.INBOX_PHONE_NUMBER_ID;
  const nums = [].concat(call.from || [], call.to || [], call.participants || []).map(normalize_);
  return nums.indexOf(normalize_(CONFIG.INBOX_PHONE_NUMBER)) !== -1;
}

/** Turns a Quo call record (webhook or API) into a sheet row. */
function buildRow_(call, summaryText) {
  const direction = String(call.direction || '').toLowerCase(); // incoming | outgoing
  const ours = normalize_(CONFIG.INBOX_PHONE_NUMBER);
  const preferred = direction === 'outgoing' ? call.to : call.from;
  const otherParty = []
    .concat(preferred || [], call.participants || [], call.from || [], call.to || [])
    .filter((n) => n && normalize_(n) !== ours)[0] || '';

  const answered = !!call.answeredAt;
  let outcome;
  if (answered) outcome = 'Answered';
  else if (direction === 'outgoing') outcome = 'No answer';
  else outcome = call.voicemail ? 'Missed (voicemail)' : 'Missed';

  const seconds = durationSeconds_(call);
  const userId = direction === 'outgoing'
    ? call.initiatedBy || call.userId
    : call.answeredBy || call.userId;
  // A shared login says nothing about who was on the phone: show Unknown
  // until the transcript names them (it arrives a minute or so later).
  let handledBy = '';
  if (answered || direction === 'outgoing') {
    handledBy = !userId || CONFIG.SHARED_USERS.indexOf(userId) !== -1
      ? CONFIG.UNKNOWN_HANDLER
      : CONFIG.USERS[userId] || userId;
  }

  const when = new Date(call.createdAt || Date.now());

  const row = [];
  // Written as Eastern wall-clock time; Sheets reads it as a date/time value
  // without the workbook's own time zone setting being changed.
  row[COL['Date / Time (ET)'] - 1] = Utilities.formatDate(when, CONFIG.TIME_ZONE, 'yyyy-MM-dd HH:mm:ss');
  row[COL['Phone Number'] - 1] = formatPhone_(otherParty);
  row[COL['Contact Name'] - 1] = lookupContact_(otherParty, yearOf_(when));
  row[COL['Direction'] - 1] = direction === 'outgoing' ? 'Outbound' : 'Inbound';
  row[COL['Answered / Missed'] - 1] = outcome;
  row[COL['Duration'] - 1] = seconds == null ? '' : formatDuration_(seconds);
  row[COL['Handled By'] - 1] = handledBy;
  row[COL['Call Summary'] - 1] = summaryText || '';
  row[COL['Call ID'] - 1] = call.id;
  return row;
}

function durationSeconds_(call) {
  if (!call.answeredAt) return 0;
  if (typeof call.duration === 'number') return call.duration;
  if (call.completedAt) {
    return Math.max(0, Math.round((new Date(call.completedAt) - new Date(call.answeredAt)) / 1000));
  }
  return null;
}

/**
 * Puts rows at the top of the list (row 3, under the empty spacer row 2), so
 * the newest call is first and older calls move down.
 */
function insertAtTop_(sheet, rows) {
  if (!rows.length) return;
  if (sheet.getLastRow() >= FIRST_ROW) sheet.insertRowsBefore(FIRST_ROW, rows.length);
  else if (sheet.getMaxRows() < FIRST_ROW - 1 + rows.length) {
    sheet.insertRowsAfter(sheet.getMaxRows(), FIRST_ROW - 1 + rows.length - sheet.getMaxRows());
  }
  const range = sheet.getRange(FIRST_ROW, 1, rows.length, HEADERS.length);
  sheet.getRange(FIRST_ROW, COL['Phone Number'], rows.length, 1).setNumberFormat('@');
  range.setValues(rows).setFontWeight('normal');
  sheet.getRange(FIRST_ROW, COL['Date / Time (ET)'], rows.length, 1).setNumberFormat('yyyy-mm-dd h:mm am/pm');
  sheet.getRange(FIRST_ROW, COL['Call Summary'], rows.length, 1).setWrap(true);
}

/** Sorts every call newest first (row 3 down; row 2 stays empty). */
function sortNewestFirst(sheet) {
  if (!sheet || typeof sheet.getRange !== 'function') sheet = getLogSheet_();
  const last = sheet.getLastRow();
  if (last < FIRST_ROW + 1) return;
  sheet.getRange(FIRST_ROW, 1, last - FIRST_ROW + 1, HEADERS.length)
    .sort({ column: COL['Date / Time (ET)'], ascending: false });
}

// ---------------------------------------------------------------- summaries -

function addSummary_(obj) {
  const callId = obj.callId || obj.id;
  if (!callId) return;
  const status = obj.status || obj.processingStatus;
  if (status && status !== 'completed') return;
  const text = formatSummary_(obj);
  if (text) setOrHold_(callId, 'summary', text);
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

/**
 * Writes the summary or answerer into the call's row. The summary and
 * transcript can arrive before the call event; then the value is held until
 * the row exists. Held values older than two days (e.g. for calls on other
 * lines) are dropped.
 */
function setOrHold_(callId, field, value) {
  const found = findCall_(callId);
  if (found) {
    const sheet = found.sheet;
    const row = found.row;
    if (field === 'summary') {
      sheet.getRange(row, COL['Call Summary']).setValue(value);
    } else if (field === 'contact') {
      const cell = sheet.getRange(row, COL['Contact Name']);
      if (!cell.getValue()) cell.setValue(value); // saved contacts win
    } else if (sheet.getRange(row, COL['Answered / Missed']).getValue() === 'Answered' ||
               sheet.getRange(row, COL['Direction']).getValue() === 'Outbound') {
      sheet.getRange(row, COL['Handled By']).setValue(value);
    }
    return;
  }
  const props = PropertiesService.getScriptProperties();
  pruneHeld_(props);
  const key = 'held_' + callId;
  let held = {};
  try { held = JSON.parse(props.getProperty(key) || '{}'); } catch (err) { held = {}; }
  held[field] = value;
  held.t = Date.now();
  props.setProperty(key, JSON.stringify(held));
}

function takeHeld_(callId) {
  const props = PropertiesService.getScriptProperties();
  const key = 'held_' + callId;
  const raw = props.getProperty(key);
  if (!raw) return {};
  props.deleteProperty(key);
  try { return JSON.parse(raw); } catch (err) { return {}; }
}

function pruneHeld_(props) {
  const all = props.getProperties();
  const cutoff = Date.now() - 2 * 24 * 3600 * 1000;
  Object.keys(all).forEach((k) => {
    if (k.indexOf('held_') !== 0 && k.indexOf('summary_') !== 0) return;
    let t = 0;
    try { t = JSON.parse(all[k]).t || 0; } catch (err) { /* old format */ }
    if (t < cutoff) props.deleteProperty(k);
  });
}

// ---------------------------------------------------------------- answerer --

const NOT_NAMES_ = ('levacy legal law odyssey legacy the a an attorney attorneys office firm group ' +
  'calling regarding about just going okay ok yes yeah hello hi hey how mr mrs ms miss dr doctor ' +
  'from with your our me him her it this that there here who what speaking reception front desk ' +
  'florida tampa monday tuesday wednesday thursday friday saturday sunday').split(' ');

/**
 * Finds who was on our side of the call from its transcript. Earliest
 * evidence wins:
 *  1. our side introducing themselves anywhere in the call: "This is Taylor
 *     speaking", "It's Carrie from Levacy Legal", "My name is attorney Bishoy
 *     Habib", "Taylor speaking", "Taylor calling from Levacy Legal";
 *  2. the other side greeting one of our team by name: "Thank you, Taylor",
 *     "Hi Carrie".
 * Only team names (CONFIG.ANSWERER_NAMES) count, plus anyone who says
 * "<name> from/with Levacy Legal". Returns '' when no one is named.
 */
function answererFromDialogue_(dialogue) {
  if (!dialogue || !dialogue.length) return '';
  const ours = normalize_(CONFIG.INBOX_PHONE_NUMBER);
  const all = dialogue.filter((d) => d && d.content);
  const isOurs = (d) => !!(d.userId || normalize_(d.identifier) === ours);
  const sidesKnown = all.some((d) => d.userId || d.identifier);
  const mine = sidesKnown ? all.filter(isOurs) : all;
  const theirs = sidesKnown ? all.filter((d) => !isOurs(d)) : [];

  const team = (w) => CONFIG.ANSWERER_NAMES[String(w || '').toLowerCase()] || '';
  const FIRM = "(?:calling\\s+)?(?:from|with)\\s+(?:the\\s+)?(?:le\\w*|odyssey)\\b";
  const W = "([A-Za-z][a-z'-]+)";
  const INTRO = new RegExp("\\b(?:this is|it's|it is|my name is|i'm|i am|you(?:'re| are) speaking (?:with|to))\\s+" +
    "(?:attorney\\s+)?" + W + "(?:\\s+" + W + ")?(\\s+" + FIRM + ")?", 'gi');
  const SPEAKING = new RegExp(W + "\\s+speaking\\b", 'gi');
  const NAME_FROM_FIRM = new RegExp("\\b" + W + "\\s+" + FIRM, 'gi');
  const TITLE = "(?:(?:miss|ms|mrs|mr|attorney)\\.?\\s+)?";
  const GREETING = new RegExp("\\b(?:hi|hey|hello|thanks|thank you|good (?:morning|afternoon)|bye|okay)\\s*,?\\s+" +
    TITLE + W + "\\b", 'gi');
  const ADDRESSED = new RegExp("^\\s*" + TITLE + W + "\\s*,", 'i');     // "Melanie, I'm pretty sure ..."
  const JUST_NAME = new RegExp("^\\s*" + TITLE + W + "(?:\\s+" + W + ")?\\s*[.!]?\\s*$", 'i'); // "Jordan." / "Attorney Bishoy Habib."
  const ATTORNEY = new RegExp("\\battorney\\s+" + W, 'gi');
  const HERE = new RegExp(W + "(?:\\s+" + W + ")?\\s+here\\b", 'gi');               // "Bishoy Habib here."
  // Our side calling themselves the attorney: the firm's attorney is on.
  const I_AM_ATTORNEY = /\b(?:i'm|i am)\s+(?:an?|the|your|their)\s+attorney\b|\bas (?:their|your|his|her|the) attorney\b/i;

  for (const d of mine) {
    const text = d.content;
    let m;
    const hits = [];
    INTRO.lastIndex = 0;
    while ((m = INTRO.exec(text))) {
      const name = team(m[1]) || team(m[2]) ||
        (m[3] && NOT_NAMES_.indexOf(m[1].toLowerCase()) === -1 ? capitalize_(m[1]) : '');
      if (name) hits.push({ at: m.index, name: name });
    }
    SPEAKING.lastIndex = 0;
    while ((m = SPEAKING.exec(text))) if (team(m[1])) hits.push({ at: m.index, name: team(m[1]) });
    NAME_FROM_FIRM.lastIndex = 0;
    while ((m = NAME_FROM_FIRM.exec(text))) if (team(m[1])) hits.push({ at: m.index, name: team(m[1]) });
    ATTORNEY.lastIndex = 0;
    while ((m = ATTORNEY.exec(text))) if (team(m[1])) hits.push({ at: m.index, name: team(m[1]) });
    HERE.lastIndex = 0;
    while ((m = HERE.exec(text))) {
      if (team(m[1]) || team(m[2])) hits.push({ at: m.index, name: team(m[1]) || team(m[2]) });
    }
    if (CONFIG.ATTORNEY_NAME && I_AM_ATTORNEY.test(text)) {
      hits.push({ at: text.search(I_AM_ATTORNEY), name: CONFIG.ATTORNEY_NAME });
    }
    m = JUST_NAME.exec(text);
    if (m && (team(m[1]) || team(m[2]))) hits.push({ at: 0, name: team(m[1]) || team(m[2]) });
    if (hits.length) return hits.sort((a, b) => a.at - b.at)[0].name;
  }
  // The other side using one of our names. Asking for someone ("May I speak
  // to Carrie?", "Is Taylor there?") doesn't count: they may not be on.
  for (const d of theirs) {
    let m;
    GREETING.lastIndex = 0;
    while ((m = GREETING.exec(d.content))) if (team(m[1])) return team(m[1]);
    m = ADDRESSED.exec(d.content);
    if (m && team(m[1])) return team(m[1]);
  }
  return '';
}

function capitalize_(w) {
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}

/**
 * Backfill: who answered a past call and who the other side was, from its
 * transcript. Both are '' when unknown or when there is no transcript.
 */
function fetchTranscript_(callId) {
  try {
    const body = quoGet_('/call-transcripts/' + encodeURIComponent(callId), {});
    const dialogue = (body.data && body.data.dialogue) || [];
    return { answerer: answererFromDialogue_(dialogue), contact: contactFromDialogue_(dialogue) };
  } catch (err) {
    return { answerer: '', contact: '' }; // no transcript for this call
  }
}

// ---------------------------------------------------------- contact name ----

/**
 * Finds who was on the other end from the start of the transcript:
 *  - they say it:  "Thank you for calling the City of Perry", "this is Linda
 *    with The Property Group", "my name is Hubert Skowronek", "Linda speaking"
 *  - we say it:    "Hi, is this Jessica?", "may I speak with Joe",
 *    "am I speaking with Garrett"
 * Returns '' when nothing is said. Used only when the number isn't a saved
 * contact (Quo Contacts / Lead Tracker names always win).
 */
function contactFromDialogue_(dialogue) {
  if (!dialogue || !dialogue.length) return '';
  const ours = normalize_(CONFIG.INBOX_PHONE_NUMBER);
  const isOurs = (d) => !!(d.userId || normalize_(d.identifier) === ours);
  if (!dialogue.some((d) => d && (d.userId || d.identifier))) return ''; // sides unknown: don't guess
  const first = dialogue.filter(Boolean).slice(0, 15);
  const theirs = first.filter((d) => !isOurs(d)).map((d) => d.content || '');
  const mine = first.filter(isOurs).map((d) => d.content || '');

  // Each line is checked on its own, so a name never runs into the next line.
  const NAME = "([A-Z][a-zA-Z'-]+(?:\\s+[A-Z][a-zA-Z'-]+)?)";
  const ORG = "((?:the\\s+)?[A-Z][\\w'&-]*(?:\\s+(?:of|and|&|the|for|at|[A-Z][\\w'&-]*)){0,7})";
  const BUSINESS = new RegExp("(?:(?:[Tt]hank you |[Tt]hanks |[Yy]ou )?for calling|[Yy]ou(?:'ve| have) reached)\\s+" + ORG);
  const SELF = new RegExp("\\b(?:[Tt]his is|[Mm]y name is|[Ii]t's|I'm|I am)\\s+" + NAME +
    "(?:,?\\s+(?:with|from|at|of)\\s+" + ORG + ")?");
  const SPEAKING = new RegExp(NAME + "\\s+speaking\\b");
  const ASKED = new RegExp("\\b(?:[Ii]s this|speak (?:with|to)|speaking (?:with|to)|looking for|calling for)\\s+" + NAME);
  const find = (lines, re) => {
    for (const line of lines) { const m = re.exec(line); if (m) return m; }
    return null;
  };

  // A business answering: "Thank you for calling the City of Perry."
  const biz = find(theirs, BUSINESS);
  const org = biz ? cleanOrg_(biz[1]) : '';
  if (org) return org;

  // A person introducing themselves, maybe with their company:
  // "This is Linda with The Property Group", "Linda speaking".
  let person = '';
  let company = '';
  for (const line of theirs) {
    const m = SELF.exec(line) || SPEAKING.exec(line);
    const p = m && personName_(m[1]);
    if (p) { person = p; company = m[2] ? cleanOrg_(m[2]) : ''; break; }
  }
  // Or us asking for them by name: "Hi, is this Jessica?"
  if (!person) {
    const ask = find(mine, ASKED);
    person = (ask && personName_(ask[1])) || '';
  }
  if (person && company) return person + ' — ' + company;
  return person;
}

/** Keeps a person's name unless it's a filler word ("This is Calling ..."). */
function personName_(raw) {
  const words = String(raw || '').split(/\s+/).filter((w) => NOT_NAMES_.indexOf(w.toLowerCase()) === -1);
  if (!words.length || words[0] !== String(raw).split(/\s+/)[0]) return '';
  return words.join(' ');
}

/** Tidies a business name and drops it if it's our own firm. */
function cleanOrg_(raw) {
  let org = String(raw || '').replace(/^the\s+/i, '').replace(/[\s.,]+$/, '').trim();
  org = org.replace(/\s+(?:of|and|&|the|for|at)$/i, '');
  if (!org || /levacy|legacy|odyssey/i.test(org)) return '';
  if (NOT_NAMES_.indexOf(org.toLowerCase()) !== -1) return '';
  return org;
}

// ---------------------------------------------------------------- contacts --

let contactMap_ = null; // year -> (phone digits -> name), built once per run

/**
 * Looks the number up in the "Quo Contacts" tab (column A phone, column B
 * name), then in the Lead Tracker's Phone / Full Name columns.
 */
function lookupContact_(phone, year) {
  if (!phone) return '';
  year = year || yearOf_();
  if (!contactMap_) contactMap_ = {};
  if (!contactMap_[year]) contactMap_[year] = buildContactMap_(year);
  return contactMap_[year][normalize_(phone)] || '';
}

function buildContactMap_(year) {
  const map = {};
  const ss = homeBook_();

  // Lead Trackers first (this file's, then the call year's file if that is a
  // different one), top to bottom, so later entries win ...
  const books = [ss];
  const yearBook = bookForYear_(year);
  if (yearBook.getId() !== ss.getId()) books.push(yearBook);
  books.forEach((book) => {
    const leads = book.getSheetByName(CONFIG.LEADS_SHEET);
    if (!leads || leads.getLastRow() < 2) return;
    const data = leads.getDataRange().getValues();
    const header = data[0].map((h) => String(h).trim());
    const nameCol = header.indexOf(CONFIG.LEADS_NAME_HEADER);
    const phoneCol = header.indexOf(CONFIG.LEADS_PHONE_HEADER);
    if (nameCol !== -1 && phoneCol !== -1) {
      for (let i = 1; i < data.length; i++) {
        const num = normalize_(data[i][phoneCol]);
        if (num && data[i][nameCol]) map[num] = data[i][nameCol];
      }
    }
  });

  // ... then Quo contacts, which take priority.
  const contacts = ss.getSheetByName(CONFIG.CONTACTS_SHEET);
  if (contacts && contacts.getLastRow() >= 2) {
    contacts.getRange(2, 1, contacts.getLastRow() - 1, 2).getValues().forEach(([num, name]) => {
      if (num && name) map[normalize_(num)] = name;
    });
  }
  return map;
}

/**
 * Refills the "Quo Contacts" tab from Quo. Needs the script property
 * QUO_API_KEY. Also runs at the start of the backfill.
 */
function syncContactsFromQuo() {
  const rows = [];
  let pageToken = '';
  do {
    const body = quoGet_('/contacts', { maxResults: 50, pageToken: pageToken });
    (body.data || []).forEach((c) => {
      const f = c.defaultFields || c;
      const name = [f.firstName, f.lastName].filter(Boolean).join(' ') || f.company || '';
      const label = f.company && name !== f.company ? name + ' — ' + f.company : name;
      (f.phoneNumbers || []).forEach((p) => {
        if (p && p.value && label) rows.push([p.value, label]);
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
  contactMap_ = null;
  fillMissingContactNames();
  return rows.length;
}

/** Fills blank "Contact Name" cells in this year's log from the contact lists. */
function fillMissingContactNames() {
  const sheet = getLogSheet_();
  const year = yearOf_();
  const last = sheet.getLastRow();
  if (last < 2) return;
  const range = sheet.getRange(2, COL['Phone Number'], last - 1, 2); // Phone, Contact Name
  const values = range.getValues();
  let changed = false;
  values.forEach((row) => {
    if (!row[1] && row[0]) {
      const name = lookupContact_(row[0], year);
      if (name) { row[1] = name; changed = true; }
    }
  });
  if (changed) sheet.getRange(2, COL['Contact Name'], last - 1, 1).setValues(values.map((r) => [r[1]]));
}

// ---------------------------------------------------------------- backfill --

/**
 * Run once from the Apps Script editor to load past calls (since
 * CONFIG.BACKFILL_START). It works in batches of a few minutes and schedules
 * itself to continue every 5 minutes until done, then removes that schedule.
 * Progress is written to the execution log and the "Quo Webhook Log" tab.
 */
function startBackfill() {
  apiKey_(); // fail early if the key is missing
  const props = PropertiesService.getScriptProperties();
  props.setProperty('BACKFILL_STAGE', 'contacts');
  props.deleteProperty('BACKFILL_CONV_TOKEN');
  props.deleteProperty('BACKFILL_CONV_NOFILTER');
  props.deleteProperty('BACKFILL_ERRORS');
  const old = homeBook_().getSheetByName(CONFIG.QUEUE_SHEET);
  if (old) homeBook_().deleteSheet(old);

  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'continueBackfill')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('continueBackfill').timeBased().everyMinutes(5).create();

  continueBackfill();
}

/** One batch of the backfill. Called by startBackfill and by the timer. */
function continueBackfill() {
  const started = Date.now();
  const timeLeft = () => Date.now() - started < 4.5 * 60 * 1000;
  const props = PropertiesService.getScriptProperties();
  const stage = props.getProperty('BACKFILL_STAGE');
  if (!stage) return stopBackfillTimer_();

  // Only one batch at a time.
  const runLock = LockService.getDocumentLock();
  if (!runLock.tryLock(1000)) return;
  try {
    if (stage === 'contacts') {
      try {
        progress_('Contacts synced: ' + syncContactsFromQuo());
      } catch (err) {
        progress_('Contact sync skipped: ' + err.message);
      }
      props.setProperty('BACKFILL_STAGE', 'conversations');
    }

    if (props.getProperty('BACKFILL_STAGE') === 'conversations') {
      if (!collectConversations_(props, timeLeft)) return; // continue next batch
      props.setProperty('BACKFILL_STAGE', 'calls');
    }

    if (props.getProperty('BACKFILL_STAGE') === 'calls') {
      if (!loadCalls_(timeLeft)) return; // continue next batch
      props.setProperty('BACKFILL_STAGE', 'finish');
    }

    if (props.getProperty('BACKFILL_STAGE') === 'finish') {
      sortNewestFirst();
      fillMissingContactNames();
      const q = homeBook_().getSheetByName(CONFIG.QUEUE_SHEET);
      if (q) homeBook_().deleteSheet(q);
      props.deleteProperty('BACKFILL_STAGE');
      props.deleteProperty('BACKFILL_CONV_TOKEN');
      props.deleteProperty('BACKFILL_ERRORS');
      stopBackfillTimer_();
      progress_('Backfill finished.');
    }
    props.deleteProperty('BACKFILL_ERRORS');
  } catch (err) {
    const errors = Number(props.getProperty('BACKFILL_ERRORS') || 0) + 1;
    props.setProperty('BACKFILL_ERRORS', String(errors));
    if (errors >= 3) {
      stopBackfillTimer_();
      progress_('Backfill stopped after 3 errors in a row. Last error: ' + ((err && err.stack) || err) +
        '\nFix the problem, then run continueBackfill to pick up where it left off.');
    } else {
      progress_('Backfill error (will retry in 5 minutes): ' + ((err && err.stack) || err));
    }
  } finally {
    runLock.releaseLock();
  }
}

/** Lists every conversation on the line active since the start date. */
function collectConversations_(props, timeLeft) {
  const queue = getOrCreate_(CONFIG.QUEUE_SHEET);
  queue.hideSheet();
  let token = props.getProperty('BACKFILL_CONV_TOKEN') || '';
  while (timeLeft()) {
    const params = {
      phoneNumbers: [CONFIG.INBOX_PHONE_NUMBER_ID],
      updatedAfter: CONFIG.BACKFILL_START,
      maxResults: 100,
      pageToken: token,
    };
    // If Quo doesn't accept the date filter, list all conversations instead;
    // calls before the start date are still skipped later.
    if (props.getProperty('BACKFILL_CONV_NOFILTER')) delete params.updatedAfter;
    let body;
    try {
      body = quoGet_('/conversations', params);
    } catch (err) {
      if (!params.updatedAfter || !/ 400 /.test(err.message)) throw err;
      props.setProperty('BACKFILL_CONV_NOFILTER', '1');
      progress_('Quo rejected the conversation date filter; listing all conversations instead.');
      continue;
    }
    const rows = (body.data || [])
      .map((c) => [JSON.stringify([].concat(c.participants || [])), ''])
      .filter((r) => r[0] !== '[]');
    if (rows.length) queue.getRange(queue.getLastRow() + 1, 1, rows.length, 2).setValues(rows);
    token = body.nextPageToken || '';
    if (!token) {
      progress_('Conversations found: ' + queue.getLastRow());
      return true;
    }
    props.setProperty('BACKFILL_CONV_TOKEN', token);
  }
  return false;
}

/** Loads the calls of each queued conversation and writes them to the log. */
function loadCalls_(timeLeft) {
  const queue = getOrCreate_(CONFIG.QUEUE_SHEET);
  const last = queue.getLastRow();
  if (last < 1) return true;
  const items = queue.getRange(1, 1, last, 2).getValues();

  // Each year's calls tab, from the backfill start to now (one per file;
  // years whose file is this one share it).
  const sheets = {}; // year -> sheet
  for (let y = yearOf_(CONFIG.BACKFILL_START); y <= yearOf_(); y++) sheets[y] = getLogSheet_(y);
  const sheetFor = (y) => sheets[y] || (sheets[y] = getLogSheet_(y));
  const uniqueSheets = () => {
    const seen = {};
    return Object.keys(sheets).map((y) => sheets[y]).filter((sh) => {
      const k = sh.getParent().getId();
      if (seen[k]) return false;
      return (seen[k] = true);
    });
  };

  // Calls already in the tabs. Answered ones get "Handled By" corrected from
  // the transcript, and a summary if the cell is blank.
  const known = {}; // id -> { needsSummary, needsContact } until visited, then true
  uniqueSheets().forEach((sh) => {
    if (sh.getLastRow() < 2) return;
    sh.getRange(2, 1, sh.getLastRow() - 1, HEADERS.length).getValues().forEach((row) => {
      const id = row[COL['Call ID'] - 1];
      if (id) {
        known[id] = {
          needsSummary: !row[COL['Call Summary'] - 1],
          needsContact: !row[COL['Contact Name'] - 1],
        };
      }
    });
  });

  let pending = {}; // year -> rows
  let count = 0;
  let doneRows = [];
  let updates = []; // [year, callId, summary, answerer, contact] ('' = leave) for rows already in a tab
  const flush = () => {
    if (!count && !doneRows.length && !updates.length) return;
    const lock = LockService.getScriptLock(); // don't collide with live webhooks
    lock.waitLock(30000);
    try {
      Object.keys(pending).forEach((y) => {
        const rows = pending[y];
        const sheet = sheetFor(Number(y));
        const start = Math.max(sheet.getLastRow() + 1, FIRST_ROW);
        sheet.getRange(start, COL['Phone Number'], rows.length, 1).setNumberFormat('@');
        sheet.getRange(start, 1, rows.length, HEADERS.length).setValues(rows);
        sheet.getRange(start, COL['Date / Time (ET)'], rows.length, 1).setNumberFormat('yyyy-mm-dd h:mm am/pm');
        sortNewestFirst(sheet);
      });
      updates.forEach(([y, id, text, name, contact]) => {
        const sheet = sheetFor(y);
        const row = findRowByCallId_(sheet, id); // looked up now: live calls shift rows
        if (!row) return;
        if (text) sheet.getRange(row, COL['Call Summary']).setValue(text);
        if (name) sheet.getRange(row, COL['Handled By']).setValue(name);
        if (contact && !sheet.getRange(row, COL['Contact Name']).getValue()) {
          sheet.getRange(row, COL['Contact Name']).setValue(contact);
        }
      });
      doneRows.forEach((r) => queue.getRange(r, 2).setValue('done'));
    } finally {
      lock.releaseLock();
    }
    pending = {};
    count = 0;
    doneRows = [];
    updates = [];
  };

  let remaining = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i][1] === 'done') continue;
    if (!timeLeft()) { remaining++; continue; }

    const participants = JSON.parse(items[i][0]);
    // Quo takes one participant per request; a group conversation is read
    // once per number (calls seen twice are skipped by their ID).
    for (const person of participants) {
    let token = '';
    do {
      const body = quoGet_('/calls', {
        phoneNumberId: CONFIG.INBOX_PHONE_NUMBER_ID,
        participants: [person],
        createdAfter: CONFIG.BACKFILL_START,
        maxResults: 100,
        pageToken: token,
      });
      (body.data || []).forEach((call) => {
        if (!call.id) return;
        if (known[call.id] === true) return;
        if (known[call.id]) { // already in the tab, not yet checked
          if (call.answeredAt) {
            const text = known[call.id].needsSummary ? fetchSummary_(call.id) : '';
            const t = fetchTranscript_(call.id);
            const contact = known[call.id].needsContact ? t.contact : '';
            if (text || t.answerer || contact) updates.push([yearOf_(call.createdAt), call.id, text, t.answerer, contact]);
          }
          known[call.id] = true;
          return;
        }
        if (new Date(call.createdAt) < new Date(CONFIG.BACKFILL_START)) return;
        if (!call.participants) call.participants = [person];
        const summary = call.answeredAt ? fetchSummary_(call.id) : '';
        const row = buildRow_(call, summary);
        if (call.answeredAt) {
          const t = fetchTranscript_(call.id);
          if (t.answerer) row[COL['Handled By'] - 1] = t.answerer;
          if (t.contact && !row[COL['Contact Name'] - 1]) row[COL['Contact Name'] - 1] = t.contact;
        }
        const y = yearOf_(call.createdAt);
        (pending[y] = pending[y] || []).push(row);
        count++;
        known[call.id] = true;
      });
      token = body.nextPageToken || '';
    } while (token);
    }

    doneRows.push(i + 1);
    if (count + updates.length >= 200) flush();
  }
  flush();
  const total = uniqueSheets().reduce((n, sh) => n + Math.max(0, sh.getLastRow() - FIRST_ROW + 1), 0);
  progress_('Calls logged so far: ' + total +
    (remaining ? ' (' + remaining + ' conversations left)' : ''));
  return remaining === 0;
}

function fetchSummary_(callId) {
  try {
    const body = quoGet_('/call-summaries/' + encodeURIComponent(callId), {});
    const s = body.data || {};
    if (s.status && s.status !== 'completed') return '';
    return formatSummary_(s);
  } catch (err) {
    return ''; // no summary for this call
  }
}

function stopBackfillTimer_() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'continueBackfill')
    .forEach((t) => ScriptApp.deleteTrigger(t));
}

function progress_(msg) {
  Logger.log(msg);
  logRaw_({ type: 'backfill', message: msg });
}

// ---------------------------------------------------------- auto sync -------

/**
 * Backup to the webhook: run startAutoSync() once (needs QUO_API_KEY) and,
 * every 5 minutes, the script asks Quo for the line's calls from the last
 * 3 hours and adds any that are missing. It also fills in summaries, Handled
 * By and contact names that weren't ready the first time. Calls already in
 * the tab are never added twice, so it is safe alongside the webhook.
 * stopAutoSync() turns it off.
 */
function startAutoSync() {
  apiKey_(); // fail early if the key is missing
  stopAutoSync();
  ScriptApp.newTrigger('syncRecentCalls').timeBased().everyMinutes(5).create();
  syncRecentCalls();
}

function stopAutoSync() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'syncRecentCalls')
    .forEach((t) => ScriptApp.deleteTrigger(t));
}

function syncRecentCalls() {
  const lock = LockService.getScriptLock(); // don't collide with live webhooks
  if (!lock.tryLock(20000)) return;
  try {
    const since = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
    let convs;
    try {
      convs = quoGet_('/conversations', {
        phoneNumbers: [CONFIG.INBOX_PHONE_NUMBER_ID], updatedAfter: since, maxResults: 100,
      }).data || [];
    } catch (err) {
      if (!/ 400 /.test(err.message)) throw err;
      // Date filter not accepted: the newest conversations come first anyway.
      convs = quoGet_('/conversations', {
        phoneNumbers: [CONFIG.INBOX_PHONE_NUMBER_ID], maxResults: 50,
      }).data || [];
    }

    const fresh = [];
    let filled = 0;
    convs.forEach((c) => {
      // Quo takes one participant per request.
      [].concat(c.participants || []).forEach((person) => {
      const calls = quoGet_('/calls', {
        phoneNumberId: CONFIG.INBOX_PHONE_NUMBER_ID,
        participants: [person],
        createdAfter: since,
        maxResults: 50,
      }).data || [];
      calls.forEach((call) => {
        if (!call.id || call.status === 'ringing' || call.status === 'in-progress') return;
        if (fresh.some((f) => f.id === call.id)) return; // group call seen via another number
        if (!call.participants) call.participants = [person];
        const year = yearOf_(call.createdAt);
        const sheet = getLogSheet_(year); // the file for the call's year
        const row = findRowByCallId_(sheet, call.id);
        const talked = call.answeredAt || String(call.direction).toLowerCase() === 'outgoing';
        if (!row) {
          const r = buildRow_(call, call.answeredAt ? fetchSummary_(call.id) : '');
          if (talked) {
            const t = fetchTranscript_(call.id);
            if (t.answerer) r[COL['Handled By'] - 1] = t.answerer;
            if (t.contact && !r[COL['Contact Name'] - 1]) r[COL['Contact Name'] - 1] = t.contact;
          }
          fresh.push({ id: call.id, when: new Date(call.createdAt), year: year, row: r });
          return;
        }
        // Already logged: fill what wasn't ready yet.
        if (!talked) return;
        const summaryCell = sheet.getRange(row, COL['Call Summary']);
        const handledCell = sheet.getRange(row, COL['Handled By']);
        const contactCell = sheet.getRange(row, COL['Contact Name']);
        const needsSummary = call.answeredAt && !summaryCell.getValue();
        const needsHandler = !handledCell.getValue() || handledCell.getValue() === CONFIG.UNKNOWN_HANDLER;
        const needsContact = !contactCell.getValue();
        if (needsSummary) {
          const text = fetchSummary_(call.id);
          if (text) { summaryCell.setValue(text); filled++; }
        }
        if (needsHandler || needsContact) {
          const t = fetchTranscript_(call.id);
          if (needsHandler && t.answerer) { handledCell.setValue(t.answerer); filled++; }
          if (needsContact && t.contact) { contactCell.setValue(t.contact); filled++; }
        }
      });
      });
    });

    if (fresh.length) {
      fresh.sort((a, b) => b.when - a.when); // newest first
      const years = fresh.map((f) => f.year).filter((y, i, a) => a.indexOf(y) === i);
      years.forEach((y) => {
        const sheet = getLogSheet_(y);
        insertAtTop_(sheet, fresh.filter((f) => f.year === y).map((f) => f.row));
        sortNewestFirst(sheet); // in case an older call arrived after a newer one
      });
    }
    if (fresh.length || filled) {
      logRaw_({ type: 'auto-sync', message: 'Added ' + fresh.length + ' call(s), filled ' + filled + ' cell(s).' });
    }
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- Quo API ---

function apiKey_() {
  const key = PropertiesService.getScriptProperties().getProperty('QUO_API_KEY');
  if (!key) throw new Error('Save your Quo API key as the script property QUO_API_KEY first.');
  return key;
}

/**
 * GET a Quo API path. List parameters are sent as repeated keys
 * (participants=a&participants=b); if Quo rejects that, the request is retried
 * with the bracket form (participants[]=a). Retries on rate limits.
 */
function quoGet_(path, params) {
  const styles = ['plain', 'brackets'];
  let lastErr;
  for (const style of styles) {
    const url = CONFIG.QUO_API + path + query_(params, style);
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = UrlFetchApp.fetch(url, {
        headers: { Authorization: apiKey_() },
        muteHttpExceptions: true,
      });
      const code = res.getResponseCode();
      if (code === 200) {
        Utilities.sleep(120); // stay under Quo's rate limit
        return JSON.parse(res.getContentText());
      }
      if (code === 429 || code >= 500) {
        Utilities.sleep(1000 * (attempt + 1));
        continue;
      }
      lastErr = new Error('Quo API ' + code + ' for ' + path + ': ' + res.getContentText().slice(0, 300));
      break;
    }
    const hasList = Object.keys(params).some((k) => Array.isArray(params[k]));
    if (!hasList || !lastErr || !/ 400 /.test(lastErr.message)) break;
  }
  throw lastErr || new Error('Quo API kept failing for ' + path);
}

function query_(params, style) {
  const parts = [];
  Object.keys(params).forEach((k) => {
    const v = params[k];
    if (v === '' || v == null) return;
    if (Array.isArray(v)) {
      v.forEach((x) => parts.push(encodeURIComponent(style === 'brackets' ? k + '[]' : k) + '=' + encodeURIComponent(x)));
    } else {
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    }
  });
  return parts.length ? '?' + parts.join('&') : '';
}

// ---------------------------------------------------------------- setup -----

/**
 * Run once from the Apps Script editor. Adds the headers and generates the
 * secret token for the webhook URL. Doesn't touch any other tab or the
 * workbook's time zone.
 */
function setup() {
  const log = getLogSheet_();
  log.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
  log.setFrozenRows(1);
  log.setColumnWidth(COL['Call Summary'], 420);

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
  Logger.log('Setup done. After deploying as a web app, your Quo webhook URL is ' +
    'the web app URL (ending in /exec) followed by /' + token);
  checkYearFiles();
}

// ---------------------------------------------------------------- years -----

/** The year of a moment (default: now), in Eastern time. */
function yearOf_(date) {
  return Number(Utilities.formatDate(date ? new Date(date) : new Date(), CONFIG.TIME_ZONE, 'yyyy'));
}

/** The file this script is attached to. Its helper tabs stay here. */
function homeBook_() {
  return SpreadsheetApp.getActive();
}

const YEAR_IN_NAME_ = /(^|\D)(20\d\d)(?!\d)/;

/** The year in this file's name ("Levacy Legal Lead Tracker 2026" -> 2026), or 0. */
let homeYear_cache_ = null;
function homeYear_() {
  if (homeYear_cache_ === null) {
    const m = homeBook_().getName().match(YEAR_IN_NAME_);
    homeYear_cache_ = m ? Number(m[2]) : 0;
  }
  return homeYear_cache_;
}

/** This file's name with another year in it ("... 2026" -> "... 2027"). */
function nameForYear_(year) {
  return homeBook_().getName().replace(YEAR_IN_NAME_, (all, before) => before + year);
}

let books_ = {}; // year -> spreadsheet, for this run

/**
 * The file a year's calls go into: this file for its own year (or for every
 * year, if its name has no year); otherwise the file with the same name but
 * that year. A later year's file is created next to this one if it doesn't
 * exist yet. An earlier year with no file of its own stays in this file.
 */
function bookForYear_(year) {
  const home = homeBook_();
  const homeYear = homeYear_();
  if (!homeYear || year === homeYear) return home;
  if (books_[year]) return books_[year];

  const props = PropertiesService.getScriptProperties();
  const key = 'book_' + year;
  let book = openBook_(props.getProperty(key));
  if (!book) book = findBook_(nameForYear_(year));
  if (!book && year > homeYear) book = createBook_(year, key);
  if (!book) return home;
  props.setProperty(key, book.getId());
  books_[year] = book;
  return book;
}

/** Opens a saved file ID, unless it was deleted or can't be opened. */
function openBook_(id) {
  if (!id) return null;
  try {
    if (DriveApp.getFileById(id).isTrashed()) return null;
    return SpreadsheetApp.openById(id);
  } catch (err) {
    return null;
  }
}

/** The calls tab of a file, or null if it has none yet. */
function findLogTab_(book) {
  return book.getSheetByName(CONFIG.NEW_LOG_SHEET) || book.getSheetByName(CONFIG.LOG_SHEET);
}

/** This file's folder, or null. */
function homeFolder_() {
  try {
    const parents = DriveApp.getFileById(homeBook_().getId()).getParents();
    return parents.hasNext() ? parents.next() : null;
  } catch (err) {
    return null;
  }
}

/**
 * Google Sheets with exactly this name: first in this file's folder (shared
 * drives included), then anywhere in Drive.
 */
function sheetFilesNamed_(name) {
  const out = [];
  const seen = {};
  const add = (files) => {
    while (files.hasNext()) {
      const f = files.next();
      if (seen[f.getId()] || f.isTrashed() || f.getMimeType() !== MimeType.GOOGLE_SHEETS) continue;
      seen[f.getId()] = true;
      out.push(f);
    }
  };
  const folder = homeFolder_();
  if (folder) add(folder.getFilesByName(name));
  try { add(DriveApp.getFilesByName(name)); } catch (err) { /* folder search is enough */ }
  return out;
}

/** A Google Sheet with exactly this name (one with a calls tab first). */
function findBook_(name) {
  let pick = null;
  for (const f of sheetFilesNamed_(name)) {
    let ss;
    try { ss = SpreadsheetApp.openById(f.getId()); } catch (err) { continue; }
    if (findLogTab_(ss)) return ss;
    if (!pick) pick = ss;
  }
  return pick;
}

/** Makes a new year's file in the same folder as this one. */
function createBook_(year, key) {
  const lock = LockService.getDocumentLock(); // two runs must not both create it
  lock.waitLock(30000);
  try {
    const props = PropertiesService.getScriptProperties();
    const already = openBook_(props.getProperty(key)) || findBook_(nameForYear_(year));
    if (already) return already;
    const name = nameForYear_(year);
    const folder = homeFolder_();
    const template = sheetFilesNamed_(CONFIG.TEMPLATE_NAME)[0];
    let book;
    if (template) {
      const copy = folder ? template.makeCopy(name, folder) : template.makeCopy(name);
      book = SpreadsheetApp.openById(copy.getId());
      // Start the year with an empty calls tab (headers only).
      const tab = findLogTab_(book);
      if (tab && tab.getLastRow() >= 2) {
        tab.getRange(2, 1, tab.getLastRow() - 1, tab.getMaxColumns()).clearContent();
      }
    } else {
      book = SpreadsheetApp.create(name);
      book.getSheets()[0].setName(CONFIG.NEW_LOG_SHEET);
      try {
        if (folder) DriveApp.getFileById(book.getId()).moveTo(folder);
      } catch (err) { /* stays in My Drive */ }
    }
    props.setProperty(key, book.getId());
    logRaw_({
      type: 'new-year-file',
      message: 'Created "' + name + '" for ' + year + ' calls' +
        (template ? ' from the template' : ' (blank: no template named "' + CONFIG.TEMPLATE_NAME + '" found)') +
        ': ' + book.getUrl(),
    });
    return book;
  } finally {
    lock.releaseLock();
  }
}

/**
 * Run from the editor to see which file each year's calls go to. It only
 * looks; it never creates a file. (Running it once also gives the script the
 * Google Drive permission it needs to find next year's file.)
 */
function checkYearFiles() {
  const homeYear = homeYear_();
  if (!homeYear) {
    Logger.log('This file\'s name has no year in it, so every call goes into this file.');
    return;
  }
  const now = yearOf_();
  const template = sheetFilesNamed_(CONFIG.TEMPLATE_NAME)[0];
  Logger.log(template
    ? 'Template for new years: "' + CONFIG.TEMPLATE_NAME + '" ' + template.getUrl()
    : 'No template named "' + CONFIG.TEMPLATE_NAME + '" found, so a new year would start as a blank file.');
  for (let y = homeYear; y <= Math.max(now, homeYear) + 1; y++) {
    const name = nameForYear_(y);
    if (y === homeYear) { Logger.log(y + ' calls -> this file ("' + name + '")'); continue; }
    const book = openBook_(PropertiesService.getScriptProperties().getProperty('book_' + y)) || findBook_(name);
    Logger.log(y + ' calls -> ' + (book
      ? '"' + book.getName() + '" ' + book.getUrl()
      : '"' + name + '" (not made yet: the script makes it on the first ' + y + ' call)'));
  }
}

// ---------------------------------------------------------------- helpers ---

/** The calls tab for a year (default: this year), in that year's file. */
function getLogSheet_(year) {
  const book = bookForYear_(year || yearOf_());
  const name = findLogTab_(book) ? findLogTab_(book).getName()
    : book.getId() === homeBook_().getId() ? CONFIG.LOG_SHEET : CONFIG.NEW_LOG_SHEET;
  const sheet = getOrCreate_(name, book);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(COL['Call Summary'], 420);
  }
  return sheet;
}

/** Finds a call's row in this year's or last year's calls tab. */
function findCall_(callId) {
  const now = yearOf_();
  const seen = {};
  for (const y of [now, now - 1]) {
    const sheet = getLogSheet_(y);
    const key = sheet.getParent().getId();
    if (seen[key]) continue;
    seen[key] = true;
    const row = findRowByCallId_(sheet, callId);
    if (row) return { sheet: sheet, row: row };
  }
  return null;
}

/** Tabs are made in this file unless another file is given. */
function getOrCreate_(name, book) {
  const ss = book || homeBook_();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    // Calls only ever go into the log tab; the helper tabs are kept hidden.
    if (name !== CONFIG.LOG_SHEET && name !== CONFIG.NEW_LOG_SHEET) sheet.hideSheet();
  }
  return sheet;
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
  // "2m 10s" rather than "2:10", which Sheets would turn into a time of day.
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return m ? m + 'm ' + sec + 's' : sec + 's';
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
