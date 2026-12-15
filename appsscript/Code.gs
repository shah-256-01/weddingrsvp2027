// ═══════════════════════════════════════════════════════
// WEDDING RSVP — Google Apps Script Backend
// Deploy as Web App: Execute as Me, Access: Anyone
// ═══════════════════════════════════════════════════════

// Security finding #1: NO literal fallbacks. This repo is public (it's the
// GitHub Pages source), so any default baked in here is the live secret.
// Both values MUST be set in Project Settings → Script Properties before
// deploying; an unset property throws on every request rather than
// silently running with a published PIN.
const SHEET_ID  = _requiredProp('SHEET_ID');
const ADMIN_PIN = _requiredProp('ADMIN_PIN');
function _requiredProp(key) {
  const v = PropertiesService.getScriptProperties().getProperty(key);
  if (!v || !String(v).trim()) {
    throw new Error('Script property "' + key + '" is not set. Open Project Settings → Script Properties and add it, then redeploy.');
  }
  return String(v).trim();
}

// ── Notification email ──────────────────────────────────
// Where "New RSVP" alerts and the daily summary go. Set as a Script Property
// (Project Settings → Script Properties → NOTIFICATION_EMAIL), NOT in code —
// this repo is public and an address here gets scraped by spammers.
// Multiple addresses: comma-separated ("jaini@x.com, shanay@y.com").
// Unset = alerts are skipped (RSVPs still save normally).
// This was previously the placeholder 'couple@example.com', so alerts were
// going nowhere.
const NOTIFICATION_EMAIL = _emailListProp('NOTIFICATION_EMAIL');
function _emailListProp(key) {
  const raw = String(PropertiesService.getScriptProperties().getProperty(key) || '');
  return raw.split(/[,;\s]+/)
    .map(function(s) { return s.trim(); })
    .filter(function(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s); })
    .join(',');
}

// ── Guest Confirmation Email Config ───────────────────
const GUEST_EMAIL_ENABLED   = true;
const GUEST_EMAIL_FROM_NAME = 'Jaini & Shanay';
// When a guest hits Reply on their confirmation, it goes here — the first
// notification address. Previously the placeholder 'YOUR_EMAIL@gmail.com',
// which is a real Gmail account belonging to a stranger. Empty = no
// reply-to header, so replies go to the Google account the script runs as.
const GUEST_EMAIL_REPLY_TO  = NOTIFICATION_EMAIL.split(',')[0] || '';
const WEDDING_SITE_URL      = 'https://jainishanay.com/';

// RSVP deadline — submissions after this date/time are rejected
// Uses explicit midnight IST (UTC+05:30) so deadline is timezone-consistent
// RSVP deadline is 30 Oct 2026 (inclusive): replies close at midnight
// starting 31 Oct, Kenya time (EAT).
// Blank = no deadline (re-opened after 30 Oct). To close replies again, set
// e.g. '2026-11-16T00:00:00+03:00' (replies close at that moment).
const RSVP_DEADLINE = '';

const TABS = {
  events:       'Events',
  guests:       'Guests',
  rsvpByFamily: 'RSVPs_by_family',
  rsvpByEvent:  'RSVPs_by_event',
};

// Lu (Luncheon): bride's side, same day as the Mandvo. Guests invited to the
// Mandvo don't get a separate Luncheon card — it's part of their Mandvo — so
// only lunch-only guests see it (see _luncheonNotSeparate). addLuncheon()
// sets up its Events row and Lu_guests column.
const EVENT_IDS = ['Lg','MS','Ma','Lu','MG','We','BT'];

// ── Routing ──────────────────────────────────────────────
function doGet(e) {
  // The admin UI now lives at admin.html on GitHub Pages and talks to this
  // Apps Script as an API via doPost. We no longer serve admin.html from
  // Apps Script itself.
  //
  // Validate guest — ?action=validate&code=LW2026&firstName=John&lastName=Smith
  if (e && e.parameter && e.parameter.action === 'validate') {
    try {
      // Rate limit: max 10 attempts per code per 60 seconds
      const rateKey = 'validate_' + String(e.parameter.code || '').toUpperCase().trim();
      const cache = CacheService.getScriptCache();
      const attempts = parseInt(cache.get(rateKey) || '0', 10);
      if (attempts >= 10) {
        return jsonResponse({ ok: false, error: 'Too many attempts. Please wait a minute and try again.' });
      }
      cache.put(rateKey, String(attempts + 1), 60);

      const result = validateGuest(
        e.parameter.code        || '',
        e.parameter.firstName   || '',
        e.parameter.lastName    || ''
      );
      return jsonResponse({ ok: true, data: result });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message });
    }
  }
  // Default — return active events
  try {
    return jsonResponse({ ok: true, data: getEvents() });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message });
  }
}

function doPost(e) {
  _requestStart = Date.now();
  // Hoisted so the catch block can tell admin from public callers when
  // deciding how much of an error to reveal (security finding #7).
  let action = '';
  let isAdminAction = false;
  let travelRole = false;
  try {
    let body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonResponse({ ok: false, error: 'Invalid request format.' });
    }
    const { payload = {}, pin } = body;
    action = String(body.action || '');

    // Actions that require admin PIN authorization
    const ADMIN_ACTIONS = [
      'addGuest', 'updateGuest', 'deleteGuest', 'restoreGuest',
      'bulkAddGuests', 'getGuests', 'getDeletedGuests', 'getStats',
      'getDuplicates', 'getSubmittedCodes', 'updateSeating',
      'getRSVPsByFamily', 'getMessageConfig', 'saveMessageConfig',
      'generateCode', 'markInviteSent', 'markReminderSent', 'markDetailsSent', 'markTravelMsgSent', 'updateRSVP', 'getBootstrap',
      'bulkDelete', 'bulkUpdate', 'bulkMarkInviteSent',
      'deleteRSVPSubmission', 'resetGuestRSVP', 'adminRecordRSVP', 'adminImportReplies', 'updateTravel',
      'markEventsTold', 'getFlightStatus',
    ];
    const pinActions = [...ADMIN_ACTIONS, 'checkPin'];
    isAdminAction = pinActions.indexOf(action) > -1;

    // ── Global throttle on PUBLIC actions (security finding #5) ──
    // Every public action touches the sheet. With no limit, a few thousand
    // requests exhaust the daily Apps Script execution quota and take the
    // whole site down — admin included. A coarse per-minute ceiling across
    // all unauthenticated traffic stops that without affecting real guests
    // (700 guests won't collectively exceed it in a minute). Admin traffic
    // is exempt: it's PIN-gated and the dashboard makes bursts on load.
    if (!isAdminAction) {
      const PUBLIC_RPM_CAP = 300;
      const pubCache = CacheService.getScriptCache();
      const pubKey = 'public_rpm';
      const pubCount = parseInt(pubCache.get(pubKey) || '0', 10);
      if (pubCount >= PUBLIC_RPM_CAP) {
        return jsonResponse({ ok: false, error: 'The site is busy right now — please try again in a minute.' });
      }
      pubCache.put(pubKey, String(pubCount + 1), 60);
    }

    // ── Admin PIN gate (security finding #2 fix) ──
    // Failure counter is a JSON {count, since} so the 60s window is anchored
    // to the FIRST failure, not refreshed on every attempt. Previously each
    // bad PIN re-put the key with a fresh TTL, so one wrong guess every 30s
    // kept every admin locked out forever. A correct PIN clears the counter.
    if (isAdminAction) {
      const pinRateKey = 'admin_pin_attempts';
      const pinCache = CacheService.getScriptCache();
      const PIN_MAX = 10, PIN_WINDOW_MS = 60000;
      let rl = { count: 0, since: Date.now() };
      try { const raw = pinCache.get(pinRateKey); if (raw) rl = JSON.parse(raw); } catch (e) {}
      if (Date.now() - (Number(rl.since) || 0) > PIN_WINDOW_MS) rl = { count: 0, since: Date.now() };
      if (rl.count >= PIN_MAX) {
        return jsonResponse({ ok: false, error: 'Too many attempts. Please wait a minute and try again.' });
      }
      const pinToCheck = action === 'checkPin' ? String((payload || {}).pin || '') : String(pin || '');
      const isAdminPin = constantTimeEquals(pinToCheck, String(ADMIN_PIN));
      // A second, view-only PIN for whoever runs airport transfers: it opens
      // the Travel tab and nothing else (see _travelOnlyView).
      const travelPin = _travelPin();
      travelRole = !isAdminPin && !!travelPin && constantTimeEquals(pinToCheck, travelPin) &&
        TRAVEL_PIN_ACTIONS.indexOf(action) > -1;
      if (!isAdminPin && !travelRole) {
        rl.count += 1;
        // TTL = remaining window, so the key expires with the window rather
        // than being extended by each failure.
        const remainingSec = Math.max(1, Math.ceil((PIN_WINDOW_MS - (Date.now() - rl.since)) / 1000));
        pinCache.put(pinRateKey, JSON.stringify(rl), remainingSec);
        Utilities.sleep(200 + Math.floor(Math.random() * 300));
        return jsonResponse({ ok: false, error: 'Unauthorized.' });
      }
      // Correct PIN: a real admin is here, so a prior burst of failures
      // (theirs or an attacker's) must not keep them locked out.
      pinCache.remove(pinRateKey);
    }

    let result;
    if      (action === 'submitRSVP')       result = submitRSVP(payload);
    else if (action === 'addGuest')         result = addGuest(payload);
    else if (action === 'updateGuest')      result = updateGuest(payload);
    else if (action === 'deleteGuest')      result = deleteGuest(payload);
    else if (action === 'restoreGuest')     result = restoreGuest(payload);
    else if (action === 'bulkAddGuests')    result = bulkAddGuests(payload);
    else if (action === 'getGuests')        result = travelRole ? _travelOnlyView({ guests: getGuests(), rsvps: [] }).guests : getGuests();
    else if (action === 'getDeletedGuests') result = getDeletedGuests();
    else if (action === 'getStats')         result = getStats();
    else if (action === 'getDuplicates')    result = getDuplicates();
    else if (action === 'getSubmittedCodes') result = getSubmittedCodes();
    else if (action === 'updateSeating')    result = updateSeating(payload);
    else if (action === 'getEvents')        result = getEvents();
    else if (action === 'getRSVPsByFamily') result = getRSVPsByFamily();
    else if (action === 'generateCode')     result = generateCode();
    else if (action === 'markInviteSent')   result = markInviteSent(payload.guestId, !!payload.clear);
    else if (action === 'markReminderSent') result = markInviteSent(payload.guestId, !!payload.clear, 'reminder_sent_at');
    else if (action === 'markDetailsSent')  result = markInviteSent(payload.guestId, !!payload.clear, 'details_sent_at');
    else if (action === 'markTravelMsgSent') result = markInviteSent(payload.guestId, !!payload.clear, 'travel_msg_sent_at');
    else if (action === 'updateRSVP')       result = updateRSVP(payload);
    else if (action === 'getBootstrap')     result = travelRole ? _travelOnlyView(getBootstrap()) : getBootstrap();
    else if (action === 'getMessageConfig') result = getMessageConfig();
    else if (action === 'saveMessageConfig') result = saveMessageConfig(payload);
    else if (action === 'bulkDelete')       result = bulkDelete(payload);
    else if (action === 'bulkUpdate')       result = bulkUpdate(payload);
    else if (action === 'bulkMarkInviteSent') result = bulkMarkInviteSent(payload);
    else if (action === 'deleteRSVPSubmission') result = deleteRSVPSubmission(payload);
    else if (action === 'resetGuestRSVP')   result = resetGuestRSVP(payload);
    else if (action === 'adminRecordRSVP')  result = adminRecordRSVP(payload);
    else if (action === 'adminImportReplies') result = adminImportReplies(payload);
    else if (action === 'markEventsTold')   result = markEventsTold(payload);
    else if (action === 'updateTravel')     result = updateTravel(payload);
    else if (action === 'getFlightStatus')  result = getFlightStatus(payload);
    else if (action === 'checkPin')         result = { ok: true, role: travelRole ? 'travel' : 'admin' };
    else if (action === 'validate') {
      const rateKey = 'validate_' + String(payload.code || '').toUpperCase().trim();
      const cache = CacheService.getScriptCache();
      const attempts = parseInt(cache.get(rateKey) || '0', 10);
      if (attempts >= 10) throw userError('Too many attempts. Please wait a minute and try again.');
      cache.put(rateKey, String(attempts + 1), 60);
      result = validateGuest(
        payload.code || '', payload.firstName || '', payload.lastName || ''
      );
    }
    else if (action === 'updateContact') {
      // Security finding #3: key the limit on the identity that actually
      // AUTHORISES the write (code + normalised name), not the client's
      // guestId hint — a random guestId per request used to get a fresh key
      // every time and still write via the code+name fallback.
      const rateKey = 'contact_' +
        String(payload.code || '').toUpperCase().trim() + '_' +
        normaliseName(String(payload.firstName || '') + ' ' + String(payload.lastName || ''));
      const cache = CacheService.getScriptCache();
      const attempts = parseInt(cache.get(rateKey) || '0', 10);
      if (attempts >= 10) throw userError('Too many attempts. Please wait a minute and try again.');
      cache.put(rateKey, String(attempts + 1), 60);
      result = updateGuestContact(
        payload.guestId || '', payload.email || '', payload.whatsapp || '',
        payload.code || '', payload.firstName || '', payload.lastName || ''
      );
    }
    else throw new Error('Unknown action: ' + action);

    // Any mutating action invalidates the admin read cache so the next
    // getStats / getSubmittedCodes / getDuplicates reflects the new state.
    // markInviteSent is intentionally absent — see its comment. Flushing
    // every admin cache 700 times during a send session was the single
    // largest server cost in the app.
    const MUTATING_ACTIONS = [
      'addGuest', 'updateGuest', 'deleteGuest', 'restoreGuest',
      'bulkAddGuests', 'updateSeating', 'updateContact',
      'updateRSVP',   // submitRSVP: _commitRSVP refreshes caches when it writes
      'bulkDelete', 'bulkUpdate', 'bulkMarkInviteSent',
      // markInviteSent deliberately NOT here: it runs every few seconds while
      // invites go out, and throwing away the saved guest list each time
      // would slow guest sign-ins. Admin loads read the sent column fresh
      // instead (see _withFreshInviteSent).
      'deleteRSVPSubmission', 'resetGuestRSVP', 'adminRecordRSVP', 'adminImportReplies', 'updateTravel',
      'markEventsTold',
    ];
    if (MUTATING_ACTIONS.indexOf(action) > -1) {
      try { bumpAdminCacheVersion(); } catch (e) { /* best-effort */ }
    }

    return jsonResponse({ ok: true, data: result });
  } catch (err) {
    // Security finding #7. Admin callers have proven the PIN — give them the
    // real message (code-in-use, STALE, etc.). Unauthenticated callers only
    // get text that was deliberately thrown for them via userError();
    // anything else ('Unknown action: …', 'Tab not found: …', 'Guest not
    // found: <id>') is logged server-side and replaced with a generic reply.
    const msg = (err && err.message) || 'Unknown error';
    if (isAdminAction || (err && err.userFacing)) {
      return jsonResponse({ ok: false, error: msg });
    }
    Logger.log('doPost public error [' + action + ']: ' + msg);
    return jsonResponse({ ok: false, error: 'Something went wrong. Please try again, or contact the wedding team if it keeps happening.' });
  }
}

// _requestStart is set as soon as doPost runs; every reply carries how
// long the script itself spent (serverMs), so the load-test page can tell
// our code's time apart from Google's web-app overhead and the network.
let _requestStart = 0;
function jsonResponse(obj) {
  if (_requestStart && obj && typeof obj === 'object') obj.serverMs = Date.now() - _requestStart;
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ── Sheet helpers ─────────────────────────────────────────
// SpreadsheetApp.openById is one of the slowest calls in Apps Script
// (often 0.5–1.5 s). It used to run on every getSheet() — 4–5 times per RSVP
// submit, 2–3 per sign-in. Open the spreadsheet once per request and reuse
// it and its tabs (each doPost/doGet is a fresh execution, so nothing goes
// stale between requests).
let _ssCache = null;
const _sheetCache = {};
function _spreadsheet() {
  if (!_ssCache) _ssCache = SpreadsheetApp.openById(SHEET_ID);
  return _ssCache;
}
function getSheet(name) {
  if (_sheetCache[name]) return _sheetCache[name];
  const sheet = _spreadsheet().getSheetByName(name);
  if (!sheet) throw new Error('Tab not found: ' + name);
  _sheetCache[name] = sheet;
  return sheet;
}

function sheetToObjects(sheet) {
  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];
  const headers = data[0];
  return data.slice(1).map(row =>
    Object.fromEntries(headers.map((h, i) => [h, row[i]]))
  );
}

// ── Admin read cache ─────────────────────────────────────
// CacheService memoises the hottest read-only endpoints for 30 s so a burst
// of admin clicks (open tab, switch view, save) doesn't re-scan the sheet
// every time. Every mutation invalidates with bumpAdminCacheVersion() so
// stale reads don't outlast the change.
const ADMIN_CACHE_TTL_SEC = 30;
const ADMIN_CACHE_VERSION_KEY = 'admin_cache_version';
function _adminCacheVersion() {
  const cache = CacheService.getScriptCache();
  let v = cache.get(ADMIN_CACHE_VERSION_KEY);
  if (!v) { v = String(Date.now()); cache.put(ADMIN_CACHE_VERSION_KEY, v, 21600); }
  return v;
}
function bumpAdminCacheVersion() {
  CacheService.getScriptCache().put(ADMIN_CACHE_VERSION_KEY, String(Date.now()), 21600);
  // Also drop the process-local caches so a mutator that later reads
  // getGuestsCached()/getEvents() in the same execution sees fresh data.
  _guestsCache = null;
  _eventsCache = null;
}

// ── Guest row revision (optimistic concurrency) ──────────
// A short content hash stamped as `_rev` on every guest object the server
// hands out. updateGuest compares the client's `_rev` against the current
// row and rejects the save if someone else changed it in between — the
// locks serialise writes but can't detect a stale edit form.
//
// Excluded from the hash so unrelated concurrent activity doesn't produce
// false conflicts:
//   id             — immutable
//   _rev           — the hash itself
//   invite_sent_at — stamped ~700× during a send session by markInviteSent
//   *_table        — seating, edited via its own updateSeating flow
const REV_EXCLUDE = new Set(['id', '_rev', 'invite_sent_at', 'reminder_sent_at', 'details_sent_at', 'travel_msg_sent_at', 'events_added']);
function _guestRev(obj) {
  // Empty values are skipped so that appending a new (blank) column to the
  // sheet — e.g. the {id}_names columns — doesn't change every guest's rev
  // and throw false "updated by someone else" conflicts.
  const keys = Object.keys(obj)
    .filter(k => !REV_EXCLUDE.has(k) && !/_table$/.test(k) && !/^travel_/.test(k))
    .filter(k => obj[k] !== '' && obj[k] != null)
    .sort();
  const s = keys.map(k => k + '=' + String(obj[k] == null ? '' : obj[k])).join('');
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8);
  // First 4 bytes → 8 hex chars. Change-detection only; not security.
  return digest.slice(0, 4).map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('');
}
function _withRevs(list) {
  for (let i = 0; i < list.length; i++) list[i]._rev = _guestRev(list[i]);
  return list;
}

// ── Writable-field allowlist (security finding #6) ──────────
// addGuest / updateGuest / bulkAddGuests build rows by walking the sheet
// headers and copying any matching payload key. Without this gate a CSV
// with a `status` column set to DELETED soft-deletes guests on import, and
// the edit form could write `invite_sent_at` or `status` directly. Only
// these columns are settable through the generic guest write paths;
// everything else (id, status, invite_sent_at, *_table, _rev) has its own
// dedicated action (deleteGuest/restoreGuest, markInviteSent, updateSeating).
const GUEST_WRITABLE_FIXED = new Set([
  'first_name', 'last_name', 'phone', 'email', 'relationship', 'group',
  'notes', 'events', 'invitation_code', 'is_overseas',
]);
function _isGuestWritable(header) {
  const h = String(header || '');
  if (GUEST_WRITABLE_FIXED.has(h)) return true;
  // Per-event seat allocations (Lg_guests) and reserved names (Lg_names).
  const m = /^(.+)_(guests|names)$/.exec(h);
  return !!m && EVENT_IDS.indexOf(m[1]) > -1;
}

// ── Seats and reserved names per event ───────────────────
// Each event has ONE cell per guest, `{id}_guests`, holding either:
//   - a seat COUNT ("7" — the family decides who comes; shown on the guest
//     page as "Name and Family" when it's bigger than the invite), or
//   - RESERVED names ("Paul, Mehreen, Bob, Don" — exactly these people, no
//     substitutions; the seat count is the number of names).
// 0 or blank = not invited to that event. The `events` column is derived
// from these cells by the app — never typed by hand.
// Older sheets kept names in a separate `{id}_names` column; that's still
// read as a fallback until repairGuestSheet folds it into `{id}_guests`.
function _parseReservedNames(v) {
  if (Array.isArray(v)) v = v.join('|');
  const seen = new Set();
  const out = [];
  String(v == null ? '' : v).split(/[|,\n;]/).forEach(function(raw) {
    const n = raw.replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!n) return;
    const key = normaliseName(n);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(n);
  });
  return out.slice(0, 30);
}

// One event's allocation for a guest row (object keyed by header).
// Returns { invited, guests, names }.
function _eventAllocation(row, id) {
  // The Luncheon is part of the Mandvo for anyone invited to the Mandvo, and
  // never for the groom's side — so it only counts for lunch-only guests.
  if (id === LUNCHEON_ID && _luncheonNotSeparate(row)) return { invited: false, guests: 0, names: [] };
  const rawStr = String(row[id + '_guests'] == null ? '' : row[id + '_guests']).trim();
  const isNum = rawStr === '' || !isNaN(Number(rawStr));
  let names = isNum ? [] : _parseReservedNames(rawStr);
  if (!names.length) names = _parseReservedNames(row[id + '_names']);   // legacy column
  if (names.length) return { invited: true, guests: names.length, names: names };
  const n = isNum ? Math.max(0, Number(rawStr) || 0) : 0;
  return { invited: n > 0, guests: n, names: [] };
}

// Event ids a guest is invited to, in EVENT_IDS order, from the seat cells.
function _derivedEventIds(row) {
  return EVENT_IDS.filter(function(id) { return _eventAllocation(row, id).invited; });
}

// Stamp the derived `events` on guest objects handed out by the server, so
// every consumer (validate, stats, admin) agrees with the seat cells even
// before repairGuestSheet has tidied a hand-edited sheet. Runs AFTER
// _withRevs so the rev still reflects the raw row updateGuest compares to.
function _withDerivedEvents(list) {
  for (let i = 0; i < list.length; i++) list[i].events = _derivedEventIds(list[i]).join(',');
  return list;
}

// ── Canonical relationship values ────────────────────────
// Hand-typed sheet cells mix straight (') and curly (’) apostrophes, and
// "Groom's Family" ≠ "Groom’s Family" to every === in the app — a guest
// silently vanished from the "Sending as" queue. Everything is stored in
// the curly form used by the sheet's data-validation dropdown.
const CANON_RELATIONSHIPS = [
  'Bride’s Family', 'Groom’s Family', 'Bride’s Friend', 'Groom’s Friend',
];
function _relKey(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/[‘’'`´]/g, '').replace(/\s+/g, ' ').trim();
}
const _REL_CANON = {};
CANON_RELATIONSHIPS.forEach(function(r) { _REL_CANON[_relKey(r)] = r; });
function _canonRel(v) {
  const s = String(v == null ? '' : v).trim();
  return _REL_CANON[_relKey(s)] || s;
}

// Canonicalise a guest payload IN PLACE before any write:
//   - relationship → canonical curly-apostrophe form
//   - `{id}_names` (what the admin form sends) → folded into `{id}_guests`
//     as "Name, Name"; the legacy `{id}_names` cell is blanked
//   - `events` dropped — it's derived from the seat cells on write
// Called by addGuest, updateGuest and bulkAddGuests.
function _normaliseReservedPayload(obj) {
  if (obj.relationship !== undefined) obj.relationship = _canonRel(obj.relationship);
  delete obj.events;
  EVENT_IDS.forEach(function(id) {
    const key = id + '_names';
    if (obj[key] === undefined) return;
    const names = _parseReservedNames(obj[key]);
    if (names.length) obj[id + '_guests'] = names.join(', ');
    obj[key] = '';
  });
}

// Append one header column if it's missing. Returns { headers, idx }.
// Caller holds the script lock.
function _ensureGuestColumn(sheet, headers, name) {
  let idx = headers.indexOf(name);
  if (idx > -1) return { headers: headers, idx: idx };
  sheet.getRange(1, headers.length + 1).setValue(name);
  return { headers: headers.concat([name]), idx: headers.length };
}

// One-click repair for a sheet that's been built or edited by hand.
// Run from the Apps Script editor (function dropdown → repairGuestSheet → Run).
//   1. Adds any missing column from guestHeaders() as an empty header at the
//      end. Never removes or reorders anything.
//   2. Rewrites the relationship column to the canonical curly-apostrophe form.
//   3. Moves names from old `{id}_names` columns into `{id}_guests` and
//      rebuilds `events` from the seat cells.
//   4. Lists leftover columns the app no longer uses, which you can delete.
// Safe to re-run.
function repairGuestSheet() {
  const sheet = getSheet(TABS.guests);
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    let headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const missing = guestHeaders().filter(function(h) { return headers.indexOf(h) === -1; });
    if (missing.length) {
      sheet.getRange(1, headers.length + 1, 1, missing.length).setValues([missing]);
      headers = headers.concat(missing);
    }
    let fixed = 0;
    const relIdx = headers.indexOf('relationship');
    const lastRow = sheet.getLastRow();
    if (relIdx > -1 && lastRow >= 2) {
      const rng = sheet.getRange(2, relIdx + 1, lastRow - 1, 1);
      const vals = rng.getValues();
      vals.forEach(function(r) {
        const c = _canonRel(r[0]);
        if (c !== String(r[0])) { r[0] = c; fixed++; }
      });
      if (fixed) rng.setValues(vals);
    }
    const tidied = _canonGuestSheet(sheet, null);
    bumpAdminCacheVersion();
    const known = new Set(guestHeaders().concat(TRAVEL_FIELDS, ['reminder_sent_at', 'details_sent_at', 'travel_msg_sent_at', 'events_added']));
    const unused = headers.filter(function(h) { return h && !known.has(h); });
    const msg = 'repairGuestSheet: added ' + missing.length + ' column(s)' +
      (missing.length ? ' [' + missing.join(', ') + ']' : '') +
      '; normalised ' + fixed + ' relationship value(s)' +
      '; tidied seats/names/events for ' + tidied + ' guest(s)' +
      (unused.length ? '. No longer used — safe to delete: ' + unused.join(', ') : '') + '.';
    Logger.log(msg);
    return msg;
  } finally {
    lock.releaseLock();
  }
}

// ── Luncheon rule ────────────────────────────────────────
// The Luncheon (Lu) is on the same day as the Mandvo (Ma):
//   - Guest invited to the Mandvo → no separate Luncheon invitation (it's
//     part of the Mandvo); any Luncheon seats are ignored and cleared.
//   - Bride's-side guest NOT at the Mandvo → Luncheon as the admin set it
//     (lunch-only invitations).
//   - Groom's-side guest → never invited to the Luncheon; cell cleared.
const LUNCHEON_ID = 'Lu';
const MANDVO_ID   = 'Ma';
// True when a Luncheon seat cell must not count as its own invitation.
// `row` is a guest object keyed by header.
function _luncheonNotSeparate(row) {
  if (_eventAllocation(row, MANDVO_ID).invited) return true;
  return _relKey(row.relationship || '').indexOf('groom') === 0;
}
// Same rule on a raw sheet row: clear the Luncheon cell where it doesn't apply.
function _applyLuncheonRuleToRow(row, headers) {
  const luG = headers.indexOf(LUNCHEON_ID + '_guests');
  if (luG < 0) return;
  const obj = {};
  ['relationship', MANDVO_ID + '_guests', MANDVO_ID + '_names'].forEach(function(h) {
    const i = headers.indexOf(h);
    if (i > -1) obj[h] = row[i];
  });
  if (_luncheonNotSeparate(obj)) row[luG] = '';
}

// Bring one raw sheet row (array aligned with `headers`) into canonical
// shape, in place:
//   1. legacy `{id}_names` → folded into `{id}_guests` ("Name, Name"), then
//      blanked so it can't disagree with the seat cell later
//   2. `events` rebuilt from the seat cells
// Returns true if anything changed. Used by every guest write path and by
// repairGuestSheet.
function _canonGuestRow(row, headers) {
  const before = JSON.stringify(row);
  EVENT_IDS.forEach(function(id) {
    const g = headers.indexOf(id + '_guests'), n = headers.indexOf(id + '_names');
    if (n < 0) return;
    if (g > -1) {
      const obj = {}; obj[id + '_guests'] = row[g]; obj[id + '_names'] = row[n];
      const a = _eventAllocation(obj, id);
      if (a.names.length) row[g] = a.names.join(', ');
    }
    row[n] = '';
  });
  _applyLuncheonRuleToRow(row, headers);
  const evI = headers.indexOf('events');
  if (evI > -1) {
    const obj = {};
    EVENT_IDS.forEach(function(id) {
      const g = headers.indexOf(id + '_guests');
      if (g > -1) obj[id + '_guests'] = row[g];
    });
    row[evI] = _derivedEventIds(obj).join(',');
  }
  return JSON.stringify(row) !== before;
}

// The fields of a canonical row the admin needs back after a write.
function _derivedFields(row, headers) {
  const out = {};
  ['events'].concat(EVENT_IDS.map(function(id) { return id + '_guests'; })).forEach(function(h) {
    const i = headers.indexOf(h);
    if (i > -1) out[h] = row[i];
  });
  return out;
}

// ── Event details (from the printed invitations) ─────────
// Lagnotri and Mandvo are held separately by each side, at different times
// and venues. The Events tab carries optional columns time_brides,
// venue_brides, time_grooms, venue_grooms (date_brides / date_grooms work
// too); the guest page shows each guest their side's values, falling back
// to the shared time/venue when blank.
//
// setupEventDetails() — run once from the Apps Script editor:
//   - adds the four per-side columns
//   - fills date / time / venue (and the per-side columns) for every event
//     from the invitations, but ONLY where the cell is empty or "TBC", so it
//     never overwrites anything you've typed
//   - sets Black Tie as the seated event (seating = TRUE)
// Text is stored as plain text so Sheets doesn't reformat "10:00 AM" or
// "Saturday 26 December 2026". Safe to re-run.
const SIDE_EVENT_COLUMNS = ['time_brides', 'venue_brides', 'time_grooms', 'venue_grooms'];
const EVENT_DETAIL_DEFAULTS = {
  Lg: { date: 'Saturday 26 December 2026', time: 'See invitation', venue: 'Thika / Nairobi',
        time_brides: '10:00 AM', venue_brides: 'Our residence, 22 Nile Road, Riverside Estate, Thika',
        time_grooms: '11:30 AM', venue_grooms: 'Glam Hotel, Nairobi' },
  MS: { date: 'Saturday 26 December 2026', time: '4:00 PM', venue: 'Thika Gymkhana' },
  Ma: { date: 'Sunday 27 December 2026', time: 'See invitation', venue: 'Thika / Nairobi',
        time_brides: '10:30 AM', venue_brides: 'Aurora Bustani, Gate No. 5, Mangu Road, Thika',
        time_grooms: '10:00 AM', venue_grooms: 'Oshwal Centre, Nairobi' },
  Lu: { date: 'Sunday 27 December 2026', time: '12:30 PM', venue: 'Aurora Bustani, Gate No. 5, Mangu Road, Thika' },
  MG: { date: 'Sunday 27 December 2026', time: '6:45 PM', venue: 'Oshwal Centre, Ring Road, Westlands, Nairobi' },
  We: { date: 'Monday 28 December 2026', time: '8:30 AM', venue: 'Aurora Bustani, Gate No. 5, Mangu Road, Thika' },
  BT: { date: 'Tuesday 29 December 2026', time: '6:30 PM', venue: 'Sarit Centre, Expo Hall, Nairobi', seating: 'TRUE' },
};
const _TEXT_EVENT_COLUMNS = ['date', 'time', 'venue'].concat(SIDE_EVENT_COLUMNS);
function setupEventDetails() {
  const sheet = getSheet(TABS.events);
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    let headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const added = [];
    SIDE_EVENT_COLUMNS.forEach(function(h) {
      const r = _ensureGuestColumn(sheet, headers, h);
      if (r.headers.length !== headers.length) added.push(h);
      headers = r.headers;
    });
    const idI = headers.indexOf('id');
    const lastRow = sheet.getLastRow();
    let filled = 0;
    if (idI > -1 && lastRow >= 2) {
      const n = lastRow - 1;
      const data = sheet.getRange(2, 1, n, headers.length).getValues();
      // Write column by column, touching only the columns we fill — writing
      // the whole table trips data-validation rules on other columns.
      _TEXT_EVENT_COLUMNS.concat(['seating']).forEach(function(h) {
        const c = headers.indexOf(h);
        if (c < 0) return;
        let changed = false;
        const col = data.map(function(row) {
          const defs = EVENT_DETAIL_DEFAULTS[String(row[idI]).trim()] || {};
          const cur = row[c];
          const curS = String(cur == null ? '' : cur).trim();
          if (!defs[h]) return [cur];
          const replace = h === 'seating' ? curS.toUpperCase() !== defs[h] : (curS === '' || curS.toUpperCase() === 'TBC');
          if (!replace) return [cur];
          changed = true; filled++;
          return [defs[h]];
        });
        if (!changed) return;
        const rng = sheet.getRange(2, c + 1, n, 1);
        if (_TEXT_EVENT_COLUMNS.indexOf(h) > -1) {
          // Free-text columns: drop leftover TRUE/FALSE dropdowns from older
          // layouts, and store as plain text so Sheets keeps it as typed.
          sheet.getRange(2, c + 1, Math.max(sheet.getMaxRows() - 1, 1), 1).clearDataValidations();
          rng.setNumberFormat('@');
        }
        rng.setValues(col);
      });
    }
    bumpAdminCacheVersion();
    const msg = 'setupEventDetails: added ' + added.length + ' column(s)' +
      (added.length ? ' [' + added.join(', ') + ']' : '') + '; filled ' + filled + ' cell(s).';
    Logger.log(msg);
    return msg;
  } finally {
    lock.releaseLock();
  }
}
// Old name, kept so the earlier instructions still work.
function setupSideEventDetails() { return setupEventDetails(); }

// Canonicalise the whole Guests sheet (or just `onlyIds`). Writes back only
// the columns that can change (events, *_guests, legacy *_names), one
// setValues each. Caller holds the script lock. Returns guests changed.
function _canonGuestSheet(sheet, onlyIds) {
  let headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;
  const data = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  const idI = headers.indexOf('id');
  let changed = 0;
  data.forEach(function(row) {
    if (onlyIds && !onlyIds.has(String(row[idI]))) return;
    if (_canonGuestRow(row, headers)) changed++;
  });
  if (changed) {
    headers.forEach(function(h, c) {
      if (h !== 'events' && !/^(.+)_(guests|names)$/.test(h)) return;
      sheet.getRange(2, c + 1, data.length, 1).setValues(data.map(function(r) { return [r[c]]; }));
    });
  }
  return changed;
}

// ── User-facing error tagging (security finding #7) ─────────
// doPost only echoes err.message to UNAUTHENTICATED callers when the error
// was thrown via userError(). Everything else is logged server-side and
// replaced with a generic message, so internal details (tab names, action
// names, guest ids) never reach the public endpoint. Admin actions are
// exempt — the caller has already proven the PIN and benefits from the
// real message (e.g. code-in-use, STALE).
function userError(msg) {
  const e = new Error(msg);
  e.userFacing = true;
  return e;
}
function cachedRead(keyPrefix, fn) {
  try {
    const cache = CacheService.getScriptCache();
    const key = keyPrefix + ':' + _adminCacheVersion();
    const hit = cache.get(key);
    if (hit) return JSON.parse(hit);
    const val = fn();
    // CacheService has a 100KB limit per key — drop silently if oversize.
    const json = JSON.stringify(val);
    if (json.length < 95000) cache.put(key, json, ADMIN_CACHE_TTL_SEC);
    return val;
  } catch (e) {
    // On any cache hiccup, fall through to a live read rather than erroring.
    return fn();
  }
}

// Chunked variant that survives Apps Script's 100 KB per-key cache cap.
// The JSON payload is sliced across sibling keys `<prefix>_v<ver>_<i>` with
// a meta record `<prefix>_v<ver>_meta` holding the slice count and total
// length. On read, all slices must be present and the joined length must
// match, otherwise the cache is treated as cold.
const CACHE_CHUNK_BYTES = 90000;

function cachedReadChunked(keyPrefix, fn, ttlSec) {
  const cache = CacheService.getScriptCache();
  const ver   = _adminCacheVersion();
  const base  = keyPrefix + '_v' + ver;
  try {
    const metaRaw = cache.get(base + '_meta');
    if (metaRaw) {
      const meta = JSON.parse(metaRaw);
      const count = Number(meta.count) || 0;
      if (count > 0) {
        const keys = [];
        for (let i = 0; i < count; i++) keys.push(base + '_' + i);
        const parts = cache.getAll(keys);
        let joined = '';
        let ok = true;
        for (let i = 0; i < count; i++) {
          const p = parts[keys[i]];
          if (p == null) { ok = false; break; }
          joined += p;
        }
        if (ok && joined.length === Number(meta.len)) {
          return JSON.parse(joined);
        }
      }
    }
  } catch (e) { /* fall through */ }

  const val = fn();

  try { _putChunked(cache, base, val, ttlSec || ADMIN_CACHE_TTL_SEC); } catch (e) { /* cache write is optional */ }

  return val;
}
function _putChunked(cache, base, val, ttlSec) {
  const json = JSON.stringify(val);
  const slices = {};
  let idx = 0;
  for (let pos = 0; pos < json.length; pos += CACHE_CHUNK_BYTES) {
    slices[base + '_' + idx] = json.slice(pos, pos + CACHE_CHUNK_BYTES);
    idx++;
  }
  slices[base + '_meta'] = JSON.stringify({ count: idx, len: json.length });
  cache.putAll(slices, ttlSec);
}

// Prevent Google Sheets formula injection — prefix dangerous leading chars
function sanitizeForSheet(val) {
  if (val === null || val === undefined) return '';
  const s = String(val);
  if (/^[=+\-@\t\r]/.test(s)) return "'" + s;
  return s;
}

function escapeHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function constantTimeEquals(a, b) {
  if (a.length !== b.length) {
    // Compare against b anyway to avoid length-based timing leak
    b = a;
    var match = false;
  } else {
    var match = true;
  }
  var result = 0;
  for (var i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return match && result === 0;
}

// Reads only column A (id) — not the full grid. Called on every single-guest
// write (updateGuest, markInviteSent ×700 in a send session, etc.).
function findRowById(sheet, id) {
  const last = sheet.getLastRow();
  if (last < 2) return -1;
  const ids = sheet.getRange(2, 1, last - 1, 1).getValues();
  const target = String(id);
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === target) return i + 2;
  }
  return -1;
}

function sanitiseSheetValue(val) {
  var s = String(val || '').trim();
  if (/^#(REF|N\/A|VALUE|ERROR|NAME|NULL|DIV\/0)!?$/.test(s)) return '';
  return s;
}

function guestHeaders() {
  // Reserved names go in the {id}_guests cell; only Black Tie has table plans.
  // relationship = the SIDE (drives side-specific artwork/times and the
  // Messages group cards); group = a free-text sub-group within it
  // ("Jays Friends", "Business Friends/Others", "London"…) for filtering.
  const fixed = ['id','first_name','last_name','phone','email','relationship','group','is_overseas','notes','invitation_code','events','status','invite_sent_at'];
  return [...fixed, ...EVENT_IDS.map(id => id + '_guests'), 'BT_table'];
}

// ── Invitation code generator ────────────────────────────
// 6-char uppercase alphanumeric, excluding lookalikes 0/O/1/I/L.
// 31^6 ≈ 887M combinations — collision risk is trivial at 500+ codes.
const CODE_CHARSET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_CHARSET_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;
const CODE_LENGTH = 6;

function generateCandidateCode() {
  var out = '';
  for (var i = 0; i < CODE_LENGTH; i++) {
    out += CODE_CHARSET.charAt(Math.floor(Math.random() * CODE_CHARSET.length));
  }
  return out;
}

// Set of all currently-used codes (including DELETED — codes aren't recycled).
function collectExistingCodes() {
  const sheet = getSheet(TABS.guests);
  if (sheet.getLastRow() < 2) return {};
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const codeIdx = headers.indexOf('invitation_code');
  if (codeIdx === -1) return {};
  const data = sheet.getRange(2, codeIdx + 1, sheet.getLastRow() - 1, 1).getValues();
  const used = {};
  for (var i = 0; i < data.length; i++) {
    const code = String(data[i][0] || '').toUpperCase().trim();
    if (code) used[code] = true;
  }
  return used;
}

function validateCodeFormat(code) {
  return CODE_CHARSET_RE.test(String(code || '').toUpperCase());
}

// Generates a new code not already in the guest sheet. Caller is responsible
// for holding a script lock if serialising against concurrent writers.
function generateUniqueCode(usedCodes) {
  const used = usedCodes || collectExistingCodes();
  for (var attempt = 0; attempt < 20; attempt++) {
    const candidate = generateCandidateCode();
    if (!used[candidate]) return candidate;
  }
  throw new Error('Could not generate a unique invitation code after 20 attempts.');
}

// ── updateGuestContact ───────────────────────────────────
// WhatsApp is required; email is optional. A blank email never overwrites
// one already on file.
function updateGuestContact(guestId, email, whatsapp, invitationCode, firstName, lastName) {
  email = String(email || '').trim();
  if (!whatsapp) throw userError('WhatsApp number required.');
  if (!invitationCode) throw userError('Invitation code required.');
  if (!firstName) throw userError('Guest name required.');

  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw userError('Please enter a valid email address.');
  }

  const sheet = getSheet(TABS.guests);

  // Lock the identity check + write. Two guests hitting Save on the same
  // invite (rare but possible with shared-link invites) or an admin
  // editing the guest at the same moment would otherwise last-write-wins.
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    let rowNum = guestId ? findRowById(sheet, guestId) : -1;
    // Security finding #3: if the caller SUPPLIED a guestId and it doesn't
    // exist, that's a bad request — don't quietly fall through to the
    // code+name lookup (which let a junk guestId bypass the rate limit).
    // The fallback is only for legitimately blank ids (legacy rows).
    if (guestId && rowNum === -1) throw userError('Guest record not found.');
    if (rowNum === -1) {
      // Fallback: locate by invitation_code + combined name. Handles legacy rows
      // where the id column is blank / manually added rows / clients that don't
      // carry an id.
      const codeIdx = headers.indexOf('invitation_code');
      const fnIdx   = headers.indexOf('first_name');
      const lnIdx   = headers.indexOf('last_name');
      if (codeIdx > -1 && fnIdx > -1) {
        const lastRow = sheet.getLastRow();
        if (lastRow >= 2) {
          const data = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
          const normCode = String(invitationCode).toUpperCase().trim();
          const typed = normaliseName((firstName || '') + ' ' + (lastName || ''));
          for (let i = 0; i < data.length; i++) {
            if (String(data[i][codeIdx] || '').toUpperCase().trim() !== normCode) continue;
            const stored = normaliseName((data[i][fnIdx] || '') + ' ' + (lnIdx > -1 ? (data[i][lnIdx] || '') : ''));
            if (stored === typed) { rowNum = i + 2; break; }
          }
        }
      }
      if (rowNum === -1) throw userError('Guest record not found.');
    }

    const row      = sheet.getRange(rowNum, 1, 1, headers.length).getValues()[0];
    const codeCol  = headers.indexOf('invitation_code');
    const fnCol    = headers.indexOf('first_name');
    const lnCol    = headers.indexOf('last_name');
    if (codeCol === -1 || fnCol === -1) throw userError('Invalid sheet configuration.');

    const storedCode = String(row[codeCol] || '').toUpperCase().trim();
    if (storedCode !== String(invitationCode).toUpperCase().trim()) {
      throw userError('Identity verification failed.');
    }
    // Match on combined name so invites like "Paul & Mehreen" (blank last_name)
    // still verify. Client may pass firstName as the full display name and
    // lastName as ''; server rebuilds normalized full name from either shape.
    const storedFull = normaliseName((row[fnCol] || '') + ' ' + (lnCol > -1 ? (row[lnCol] || '') : ''));
    const typedFull  = normaliseName((firstName || '') + ' ' + (lastName || ''));
    if (storedFull !== typedFull) {
      throw userError('Identity verification failed.');
    }

    const emailCol = headers.indexOf('email');
    const phoneCol = headers.indexOf('phone');

    if (emailCol > -1 && email) sheet.getRange(rowNum, emailCol + 1).setValue(sanitizeForSheet(email));
    if (phoneCol > -1) sheet.getRange(rowNum, phoneCol + 1).setValue(sanitizeForSheet(whatsapp.trim()));
  } finally {
    lock.releaseLock();
  }

  Logger.log('Updated contact for guest ' + guestId + ': ' + email);
  return { updated: true, guestId };
}

// ── getEvents ─────────────────────────────────────────────
let _eventsCache = null;
function getEvents() {
  if (_eventsCache) return _eventsCache;
  const cache = CacheService.getScriptCache();
  const ver = String(cache.get(ADMIN_CACHE_VERSION_KEY) || '0');
  const key = 'events_active_v' + ver;
  const raw = cache.get(key);
  if (raw) {
    try { _eventsCache = JSON.parse(raw); return _eventsCache; } catch (e) {}
  }
  const sheet = getSheet(TABS.events);
  if (sheet.getLastRow() < 2) {
    Logger.log('Warning: Events tab is empty. Run setupSheet() to seed events.');
    _eventsCache = [];
    return _eventsCache;
  }
  // Display values, not raw values: Sheets turns typed "10:00 AM" or
  // "26 December 2026" into date/time cells, which would reach the guest
  // page as "1899-12-30T07:00:00.000Z". Guests should see exactly what the
  // sheet shows.
  const shown = sheet.getDataRange().getDisplayValues();
  const hdr = shown[0];
  const list = shown.slice(1)
    .map(row => Object.fromEntries(hdr.map((h, i) => [h, row[i]])))
    .filter(r => String(r.active).toUpperCase() === 'TRUE' && EVENT_IDS.indexOf(String(r.id).trim()) > -1)
    .sort((a, b) => EVENT_IDS.indexOf(String(a.id)) - EVENT_IDS.indexOf(String(b.id)));
  _eventsCache = list;
  try { cache.put(key, JSON.stringify(list), 300); } catch (e) {}
  return _eventsCache;
}

// ── Name normalisation ───────────────────────────────────
function normaliseName(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[-]/g, ' ')
    .trim();
}

// ── validateGuest ─────────────────────────────────────────
// Called via GET ?action=validate&code=...&firstName=...&lastName=...
// Returns guest record with allocations if match found, error if not
function validateGuest(code, firstName, lastName) {
  if (!code || !firstName) {
    throw userError('Code and name are required.');
  }

  // Block validation after RSVP deadline to prevent data enumeration
  if (RSVP_DEADLINE) {
    const now      = new Date();
    const deadline = new Date(RSVP_DEADLINE);
    if (now >= deadline) {
      throw userError('The RSVP deadline has passed. Please contact us directly.');
    }
  }

  // Single sheet read — check active first, then deleted for a nicer error.
  // Match on combined full name so it's tolerant of which field on either
  // side holds each word — e.g. sheet has first_name="Paul & Mehreen", last_name=""
  // and guest types firstName="Paul", lastName="& Mehreen" (or vice versa).
  const normTyped = normaliseName((firstName || '') + ' ' + (lastName || ''));
  const normCode  = code.toUpperCase().trim();
  const allGuests = getGuestsCached();

  let match = null;
  let deletedHit = false;
  for (let i = 0; i < allGuests.length; i++) {
    const g = allGuests[i];
    if (String(g.invitation_code || '').toUpperCase().trim() !== normCode) continue;
    if (normaliseName((g.first_name || '') + ' ' + (g.last_name || '')) !== normTyped) continue;
    if (String(g.status || '').toUpperCase() === 'DELETED') { deletedHit = true; continue; }
    match = g; break;
  }

  if (!match) {
    if (deletedHit) {
      throw userError(
        'We could not find your invitation. Please contact the wedding team for assistance.'
      );
    }
    throw userError(
      'No matching guest found. Please check your name and code.'
    );
  }

  // Build allocations object per event. An event set to 0 seats is dropped
  // even if it's still listed in `events`.
  const allocations = {};
  const eventIds = String(match.events || '').split(',')
    .map(function(s) { return s.trim(); })
    .filter(function(id) {
      if (!id || !EVENT_IDS.includes(id) || allocations[id]) return false;
      const a = _eventAllocation(match, id);
      if (!a.invited) return false;
      // names non-empty = reserved seats; guest ticks from this list
      allocations[id] = { guests: a.guests, names: a.names };
      return true;
    })
    .sort(function(a, b) { return EVENT_IDS.indexOf(a) - EVENT_IDS.indexOf(b); });

  const familyName  = match.first_name + ' ' + match.last_name;
  const existingRSVP = getExistingRSVP(match.invitation_code, familyName);

  return {
    id:             match.id,
    firstName:      match.first_name,
    lastName:       match.last_name,
    familyName,
    invitationCode: match.invitation_code,
    email:          sanitiseSheetValue(match.email),
    whatsapp:       sanitiseSheetValue(match.phone),
    events:         eventIds,
    allocations,
    isOverseas:     String(match.is_overseas || '').toUpperCase() === 'TRUE',
    // Surfaced so the client can pick side-specific invitation artwork
    // (Bride's side vs Groom's side) — see INVITE_IMAGES / WELCOME_IMAGES
    // in index.html.
    relationship:   sanitiseSheetValue(match.relationship),
    existingRSVP,
  };
}

// ── getExistingRSVP ───────────────────────────────────────
// Returns the most recent submission for a specific name + code combination.
// With unique per-guest codes, the (code, name) filter is effectively just
// (code) — the name is kept as belt-and-braces against any data anomalies.
// Returns null if no matching submission exists.
// Fails open — returns null on any error so guest flow is never blocked by a check failure.
// Look up a prior RSVP for a given code + name. If `strict` is true, a sheet
// read error re-throws so the caller can decide how to handle it (submitRSVP
// uses this so it never silently allows a duplicate on a read hiccup). If
// `strict` is false / omitted, errors return null so callers on the guest
// login path stay fail-open (worst case: user sees the RSVP form when they
// could have seen the "already submitted" screen).
function getExistingRSVP(code, familyName, strict, ignorePending) {
  // A reply accepted but not yet written to the sheet (see submitRSVP)
  // counts as received, so the guest sees their keepsake straight away.
  if (!ignorePending) {
    const held = _readPending(code, familyName);
    if (held && held.payload) {
      const evs = (held.payload.events || []).map(function(ev) {
        return { id: ev.id, name: ev.name, attending: !!ev.attending, guests: ev.attending ? Number(ev.guests) || 0 : 0,
          names: ev.attending ? (ev.names || []).filter(Boolean) : [] };
      });
      return { submittedAt: held.acceptedAt, submissionName: held.payload.submissionName, eventSummary: evs, pending: true };
    }
  }
  try {
    const sheet = getSheet(TABS.rsvpByFamily);
    if (sheet.getLastRow() < 2) return null;

    const normCode = String(code || '').toUpperCase().trim();
    const normName = normaliseName(familyName);

    // Runs on every guest sign-in, so don't read the whole wide tab: read
    // just the code column, then only the (usually 0–1) matching rows.
    const lastRow = sheet.getLastRow();
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const codeIdx = headers.indexOf('invitation_code');
    if (codeIdx < 0) return null;
    const codes = sheet.getRange(2, codeIdx + 1, lastRow - 1, 1).getValues();
    const rows = [];
    codes.forEach(function(c, i) {
      if (String(c[0] || '').toUpperCase().trim() !== normCode) return;
      const vals = sheet.getRange(i + 2, 1, 1, headers.length).getValues()[0];
      const r = {};
      headers.forEach(function(h, k) { r[h] = vals[k]; });
      if (String(r.status || '').toUpperCase() === 'DELETED') return;
      if (normaliseName(r.submission_name) !== normName) return;
      rows.push(r);
    });

    if (!rows.length) return null;

    // Return the most recent matching submission
    rows.sort(function(a, b) {
      return new Date(b.timestamp) - new Date(a.timestamp);
    });

    const latest = rows[0];

    // Build a clean per-event summary from the wide row
    const eventSummary = [];
    const activeEvents = getEvents();
    activeEvents.forEach(function(evt) {
      const attending = String(latest[evt.id + ' Attending'] || '').toLowerCase();
      if (attending === 'yes' || attending === 'no') {
        eventSummary.push({
          id:         evt.id,
          name:       evt.name,
          icon:       evt.icon,
          attending:  attending === 'yes',
          guests:     Number(latest[evt.id + ' Guests']) || (Number(latest[evt.id + ' Adults']) || 0) + (Number(latest[evt.id + ' Children']) || 0),
          names:      (latest[evt.id + ' Names']
            ? String(latest[evt.id + ' Names']).split('|').filter(Boolean)
            : (String(latest[evt.id + ' Adult Names'] || '') + '|' + String(latest[evt.id + ' Child Names'] || '')).split('|').filter(Boolean)),
        });
      }
    });

    return {
      submittedAt:    latest.timestamp,
      submissionName: latest.submission_name,
      eventSummary,
    };
  } catch (err) {
    Logger.log('getExistingRSVP error: ' + err.message);
    if (strict) {
      throw userError('Could not verify whether this RSVP was already submitted. Please try again.');
    }
    return null;
  }
}

// ── getGuests ─────────────────────────────────────────────
function getGuests(includeDeleted) {
  const sheet = getSheet(TABS.guests);
  if (sheet.getLastRow() < 1) return [];
  const all = _withDerivedEvents(_withRevs(sheetToObjects(sheet)));
  if (includeDeleted) return all;
  return all.filter(g => String(g.status || '').toUpperCase() !== 'DELETED');
}

// Two-tier cache: process-local (this execution) + script cache (30 s).
// Uses cachedReadChunked to survive Apps Script's 100 KB per-key cap.
let _guestsCache = null;
function getGuestsCached() {
  if (_guestsCache) return _guestsCache;
  _guestsCache = cachedReadChunked('guests_all', function() {
    const sheet = getSheet(TABS.guests);
    // _rev is stamped before caching so it rides along in the chunked
    // payload and every consumer (bootstrap, validate, stats) sees it.
    return (sheet.getLastRow() < 1) ? [] : _withDerivedEvents(_withRevs(sheetToObjects(sheet)));
  }, 300);   // 5 min: every admin/guest write bumps the version anyway; only
             // hand edits in the sheet wait for this to expire
  return _guestsCache;
}

// ── getDeletedGuests ─────────────────────────────────────
function getDeletedGuests() {
  const sheet = getSheet(TABS.guests);
  if (sheet.getLastRow() < 1) return [];
  return _withDerivedEvents(sheetToObjects(sheet)).filter(g => String(g.status || '').toUpperCase() === 'DELETED');
}

// ── addGuest ──────────────────────────────────────────────
function addGuest(payload) {
  const sheet = getSheet(TABS.guests);

  // Ensure headers exist
  if (sheet.getLastRow() < 1) {
    sheet.appendRow(guestHeaders());
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const used = collectExistingCodes();
    // Honour caller-provided code (e.g. admin-typed) if valid and unique; otherwise generate.
    const requested = String(payload.invitation_code || '').toUpperCase().trim();
    if (requested) {
      if (!validateCodeFormat(requested)) {
        throw new Error('Invalid invitation code format. Use 6 characters, excluding 0/O/1/I/L.');
      }
      if (used[requested]) {
        throw new Error('Invitation code "' + requested + '" is already in use.');
      }
      payload.invitation_code = requested;
    } else {
      payload.invitation_code = generateUniqueCode(used);
    }

    const id = 'g-' + Utilities.getUuid();
    let headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    _normaliseReservedPayload(payload);
    if (payload.group) headers = _ensureGuestColumn(sheet, headers, 'group').headers;
    const row = headers.map(h => {
      if (h === 'id') return id;
      if (!_isGuestWritable(h)) return '';   // status, invite_sent_at, *_table, _rev
      return sanitizeForSheet(payload[h] !== undefined ? payload[h] : '');
    });
    // Derived events (from the seat cells). Reflect the outcome in the
    // returned payload so the admin's optimistic copy is right.
    _canonGuestRow(row, headers);
    Object.assign(payload, _derivedFields(row, headers));
    sheet.appendRow(row);
    // Stamp a _rev on the new guest so an immediate edit from the admin's
    // optimistic local copy passes the concurrency check without a reload.
    const created = {};
    headers.forEach((h, i) => { created[h] = row[i]; });
    return { ...payload, id, _rev: _guestRev(created) };
  } finally {
    lock.releaseLock();
  }
}

// ── updateGuest ───────────────────────────────────────────
// Note: invitation_code is immutable per guest. Changing events does NOT
// regenerate the code. Callers wishing to rotate a code should do so
// explicitly via payload.invitation_code (validated for uniqueness).
function updateGuest(payload) {
  const sheet = getSheet(TABS.guests);

  // `events` is derived from the seat cells after the merge below.
  _normaliseReservedPayload(payload);

  // Serialise the read+validate+write cycle so two concurrent admin edits
  // (or an admin edit racing a bulk import / code rotation) can't clobber
  // each other or double-allocate the same invitation code.
  let newRev = '';
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const rowNum = findRowById(sheet, payload.id);
    if (rowNum === -1) throw new Error('Guest not found: ' + payload.id);

    let headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    // A new (blank) column doesn't change the rev — empty values are skipped.
    if (payload.group) headers = _ensureGuestColumn(sheet, headers, 'group').headers;

    // ── Optimistic concurrency check ──────────────────────
    // If the client sent the _rev it loaded the edit form with, compare it
    // to the row as it is NOW (inside the lock). A mismatch means another
    // admin saved in between; refuse rather than clobber their change.
    // Clients that don't send _rev (older cached page, bulk tools) skip
    // the check and behave as before.
    const clientRev = payload._rev ? String(payload._rev) : '';
    delete payload._rev;   // never persisted — it's derived, not stored
    const rangeForRev = sheet.getRange(rowNum, 1, 1, headers.length);
    const currentRow  = rangeForRev.getValues()[0];
    if (clientRev) {
      const cur = {};
      headers.forEach((h, i) => { cur[h] = currentRow[i]; });
      if (_guestRev(cur) !== clientRev) {
        throw new Error('STALE: This guest was updated by someone else since you opened it. Please reload and try again.');
      }
    }

    // If the caller is explicitly rotating the code, validate uniqueness
    // inside the lock so we can't lose a race with another writer.
    if (payload.invitation_code !== undefined) {
      const codeIdx = headers.indexOf('invitation_code');
      const currentCode = codeIdx > -1
        ? String(sheet.getRange(rowNum, codeIdx + 1).getValue() || '').toUpperCase().trim()
        : '';
      const requested = String(payload.invitation_code || '').toUpperCase().trim();
      if (!requested) {
        delete payload.invitation_code;   // blank = keep existing
      } else if (requested !== currentCode) {
        if (!validateCodeFormat(requested)) {
          throw new Error('Invalid invitation code format. Use 6 characters, excluding 0/O/1/I/L.');
        }
        const used = collectExistingCodes();
        if (used[requested]) {
          throw new Error('Invitation code "' + requested + '" is already in use.');
        }
        payload.invitation_code = requested;
      } else {
        payload.invitation_code = currentCode;
      }
    }

    // Events before the edit, to spot ones added after the invite went out.
    const before = {};
    headers.forEach((h, i) => { before[h] = currentRow[i]; });
    const eventsBefore = _derivedEventIds(before);

    // Batched write: reuse the row we already read for the rev check, patch
    // only the payload fields, write back in a single setValues call.
    const row = currentRow;
    let changed = false;
    headers.forEach((h, i) => {
      if (h === 'id') return;
      if (!_isGuestWritable(h)) return;   // status / invite_sent_at / *_table have their own actions
      if (payload[h] !== undefined) {
        row[i] = sanitizeForSheet(payload[h]);
        changed = true;
      }
    });
    // Names folded into seat cells + derived events, applied to the MERGED
    // row so a partial payload still gets the right result.
    if (_canonGuestRow(row, headers)) changed = true;
    Object.assign(payload, _derivedFields(row, headers));
    if (changed) rangeForRev.setValues([row]);
    // Hand back the post-write rev so the client can update its copy without
    // a full reload — the next save from that form will then pass the check.
    const after = {};
    headers.forEach((h, i) => { after[h] = row[i]; });
    newRev = _guestRev(after);
    payload.events_added = _trackAddedEvents(sheet, headers, rowNum, after, eventsBefore);
  } finally {
    lock.releaseLock();
  }
  return { ...payload, _rev: newRev };
}

// ── Events added after the invite went out ───────────────
// `events_added` lists event ids added to an invite after it was sent, so
// the admin knows who to tell. Events taken off again drop out of the list;
// markEventsTold clears it. Not part of the rev (written on its own).
function _trackAddedEvents(sheet, headers, rowNum, after, eventsBefore) {
  const cur = String(after.events_added || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!String(after.invite_sent_at || '').trim()) return cur.join(',');
  const now = _derivedEventIds(after);
  const added = now.filter(id => eventsBefore.indexOf(id) < 0);
  const next = EVENT_IDS.filter(id => now.indexOf(id) > -1 && (cur.indexOf(id) > -1 || added.indexOf(id) > -1));
  const val = next.join(',');
  if (val !== cur.join(',')) {
    const idx = _ensureGuestColumn(sheet, headers, 'events_added').idx;
    sheet.getRange(rowNum, idx + 1).setValue(val);
  }
  return val;
}

function markEventsTold(payload) {
  const guestId = String((payload && payload.guestId) || '').trim();
  if (!guestId) throw new Error('guestId required');
  const sheet = getSheet(TABS.guests);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const idx = headers.indexOf('events_added');
    const rowNum = findRowById(sheet, guestId);
    if (rowNum === -1) throw new Error('Guest not found: ' + guestId);
    if (idx > -1) sheet.getRange(rowNum, idx + 1).setValue('');
    return { ok: true, guestId: guestId };
  } finally { lock.releaseLock(); }
}

// ── updateSeating ────────────────────────────────────────
function updateSeating(payload) {
  const { guestId, eventId, table } = payload || {};
  if (!guestId || !eventId) throw new Error('Guest ID and event ID required.');
  if (!EVENT_IDS.includes(eventId)) throw new Error('Invalid event ID.');

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet  = getSheet(TABS.guests);
    const rowNum = findRowById(sheet, guestId);
    if (rowNum === -1) throw new Error('Guest not found.');

    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const colName = eventId + '_table';
    let colIdx = headers.indexOf(colName);
    if (colIdx === -1) {
      sheet.getRange(1, headers.length + 1).setValue(colName);
      colIdx = headers.length;
    }
    sheet.getRange(rowNum, colIdx + 1).setValue(sanitizeForSheet(String(table || '').trim()));
  } finally {
    lock.releaseLock();
  }
  return { updated: true, guestId, eventId, table };
}

// ── deleteGuest (soft delete) ─────────────────────────────
function deleteGuest(payload) {
  const sheet  = getSheet(TABS.guests);
  const rowNum = findRowById(sheet, payload.id);
  if (rowNum === -1) throw new Error('Guest not found: ' + payload.id);
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const statusCol = headers.indexOf('status');
  if (statusCol === -1) throw new Error('status column not found — run setupSheet first');
  sheet.getRange(rowNum, statusCol + 1).setValue('DELETED');
  const codeCol = headers.indexOf('invitation_code');
  if (codeCol > -1) {
    const code = sheet.getRange(rowNum, codeCol + 1).getValue();
    if (code) { _clearPendingRSVPs(String(code)); markRSVPRowsDeleted(String(code)); }
  }
  return { deleted: true, id: payload.id };
}

// Marks all RSVP rows for a single guest's code as DELETED. Since invitation
// codes are unique per guest, this only ever touches that one guest's rows.
// Marks every active RSVP row for a code as DELETED in both RSVP tabs.
// Reads just the code + status columns and writes the status column back in
// one setValues per tab (was one setValue per matching row). Returns the
// number of rows changed so callers can tell "nothing to reset" apart from
// success. Used by deleteGuest and resetGuestRSVP.
function markRSVPRowsDeleted(invitationCode) {
  const normCode = String(invitationCode).toUpperCase().trim();
  let changed = 0;
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    [TABS.rsvpByFamily, TABS.rsvpByEvent].forEach(tabName => {
      try {
        const sheet = getSheet(tabName);
        const lastRow = sheet.getLastRow();
        if (lastRow < 2) return;
        const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
        const codeIdx   = headers.indexOf('invitation_code');
        if (codeIdx === -1) return;
        // A hand-built tab without a status column used to make Reset /
        // Delete silently do nothing. Add the column instead.
        const statusIdx = _ensureGuestColumn(sheet, headers, 'status').idx;
        const codes = sheet.getRange(2, codeIdx + 1, lastRow - 1, 1).getValues();
        const statusRng = sheet.getRange(2, statusIdx + 1, lastRow - 1, 1);
        const status = statusRng.getValues();
        let touched = false;
        for (let i = 0; i < codes.length; i++) {
          if (String(codes[i][0]).toUpperCase().trim() !== normCode) continue;
          if (String(status[i][0] || '').toUpperCase() === 'DELETED') continue;
          status[i][0] = 'DELETED';
          touched = true;
          changed++;
        }
        if (touched) statusRng.setValues(status);
      } catch (e) { Logger.log('markRSVPRowsDeleted ' + tabName + ': ' + e.message); }
    });
  } finally {
    lock.releaseLock();
  }
  return changed;
}

// Admin: clear a guest's RSVP so they can respond again. Soft — rows are
// marked DELETED (kept for the record), exactly as deleting a guest does.
// The guest's row, code and invite_sent_at are untouched, so they drop back
// to "Awaiting RSVP" and can sign in and resubmit.
// ── Hotel & travel (overseas guests) ─────────────────────
// Admin-only details collected from guests by message: hotel, rooms,
// flights, airport transfers. Stored in travel_* columns on the Guests tab
// (added the first time they're used). Not part of the guest's rev, so a
// travel update never clashes with someone editing the guest.
const TRAVEL_FIELDS = [
  'travel_hotel', 'travel_rooms', 'travel_people', 'travel_checkin', 'travel_checkout',
  'travel_arr_date', 'travel_arr_time', 'travel_arr_flight',
  'travel_dep_date', 'travel_dep_time', 'travel_dep_flight',
  'travel_transfer', 'travel_notes', 'travel_updated',
  // Who pays for nights outside 25–30 Dec: '' = the usual rule, 'Us' or 'Guest'.
  'travel_extra_pay',
];
function _cleanTravel(field, v) {
  const s = String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
  switch (field) {
    case 'travel_hotel':    return /^(yes|no)$/i.test(s) ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : '';
    case 'travel_transfer': return ['Both', 'Arrival', 'Departure', 'No'].indexOf(s) > -1 ? s : '';
    case 'travel_extra_pay': return ['Us', 'Guest'].indexOf(s) > -1 ? s : '';
    case 'travel_rooms':
    case 'travel_people':   return s === '' ? '' : String(Math.max(0, Math.min(50, Math.round(Number(s) || 0))));
    case 'travel_checkin': case 'travel_checkout': case 'travel_arr_date': case 'travel_dep_date':
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
    case 'travel_arr_time': case 'travel_dep_time':
      return /^\d{1,2}:\d{2}$/.test(s) ? s : '';
    default:                return sanitizeForSheet(s.slice(0, field === 'travel_notes' ? 500 : 60));
  }
}
// payload: { guestId, travel: { travel_hotel: 'Yes', ... } }
function updateTravel(payload) {
  const guestId = String((payload && payload.guestId) || '').trim();
  if (!guestId) throw new Error('guestId required');
  const t = (payload && payload.travel) || {};
  const sheet = getSheet(TABS.guests);
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const rowNum = findRowById(sheet, guestId);
    if (rowNum === -1) throw new Error('Guest not found.');
    let headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    TRAVEL_FIELDS.forEach(function(f) { headers = _ensureGuestColumn(sheet, headers, f).headers; });
    const range = sheet.getRange(rowNum, 1, 1, headers.length);
    const row = range.getValues()[0];
    const out = {};
    TRAVEL_FIELDS.forEach(function(f) {
      if (f === 'travel_updated') return;
      if (Object.prototype.hasOwnProperty.call(t, f)) row[headers.indexOf(f)] = _cleanTravel(f, t[f]);
      out[f] = row[headers.indexOf(f)];
    });
    // Times/dates are stored as text so Sheets doesn't reformat them.
    const firstTravel = headers.indexOf(TRAVEL_FIELDS[0]) + 1;
    sheet.getRange(rowNum, firstTravel, 1, TRAVEL_FIELDS.length).setNumberFormat('@');
    out.travel_updated = new Date().toISOString();
    row[headers.indexOf('travel_updated')] = out.travel_updated;
    range.setValues([row]);
    return { guestId: guestId, travel: out };
  } finally {
    lock.releaseLock();
  }
}

// ── adminRecordRSVP ──────────────────────────────────────
// For guests who reply by phone, message or in person: the admin records
// (or changes) their answers. Same checks as a guest's own reply (only
// events they're invited to, within their seats, reserved names), but no
// deadline, and no emails to the guest or the couple. Any earlier reply is
// set aside (soft-deleted, like Reset RSVP) only once the new one is valid.
// payload: { guestId, events: [{ id, attending, guests, names }] }
function adminRecordRSVP(payload) {
  const guestId = String((payload && payload.guestId) || '').trim();
  if (!guestId) throw new Error('guestId required');
  _guestsCache = null;
  const guest = (getGuestsCached() || []).find(g =>
    String(g.id) === guestId && String(g.status || '').toUpperCase() !== 'DELETED');
  if (!guest) throw new Error('Guest not found.');
  const code = String(guest.invitation_code || '').toUpperCase().trim();
  if (!code) throw new Error('This guest has no invitation code yet — give them one first.');
  const name = (String(guest.first_name || '') + ' ' + String(guest.last_name || '')).trim();
  const events = (payload.events || [])
    .filter(ev => ev && EVENT_IDS.includes(ev.id))
    .map(ev => ({ id: ev.id, attending: !!ev.attending, guests: Number(ev.guests) || 0,
                  names: Array.isArray(ev.names) ? ev.names : [], notes: String(ev.notes || ''),
                  name: ((getEvents() || []).find(e => e.id === ev.id) || {}).name || ev.id }));
  // Validate on a copy first so a bad entry never wipes the existing reply.
  _checkRSVPEvents(JSON.parse(JSON.stringify(events)), guest);
  const invited = EVENT_IDS.filter(id => _eventAllocation(guest, id).invited);
  const missing = invited.filter(id => !events.some(ev => ev.id === id));
  if (missing.length) throw new Error('Please answer every event this guest is invited to.');
  _clearPendingRSVPs(code);
  markRSVPRowsDeleted(code);
  _commitRSVP({
    submissionName: name, invitationCode: code, submittedAt: new Date().toISOString(),
    events: events, adminEntry: true,
  }, true);
  return { recorded: true, code: code, name: name };
}

// ── adminImportReplies ───────────────────────────────────
// Records replies that came in outside the app (e.g. card invites), matched
// by invitation code. Each row: { code, answer: 'YES'|'NO'|'', events:
// { Lg: n, ... } } where n is how many people are coming. YES → each event
// they're invited to is Yes with n people (0 → No); NO → every event No;
// blank → no reply. Guests who already have a reply are left alone, so the
// same file can be uploaded twice safely. Every matched guest is marked as
// invite sent. No emails go out. The admin page sends a few rows at a time.
function adminImportReplies(payload) {
  const rows = (payload && payload.rows) || [];
  _guestsCache = null;
  const active = (getGuestsCached() || []).filter(g => String(g.status || '').toUpperCase() !== 'DELETED');
  const byCode = {};
  active.forEach(g => {
    const c = String(g.invitation_code || '').toUpperCase().trim();
    if (c && !byCode[c]) byCode[c] = g;
  });
  const replied = new Set(_getSubmittedCodes());
  const eventNames = {};
  (getEvents() || []).forEach(e => { eventNames[e.id] = e.name; });
  const results = [];
  const markIds = [];
  rows.forEach(r => {
    const code = String((r && r.code) || '').toUpperCase().trim();
    const answer = String((r && r.answer) || '').toUpperCase().trim();
    const out = { code: code, answer: answer };
    results.push(out);
    const guest = byCode[code];
    if (!guest) { out.status = 'not_found'; return; }
    out.name = (String(guest.first_name || '') + ' ' + String(guest.last_name || '')).trim();
    if (!String(guest.invite_sent_at || '').trim()) markIds.push(String(guest.id));
    if (replied.has(code)) { out.status = 'already'; return; }
    if (answer !== 'YES' && answer !== 'NO') { out.status = 'no_reply'; return; }
    const invited = EVENT_IDS.filter(id => _eventAllocation(guest, id).invited);
    if (!invited.length) { out.status = 'no_events'; return; }
    const counts = (r && r.events) || {};
    const events = invited.map(id => {
      const n = answer === 'YES' ? Math.max(0, Number(counts[id]) || 0) : 0;
      return { id: id, name: eventNames[id] || id, attending: n > 0, guests: n, names: [], notes: '' };
    });
    try {
      _checkRSVPEvents(JSON.parse(JSON.stringify(events)), guest);
      _clearPendingRSVPs(code);
      _commitRSVP({
        submissionName: out.name, invitationCode: code, submittedAt: new Date().toISOString(),
        events: events, adminEntry: true,
      }, true);
      replied.add(code);
      out.status = 'recorded';
      out.people = events.reduce((m, ev) => Math.max(m, ev.attending ? ev.guests : 0), 0);
    } catch (err) {
      out.status = 'error';
      out.error = (err && err.message) || 'Could not record';
    }
  });
  let marked = 0;
  if (markIds.length) {
    try { marked = bulkMarkInviteSent({ ids: markIds }).updated; } catch (e) {}
  }
  return { results: results, marked: marked };
}

function resetGuestRSVP(payload) {
  const code = String((payload && payload.code) || '').toUpperCase().trim();
  if (!code) throw new Error('Invitation code required.');
  const held = _clearPendingRSVPs(code);
  const rows = markRSVPRowsDeleted(code);
  return { reset: rows > 0 || held > 0, rows: rows + held, code: code };
}

// ── restoreGuest ─────────────────────────────────────────
function restoreGuest(payload) {
  const sheet  = getSheet(TABS.guests);
  const rowNum = findRowById(sheet, payload.id);
  if (rowNum === -1) throw new Error('Guest not found: ' + payload.id);
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const statusCol = headers.indexOf('status');
  if (statusCol === -1) throw new Error('status column not found');
  sheet.getRange(rowNum, statusCol + 1).setValue('');
  const codeCol = headers.indexOf('invitation_code');
  if (codeCol > -1) {
    const code = sheet.getRange(rowNum, codeCol + 1).getValue();
    if (code) restoreRSVPRows(String(code));
  }
  return { restored: true, id: payload.id };
}

// Inverse of markRSVPRowsDeleted. Same uniqueness note applies.
function restoreRSVPRows(invitationCode) {
  const normCode = String(invitationCode).toUpperCase().trim();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    [TABS.rsvpByFamily, TABS.rsvpByEvent].forEach(tabName => {
      try {
        const sheet = getSheet(tabName);
        if (sheet.getLastRow() < 2) return;
        const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
        const statusIdx = headers.indexOf('status');
        const codeIdx   = headers.indexOf('invitation_code');
        if (statusIdx === -1 || codeIdx === -1) return;
        const data = sheet.getDataRange().getValues();
        for (let i = 1; i < data.length; i++) {
          if (String(data[i][codeIdx]).toUpperCase().trim() === normCode) {
            sheet.getRange(i + 1, statusIdx + 1).setValue('');
          }
        }
      } catch (e) { /* tab may not exist yet */ }
    });
  } finally {
    lock.releaseLock();
  }
}

// ── bulkAddGuests ─────────────────────────────────────────
// payload.guests = array of guest objects from CSV upload
function bulkAddGuests(payload) {
  const sheet = getSheet(TABS.guests);
  const results = { added: 0, skipped: 0, errors: [] };

  // An upload carries a batchId. If the admin's page gave up waiting and the
  // same upload is sent again, the stored result is returned instead of
  // adding everyone a second time.
  const batchId = String((payload && payload.batchId) || '').replace(/[^\w-]/g, '').slice(0, 64);
  const doneKey = batchId ? 'import_done_' + batchId : '';
  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    if (doneKey) {
      const prev = cache.get(doneKey);
      if (prev) { const r = JSON.parse(prev); r.alreadyDone = true; return r; }
    }
    // Header bootstrap + read happen inside the lock so two concurrent
    // first-ever imports can't both append a header row.
    if (sheet.getLastRow() < 1) {
      sheet.appendRow(guestHeaders());
    }
    let headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    (payload.guests || []).forEach(g => { if (g) _normaliseReservedPayload(g); });
    if ((payload.guests || []).some(g => g && g.group)) headers = _ensureGuestColumn(sheet, headers, 'group').headers;
    // Snapshot existing codes once; mutate the map as we build so CSV-internal
    // duplicates (and newly-generated ones) are detected within this batch.
    const used = collectExistingCodes();

    // Build all rows in memory first, then write them with a single setValues.
    // 700-row imports drop from ~5 min of appendRow round-trips (holding the
    // script lock the whole time) to ~2 s of local prep + one write.
    const rowsToWrite = [];

    (payload.guests || []).forEach((g, idx) => {
      try {
        if (!g.first_name) {
          results.skipped++;
          results.errors.push('Row ' + (idx + 2) + ': missing first_name');
          return;
        }
        if (!g.last_name) g.last_name = '';
        const id  = 'g-' + Utilities.getUuid();
        const requested = String(g.invitation_code || '').toUpperCase().trim();
        if (requested) {
          if (!validateCodeFormat(requested)) {
            results.skipped++;
            results.errors.push('Row ' + (idx + 2) + ': invalid invitation_code "' + requested + '" (6 chars, no 0/O/1/I/L)');
            return;
          }
          if (used[requested]) {
            results.skipped++;
            results.errors.push('Row ' + (idx + 2) + ': invitation_code "' + requested + '" is already in use');
            return;
          }
          g.invitation_code = requested;
        } else {
          g.invitation_code = generateUniqueCode(used);
        }
        used[g.invitation_code] = true;

        const row = headers.map(h => {
          if (h === 'id') return id;
          if (!_isGuestWritable(h)) return '';   // a CSV `status` column can't soft-delete on import
          return sanitizeForSheet(g[h] !== undefined ? g[h] : '');
        });
        _canonGuestRow(row, headers);   // derived events
        rowsToWrite.push(row);
        results.added++;
      } catch (err) {
        results.skipped++;
        results.errors.push('Row ' + (idx + 2) + ': ' + err.message);
      }
    });

    // Single batched write. Chunk into 500-row setValues calls so the
    // request payload stays reasonable and one bad row doesn't nuke the
    // whole import.
    if (rowsToWrite.length > 0) {
      const CHUNK = 500;
      let startRow = sheet.getLastRow() + 1;
      for (let i = 0; i < rowsToWrite.length; i += CHUNK) {
        const slice = rowsToWrite.slice(i, i + CHUNK);
        sheet.getRange(startRow, 1, slice.length, headers.length).setValues(slice);
        startRow += slice.length;
      }
    }
    if (doneKey) { try { cache.put(doneKey, JSON.stringify(results), 21600); } catch (e) {} }
  } finally {
    lock.releaseLock();
  }

  return results;
}

// ── Bulk admin operations ────────────────────────────────
// All three walk the sheet once, batch every eligible row change into a
// single setValues per column, and return a summary. Payload shape:
//   { ids: [guestId, ...], fields?: {relationship, is_overseas, ...} }
// Only these keys are honoured by bulkUpdate to prevent an admin from
// accidentally overwriting e.g. invitation_code from a bulk pane.
const BULK_ALLOWED_FIELDS = ['relationship','group','is_overseas','notes'];

function _bulkResolveRows(sheet, ids) {
  const idSet = new Set((ids || []).map(function(x) { return String(x || '').trim(); }).filter(Boolean));
  if (idSet.size === 0) return { rows: {}, headers: [], missing: [] };
  const lastCol = sheet.getLastColumn();
  const lastRow = sheet.getLastRow();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const idIdx = headers.indexOf('id');
  if (idIdx === -1) throw new Error('id column missing on Guests sheet');
  if (lastRow < 2) return { rows: {}, headers: headers, missing: Array.from(idSet) };
  const idCol = sheet.getRange(2, idIdx + 1, lastRow - 1, 1).getValues();
  const rowByGuestId = {};
  for (let i = 0; i < idCol.length; i++) {
    const rowId = String(idCol[i][0] || '').trim();
    if (rowId && idSet.has(rowId)) rowByGuestId[rowId] = i + 2;
  }
  const missing = [];
  idSet.forEach(function(x) { if (rowByGuestId[x] == null) missing.push(x); });
  return { rows: rowByGuestId, headers: headers, missing: missing };
}

function bulkDelete(payload) {
  const sheet = getSheet(TABS.guests);
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const resolved = _bulkResolveRows(sheet, payload && payload.ids);
    const statusIdx = resolved.headers.indexOf('status');
    if (statusIdx === -1) throw new Error('status column missing on Guests sheet');
    const codeIdx = resolved.headers.indexOf('invitation_code');
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return { deleted: 0, missing: resolved.missing };

    // Batch write to the status column so K deletes = 1 setValues.
    const statusRange = sheet.getRange(2, statusIdx + 1, lastRow - 1, 1);
    const statusVals  = statusRange.getValues();
    // Read the invitation_code column in one shot so we can collect the
    // codes for RSVP cleanup without N per-row getValue()s.
    let codes = [];
    let codeVals = null;
    if (codeIdx > -1) codeVals = sheet.getRange(2, codeIdx + 1, lastRow - 1, 1).getValues();
    let updated = 0;
    Object.keys(resolved.rows).forEach(function(id) {
      const rowNum = resolved.rows[id];
      const i = rowNum - 2;
      if (String(statusVals[i][0] || '').toUpperCase() === 'DELETED') return;
      statusVals[i][0] = 'DELETED';
      updated++;
      if (codeVals) {
        const c = String(codeVals[i][0] || '').trim();
        if (c) codes.push(c);
      }
    });
    if (updated > 0) statusRange.setValues(statusVals);

    // Batched RSVP cleanup — mark every matching row in RSVPs_by_family and
    // RSVPs_by_event as DELETED in one setValues per tab instead of
    // per-code per-tab full reads.
    if (codes.length > 0) {
      const codeSet = new Set(codes.map(function(c) { return String(c).toUpperCase().trim(); }));
      // Runs inside the outer script lock held since the top of bulkDelete.
      [TABS.rsvpByFamily, TABS.rsvpByEvent].forEach(function(tabName) {
        try {
          const rSheet = getSheet(tabName);
          const rLastRow = rSheet.getLastRow();
          if (rLastRow < 2) return;
          const rHeaders = rSheet.getRange(1, 1, 1, rSheet.getLastColumn()).getValues()[0];
          const rCodeIdx   = rHeaders.indexOf('invitation_code');
          const rStatusIdx = rHeaders.indexOf('status');
          if (rCodeIdx === -1 || rStatusIdx === -1) return;
          const rCodeCol   = rSheet.getRange(2, rCodeIdx + 1, rLastRow - 1, 1).getValues();
          const rStatusRng = rSheet.getRange(2, rStatusIdx + 1, rLastRow - 1, 1);
          const rStatusVals = rStatusRng.getValues();
          let touched = false;
          for (let i = 0; i < rCodeCol.length; i++) {
            const c = String(rCodeCol[i][0] || '').toUpperCase().trim();
            if (!codeSet.has(c)) continue;
            if (String(rStatusVals[i][0] || '').toUpperCase() === 'DELETED') continue;
            rStatusVals[i][0] = 'DELETED';
            touched = true;
          }
          if (touched) rStatusRng.setValues(rStatusVals);
        } catch (e) { Logger.log('Bulk RSVP cleanup on ' + tabName + ' failed: ' + e.message); }
      });
    }
    return { deleted: updated, missing: resolved.missing };
  } finally { lock.releaseLock(); }
}

function bulkUpdate(payload) {
  const fieldsRaw = (payload && payload.fields) || {};
  const fields = {};
  BULK_ALLOWED_FIELDS.forEach(function(k) {
    if (Object.prototype.hasOwnProperty.call(fieldsRaw, k)) fields[k] = fieldsRaw[k];
  });
  const fieldKeys = Object.keys(fields);
  if (fieldKeys.length === 0) throw new Error('No allowed fields to update. Allowed: ' + BULK_ALLOWED_FIELDS.join(', '));

  const sheet = getSheet(TABS.guests);
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const resolved = _bulkResolveRows(sheet, payload && payload.ids);
    if (fieldKeys.indexOf('group') > -1 && resolved.headers.indexOf('group') < 0) {
      resolved.headers = _ensureGuestColumn(sheet, resolved.headers, 'group').headers;
    }
    const colIdx = {};
    fieldKeys.forEach(function(k) { colIdx[k] = resolved.headers.indexOf(k); });
    // Write each column in one setValues covering all affected rows.
    // We keep the rows contiguous per column by reading current values first,
    // patching just the target rows, then writing back the whole column slice.
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return { updated: 0, missing: resolved.missing };
    let updated = 0;
    fieldKeys.forEach(function(k) {
      const ci = colIdx[k];
      if (ci === -1) return;   // sheet doesn't have that column, skip silently
      const range = sheet.getRange(2, ci + 1, lastRow - 1, 1);
      const cur = range.getValues();
      const patched = cur.slice();
      const val = sanitizeForSheet(k === 'relationship' ? _canonRel(fields[k]) : fields[k]);
      Object.keys(resolved.rows).forEach(function(id) {
        const rowNum = resolved.rows[id];
        patched[rowNum - 2] = [val];
      });
      range.setValues(patched);
      updated += Object.keys(resolved.rows).length;
    });
    // Changing relationship can move a guest onto or off the bride's side,
    // which changes their Luncheon invitation.
    if (fieldKeys.indexOf('relationship') > -1) {
      _canonGuestSheet(sheet, new Set(Object.keys(resolved.rows)));
    }
    return { updated: Object.keys(resolved.rows).length, fieldCount: fieldKeys.length, missing: resolved.missing };
  } finally { lock.releaseLock(); }
}

function bulkMarkInviteSent(payload) {
  const clear = !!(payload && payload.clear);
  const sheet = getSheet(TABS.guests);
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const resolved = _bulkResolveRows(sheet, payload && payload.ids);
    // Hand-built sheets may not have this column yet — add it rather than fail.
    const sentIdx = _ensureGuestColumn(sheet, resolved.headers, 'invite_sent_at').idx;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return { updated: 0, missing: resolved.missing };
    const range = sheet.getRange(2, sentIdx + 1, lastRow - 1, 1);
    const cur = range.getValues();
    const patched = cur.slice();
    const stamp = clear ? '' : new Date().toISOString();
    Object.keys(resolved.rows).forEach(function(id) {
      patched[resolved.rows[id] - 2] = [stamp];
    });
    range.setValues(patched);
    return { updated: Object.keys(resolved.rows).length, cleared: clear, missing: resolved.missing };
  } finally { lock.releaseLock(); }
}

// Admin utility: mark one specific submission row (identified by invitation
// code + timestamp) as DELETED in RSVPs_by_family AND matching rows in
// RSVPs_by_event. Used by the duplicate resolver in the RSVP-status view so
// admins don't have to hand-edit the sheet.
function deleteRSVPSubmission(payload) {
  const code = String((payload && payload.code) || '').toUpperCase().trim();
  const ts   = String((payload && payload.timestamp) || '').trim();
  if (!code || !ts) throw new Error('code and timestamp required.');

  function markSheet(tabName) {
    const sheet = getSheet(tabName);
    if (sheet.getLastRow() < 2) return 0;
    const lastCol = sheet.getLastColumn();
    const lastRow = sheet.getLastRow();
    const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
    const codeIdx   = headers.indexOf('invitation_code');
    const tsIdx     = headers.indexOf('timestamp');
    const statusIdx = headers.indexOf('status');
    if (codeIdx === -1 || tsIdx === -1 || statusIdx === -1) return 0;
    const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
    // Compare timestamps as ISO strings — client sends what it received
    // from the server originally so string equality works for both real
    // ISO strings and Sheets-stored Date objects (Date.toString differs
    // from ISO, so fall back to comparing as Date-ms if the raw string
    // match misses).
    const targetMs = Date.parse(ts);
    const statusCol = sheet.getRange(2, statusIdx + 1, lastRow - 1, 1);
    const statusVals = statusCol.getValues();
    let updated = 0;
    for (let i = 0; i < data.length; i++) {
      if (String(data[i][codeIdx] || '').toUpperCase().trim() !== code) continue;
      if (String(statusVals[i][0] || '').toUpperCase() === 'DELETED') continue;
      const rowTs = data[i][tsIdx];
      const rowStr = String(rowTs || '').trim();
      const rowMs  = rowTs instanceof Date ? rowTs.getTime() : Date.parse(rowStr);
      if (rowStr === ts || (isFinite(targetMs) && isFinite(rowMs) && rowMs === targetMs)) {
        statusVals[i][0] = 'DELETED';
        updated++;
      }
    }
    if (updated > 0) statusCol.setValues(statusVals);
    return updated;
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const famDeleted = markSheet(TABS.rsvpByFamily);
    const evtDeleted = markSheet(TABS.rsvpByEvent);
    return { rowsDeleted: famDeleted + evtDeleted, byFamily: famDeleted, byEvent: evtDeleted };
  } finally { lock.releaseLock(); }
}

// Admin utility: return a freshly-generated unique code for the add-guest modal.
function generateCode() {
  return { code: generateUniqueCode() };
}

// Admin utility: stamp invite_sent_at with the current ISO timestamp for the
// given guest id. Clients call this after opening the WhatsApp deep link so
// the admin list can distinguish "sent" from "unsent". Pass `clear: true` to
// reset the timestamp (e.g. to resend from scratch).
// Hot path during invite season — called once per guest, ~700 times in a
// send session. Two things keep it cheap:
//   * findRowById reads only the id column (not the full 700×24 grid).
//   * It is deliberately NOT in MUTATING_ACTIONS, so it does not flush the
//     admin caches (bootstrap slices, stats, duplicates, submittedCodes) on
//     every send. The admin client patches invite_sent_at optimistically,
//     so the only visible effect is that a full page reload within the
//     30s cache TTL may briefly show the pre-send timestamp for that guest.
// Locked because bulkUpdate / bulkDelete write whole column slices and a
// setValue landing between their read and write would be clobbered.
// Also records reminders (column reminder_sent_at) — same idea: the date a
// WhatsApp reminder was opened, so the queue moves on and other devices see it.
function markInviteSent(guestId, clear, column) {
  if (!guestId) throw new Error('guestId required');
  const col = (column === 'reminder_sent_at' || column === 'details_sent_at' || column === 'travel_msg_sent_at') ? column : 'invite_sent_at';
  const sheet = getSheet(TABS.guests);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    // Hand-built sheets may not have this column yet. Previously this threw,
    // and the admin's Send flow swallowed the error — so every WhatsApp send
    // silently failed to mark the guest as sent. Add the column instead.
    const sentCol = _ensureGuestColumn(sheet, headers, col).idx;
    const rowNum = findRowById(sheet, guestId);
    if (rowNum === -1) throw new Error('Guest not found: ' + guestId);
    const ts = clear ? '' : new Date().toISOString();
    sheet.getRange(rowNum, sentCol + 1).setValue(ts);
    _patchCachedBootstrapSent(guestId, ts, col);
    const out = { ok: true, guestId: guestId };
    out[col] = ts;
    return out;
  } finally {
    lock.releaseLock();
  }
}

// ── submitRSVP ────────────────────────────────────────────
// ── submitRSVP: instant acceptance ────────────────────────
// Writing a reply to the sheet takes 2–3 s and replies are written one at
// a time (so duplicates can't slip in). In a burst that queued guests for
// up to a minute. Now, when the background trigger is installed:
//   1. Run every check the write does — name + code, deadline, seats,
//      reserved names, not already replied (sheet or held).
//   2. Hold the reply in Script Properties under one key per guest (a
//      double-send just overwrites the same key) and answer at once.
//   3. processPendingRSVPs (run every minute by the trigger) writes held
//      replies with _commitRSVP — the original write, duplicate checks
//      and all — then the alert/confirmation emails go out as before.
// A held reply counts as "already received" for sign-in and re-sends.
// Without the trigger it writes straight away, as before.
const PENDING_RSVP_PREFIX = 'PENDING_RSVP|';
const PENDING_RSVP_DEAD_KEY = 'PENDING_RSVP_DEAD';
function _pendingKey(code, name) {
  return PENDING_RSVP_PREFIX + String(code || '').toUpperCase().trim() + '|' + normaliseName(name);
}
function _readPending(code, name) {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(_pendingKey(code, name));
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}
// Clear held replies for one code (or all of them when code is omitted).
function _clearPendingRSVPs(code) {
  const props = PropertiesService.getScriptProperties();
  const prefix = PENDING_RSVP_PREFIX + (code ? String(code).toUpperCase().trim() + '|' : '');
  let n = 0;
  Object.keys(props.getProperties()).forEach(function(k) {
    if (k.indexOf(prefix) === 0) { props.deleteProperty(k); n++; }
  });
  return n;
}

function submitRSVP(payload) {
  if (!_notificationTriggerInstalled()) return _commitRSVP(payload);

  if (RSVP_DEADLINE && new Date() >= new Date(RSVP_DEADLINE)) {
    throw userError('The RSVP deadline has passed. Please contact us directly if you need to update your response.');
  }
  const normCode = String(payload.invitationCode || '').toUpperCase().trim();
  if (!validateCodeFormat(normCode)) throw userError('No matching guest found. Please check your name and code.');
  const submissionName = payload.submissionName;
  if (!submissionName) throw userError('Submission name is required.');
  const events = (payload.events || []).filter(ev => ev && EVENT_IDS.includes(ev.id));
  if (events.length === 0) throw userError('No valid events in submission.');

  const guests = (getGuestsCached() || []).filter(g => String(g.status || '').toUpperCase() !== 'DELETED');
  const guestRecord = guests.find(g =>
    String(g.invitation_code || '').toUpperCase().trim() === normCode &&
    normaliseName(g.first_name + ' ' + g.last_name) === normaliseName(submissionName));
  if (!guestRecord) throw userError('Submission name does not match any guest with this invitation code.');

  const activeEvents = getEvents();
  events.forEach(ev => {
    const canonical = activeEvents.find(e => e.id === ev.id);
    if (canonical) ev.name = canonical.name;
  });
  _checkRSVPEvents(events, guestRecord);

  if (_readPending(normCode, submissionName) || getExistingRSVP(normCode, submissionName, true, true)) {
    throw userError('An RSVP has already been received for this name and invitation code. ' +
      'Please contact the wedding team if you need to make any changes.');
  }
  const held = Object.assign({}, payload, { invitationCode: normCode, events: events });
  PropertiesService.getScriptProperties().setProperty(_pendingKey(normCode, submissionName),
    JSON.stringify({ payload: held, acceptedAt: new Date().toISOString(), attempts: 0 }));
  return { submitted: true, queued: true };
}

// Write held replies to the sheet. Called at the start of every
// processNotificationQueue run (every minute). Stops after ~4 min so a big
// backlog spreads over a few runs instead of hitting the 6-min limit.
function processPendingRSVPs() {
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  const keys = Object.keys(all).filter(k => k.indexOf(PENDING_RSVP_PREFIX) === 0);
  if (!keys.length) return 0;
  keys.sort(function(a, b) {             // oldest first
    try { return String(JSON.parse(all[a]).acceptedAt).localeCompare(String(JSON.parse(all[b]).acceptedAt)); }
    catch (e) { return 0; }
  });
  const started = Date.now();
  let written = 0;
  for (let i = 0; i < keys.length; i++) {
    if (Date.now() - started > 4 * 60 * 1000) break;
    const k = keys[i];
    let item;
    try { item = JSON.parse(all[k]); } catch (e) { props.deleteProperty(k); continue; }
    try {
      _commitRSVP(item.payload, true);
      props.deleteProperty(k);
      written++;
    } catch (e) {
      if (/already been received/i.test(String(e && e.message))) { props.deleteProperty(k); continue; }
      item.attempts = (Number(item.attempts) || 0) + 1;
      item.lastError = String(e && e.message || e);
      if (item.attempts >= 10) {
        let dead = [];
        try { dead = JSON.parse(props.getProperty(PENDING_RSVP_DEAD_KEY) || '[]'); } catch (x) {}
        dead.push(item);
        props.setProperty(PENDING_RSVP_DEAD_KEY, JSON.stringify(dead.slice(-100)));
        props.deleteProperty(k);
        Logger.log('processPendingRSVPs: gave up on a held reply after 10 tries: ' + item.lastError);
      } else {
        props.setProperty(k, JSON.stringify(item));
      }
    }
  }
  if (written) Logger.log('processPendingRSVPs: wrote ' + written + ' held repl' + (written === 1 ? 'y' : 'ies') + '.');
  return written;
}

// Check and tidy a reply's events against the guest's invitation, in place:
// drops events they aren't invited to (0 seats), keeps reserved-seat events
// to the names on the list (no swaps), and clamps seat counts. Throws a
// guest-friendly error if nothing valid is left. Shared by the instant
// acceptance step and the background write, so both apply the same rules.
function _checkRSVPEvents(events, guestRecord) {
  if (!guestRecord) return;
  // Events set to 0 seats aren't on this invitation — drop them so no
  // Yes/No row is recorded for them.
  for (let i = events.length - 1; i >= 0; i--) {
    if (!_eventAllocation(guestRecord, events[i].id).invited) events.splice(i, 1);
  }
  if (events.length === 0) throw userError('No valid events in submission.');
  events.forEach(ev => {
    if (!ev.attending) {
      ev.names = [];
      return;
    }
    // Reserved seats: only names on the invitation list are accepted
    // (no swaps). Store the canonical spelling from the list, and the
    // seat count is simply how many were ticked.
    const alloc = _eventAllocation(guestRecord, ev.id);
    const reserved = alloc.names;
    if (reserved.length) {
      const byKey = {};
      reserved.forEach(n => { byKey[normaliseName(n)] = n; });
      const picked = [];
      (Array.isArray(ev.names) ? ev.names : []).forEach(n => {
        const canon = byKey[normaliseName(String(n || ''))];
        if (canon && picked.indexOf(canon) === -1) picked.push(canon);
      });
      if (!picked.length) {
        throw userError('Please tick who from your invitation is attending ' + (ev.name || 'this event') + '.');
      }
      ev.names = picked;
      ev.guests = picked.length;
      return;
    }
    const maxGuests = alloc.guests;
    const effectiveMax = maxGuests === 0 ? 1 : maxGuests;
    ev.guests = Math.min(Math.max(0, Number(ev.guests) || 0), effectiveMax);
    ev.names = (Array.isArray(ev.names) ? ev.names : [])
      .slice(0, ev.guests)
      .map(n => String(n || '').replace(/\|/g, '').trim().slice(0, 100));
  });
}

function _commitRSVP(payload, fromHold) {
  // Check deadline (a reply accepted before the deadline is still written
  // if the background write happens just after it)
  if (RSVP_DEADLINE && !fromHold) {
    const now      = new Date();
    const deadline = new Date(RSVP_DEADLINE);
    if (now >= deadline) {
      throw userError(
        'The RSVP deadline has passed. Please contact us directly if you need to update your response.'
      );
    }
  }

  const normCode = String(payload.invitationCode || '').toUpperCase().trim();
  // Security finding #5: reject malformed codes BEFORE any sheet access so a
  // spray of junk codes costs a regex, not a 700-row read each.
  if (!validateCodeFormat(normCode)) {
    throw userError('No matching guest found. Please check your name and code.');
  }
  const { submissionName, submittedAt } = payload;
  const events = (payload.events || []).filter(ev => ev && EVENT_IDS.includes(ev.id));
  if (events.length === 0) throw userError('No valid events in submission.');
  if (!submissionName) throw userError('Submission name is required.');
  const invitationCode = normCode;
  const ts = new Date().toISOString();

  // Validate submissionName matches a real guest for this invitation code
  // Security finding #5: chunked-cache read, not a fresh full-sheet scan per
  // public request. getGuestsCached includes DELETED rows so filter here.
  const guestsForValidation = (getGuestsCached() || [])
    .filter(g => String(g.status || '').toUpperCase() !== 'DELETED');
  const nameMatchesCode = guestsForValidation.some(g =>
    String(g.invitation_code || '').toUpperCase().trim() === invitationCode &&
    normaliseName(g.first_name + ' ' + g.last_name) === normaliseName(submissionName)
  );
  if (!nameMatchesCode) {
    throw userError('Submission name does not match any guest with this invitation code.');
  }

  // Replace client-supplied event names with canonical server-side values
  const activeEvents = getEvents();
  events.forEach(ev => {
    const canonical = activeEvents.find(e => e.id === ev.id);
    if (canonical) ev.name = canonical.name;
  });

  // Use script lock for atomicity — duplicate check + write must be inside lock
  const lock = LockService.getScriptLock();
  try {
    // Replies are saved one at a time (so duplicates can't slip in). In a
    // burst — everyone replying after the invites go out — later ones queue
    // behind earlier ones; wait up to 28 s rather than failing at 15 s. The
    // guest page allows 35 s and checks whether the reply landed before it
    // ever shows an error.
    lock.waitLock(28000);
  } catch (lockErr) {
    // Guests should never see Apps Script's raw "Lock timeout: another
    // process was holding the lock" text. This fires when an admin is
    // mid bulk-import (30s lock) — tell them to try again in a moment.
    throw userError('We’re updating the guest list right now — please try again in a moment.');
  }
  try {
    // ── Duplicate check — name + code (inside lock to prevent race).
    // strict:true so a sheet-read hiccup surfaces as a "try again" error
    // instead of silently returning null (which would let a duplicate row
    // through).
    const existing = getExistingRSVP(normCode, payload.submissionName, true, true);
    if (existing) {
      throw userError(
        'An RSVP has already been received for this name and invitation code. ' +
        'Please contact the wedding team if you need to make any changes.'
      );
    }

    // ── Server-side allocation validation ─────────────────
    // Reuse the guest list we already read for name validation — the sheet
    // hasn't been mutated by anyone else (we're inside the script lock) so
    // a second full read here would be redundant.
    // Same match as sign-in (code AND name). Matching on code alone could
    // pick a different row that shares the code (e.g. a duplicate or old
    // test row) and reject the reply with "No valid events".
    const guestRecord = guestsForValidation.find(g =>
      String(g.invitation_code || '').toUpperCase().trim() === invitationCode &&
      normaliseName(g.first_name + ' ' + g.last_name) === normaliseName(submissionName)
    ) || guestsForValidation.find(g =>
      String(g.invitation_code || '').toUpperCase().trim() === invitationCode
    );
    _checkRSVPEvents(events, guestRecord);

    // RSVPs_by_event (tall) — build all N event rows then flush in one write
    const byEventSheet = getSheet(TABS.rsvpByEvent);
    const byEventExpectedHeaders = [
      'timestamp','submission_name','invitation_code',
      'event_id','event_name','attending','guests','notes','guest_names','status'
    ];
    if (byEventSheet.getLastRow() < 1) {
      byEventSheet.appendRow(byEventExpectedHeaders);
    } else {
      const existingHeaders = byEventSheet.getRange(1, 1, 1, byEventSheet.getLastColumn()).getValues()[0];
      const missingCols = byEventExpectedHeaders.filter(h => !existingHeaders.includes(h));
      if (missingCols.length > 0) {
        byEventSheet.getRange(1, existingHeaders.length + 1, 1, missingCols.length).setValues([missingCols]);
      }
    }
    const byEventHeaders = byEventSheet.getRange(1, 1, 1, byEventSheet.getLastColumn()).getValues()[0];
    const byEventRows = events.map(ev => {
      const row = new Array(byEventHeaders.length).fill('');
      const s = (col, val) => { const i = byEventHeaders.indexOf(col); if (i > -1) row[i] = val; };
      s('timestamp',       ts);
      s('submission_name', sanitizeForSheet(submissionName));
      s('invitation_code', invitationCode);
      s('event_id',        ev.id);
      s('event_name',      ev.name);
      s('attending',       ev.attending ? 'Yes' : 'No');
      s('guests',          ev.attending ? (ev.guests || 0) : 0);
      s('notes',           sanitizeForSheet(String(ev.notes || '').slice(0, 500)));
      s('guest_names',     sanitizeForSheet((ev.names || []).join('|')));
      return row;
    });
    if (byEventRows.length > 0) {
      const startRow = byEventSheet.getLastRow() + 1;
      byEventSheet.getRange(startRow, 1, byEventRows.length, byEventHeaders.length)
        .setValues(byEventRows);
    }

    // RSVPs_by_family (wide)
    const byFamilySheet = getSheet(TABS.rsvpByFamily);
    let headers;
    if (byFamilySheet.getLastRow() < 1) {
      headers = ['timestamp','submission_name','invitation_code','status'];
      events.forEach(ev => {
        headers.push(
          ev.id + ' Attending', ev.id + ' Guests',
          ev.id + ' Notes', ev.id + ' Names'
        );
      });
      byFamilySheet.appendRow(headers);
    } else {
      headers = byFamilySheet
        .getRange(1, 1, 1, byFamilySheet.getLastColumn())
        .getValues()[0];
      // Ensure status column exists
      if (!headers.includes('status')) {
        byFamilySheet.getRange(1, headers.length + 1).setValue('status');
        headers.push('status');
      }
      // Batch-collect new columns, then write them all at once
      const newCols = [];
      events.forEach(ev => {
        [' Attending',' Guests',' Notes',' Names'].forEach(suffix => {
          const col = ev.id + suffix;
          if (!headers.includes(col) && newCols.indexOf(col) === -1) {
            newCols.push(col);
          }
        });
      });
      if (newCols.length > 0) {
        byFamilySheet.getRange(1, headers.length + 1, 1, newCols.length)
          .setValues([newCols]);
        headers = headers.concat(newCols);
      }
    }

    const row = new Array(headers.length).fill('');
    row[headers.indexOf('timestamp')]       = ts;
    row[headers.indexOf('submission_name')] = sanitizeForSheet(submissionName);
    row[headers.indexOf('invitation_code')] = invitationCode;
    events.forEach(ev => {
      const a  = headers.indexOf(ev.id + ' Attending');
      const g  = headers.indexOf(ev.id + ' Guests');
      const n  = headers.indexOf(ev.id + ' Notes');
      const nm = headers.indexOf(ev.id + ' Names');
      if (a  > -1) row[a]  = ev.attending ? 'Yes' : 'No';
      if (g  > -1) row[g]  = ev.attending ? (ev.guests || 0) : 0;
      if (n  > -1) row[n]  = sanitizeForSheet(String(ev.notes || '').slice(0, 500));
      if (nm > -1) row[nm] = sanitizeForSheet((ev.names || []).join('|'));
    });
    byFamilySheet.appendRow(row);

    // ── Piggybacked contact update ────────────────────────
    // If the guest just captured their email/whatsapp on the pre-RSVP
    // screen, save one round-trip by writing them to the guest row here
    // (same lock, same request). We already have guestRecord from the
    // allocation-validation lookup above.
    const emailIn = (payload.email || '').trim();
    const phoneIn = (payload.whatsapp || '').trim();
    if (guestRecord && (emailIn || phoneIn)) {
      try {
        const gSheet   = getSheet(TABS.guests);
        const gHeaders = gSheet.getRange(1, 1, 1, gSheet.getLastColumn()).getValues()[0];
        const gRow     = findRowById(gSheet, guestRecord.id);
        if (gRow !== -1) {
          const emailIdx = gHeaders.indexOf('email');
          const phoneIdx = gHeaders.indexOf('phone');
          if (emailIn && emailIdx > -1 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailIn)) {
            gSheet.getRange(gRow, emailIdx + 1).setValue(sanitizeForSheet(emailIn));
          }
          if (phoneIn && phoneIdx > -1) {
            gSheet.getRange(gRow, phoneIdx + 1).setValue(sanitizeForSheet(phoneIn));
          }
        }
      } catch (contactErr) {
        // Contact-save failure shouldn't fail the whole RSVP — log and move on.
        Logger.log('Piggybacked contact save failed: ' + contactErr.message);
      }
    }
  } finally {
    lock.releaseLock();
  }

  // Email notifications — enqueue for a background trigger so the guest
  // gets an immediate response instead of waiting for MailApp round-trips.
  // A time-driven trigger installed via installNotificationTrigger() drains
  // the queue every minute. If no trigger is installed, notifications are
  // sent inline (previous behaviour) so nothing is lost on first setup.
  const guestEmailLookup = guestsForValidation.find(g =>
    String(g.invitation_code || '').toUpperCase().trim() === invitationCode &&
    normaliseName(g.first_name + ' ' + g.last_name) === normaliseName(submissionName)
  );
  // Security finding #4: the confirmation goes to the address ALREADY ON
  // THE SHEET when one exists. The piggybacked payload.email is only used
  // for first-time entrants (stored address blank). Otherwise anyone holding
  // a code + name could redirect a real guest's confirmation to themselves.
  const storedEmail = String((guestEmailLookup ? guestEmailLookup.email : '') || '').trim();
  const guestEmailAddr = storedEmail || String(payload.email || '').trim();
  const validGuestEmail = guestEmailAddr && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmailAddr);

  // Enqueue for the background trigger. If the enqueue can't get the lock
  // (returns false) we fall back to sending inline — a slower response for
  // this one guest is far better than silently dropping their confirmation.
  let queued = false;
  if (payload.adminEntry) {
    // Recorded by the couple in the admin — nobody needs an email about it.
    try { bumpAdminCacheVersion(); } catch (e) {}
    return { submitted: true };
  }
  if (_notificationTriggerInstalled()) {
    queued = _enqueueNotification({ payload: payload, guestEmail: validGuestEmail ? guestEmailAddr : '' });
  }
  if (!queued) {
    try { sendRSVPNotification(payload); }
    catch (emailErr) { Logger.log('Admin notification failed: ' + emailErr.message); }
    if (validGuestEmail) {
      try { sendGuestConfirmationEmail(payload, guestEmailAddr); }
      catch (confErr) { Logger.log('Guest confirmation email failed: ' + confErr.message); }
    }
  }

  try { bumpAdminCacheVersion(); } catch (e) {}   // the sheet changed
  return { submitted: true };
}

// ── Deferred email queue ────────────────────────────────
// Three ScriptProperties keys:
//   RSVP_EMAIL_QUEUE     — pending items, appended by submitRSVP
//   RSVP_EMAIL_INFLIGHT  — the batch a trigger run has claimed but not yet
//                          finished. Survives a crashed run so the next run
//                          can re-queue it instead of losing it.
//   RSVP_EMAIL_DEAD      — items that failed twice. Never retried
//                          automatically; inspect via Project Settings →
//                          Script Properties and clear manually.
const NOTIFICATION_QUEUE_KEY    = 'RSVP_EMAIL_QUEUE';
const NOTIFICATION_INFLIGHT_KEY = 'RSVP_EMAIL_INFLIGHT';
const NOTIFICATION_DEAD_KEY     = 'RSVP_EMAIL_DEAD';
const NOTIFICATION_TRIGGER_HANDLER = 'processNotificationQueue';

// Called on every RSVP submit; getProjectTriggers() is a slow round-trip,
// so remember the answer (10 min if installed, 1 min if not, so installing
// it takes effect quickly).
function _notificationTriggerInstalled() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('notif_trigger_installed');
  if (hit === '1') return true;
  if (hit === '0') return false;
  let installed = false;
  try {
    installed = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === NOTIFICATION_TRIGGER_HANDLER);
  } catch (e) { installed = false; }
  try { cache.put('notif_trigger_installed', installed ? '1' : '0', installed ? 600 : 60); } catch (e) {}
  return installed;
}

function _readJsonProp(props, key) {
  try {
    const v = JSON.parse(props.getProperty(key) || '[]');
    return Array.isArray(v) ? v : [];
  } catch (e) { return []; }
}

// Returns true if the item was queued, false if the lock couldn't be
// acquired — the caller must then send inline. Never writes the queue
// property without holding the lock: an unguarded read-modify-write here
// would drop a concurrent guest's confirmation.
// ── RSVP emails: one stored item each, hourly digest, daily-limit aware ──
// A free Gmail account can email ~100 recipients a day from Apps Script.
// One alert per reply (× every NOTIFICATION_EMAIL address) plus a guest
// confirmation would run out after a few dozen replies and the rest would
// fail. So:
//   • each reply is stored as its own Script Property (NOTIFY|…) — the old
//     single JSON queue overflowed the 9 KB-per-property limit at ~8 items;
//   • the couple get ONE digest email listing new replies, at most every
//     RSVP_DIGEST_EVERY_MIN minutes (default 60) during RSVP_DIGEST_HOURS
//     (default 8-21, Kenya time), and only when there's something new;
//   • guest confirmations go out while today's allowance lasts; the rest
//     wait (never lost) and go out once the allowance resets.
const NOTIFY_PREFIX = 'NOTIFY|';
const DIGEST_PREFIX = 'DIGEST|';
const DIGEST_LAST_KEY = 'RSVP_DIGEST_LAST';
const EMAIL_DEAD_KEY = 'RSVP_EMAIL_DEAD';
const DIGEST_TZ = 'Africa/Nairobi';

function _compactPayload(p) {
  return {
    submissionName: String(p.submissionName || '').slice(0, 120),
    invitationCode: String(p.invitationCode || '').toUpperCase().trim(),
    submittedAt: p.submittedAt || new Date().toISOString(),
    events: (p.events || []).map(function(ev) {
      return { id: ev.id, name: ev.name, attending: !!ev.attending, guests: ev.attending ? Number(ev.guests) || 0 : 0,
        names: ev.attending ? (ev.names || []).filter(Boolean).slice(0, 30) : [], notes: String(ev.notes || '').slice(0, 300) };
    }),
  };
}
function _uniqueKey(prefix) {
  return prefix + Date.now() + '|' + Math.random().toString(36).slice(2, 8);
}
function _keysWithPrefix(all, prefix) {
  return Object.keys(all).filter(function(k) { return k.indexOf(prefix) === 0; }).sort();
}

function _enqueueNotification(item) {
  try {
    PropertiesService.getScriptProperties().setProperty(_uniqueKey(NOTIFY_PREFIX),
      JSON.stringify({ p: _compactPayload(item.payload), e: item.guestEmail || '', a: 0 }));
    return true;
  } catch (e) {
    Logger.log('_enqueueNotification failed: ' + e.message);
    return false;
  }
}

function _remainingEmailQuota() {
  try { return MailApp.getRemainingDailyQuota(); } catch (e) { return 0; }
}
function _notificationRecipientCount() {
  return NOTIFICATION_EMAIL ? NOTIFICATION_EMAIL.split(',').filter(Boolean).length : 0;
}
function _digestSettings() {
  const props = PropertiesService.getScriptProperties();
  const hours = String(props.getProperty('RSVP_DIGEST_HOURS') || '8-21').split('-').map(Number);
  const every = Number(props.getProperty('RSVP_DIGEST_EVERY_MIN')) || 60;
  return { from: isNaN(hours[0]) ? 8 : hours[0], to: isNaN(hours[1]) ? 21 : hours[1], everyMin: every };
}

// Old single-property queues (from before this change) → one item each.
function _migrateLegacyEmailQueue(props) {
  ['RSVP_EMAIL_QUEUE', 'RSVP_EMAIL_INFLIGHT'].forEach(function(key) {
    const raw = props.getProperty(key);
    if (!raw) return;
    let list = [];
    try { list = JSON.parse(raw) || []; } catch (e) {}
    list.forEach(function(it) {
      if (it && it.payload) _enqueueNotification({ payload: it.payload, guestEmail: it.guestEmail });
    });
    props.deleteProperty(key);
  });
}

// Time-driven trigger handler (every minute).
function processNotificationQueue() {
  // Held replies first, so their emails are queued in this same run.
  try { processPendingRSVPs(); } catch (e) { Logger.log('processPendingRSVPs failed: ' + e.message); }
  // Have the admin's guest list ready before anyone opens it.
  try { warmAdminCache(); } catch (e) { Logger.log('warmAdminCache failed: ' + e.message); }
  // Sending emails can take minutes. It used to hold the script lock the
  // whole time, so admin saves and CSV uploads (which need that lock) timed
  // out. The email queue only touches its own Script Properties, so a
  // lighter "already running" marker is enough to stop two runs overlapping.
  const cache = CacheService.getScriptCache();
  const RUN_KEY = 'notify_queue_running';
  const running = Number(cache.get(RUN_KEY) || 0);
  if (running && Date.now() - running < 5 * 60 * 1000) return;
  const runMark = String(Date.now());
  cache.put(RUN_KEY, runMark, 360);
  try {
    const props = PropertiesService.getScriptProperties();
    _migrateLegacyEmailQueue(props);
    const started = Date.now();
    const recipients = _notificationRecipientCount();
    let quota = _remainingEmailQuota();
    const all = props.getProperties();

    // 1. Each new reply: add a digest line, then send the guest's
    //    confirmation if today's allowance allows (keeping enough back for
    //    the next digest).
    _keysWithPrefix(all, NOTIFY_PREFIX).forEach(function(k) {
      if (Date.now() - started > 4 * 60 * 1000) return;
      let item;
      try { item = JSON.parse(all[k]); } catch (e) { props.deleteProperty(k); return; }
      if (!item.d) {
        if (recipients) props.setProperty(_uniqueKey(DIGEST_PREFIX), JSON.stringify(item.p));
        item.d = 1;
      }
      if (!item.e || !GUEST_EMAIL_ENABLED) { props.deleteProperty(k); return; }
      if (quota <= recipients) { props.setProperty(k, JSON.stringify(item)); return; }   // wait for tomorrow
      try {
        sendGuestConfirmationEmail(item.p, item.e);
        quota--;
        props.deleteProperty(k);
      } catch (e) {
        item.a = (Number(item.a) || 0) + 1;
        if (item.a >= 3) {
          let dead = [];
          try { dead = JSON.parse(props.getProperty(EMAIL_DEAD_KEY) || '[]'); } catch (x) {}
          dead.push({ code: item.p.invitationCode, email: item.e, error: String(e.message || e) });
          props.setProperty(EMAIL_DEAD_KEY, JSON.stringify(dead.slice(-50)));
          props.deleteProperty(k);
          Logger.log('Guest confirmation gave up after 3 tries: ' + e.message);
        } else {
          props.setProperty(k, JSON.stringify(item));
        }
      }
    });

    // 2. The couple's digest.
    _maybeSendDigest(props, recipients, quota);
  } finally {
    try { if (cache.get(RUN_KEY) === runMark) cache.remove(RUN_KEY); } catch (e) {}
  }
}

function _maybeSendDigest(props, recipients, quota, force) {
  if (!recipients) return false;
  const all = props.getProperties();
  const keys = _keysWithPrefix(all, DIGEST_PREFIX);
  if (!keys.length) return false;
  const cfg = _digestSettings();
  const hour = Number(Utilities.formatDate(new Date(), DIGEST_TZ, 'H'));
  const last = Number(props.getProperty(DIGEST_LAST_KEY)) || 0;
  const due = Date.now() - last >= cfg.everyMin * 60 * 1000;
  const inHours = hour >= cfg.from && hour <= cfg.to;
  if (!force && (!inHours || (!due && keys.length < 40))) return false;   // a big pile goes out early
  if (quota < recipients) return false;
  const entries = keys.slice(0, 80).map(function(k) { try { return JSON.parse(all[k]); } catch (e) { return null; } }).filter(Boolean);
  sendRSVPDigest(entries);
  keys.slice(0, 80).forEach(function(k) { props.deleteProperty(k); });
  props.setProperty(DIGEST_LAST_KEY, String(Date.now()));
  return true;
}

// One email listing every reply since the last digest.
function sendRSVPDigest(entries) {
  if (!NOTIFICATION_EMAIL || !entries.length) return;
  const relByCode = {};
  try {
    (getGuestsCached() || []).forEach(function(g) {
      relByCode[String(g.invitation_code || '').toUpperCase().trim()] = _canonRel(g.relationship);
    });
  } catch (e) {}
  let yes = 0, no = 0, people = 0;
  const blocks = entries.map(function(p) {
    const lines = (p.events || []).map(function(ev) {
      if (ev.attending) {
        yes++; people += Number(ev.guests) || 0;
        return '    ' + ev.name + ': YES — ' + (ev.guests || 0) + (ev.names && ev.names.length ? ' (' + ev.names.join(', ') + ')' : '') +
          (ev.notes ? '\n      Note: ' + ev.notes : '');
      }
      no++;
      return '    ' + ev.name + ': No' + (ev.notes ? '\n      Note: ' + ev.notes : '');
    }).join('\n');
    let when = '';
    try { when = Utilities.formatDate(new Date(p.submittedAt), DIGEST_TZ, 'EEE d MMM, HH:mm'); } catch (e) {}
    const rel = relByCode[p.invitationCode] || '';
    return '• ' + p.submissionName + (rel ? ' — ' + rel : '') + ' · ' + p.invitationCode + (when ? ' · ' + when : '') + '\n' + lines;
  });
  const n = entries.length;
  const subject = n + ' new RSVP' + (n === 1 ? '' : 's') + ' — Jaini & Shanay';
  const body = n + ' new repl' + (n === 1 ? 'y' : 'ies') + ' since the last update.\n\n' +
    blocks.join('\n\n') + '\n\n' +
    'Open the admin for the full picture: ' + WEDDING_SITE_URL.replace(/\/?$/, '/') + 'admin.html';
  MailApp.sendEmail(NOTIFICATION_EMAIL, subject.replace(/[\r\n]/g, ''), body);
}

// Run from the editor to send the digest right now (ignores the hours).
function sendRSVPDigestNow() {
  const props = PropertiesService.getScriptProperties();
  const sent = _maybeSendDigest(props, _notificationRecipientCount(), _remainingEmailQuota(), true);
  Logger.log(sent ? 'Digest sent.' : 'Nothing to send (or no email allowance left today).');
  return sent;
}

// For the admin: how emails are doing today.
function getEmailStatus() {
  const all = PropertiesService.getScriptProperties().getProperties();
  let held = 0;
  _keysWithPrefix(all, NOTIFY_PREFIX).forEach(function(k) {
    try { const it = JSON.parse(all[k]); if (it.e && it.d) held++; } catch (e) {}
  });
  return { remainingToday: _remainingEmailQuota(), heldConfirmations: held, digestWaiting: _keysWithPrefix(all, DIGEST_PREFIX).length };
}

// Run once from the Apps Script editor to install a time-driven trigger that
// drains the RSVP email queue every minute. Idempotent — safe to re-run.
function installNotificationTrigger() {
  const existing = ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === NOTIFICATION_TRIGGER_HANDLER);
  existing.forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger(NOTIFICATION_TRIGGER_HANDLER).timeBased().everyMinutes(1).create();
  Logger.log('Installed notification trigger (every 1 min).');
}

function uninstallNotificationTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === NOTIFICATION_TRIGGER_HANDLER)
    .forEach(t => ScriptApp.deleteTrigger(t));
  Logger.log('Removed notification trigger.');
}

// ── updateRSVP ──────────────────────────────────────────
// Admin-only: correct a previously-submitted RSVP in place on the
// RSVPs_by_family sheet. Distinct from submitRSVP because:
//   - no deadline check (admins correct post-deadline too)
//   - no name validation against the guest list
//   - only touches the _by_family wide sheet — the _by_event append-only
//     log is intentionally left alone as a submission audit trail
//
// payload shape: {
//   invitationCode: 'XXXXX',
//   submissionName: 'Guest Name',   // used to disambiguate when multiple
//                                   // submissions exist for the same code
//   events: [{ id, attending: true|false, guests: N, notes? }]
// }
function updateRSVP(payload) {
  const code = String(payload && payload.invitationCode || '').toUpperCase().trim();
  const submissionName = String(payload && payload.submissionName || '').trim();
  const events = Array.isArray(payload && payload.events) ? payload.events : [];
  if (!code) throw new Error('invitationCode required');
  const validEvents = events.filter(ev => ev && EVENT_IDS.includes(ev.id));
  if (!validEvents.length) throw new Error('No valid events in update payload');

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = getSheet(TABS.rsvpByFamily);
    if (sheet.getLastRow() < 2) throw new Error('No RSVP rows to update');
    const data = sheet.getDataRange().getValues();
    const headers = data[0];
    const codeCol = headers.indexOf('invitation_code');
    const nameCol = headers.indexOf('submission_name');
    const statusCol = headers.indexOf('status');
    if (codeCol < 0 || nameCol < 0) throw new Error('RSVPs_by_family headers missing code/name columns');

    // Find the target row — match by code + (optional) submissionName,
    // skipping DELETED rows. If several match, pick the newest timestamp
    // (last one with matching code+name).
    let targetRow = -1;
    for (let r = 1; r < data.length; r++) {
      if (statusCol > -1 && String(data[r][statusCol] || '').toUpperCase() === 'DELETED') continue;
      if (String(data[r][codeCol] || '').toUpperCase().trim() !== code) continue;
      if (submissionName &&
          normaliseName(String(data[r][nameCol] || '')) !== normaliseName(submissionName)) continue;
      targetRow = r;  // keep iterating so the last match wins (newest if sheet is append-only)
    }
    if (targetRow < 0) throw new Error('RSVP row not found for ' + code + (submissionName ? ' · ' + submissionName : ''));

    const sheetRow = targetRow + 1; // convert 0-indexed array -> 1-indexed sheet
    // Batched write — patch the target row in-memory then write it back
    // in a single setValues call instead of N setValue calls per event.
    const range = sheet.getRange(sheetRow, 1, 1, headers.length);
    const row   = range.getValues()[0];
    validEvents.forEach(ev => {
      const attCol = headers.indexOf(ev.id + ' Attending');
      const gCol   = headers.indexOf(ev.id + ' Guests');
      const nCol   = headers.indexOf(ev.id + ' Notes');
      const attending = ev.attending ? 'Yes' : 'No';
      const guests = ev.attending ? (Number(ev.guests) || 0) : 0;
      if (attCol > -1) row[attCol] = attending;
      if (gCol   > -1) row[gCol]   = guests;
      if (nCol   > -1 && typeof ev.notes === 'string') {
        row[nCol] = sanitizeForSheet(ev.notes.slice(0, 500));
      }
    });
    range.setValues([row]);
    return { ok: true, updated: true, row: sheetRow };
  } finally {
    lock.releaseLock();
  }
}

// ── sendRSVPNotification ─────────────────────────────────
function sendRSVPNotification(payload) {
  if (!NOTIFICATION_EMAIL) return;

  const name = payload.submissionName || 'Unknown';
  const code = String(payload.invitationCode || '').toUpperCase().trim();
  const ts   = payload.submittedAt || new Date().toISOString();

  const eventLines = (payload.events || []).map(ev => {
    if (ev.attending) {
      let line = '  ' + ev.name + ': YES — ' + (ev.guests || 0) + ' guest(s)';
      const allNames = (ev.names || []).filter(Boolean);
      if (allNames.length) line += '\n    Names: ' + allNames.join(', ');
      return line;
    }
    return '  ' + ev.name + ': No';
  }).join('\n');

  // Relationship tells the couple at a glance whose side this is. Cached read
  // — this runs from the deferred queue, never on the guest's request path.
  let relationship = '';
  try {
    const g = (getGuestsCached() || []).find(function(x) {
      return String(x.invitation_code || '').toUpperCase().trim() === code;
    });
    relationship = g ? _canonRel(g.relationship) : '';
  } catch (e) { /* best-effort */ }

  const subject = 'New RSVP: ' + name.replace(/[\r\n]/g, '') + ' (' + code.replace(/[\r\n]/g, '') + ')';
  const body = 'A new RSVP has been submitted.\n\n' +
    'Name: ' + name + '\n' +
    (relationship ? 'Relationship: ' + relationship + '\n' : '') +
    'Invitation Code: ' + code + '\n' +
    'Submitted: ' + ts + '\n\n' +
    'Event Responses:\n' + eventLines + '\n\n' +
    'Open the admin: ' + WEDDING_SITE_URL.replace(/\/?$/, '/') + 'admin.html';

  MailApp.sendEmail(NOTIFICATION_EMAIL, subject, body);
}

// ── sendGuestConfirmationEmail ────────────────────────────
function sendGuestConfirmationEmail(payload, guestEmail) {
  if (!GUEST_EMAIL_ENABLED || !guestEmail) return;

  try {
    var submittedAt = '';
    try {
      submittedAt = new Date(payload.submittedAt).toLocaleString('en-GB', {
        day: 'numeric', month: 'long', year: 'numeric',
        hour: '2-digit', minute: '2-digit',
      });
    } catch (e) { submittedAt = payload.submittedAt; }

    var eventRowsHtml = (payload.events || []).map(function(ev) {
      var attending = ev.attending;
      var detail = attending
        ? ((ev.guests || 0) + ' guest' + ((ev.guests || 0) !== 1 ? 's' : ''))
        : 'Declined';
      var allNames = attending ? (ev.names || []).filter(Boolean) : [];
      var namesLine = allNames.length ? '<br><span style="font-size:.78rem;color:#6b5e53;">' + allNames.map(function(n) { return escapeHtml(n); }).join(', ') + '</span>' : '';
      var iconColor = attending ? '#2d4a3e' : '#8b2020';
      var icon      = attending ? '✓' : '✕';
      var bgColor   = attending ? '#f0f7f4' : '#fdf0f0';
      return '<tr>' +
        '<td style="padding:10px 16px;border-bottom:1px solid #f5e6da;">' +
          '<span style="font-size:1rem;margin-right:8px;">' + escapeHtml(ev.name) + '</span>' +
        '</td>' +
        '<td style="padding:10px 16px;border-bottom:1px solid #f5e6da;text-align:right;">' +
          '<span style="display:inline-block;padding:3px 10px;border-radius:12px;' +
            'background:' + bgColor + ';color:' + iconColor + ';' +
            'font-family:Georgia,serif;font-size:.85rem;">' +
            icon + ' ' + detail +
          '</span>' + namesLine +
        '</td>' +
      '</tr>';
    }).join('');

    var htmlBody = '<!DOCTYPE html><html><head><meta charset="UTF-8"/>' +
      '<meta name="viewport" content="width=device-width,initial-scale=1.0"/>' +
      '</head><body style="margin:0;padding:0;background:#f5e6da;font-family:Georgia,serif;">' +
      '<div style="max-width:560px;margin:0 auto;background:#fff;">' +

        // Header
        '<div style="background:#6b2737;padding:32px 24px;text-align:center;">' +
          '<p style="margin:0 0 4px;font-family:Georgia,serif;font-size:.72rem;' +
            'letter-spacing:.3em;color:#e8c87a;text-transform:uppercase;">You are invited to</p>' +
          '<h1 style="margin:0;font-family:Georgia,serif;font-style:italic;font-weight:300;' +
            'font-size:2.2rem;color:#fff;line-height:1.1;">Jaini &amp; Shanay\'s Wedding</h1>' +
          '<p style="margin:8px 0 0;font-family:Georgia,serif;font-size:.85rem;' +
            'color:rgba(255,255,255,.6);letter-spacing:.1em;">28th December 2026</p>' +
        '</div>' +

        // Body
        '<div style="padding:32px 24px;">' +
          '<p style="margin:0 0 8px;font-family:Georgia,serif;font-size:.7rem;' +
            'letter-spacing:.25em;color:#b8924a;text-transform:uppercase;">RSVP Confirmed</p>' +
          '<h2 style="margin:0 0 20px;font-family:Georgia,serif;font-style:italic;' +
            'font-weight:300;font-size:1.6rem;color:#6b2737;">' +
            'Thank you, ' + escapeHtml(payload.submissionName) + '</h2>' +
          '<p style="margin:0 0 20px;font-size:.95rem;color:#5a4a40;line-height:1.7;">' +
            'We\'ve received your RSVP and are delighted to confirm your responses below. ' +
            'We look forward to celebrating with you!' +
          '</p>' +

          // Event table
          '<table style="width:100%;border-collapse:collapse;margin-bottom:20px;' +
            'border:1px solid #f5e6da;border-radius:2px;">' +
            '<thead><tr style="background:#fdf6ef;">' +
              '<th style="padding:10px 16px;text-align:left;font-family:Georgia,serif;' +
                'font-size:.7rem;letter-spacing:.18em;color:#b8924a;text-transform:uppercase;' +
                'font-weight:normal;border-bottom:2px solid #f5e6da;">Event</th>' +
              '<th style="padding:10px 16px;text-align:right;font-family:Georgia,serif;' +
                'font-size:.7rem;letter-spacing:.18em;color:#b8924a;text-transform:uppercase;' +
                'font-weight:normal;border-bottom:2px solid #f5e6da;">Response</th>' +
            '</tr></thead>' +
            '<tbody>' + eventRowsHtml + '</tbody>' +
          '</table>' +

          // Details
          '<div style="background:#fdf6ef;border:1px solid #f0deca;padding:16px 20px;' +
            'margin-bottom:20px;border-radius:2px;">' +
            '<p style="margin:0 0 4px;font-size:.78rem;color:#8a7060;">' +
              'Invitation code: <strong style="color:#6b2737;letter-spacing:.1em;">' +
              escapeHtml(payload.invitationCode) + '</strong></p>' +
            '<p style="margin:0;font-size:.78rem;color:#8a7060;">' +
              'Submitted: ' + submittedAt + '</p>' +
          '</div>' +

          '<p style="margin:0 0 8px;font-size:.9rem;color:#5a4a40;line-height:1.7;">' +
            'If you need to make any changes to your RSVP, please contact us directly — ' +
            'we\'ll be happy to help.</p>' +
          '<p style="margin:0;font-size:.9rem;color:#5a4a40;line-height:1.7;">' +
            'With love,<br><em style="font-family:Georgia,serif;font-size:1.1rem;color:#6b2737;">' +
              GUEST_EMAIL_FROM_NAME + '</em></p>' +
        '</div>' +

        // Footer
        '<div style="background:#2a1f1a;padding:20px 24px;text-align:center;">' +
          '<p style="margin:0;font-size:.75rem;color:rgba(255,255,255,.4);line-height:1.6;">' +
            '28th December 2026<br>' +
            '<a href="' + WEDDING_SITE_URL + '" style="color:#b8924a;text-decoration:none;">' +
              'View your invitation online</a></p>' +
        '</div>' +

      '</div></body></html>';

    // Plain text fallback
    var plainBody = [
      'Dear ' + payload.submissionName + ',',
      '',
      'Thank you for your RSVP! We\'ve received your responses:',
      '',
      (payload.events || []).map(function(ev) {
        return (ev.attending ? '✓ ' : '✕ ') + ev.name +
          (ev.attending ? ' — ' + (ev.guests || 0) + ' guest(s)' : ' — Declined');
      }).join('\n'),
      '',
      'Invitation code: ' + payload.invitationCode,
      'Submitted: ' + submittedAt,
      '',
      'If you need to make any changes, please contact us.',
      '',
      'With love,',
      GUEST_EMAIL_FROM_NAME,
    ].join('\n');

    const mailOpts = {
      to:       guestEmail,
      subject:  'Your RSVP is confirmed — Jaini & Shanay\'s Wedding',
      body:     plainBody,
      htmlBody: htmlBody,
      name:     GUEST_EMAIL_FROM_NAME,
    };
    if (GUEST_EMAIL_REPLY_TO) mailOpts.replyTo = GUEST_EMAIL_REPLY_TO;
    MailApp.sendEmail(mailOpts);

    Logger.log('Confirmation email sent to: ' + guestEmail);
  } catch (err) {
    Logger.log('Guest confirmation email failed: ' + err.message);
  }
}

// ── diagnoseSpeed ─────────────────────────────────────────
// Run from the Apps Script editor when the site feels slow, then open
// View → Logs (or the Execution log). Times every step a guest sign-in
// does against the real spreadsheet, and reports each tab's size — tabs
// that have grown huge (thousands of empty-but-formatted rows/columns) or
// carry lots of formatting rules make every read slow. Changes nothing.
// Pass a real name + code to time a full sign-in for that guest.
function diagnoseSpeed(name, code) {
  const out = [];
  const t = function(label, fn) {
    const s0 = Date.now();
    let r, err = '';
    try { r = fn(); } catch (e) { err = ' ERROR: ' + e.message; }
    out.push(label + ': ' + (Date.now() - s0) + ' ms' + err);
    return r;
  };
  t('open spreadsheet', function() { return _spreadsheet(); });
  [TABS.events, TABS.guests, TABS.rsvpByFamily, TABS.rsvpByEvent].forEach(function(tab) {
    const sh = t('open tab ' + tab, function() { return getSheet(tab); });
    if (!sh) return;
    let cf = '?';
    try { cf = sh.getConditionalFormatRules().length; } catch (e) {}
    out.push('  ' + tab + ': ' + sh.getLastRow() + ' rows used of ' + sh.getMaxRows() +
      ', ' + sh.getLastColumn() + ' cols used of ' + sh.getMaxColumns() + ', ' + cf + ' conditional-format rule(s)');
    t('  read all of ' + tab, function() { return sh.getDataRange().getValues().length; });
  });
  t('events (as the site reads them)', function() { _eventsCache = null; return getEvents().length; });
  t('guest list, fresh read', function() { _guestsCache = null; bumpAdminCacheVersion(); return getGuestsCached().length; });
  t('guest list, from cache', function() { _guestsCache = null; return getGuestsCached().length; });
  t('notification trigger check', function() { return _notificationTriggerInstalled(); });
  if (name && code) t('full sign-in for ' + name, function() { return !!validateGuest(String(code), String(name), ''); });
  const msg = 'diagnoseSpeed\n' + out.join('\n');
  Logger.log(msg);
  return msg;
}
// Convenience: run from the dropdown. Times the setup steps once, then a
// full sign-in for every test guest below (one after another).
const TEST_GUESTS = [
  ['Paul & Mehreen', 'WYWB6C'], ['Mehul & Jaini', 'B9GREU'], ['Neeval & Sonia', 'GVMSTU'],
  ['Nish', 'PAVYUP'], ['Nihar & Aashna', 'CYERMC'], ['Harshil & Saloni', 'NAAJAE'],
  ['Hussein & +1', 'UJE5ZU'], ['Sanjay & Rita', 'CPS59H'], ['Kush & Nirali', '6E7NJT'],
  ['Sahil Seth & Sheena', 'PPBDSH'], ['Arjun M & Gurpeet', 'EXDTFG'], ['Kunj & Chandni', '6JKUQR'],
  ['Mowgli & Gita', 'V6YUSS'], ['Shiv & Isabella', 'W6C8Y4'], ['Seeta & Avin', '44X394'],
  ['Madhvi & Nihar', '58YT3S'], ['Mikey & Paula', 'ZCA8DQ'], ['Mikey Dad & Mum', 'KVVQ4Q'],
  ['Akash P & Misha', 'FKSUH8'],
];
function diagnoseSpeedForTestGuest() {
  const head = diagnoseSpeed();
  const lines = [];
  TEST_GUESTS.forEach(function(g) {
    const s0 = Date.now();
    let note = '';
    try {
      const r = validateGuest(g[1], g[0], '');
      note = (r.events || []).length + ' events' + (r.existingRSVP ? ', already replied' : '');
    } catch (e) { note = 'ERROR: ' + e.message; }
    lines.push('  ' + g[0] + ' (' + g[1] + '): ' + (Date.now() - s0) + ' ms — ' + note);
  });
  const msg = head + '\nSign-in per test guest:\n' + lines.join('\n');
  Logger.log(msg);
  return msg;
}

// ── addLuncheon ───────────────────────────────────────────
// Run once from the Apps Script editor to bring the Luncheon back:
//   - adds the Luncheon row to the Events tab (Sunday 27 December 2026,
//     12:30 PM, Aurora Bustani — from the invitation)
//     or switches an existing one back on
//   - adds the Lu_guests column to the Guests tab
//   - clears Luncheon seats for Mandvo guests and the groom's side (the
//     Luncheon is part of the Mandvo); lunch-only guests keep theirs.
//     Safe to re-run.
function addLuncheon() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  let eventMsg = 'Luncheon already on the Events tab';
  let colMsg = 'Lu_guests column already there';
  try {
    const ev = getSheet(TABS.events);
    const h = ev.getRange(1, 1, 1, ev.getLastColumn()).getValues()[0];
    const idI = h.indexOf('id'), actI = h.indexOf('active');
    if (idI < 0) throw new Error('Events tab has no id column');
    const n = Math.max(ev.getLastRow() - 1, 0);
    const ids = n ? ev.getRange(2, idI + 1, n, 1).getValues().map(function(r) { return String(r[0]).trim(); }) : [];
    const at = ids.indexOf('Lu');
    if (at > -1) {
      if (actI > -1 && String(ev.getRange(at + 2, actI + 1).getValue()).toUpperCase() !== 'TRUE') {
        ev.getRange(at + 2, actI + 1).setValue('TRUE');
        eventMsg = 'switched the Luncheon back on';
      }
      // Time from the invitation, unless one has been typed in already.
      const timeI = h.indexOf('time');
      if (timeI > -1) {
        const cell = ev.getRange(at + 2, timeI + 1);
        const cur = String(cell.getValue()).trim();
        if (!cur || /^(tbc|after the mandvo)$/i.test(cur)) {
          cell.setNumberFormat('@').setValue(EVENT_DETAIL_DEFAULTS.Lu.time);
          eventMsg += ' (time set to ' + EVENT_DETAIL_DEFAULTS.Lu.time + ')';
        }
      }
    } else {
      const d = EVENT_DETAIL_DEFAULTS.Lu;
      const row = h.map(function(col) {
        switch (String(col).trim()) {
          case 'id':      return 'Lu';
          case 'name':    return 'Luncheon';
          case 'date':    return d.date;
          case 'time':    return d.time;
          case 'venue':   return d.venue;
          case 'icon':    return '🍽️';
          case 'active':  return 'TRUE';
          case 'seating': return 'FALSE';
          default:        return '';
        }
      });
      ev.appendRow(row);
      ev.getRange(ev.getLastRow(), 1, 1, row.length).setNumberFormat('@');
      eventMsg = 'added the Luncheon to the Events tab';
    }
    const g = getSheet(TABS.guests);
    const gh = g.getRange(1, 1, 1, g.getLastColumn()).getValues()[0];
    if (gh.indexOf('Lu_guests') < 0) {
      _ensureGuestColumn(g, gh, 'Lu_guests');
      colMsg = 'added the Lu_guests column to the Guests tab';
    }
    // Mandvo guests and the groom's side don't get a separate Luncheon.
    const changed = _canonGuestSheet(g, null);
    colMsg += '; tidied the Luncheon seats of ' + changed + ' guest(s)';
    bumpAdminCacheVersion();   // also refreshes the events cache
  } finally {
    lock.releaseLock();
  }
  const msg = 'addLuncheon: ' + eventMsg + '; ' + colMsg + '.';
  Logger.log(msg);
  return msg;
}

// ── resetForLaunch ────────────────────────────────────────
// Wipes test data so you start the real send from a blank slate.
//   1. Saves a full copy of the spreadsheet to your Google Drive first
//      ("… — backup before reset <date>"), so nothing is lost for good.
//   2. Empties every data row in Guests, RSVPs_by_family and RSVPs_by_event
//      (headers, formatting and dropdowns stay).
//   3. Clears the pending RSVP-alert email queue.
// Leaves alone: the Events tab, message templates, the admin PIN and all
// other Script Properties.
// Safety switch: it refuses to run unless the Script Property
// CONFIRM_RESET is set to YES, and removes that property as it starts — so
// picking it from the function dropdown by mistake does nothing.
function resetForLaunch() {
  const props = PropertiesService.getScriptProperties();
  if (String(props.getProperty('CONFIRM_RESET') || '').trim().toUpperCase() !== 'YES') {
    throw new Error('Safety check: nothing was changed. To reset, add a Script Property ' +
      'CONFIRM_RESET with the value YES (Project Settings → Script Properties), then run resetForLaunch again.');
  }
  props.deleteProperty('CONFIRM_RESET');
  const ss = _spreadsheet();
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
  const backup = ss.copy(ss.getName() + ' — backup before reset ' + stamp);
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  const counts = [];
  try {
    [TABS.guests, TABS.rsvpByFamily, TABS.rsvpByEvent].forEach(function(name) {
      const sh = ss.getSheetByName(name);
      if (!sh) return;
      const last = sh.getLastRow();
      counts.push(name + ': ' + Math.max(0, last - 1) + ' row(s)');
      if (last >= 2) sh.getRange(2, 1, last - 1, sh.getMaxColumns()).clearContent();
    });
    [NOTIFICATION_QUEUE_KEY, NOTIFICATION_INFLIGHT_KEY, NOTIFICATION_DEAD_KEY, PENDING_RSVP_DEAD_KEY, DIGEST_LAST_KEY].forEach(function(k) {
      props.deleteProperty(k);
    });
    _clearPendingRSVPs();
    Object.keys(props.getProperties()).forEach(function(k) {   // waiting emails + digest lines
      if (k.indexOf(NOTIFY_PREFIX) === 0 || k.indexOf(DIGEST_PREFIX) === 0) props.deleteProperty(k);
    });
    bumpAdminCacheVersion();
  } finally {
    lock.releaseLock();
  }
  const msg = 'resetForLaunch: cleared ' + counts.join(', ') + ' and the email queue. ' +
    'Backup saved to your Google Drive as "' + backup.getName() + '": ' + backup.getUrl();
  Logger.log(msg);
  return msg;
}

// ── cleanUpOldRSVPs ───────────────────────────────────────
// Run once from the Apps Script editor. Marks as DELETED every reply in
// RSVPs_by_family and RSVPs_by_event whose invitation code no longer
// belongs to a guest on the list — e.g. test guests whose rows were removed
// straight from the Guests sheet. Only the status column is written; the
// replies stay in the sheet for the record. Safe to re-run.
function cleanUpOldRSVPs() {
  const active = new Set((getGuestsCached() || [])
    .filter(g => String(g.status || '').toUpperCase() !== 'DELETED')
    .map(g => String(g.invitation_code || '').toUpperCase().trim()));
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  const counts = {};
  try {
    [TABS.rsvpByFamily, TABS.rsvpByEvent].forEach(function(tabName) {
      counts[tabName] = 0;
      const sheet = getSheet(tabName);
      const lastRow = sheet.getLastRow();
      if (lastRow < 2) return;
      const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
      const codeIdx = headers.indexOf('invitation_code');
      if (codeIdx === -1) return;
      const statusIdx = _ensureGuestColumn(sheet, headers, 'status').idx;
      const codes = sheet.getRange(2, codeIdx + 1, lastRow - 1, 1).getValues();
      const rng = sheet.getRange(2, statusIdx + 1, lastRow - 1, 1);
      const status = rng.getValues();
      codes.forEach(function(c, i) {
        const code = String(c[0] || '').toUpperCase().trim();
        if (!code || active.has(code)) return;
        if (String(status[i][0] || '').toUpperCase() === 'DELETED') return;
        status[i][0] = 'DELETED';
        counts[tabName]++;
      });
      if (counts[tabName]) rng.setValues(status);
    });
    bumpAdminCacheVersion();
  } finally {
    lock.releaseLock();
  }
  const msg = 'cleanUpOldRSVPs: marked ' + counts[TABS.rsvpByFamily] + ' submission(s) and ' +
    counts[TABS.rsvpByEvent] + ' event row(s) as DELETED (their guests are no longer on the list).';
  Logger.log(msg);
  return msg;
}

// ── getRSVPsByFamily ──────────────────────────────────────
function getRSVPsByFamily() {
  return sheetToObjects(getSheet(TABS.rsvpByFamily));
}

// ── getBootstrap ──────────────────────────────────────────
// One-shot admin boot payload. Collapses five separate fetches (guests,
// rsvps by family, submitted codes, duplicates, deleted guests) into a
// single doPost round-trip. Each piece is wrapped in try/catch so a single
// sheet read failing doesn't tank the whole boot — the client will fall back
// to empty state for the missing piece rather than erroring out.
// Speed: a warm admin load must not touch the spreadsheet at all.
//   - The ready-made payload is cached (chunked — at 700 guests it's well
//     over the 100 KB per-key limit), keyed by the admin cache version so
//     any write through the app replaces it.
//   - "Invite sent" changes constantly while invites go out and doesn't bump
//     the version: markInviteSent patches the cached payload in place
//     instead (_patchCachedBootstrapSent), so it stays correct without the
//     column re-reads every load used to do.
//   - The every-minute trigger rebuilds it after a change (warmAdminCache),
//     so the admin rarely pays for a cold build.
// 15 min TTL: only edits typed straight into the sheet wait for it.
const BOOTSTRAP_TTL_SEC = 900;
const SENT_MARK_AT_KEY = 'sent_mark_at';
// ── Live flight status (OAG Flight Info API v2) ──────────
// Optional. Script Property OAG_SUBSCRIPTION_KEY turns it on (from your
// subscription at developers.oag.com). The admin's flight tracker asks for
// flights that are close (within ~a day); each one is fetched from OAG at
// most every 15 minutes (every 5 within 2 hours of take-off or landing) and
// shared from the cache with every phone. FLIGHT_API_MONTHLY_CAP (default
// 300) stops lookups for the rest of the month so a free tier isn't overrun.
const OAG_URL = 'https://api.oag.com/flight-instances/';
function _flightKey() { return String(PropertiesService.getScriptProperties().getProperty('OAG_SUBSCRIPTION_KEY') || '').trim(); }
function _faMonthKey() { return 'FLIGHT_API_CALLS_' + Utilities.formatDate(new Date(), 'Africa/Nairobi', 'yyyyMM'); }
function _faCap() { return Number(PropertiesService.getScriptProperties().getProperty('FLIGHT_API_MONTHLY_CAP')) || 300; }
function _oagFetch(key, carrier, number, fromDate, toDate) {
  const q = ['CarrierCode=' + encodeURIComponent(carrier), 'FlightNumber=' + encodeURIComponent(number),
    'DepartureDateTime=' + encodeURIComponent(fromDate === toDate ? fromDate : fromDate + '/' + toDate),
    'CodeType=IATA', 'Content=Status', 'version=v2'].join('&');
  return UrlFetchApp.fetch(OAG_URL + '?' + q, { headers: { 'Subscription-Key': key }, muteHttpExceptions: true });
}
function _ymd(ms) { return new Date(ms).toISOString().slice(0, 10); }
// payload.flights: [{ code: 'KQ101', date: '2026-12-22', time: '05:00', kind: 'arr' | 'dep' }]
function getFlightStatus(payload) {
  const key = _flightKey();
  if (!key) return { enabled: false, flights: {} };
  const props = PropertiesService.getScriptProperties();
  const cache = CacheService.getScriptCache();
  const out = {};
  let used = Number(props.getProperty(_faMonthKey()) || 0), cap = _faCap(), capped = false;
  const list = (payload && Array.isArray(payload.flights) ? payload.flights : []).slice(0, 15);
  list.forEach(function(f) {
    const code = String(f.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const m = /^([A-Z0-9]{2})(\d{1,4})$/.exec(code);
    const date = String(f.date || ''), kind = f.kind === 'dep' ? 'dep' : 'arr';
    if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const id = kind + '|' + date + '|' + code, ck = 'fs_' + id;
    const hit = cache.get(ck);
    if (hit) { try { out[id] = JSON.parse(hit); return; } catch (e) {} }
    if (used >= cap) { capped = true; return; }
    const sched = new Date(date + 'T' + (/^\d{1,2}:\d{2}$/.test(f.time || '') ? ('0' + f.time).slice(-5) : '12:00') + ':00+03:00');
    if (sched.getTime() - Date.now() > 47 * 36e5) return;
    // Arrivals into Nairobi usually left the day before (overnight flights).
    const from = kind === 'arr' ? _ymd(sched.getTime() - 864e5) : date, to = date;
    let res;
    try { res = _oagFetch(key, m[1], m[2], from, to); }
    catch (e) { out[id] = { error: 'Flight data service didn’t answer' }; return; }
    used++;
    const http = res.getResponseCode();
    if (http !== 200) { out[id] = { error: (http === 401 || http === 403) ? 'OAG key not accepted' : 'OAG error ' + http }; return; }
    let rows = [];
    try { const j = JSON.parse(res.getContentText()); rows = j.data || j.Data || []; } catch (e) {}
    const r = _oagPick(rows, kind, sched);
    const v = r ? _oagSummary(r, kind) : { notFound: true };
    v.checkedAt = new Date().toISOString();
    const soon = Math.abs(sched.getTime() - Date.now()) < 2 * 36e5;
    cache.put(ck, JSON.stringify(v), soon ? 300 : 900);
    out[id] = v;
  });
  props.setProperty(_faMonthKey(), String(used));
  return { enabled: true, flights: out, capped: capped };
}
// OAG times: local/utc as "2026-12-22T02:00:00" or "02:00" with a separate date.
function _oagUtc(node, dateNode) {
  if (!node) return '';
  const u = typeof node === 'string' ? node : (node.utc || node.UTC || '');
  if (!u) return '';
  let s = String(u);
  if (/^\d{1,2}:\d{2}/.test(s)) {
    const d = dateNode && (dateNode.utc || dateNode.UTC);
    if (!d) return '';
    s = d + 'T' + (s.length === 4 ? '0' + s : s.slice(0, 5)) + ':00';
  }
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) s += 'Z';
  const t = Date.parse(s);
  return isNaN(t) ? '' : new Date(t).toISOString();
}
function _oagIata(a) { return a ? String(a.iata || a.Iata || a.code || a || '') : ''; }
function _oagPick(rows, kind, sched) {
  let best = null, bestGap = Infinity;
  rows.forEach(function(x) {
    const leg = kind === 'arr' ? x.arrival : x.departure;
    if (!leg || _oagIata(leg.airport).toUpperCase() !== 'NBO') return;
    const t = Date.parse(_oagUtc(leg.time, leg.date)) || 0;
    const gap = Math.abs(t - sched.getTime());
    if (gap < bestGap) { best = x; bestGap = gap; }
  });
  return bestGap < 18 * 36e5 ? best : null;
}
function _oagSummary(x, kind) {
  const a = kind === 'arr';
  const leg = a ? x.arrival : x.departure;
  const st = (x.statusDetails || x.StatusDetails || [])[0] || {};
  const sl = (a ? st.arrival : st.departure) || {};
  const est = sl.estimatedTime || {}, act = sl.actualTime || {};
  const pick = function(o, names) { for (let i = 0; i < names.length; i++) { const v = _oagUtc(o[names[i]]); if (v) return v; } return ''; };
  const order = a ? ['inGate', 'onGround'] : ['outGate', 'offGround'];
  const state = String(st.state || '');
  return {
    status: state.replace(/([a-z])([A-Z])/g, '$1 $2'),
    cancelled: /cancel/i.test(state), diverted: !!sl.diversionAirport,
    sched: _oagUtc(leg.time, leg.date), est: pick(est, order), act: pick(act, order),
    terminal: String(sl.actualTerminal || leg.terminal || ''), gate: String(sl.gate || ''),
    baggage: a ? String(sl.baggage || '') : '',
    from: _oagIata(x.departure && x.departure.airport), to: _oagIata(x.arrival && x.arrival.airport)
  };
}
// Run this once from the Apps Script editor after adding the key: Google asks
// for permission to call OAG, and the log shows whether the key works and the
// start of a real answer (send that to Claude if live status looks wrong).
function testFlightStatus() {
  const key = _flightKey();
  if (!key) { Logger.log('Add OAG_SUBSCRIPTION_KEY in Project Settings → Script Properties first.'); return; }
  const today = _ymd(Date.now());
  const res = _oagFetch(key, 'KQ', '101', today, today);
  Logger.log('OAG answered ' + res.getResponseCode() + (res.getResponseCode() === 200 ? ' — the key works.' : ''));
  Logger.log(res.getContentText().slice(0, 3000));
}

// ── Travel-only PIN ──────────────────────────────────────
// Optional Script Property TRAVEL_PIN (8+ characters, different from
// ADMIN_PIN). It can only sign in and read: guests who are overseas or have
// travel details, with just their name, phone, side and travel columns, and
// whether they replied yes to each event. No other replies, notes, messages
// or settings, and it can't change anything.
const TRAVEL_PIN_ACTIONS = ['checkPin', 'getBootstrap', 'getGuests', 'getFlightStatus'];
function _travelPin() {
  const p = String(PropertiesService.getScriptProperties().getProperty('TRAVEL_PIN') || '').trim();
  return p.length >= 8 && p !== String(ADMIN_PIN) ? p : '';
}
function _travelOnlyView(data) {
  const keepGuest = ['id', 'first_name', 'last_name', 'phone', 'relationship', 'group', 'is_overseas', 'invitation_code', 'status'];
  const hasTravel = function(g) { return TRAVEL_FIELDS.some(function(f) { return String(g[f] == null ? '' : g[f]).trim() !== ''; }); };
  const guests = (data.guests || []).filter(function(g) {
    return String(g.status || '').toUpperCase() !== 'DELETED' &&
      (String(g.is_overseas || '').toUpperCase() === 'TRUE' || hasTravel(g));
  }).map(function(g) {
    const o = {};
    Object.keys(g).forEach(function(k) {
      if (keepGuest.indexOf(k) > -1 || TRAVEL_FIELDS.indexOf(k) > -1 || /_guests$/.test(k)) o[k] = g[k];
    });
    return o;
  });
  const codes = {};
  guests.forEach(function(g) { codes[String(g.invitation_code || '').toUpperCase().trim()] = 1; });
  const rsvps = (data.rsvps || []).filter(function(r) {
    return codes[String(r.invitation_code || '').toUpperCase().trim()];
  }).map(function(r) {
    const o = { invitation_code: r.invitation_code, timestamp: r.timestamp, status: r.status };
    Object.keys(r).forEach(function(k) { if (/ (Attending|Guests)$/.test(k)) o[k] = r[k]; });
    return o;
  });
  return { role: 'travel', events: data.events || [], guests: guests, rsvps: rsvps,
    submittedCodes: [], duplicates: [], deletedGuests: [], emailStatus: null };
}

function getBootstrap() {
  return cachedReadChunked('bootstrap', _buildBootstrap, BOOTSTRAP_TTL_SEC);
}
function _buildBootstrap() {
  const started = Date.now();
  const data = _getBootstrap();
  // The guest rows came from the guest cache, which "sent" marks don't
  // refresh — overlay that column from the sheet once, here, at build time.
  try {
    _withFreshInviteSent(data.guests.concat(data.deletedGuests));
  } catch (e) { /* best-effort */ }
  // A mark that landed while we were building may be missing from what we
  // read; re-read the column so the cached copy can't go out stale.
  try {
    const lastMark = Number(CacheService.getScriptCache().get(SENT_MARK_AT_KEY) || 0);
    if (lastMark >= started) _withFreshInviteSent(data.guests.concat(data.deletedGuests));
  } catch (e) {}
  return data;
}
// Called by markInviteSent (inside its lock) after writing the cell.
function _patchCachedBootstrapSent(guestId, value, column) {
  const field = column || 'invite_sent_at';
  const cache = CacheService.getScriptCache();
  try { cache.put(SENT_MARK_AT_KEY, String(Date.now()), 21600); } catch (e) {}
  try {
    const base = 'bootstrap_v' + _adminCacheVersion();
    const meta = JSON.parse(cache.get(base + '_meta') || 'null');
    if (!meta || !meta.count) return;   // nothing cached — next build reads the sheet
    const keys = [];
    for (let i = 0; i < meta.count; i++) keys.push(base + '_' + i);
    const parts = cache.getAll(keys);
    let joined = '';
    for (let i = 0; i < keys.length; i++) {
      if (parts[keys[i]] == null) { cache.remove(base + '_meta'); return; }
      joined += parts[keys[i]];
    }
    if (joined.length !== Number(meta.len)) { cache.remove(base + '_meta'); return; }
    const data = JSON.parse(joined);
    let hit = false;
    [data.guests || [], data.deletedGuests || []].forEach(function(list) {
      list.forEach(function(g) { if (g && String(g.id) === String(guestId)) { g[field] = value; hit = true; } });
    });
    if (!hit) return;
    _putChunked(cache, base, data, BOOTSTRAP_TTL_SEC);
  } catch (e) {
    // If the patch can't be made, drop the cached copy rather than serve it stale.
    try { bumpAdminCacheVersion(); } catch (x) {}
  }
}
// Run by the every-minute trigger: rebuild the admin payload if a change
// (or the TTL) has emptied it, so opening the admin finds it ready.
function warmAdminCache() {
  const cache = CacheService.getScriptCache();
  if (cache.get('bootstrap_v' + _adminCacheVersion() + '_meta')) return false;
  getBootstrap();
  return true;
}
// Run from the editor if the admin still feels slow: times a cold build and
// a warm read of the admin payload.
function diagnoseAdminLoad() {
  const out = [];
  let t0 = Date.now();
  bumpAdminCacheVersion();
  const cold = getBootstrap();
  out.push('cold build (reads the sheet): ' + (Date.now() - t0) + ' ms');
  t0 = Date.now();
  getBootstrap();
  out.push('warm read (cached): ' + (Date.now() - t0) + ' ms');
  out.push('payload: ' + (cold.guests || []).length + ' guests, ' + (cold.rsvps || []).length + ' replies, ' +
    Math.round(JSON.stringify(cold).length / 1024) + ' KB');
  out.push('trigger installed: ' + _notificationTriggerInstalled());
  const msg = 'diagnoseAdminLoad\n' + out.join('\n');
  Logger.log(msg);
  return msg;
}

// Patch invite_sent_at on guest objects from the sheet, reading only the
// id and invite_sent_at columns.
function _withFreshInviteSent(list) {
  if (!Array.isArray(list) || !list.length) return list;
  const sheet = getSheet(TABS.guests);
  const n = sheet.getLastRow() - 1;
  if (n < 1) return list;
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const idI = headers.indexOf('id');
  if (idI < 0) return list;
  const ids = sheet.getRange(2, idI + 1, n, 1).getValues();
  // Both "sent" columns change without bumping the cache version.
  ['invite_sent_at', 'reminder_sent_at', 'details_sent_at', 'travel_msg_sent_at'].forEach(function(col) {
    const ci = headers.indexOf(col);
    if (ci < 0) return;
    const vals = sheet.getRange(2, ci + 1, n, 1).getValues();
    const byId = {};
    for (let i = 0; i < n; i++) byId[String(ids[i][0])] = vals[i][0];
    list.forEach(function(g) {
      if (g && Object.prototype.hasOwnProperty.call(byId, String(g.id))) {
        const v = byId[String(g.id)];
        g[col] = v instanceof Date ? v.toISOString() : v;
      }
    });
  });
  return list;
}
function _getBootstrap() {
  function safe(fn) { try { return fn(); } catch (e) { return null; } }
  // Use the chunked-cache full guest read once, then split into active +
  // deleted client-side. Previously getGuests() and getDeletedGuests()
  // each did their own full sheetToObjects on the same tab.
  // Guests and replies are essential: if either read fails (Sheets has the
  // odd timeout), let the error through. Swallowing it used to cache and
  // serve an EMPTY list for 15 minutes — the admin went blank at random.
  var allGuestsCached = getGuestsCached() || [];
  var active  = allGuestsCached.filter(function(g) { return String(g.status || '').toUpperCase() !== 'DELETED'; });
  var deleted = allGuestsCached.filter(function(g) { return String(g.status || '').toUpperCase() === 'DELETED'; });

  // Read RSVPs_by_family ONCE and derive rsvps / submittedCodes / duplicates
  // from it. Previously each of the three did its own full sheetToObjects
  // on the same 700-row tab on every cold bootstrap.
  var rsvpsAll = getRSVPsByFamily() || [];
  var rsvpsActive = rsvpsAll.filter(function(r) { return String(r.status || '').toUpperCase() !== 'DELETED'; });

  return {
    events:         safe(function() { return getEvents(); }) || [],
    guests:         active,
    rsvps:          rsvpsAll,
    submittedCodes: safe(function() { return _getSubmittedCodes(rsvpsActive); }) || [],
    duplicates:     safe(function() { return _getDuplicates(rsvpsActive); })     || [],
    deletedGuests:  deleted,
    emailStatus:    safe(function() { return getEmailStatus(); }),
  };
}

// ── getStats ──────────────────────────────────────────────
function getStats() {
  return cachedRead('getStats', _getStats);
}
function _getStats() {
  // Chunked-cache read instead of a fresh full-sheet getGuests(). _getStats
  // is already the single heaviest reader (it also walks RSVPs_by_event at
  // up to 4200 rows) — no reason to pay for the guest sheet again.
  const guests = (getGuestsCached() || []).filter(g => String(g.status || '').toUpperCase() !== 'DELETED');
  const activeGuestCodes = new Set(guests.map(g => String(g.invitation_code || '').toUpperCase().trim()));

  const byEventAll  = sheetToObjects(getSheet(TABS.rsvpByEvent));
  const byFamilyAll = sheetToObjects(getSheet(TABS.rsvpByFamily));

  // Filter out DELETED RSVP rows, and replies from guests no longer on the
  // list (e.g. rows removed straight from the Guests sheet).
  const live = r => String(r.status || '').toUpperCase() !== 'DELETED' &&
    activeGuestCodes.has(String(r.invitation_code || '').toUpperCase().trim());
  const byEvent  = byEventAll.filter(live);
  const byFamily = byFamilyAll.filter(live);

  // ── Deduplicate submissions ──────────────────────────
  const latestByCode = {};
  byFamily.forEach(row => {
    const code = String(row.invitation_code || '').toUpperCase().trim();
    if (!code) return;
    if (!activeGuestCodes.has(code)) return;   // orphaned submission
    if (
      !latestByCode[code] ||
      new Date(row.timestamp) > new Date(latestByCode[code].timestamp)
    ) {
      latestByCode[code] = row;
    }
  });
  const dedupedSubmissions = Object.values(latestByCode);
  const submittedCodes     = new Set(Object.keys(latestByCode));

  // ── Overall guest counts (unique headcount, not per-event sum) ──
  // Uses max allocation across events to avoid double-counting families
  // invited to multiple events. Per-event totals are in perEvent below.
  let totalInvitedGuests = 0;
  guests.forEach(g => {
    let maxGuests = 0;
    EVENT_IDS.forEach(id => {
      const n = _eventAllocation(g, id).guests;
      if (n > maxGuests) maxGuests = n;
    });
    totalInvitedGuests += maxGuests;
  });

  // ── Per-event breakdown ──────────────────────────────
  const perEvent = {};
  EVENT_IDS.forEach(id => {
    perEvent[id] = {
      id,
      invitedGuests:    0,
      invitedHeadcount: 0,
      attending:        0,
      attendingGuests:  0,
      declined:         0,
      pending:          0,
    };
  });

  guests.forEach(g => {
    const eventIds = String(g.events || '').split(',').map(s => s.trim()).filter(Boolean);
    eventIds.forEach(id => {
      if (!perEvent[id]) return;
      perEvent[id].invitedGuests++;
      perEvent[id].invitedHeadcount += _eventAllocation(g, id).guests;
    });
  });

  const latestTimestamps = {};
  Object.keys(latestByCode).forEach(code => {
    latestTimestamps[code] = latestByCode[code].timestamp;
  });

  // Deduplicate byEvent rows — only count rows from the latest submission per code
  byEvent.forEach(row => {
    const id   = row.event_id;
    const code = String(row.invitation_code || '').toUpperCase().trim();
    if (!perEvent[id]) return;
    if (!submittedCodes.has(code)) return;
    if (row.timestamp !== latestTimestamps[code]) return;

    if (String(row.attending).toLowerCase() === 'yes') {
      perEvent[id].attending++;
      perEvent[id].attendingGuests += Number(row.guests) || 0;
    } else {
      perEvent[id].declined++;
    }
  });

  EVENT_IDS.forEach(id => {
    const invitedCodes = new Set(
      guests
        .filter(g => String(g.events || '').split(',').map(s=>s.trim()).includes(id))
        .map(g => String(g.invitation_code || '').toUpperCase().trim())
    );
    let pending = 0;
    invitedCodes.forEach(code => {
      if (code && !submittedCodes.has(code)) pending++;
    });
    perEvent[id].pending = Math.max(0, pending);
  });

  // Confirmed adults/children — uses same max-across-events approach
  // as invited counts above for consistent unique headcount semantics
  const allEventsData = getEvents();
  let finalConfirmedGuests = 0;
  dedupedSubmissions.forEach(row => {
    let maxG = 0;
    allEventsData.forEach(evt => {
      const g = Number(row[evt.id + ' Guests']) || 0;
      if (String(row[evt.id + ' Attending']).toLowerCase() === 'yes') {
        if (g > maxG) maxG = g;
      }
    });
    finalConfirmedGuests += maxG;
  });

  return {
    totalGuests:           guests.length,
    rsvpd:                 submittedCodes.size,
    pending:               Math.max(0, guests.length - submittedCodes.size),
    totalInvitedGuests,
    confirmedGuests:       finalConfirmedGuests,
    duplicates:            Math.max(0, byFamily.length - dedupedSubmissions.length),
    perEvent:              Object.values(perEvent),
  };
}

// ── getDuplicates ─────────────────────────────────────────
// With unique per-guest codes, a duplicate means the same guest submitted
// the RSVP form more than once (e.g. they hit Submit twice). The shape of
// this report stays the same; the label in the admin UI reads "Duplicate
// submissions" rather than "Families with multiple submissions".
function getDuplicates() {
  return cachedRead('getDuplicates', _getDuplicates);
}
// Optional `activeRows` lets a caller that has already read RSVPs_by_family
// (getBootstrap) pass it in, so the tab is read once instead of three times.
function _getDuplicates(activeRows) {
  let rows = activeRows;
  if (!rows) {
    const sheet = getSheet(TABS.rsvpByFamily);
    if (sheet.getLastRow() < 2) return [];
    rows = sheetToObjects(sheet).filter(r => String(r.status || '').toUpperCase() !== 'DELETED');
  }
  const counts  = {};
  const byCode  = {};

  rows.forEach(r => {
    const code = String(r.invitation_code || '').toUpperCase().trim();
    if (!code) return;
    counts[code] = (counts[code] || 0) + 1;
    if (!byCode[code]) byCode[code] = [];
    byCode[code].push({
      name:      r.submission_name,
      timestamp: r.timestamp,
    });
  });

  return Object.entries(counts)
    .filter(([, n]) => n > 1)
    .map(([code, count]) => ({
      code,
      count,
      submissions: byCode[code].sort(
        (a, b) => new Date(b.timestamp) - new Date(a.timestamp)
      ),
      latestTimestamp: (() => {
        try {
          return byCode[code]
            .map(s => new Date(s.timestamp))
            .filter(d => !isNaN(d.getTime()))
            .reduce((a, b) => a > b ? a : b)
            .toISOString();
        } catch (_) { return ''; }
      })(),
    }));
}

// ── getSubmittedCodes ─────────────────────────────────────
// Returns deduped list of invitation codes that have at least one active RSVP
function getSubmittedCodes() {
  return cachedRead('getSubmittedCodes', _getSubmittedCodes);
}
// Optional `activeRows` — see _getDuplicates.
function _getSubmittedCodes(activeRows) {
  let rows = activeRows;
  if (!rows) {
    const sheet = getSheet(TABS.rsvpByFamily);
    if (sheet.getLastRow() < 2) return [];
    rows = sheetToObjects(sheet).filter(r => String(r.status || '').toUpperCase() !== 'DELETED');
  }
  const latest = {};
  rows.forEach(r => {
    const code = String(r.invitation_code || '').toUpperCase().trim();
    if (!code) return;
    if (!latest[code] || new Date(r.timestamp) > new Date(latest[code].timestamp)) {
      latest[code] = r;
    }
  });
  return Object.keys(latest);
}

// ── checkPin ──────────────────────────────────────────────
function checkPin(pin) {
  return constantTimeEquals(String(pin || ''), String(ADMIN_PIN));
}

// ── setupSheet ────────────────────────────────────────────
// Run once from Apps Script editor to initialise all tabs
function setupSheet() {
  const ss = _spreadsheet();

  // Events — only seed if empty (never overwrite existing event data)
  let evSheet = ss.getSheetByName(TABS.events);
  if (!evSheet) evSheet = ss.insertSheet(TABS.events);
  if (evSheet.getLastRow() > 1) {
    Logger.log('Events sheet already has data (' + (evSheet.getLastRow() - 1) + ' rows). Skipping seed to avoid data loss.');
  } else {
    evSheet.clearContents();
    evSheet.appendRow(['id','name','date','time','venue','icon','active','seating']);
    [
      ['Lg','Lagnotri',         'TBC','TBC','TBC','🪔','TRUE','FALSE'],
      ['MS','Mehendi & Sangeet','TBC','TBC','TBC','🌿','TRUE','FALSE'],
      ['Ma','Mandvo',           'TBC','TBC','TBC','🎶','TRUE','FALSE'],
      ['Lu','Luncheon',         'TBC','TBC','TBC','🍽️','TRUE','FALSE'],
      ['MG','Meet & Greet',     'TBC','TBC','TBC','🥂','TRUE','FALSE'],
      ['We','Wedding',          'TBC','TBC','TBC','💍','TRUE','FALSE'],
      ['BT','Black Tie',        'TBC','TBC','TBC','🎩','TRUE','FALSE'],
    ].forEach(row => evSheet.appendRow(row));
  }

  // Guests
  let gSheet = ss.getSheetByName(TABS.guests);
  if (!gSheet) gSheet = ss.insertSheet(TABS.guests);
  if (gSheet.getLastRow() < 1) gSheet.appendRow(guestHeaders());

  // RSVPs_by_family
  if (!ss.getSheetByName(TABS.rsvpByFamily)) ss.insertSheet(TABS.rsvpByFamily);

  // RSVPs_by_event
  let evRSVP = ss.getSheetByName(TABS.rsvpByEvent);
  if (!evRSVP) {
    evRSVP = ss.insertSheet(TABS.rsvpByEvent);
    evRSVP.appendRow([
      'timestamp','submission_name','invitation_code',
      'event_id','event_name','attending','guests','notes','guest_names','status'
    ]);
  }

  // Ensure status column exists on all data tabs
  ensureStatusColumn(gSheet);
  ensureStatusColumn(ss.getSheetByName(TABS.rsvpByFamily));
  ensureStatusColumn(evRSVP);

  Logger.log('Setup complete. All tabs ready.');
}

// ══════════════════════════════════════════════
//   TEMPLATE REBUILD
// ══════════════════════════════════════════════
//
// rebuildSheetToTemplate() is a one-shot "reset the sheet to a fresh,
// well-labelled template" function. Run it from the Apps Script editor
// (Run menu → rebuildSheetToTemplate) when you want to wipe and relay
// the sheet so that:
//   - All four tabs exist with headers in a consistent, readable order
//   - Header row 1 is frozen, bold, wine-on-gold, and every header cell
//     carries a plain-English note explaining what the column is for
//   - Dropdowns restrict values on status / is_overseas / seating / active
//     / attending, so hand-editing the sheet is less error-prone
//   - Conditional formatting visually fades any row whose status is
//     DELETED (soft-delete rows stay visible but are obviously out)
//   - Column widths are set to sensible defaults (readable without
//     having to autosize each time)
//
// What it DOES NOT do:
//   - It does not touch your Events tab *data* — events are curated and
//     this function preserves them. Only reformats Events headers.
//   - It WILL clear all rows in Guests, RSVPs_by_family, RSVPs_by_event.
//     Run only when you're comfortable wiping those rows (e.g. going
//     live with a fresh data set after testing).
//
// Header *keys* in row 1 are kept identical to what the rest of the
// code expects (first_name, invitation_code, Lg_guests, etc.). The
// "clear labelling" lives in the per-cell notes and in the dropdowns.
function rebuildSheetToTemplate() {
  const ss = _spreadsheet();
  const log = [];

  _templateRebuildEventsTab(ss, log);
  _templateRebuildGuestsTab(ss, log);
  _templateRebuildRSVPFamilyTab(ss, log);
  _templateRebuildRSVPEventTab(ss, log);

  Logger.log('rebuildSheetToTemplate complete:\n' + log.join('\n'));
}

// ── Palette / colours used in header styling ─────────────
const _TPL_HEADER_BG = '#6b2737'; // wine
const _TPL_HEADER_FG = '#e8c87a'; // gold-lt
const _TPL_DELETED_BG = '#f3ece6'; // cream-blush

function _templateWriteHeader(sheet, headers, notes, widths) {
  // Wipe everything and rewrite header row
  sheet.clear();
  sheet.clearConditionalFormatRules();
  sheet.clearNotes();
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);

  const headerRange = sheet.getRange(1, 1, 1, headers.length);
  headerRange
    .setBackground(_TPL_HEADER_BG)
    .setFontColor(_TPL_HEADER_FG)
    .setFontWeight('bold')
    .setFontSize(10)
    .setHorizontalAlignment('left')
    .setVerticalAlignment('middle');
  sheet.setFrozenRows(1);
  sheet.setRowHeight(1, 32);

  // Per-cell header notes — plain-English explanation of each column
  if (notes) {
    headers.forEach(function(h, i) {
      if (notes[h]) sheet.getRange(1, i + 1).setNote(notes[h]);
    });
  }

  // Column widths — if provided as a map of header key → px; otherwise defaults
  if (widths) {
    headers.forEach(function(h, i) {
      if (widths[h]) sheet.setColumnWidth(i + 1, widths[h]);
    });
  }

  // Trim trailing empty columns so the sheet doesn't have 26 blanks after the data
  const maxCols = sheet.getMaxColumns();
  if (maxCols > headers.length) {
    sheet.deleteColumns(headers.length + 1, maxCols - headers.length);
  }
}

function _templateAddDropdown(sheet, a1Range, values) {
  const rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(values, true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(a1Range).setDataValidation(rule);
}

function _templateAddDeletedRowFade(sheet, headers) {
  const statusIdx = headers.indexOf('status');
  if (statusIdx < 0) return;
  const colLetter = _columnIndexToLetter(statusIdx + 1);
  const lastCol = _columnIndexToLetter(headers.length);
  const rule = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied('=$' + colLetter + '2="DELETED"')
    .setBackground(_TPL_DELETED_BG)
    .setFontColor('#8a7060')
    .setItalic(true)
    .setRanges([sheet.getRange('A2:' + lastCol + '1000')])
    .build();
  const rules = sheet.getConditionalFormatRules();
  rules.push(rule);
  sheet.setConditionalFormatRules(rules);
}

function _columnIndexToLetter(idx) {
  // 1-based (A = 1). Handles double letters for > 26.
  let s = '';
  while (idx > 0) {
    const rem = (idx - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    idx = Math.floor((idx - 1) / 26);
  }
  return s;
}

// ── Events tab ──────────────────────────────────────────
function _templateRebuildEventsTab(ss, log) {
  let sheet = ss.getSheetByName(TABS.events);
  if (!sheet) sheet = ss.insertSheet(TABS.events);

  const headers = ['id', 'name', 'date', 'time', 'venue', 'icon', 'active', 'seating'];
  const notes = {
    id:      'Short event code (e.g. Lg, MS, Ma, MG, We, BT). Set by rebuildSheetToTemplate — don\'t edit by hand after guests have been added.',
    name:    'Full event name shown to guests on the website (e.g. Mehndi & Sangeet).',
    date:    'Human-readable date (e.g. 25 Dec 2026). Shown on guest cards. "TBC" is fine while planning.',
    time:    'Human-readable time (e.g. 4:00 PM). Shown on guest cards. "TBC" is fine while planning.',
    venue:   'Venue name + location as guests should see it.',
    icon:    'Single emoji used next to this event in every list (🎶 🎩 🍛 🌿 💍 🥂 etc.).',
    active:  'TRUE = shown to guests; FALSE = hidden from the website but kept in the sheet.',
    seating: 'TRUE = event has allocated tables; FALSE = no seating plan (most pre-wedding events).',
  };
  const widths = { id: 60, name: 220, date: 120, time: 100, venue: 240, icon: 60, active: 80, seating: 80 };

  // Preserve existing event data. Read it before we clear.
  const existing = sheet.getLastRow() > 1
    ? sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues()
    : [];
  const existingHeaders = sheet.getLastRow() > 0
    ? sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
    : [];

  _templateWriteHeader(sheet, headers, notes, widths);

  // If we had data, remap it into the new column order by header name
  if (existing.length && existingHeaders.length) {
    const remapped = existing.map(function(row) {
      return headers.map(function(h) {
        const i = existingHeaders.indexOf(h);
        return i >= 0 ? row[i] : '';
      });
    });
    sheet.getRange(2, 1, remapped.length, headers.length).setValues(remapped);
    log.push('Events: rebuilt, preserved ' + remapped.length + ' rows.');
  } else {
    // Seed with the default events when sheet was empty
    const seed = [
      ['Lg', 'Lagnotri',          'TBC', 'TBC', 'TBC', '🪔', 'TRUE', 'FALSE'],
      ['MS', 'Mehendi & Sangeet', 'TBC', 'TBC', 'TBC', '🌿', 'TRUE', 'FALSE'],
      ['Ma', 'Mandvo',            'TBC', 'TBC', 'TBC', '🍛', 'TRUE', 'FALSE'],
      ['Lu', 'Luncheon',          'TBC', 'TBC', 'TBC', '🍽️', 'TRUE', 'FALSE'],
      ['MG', 'Meet & Greet',      'TBC', 'TBC', 'TBC', '🥂', 'TRUE', 'FALSE'],
      ['We', 'Wedding',           'TBC', 'TBC', 'TBC', '💍', 'TRUE', 'FALSE'],
      ['BT', 'Black Tie',         'TBC', 'TBC', 'TBC', '🎩', 'TRUE', 'FALSE'],
    ];
    sheet.getRange(2, 1, seed.length, headers.length).setValues(seed);
    log.push('Events: rebuilt, seeded ' + seed.length + ' default events.');
  }

  // Dropdowns
  _templateAddDropdown(sheet, 'G2:G1000', ['TRUE', 'FALSE']); // active
  _templateAddDropdown(sheet, 'H2:H1000', ['TRUE', 'FALSE']); // seating
}

// ── Guests tab ──────────────────────────────────────────
function _templateRebuildGuestsTab(ss, log) {
  let sheet = ss.getSheetByName(TABS.guests);
  if (!sheet) sheet = ss.insertSheet(TABS.guests);

  const headers = guestHeaders();

  const notes = {
    id:              'Stable, auto-generated guest ID. Do not edit — the app uses this to track a guest across renames, restores, etc.',
    first_name:      'Guest first name. Must match what the guest enters on the RSVP site.',
    last_name:       'Guest last name. Must match what the guest enters on the RSVP site.',
    phone:           'Phone number with country code (e.g. +254 700 000 000). Used to open WhatsApp from the admin.',
    email:           'Contact email. Used for invitation confirmations and any follow-ups.',
    relationship:    'Which side of the wedding this guest is from. One of: Bride\u2019s Family, Groom\u2019s Family, Bride\u2019s Friend, Groom\u2019s Friend.',
    is_overseas:     'TRUE if the guest is travelling internationally. Shown as an "Overseas" badge in the admin and guest UI.',
    notes:           'Free-text notes visible only to the admin.',
    invitation_code: 'The code the guest enters to RSVP (shared by their whole family). Auto-generated from the events they are invited to.',
    events:          'Filled in by the app from the seat columns — do not edit.',
    status:          'ACTIVE or DELETED. DELETED rows are kept for audit but hidden from the site and admin list by default.',
    invite_sent_at:  'ISO timestamp set when the admin opens the WhatsApp invite for this guest. Blank = not yet sent. Clear this cell to resend from scratch.',
  };
  EVENT_IDS.forEach(function(id) {
    notes[id + '_guests'] = 'Event "' + id + '": a number of seats (the family decides who comes), OR the exact names invited, comma-separated (e.g. Paul, Mehreen). 0 or blank = not invited.';
  });
  notes.BT_table = 'Black Tie table number (optional).';

  const widths = {
    id: 110, first_name: 110, last_name: 110, phone: 140, email: 190,
    relationship: 140, is_overseas: 90, notes: 200, invitation_code: 120,
    events: 120, status: 90, invite_sent_at: 160,
  };
  EVENT_IDS.forEach(function(id) { widths[id + '_guests'] = 90; });
  widths.BT_table = 75;

  _templateWriteHeader(sheet, headers, notes, widths);
  log.push('Guests: rebuilt with ' + headers.length + ' columns. Data wiped.');

  // Dropdowns
  const overseasCol = _columnIndexToLetter(headers.indexOf('is_overseas') + 1);
  _templateAddDropdown(sheet, overseasCol + '2:' + overseasCol + '1000', ['TRUE', 'FALSE']);
  const statusCol = _columnIndexToLetter(headers.indexOf('status') + 1);
  _templateAddDropdown(sheet, statusCol + '2:' + statusCol + '1000', ['ACTIVE', 'DELETED']);
  const relCol = _columnIndexToLetter(headers.indexOf('relationship') + 1);
  _templateAddDropdown(sheet, relCol + '2:' + relCol + '1000', [
    "Bride\u2019s Family", "Groom\u2019s Family",
    "Bride\u2019s Friend", "Groom\u2019s Friend",
  ]);

  _templateAddDeletedRowFade(sheet, headers);
}

// ── RSVPs_by_family tab ─────────────────────────────────
function _templateRebuildRSVPFamilyTab(ss, log) {
  let sheet = ss.getSheetByName(TABS.rsvpByFamily);
  if (!sheet) sheet = ss.insertSheet(TABS.rsvpByFamily);

  const fixed = ['timestamp', 'submission_name', 'invitation_code', 'status'];
  const perEvent = [];
  EVENT_IDS.forEach(function(id) {
    perEvent.push(id + ' Attending');
    perEvent.push(id + ' Guests');
    perEvent.push(id + ' Names');
  });
  const headers = fixed.concat(perEvent);

  const notes = {
    timestamp:       'When this RSVP was submitted (server-side UTC ISO time).',
    submission_name: 'Name of the guest who submitted the RSVP. Must match a first_name + last_name in the Guests tab for the same invitation_code.',
    invitation_code: 'Invitation code the guest entered. Ties this RSVP back to their family in Guests.',
    status:          'ACTIVE or DELETED. DELETED rows are preserved but ignored in stats.',
  };
  EVENT_IDS.forEach(function(id) {
    notes[id + ' Attending'] = 'Yes / No / (blank). Did this submitter attend event "' + id + '"?';
    notes[id + ' Guests']    = 'If attending, how many people in their party are coming to event "' + id + '".';
    notes[id + ' Names']     = 'Pipe-separated names of the attendees for event "' + id + '" (e.g. "Shanay|Partner").';
  });

  const widths = { timestamp: 160, submission_name: 160, invitation_code: 120, status: 90 };
  EVENT_IDS.forEach(function(id) {
    widths[id + ' Attending'] = 90;
    widths[id + ' Guests']    = 80;
    widths[id + ' Names']     = 160;
  });

  _templateWriteHeader(sheet, headers, notes, widths);
  log.push('RSVPs_by_family: rebuilt with ' + headers.length + ' columns. Data wiped.');

  // Dropdowns for each Attending column
  EVENT_IDS.forEach(function(id) {
    const col = _columnIndexToLetter(headers.indexOf(id + ' Attending') + 1);
    _templateAddDropdown(sheet, col + '2:' + col + '1000', ['Yes', 'No']);
  });
  // Status dropdown
  const statusCol = _columnIndexToLetter(headers.indexOf('status') + 1);
  _templateAddDropdown(sheet, statusCol + '2:' + statusCol + '1000', ['ACTIVE', 'DELETED']);

  _templateAddDeletedRowFade(sheet, headers);
}

// ── RSVPs_by_event tab ──────────────────────────────────
function _templateRebuildRSVPEventTab(ss, log) {
  let sheet = ss.getSheetByName(TABS.rsvpByEvent);
  if (!sheet) sheet = ss.insertSheet(TABS.rsvpByEvent);

  const headers = [
    'timestamp', 'submission_name', 'invitation_code',
    'event_id', 'event_name', 'attending', 'guests', 'notes', 'guest_names', 'status',
  ];
  const notes = {
    timestamp:       'When this RSVP was submitted (server-side UTC ISO time).',
    submission_name: 'Name of the guest who submitted the RSVP.',
    invitation_code: 'Invitation code tied to their family in the Guests tab.',
    event_id:        'Which event this row is for (L, S, A, G, W, B).',
    event_name:      'Full event name at the time of submission. Purely for readability — event names may change over time.',
    attending:       'Yes / No for whether the submitter is attending this event.',
    guests:          'If attending, how many people in their party. Zero if declining.',
    notes:           'Free-text notes from the guest (unused in the current UI, reserved for future).',
    guest_names:     'Pipe-separated names of attendees for this event.',
    status:          'ACTIVE or DELETED.',
  };
  const widths = {
    timestamp: 160, submission_name: 160, invitation_code: 120,
    event_id: 90, event_name: 160, attending: 90, guests: 80,
    notes: 200, guest_names: 200, status: 90,
  };

  _templateWriteHeader(sheet, headers, notes, widths);
  log.push('RSVPs_by_event: rebuilt with ' + headers.length + ' columns. Data wiped.');

  _templateAddDropdown(sheet, 'F2:F1000', ['Yes', 'No']);      // attending
  _templateAddDropdown(sheet, 'J2:J1000', ['ACTIVE', 'DELETED']); // status

  _templateAddDeletedRowFade(sheet, headers);
}

// ── migrateToV2 ──────────────────────────────────────────
// ── migrateEventIdsToV5 ───────────────────────────────────
// One-shot, idempotent migration that rewrites legacy single-letter event
// IDs (L, S, A, G, W, B) to their two-letter replacements (Lg, MS, Ma,
// MG, We, BT) across every tab. Needed because _templateRebuildEventsTab
// preserves Events-sheet rows by default, so a rebuildSheetToTemplate
// after the ID rename leaves the Events sheet on the old IDs while the
// rest of the schema (column names, EVENT_IDS constant) moves to the new
// ones. Symptoms of the mismatch: admins add a guest, the guest visits
// the RSVP page and sees no events.
//
// Safe to re-run — every step checks "is the old key still present?"
// before mutating, so a second run is a no-op.
function migrateEventIdsToV5() {
  const OLD_TO_NEW = { L: 'Lg', S: 'MS', A: 'Ma', G: 'MG', W: 'We', B: 'BT' };
  const log = [];
  const errors = [];

  function tryStep(label, fn) {
    try { fn(); }
    catch (e) { errors.push(label + ': ' + e.message); log.push('✗ ' + label + ' — ' + e.message); }
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    // ── Events.id ───────────────────────────────────────
    tryStep('Events.id', function() {
      const sheet = getSheet(TABS.events);
      if (sheet.getLastRow() < 2) { log.push('Events: empty, nothing to migrate.'); return; }
      const lastRow = sheet.getLastRow();
      const range = sheet.getRange(2, 1, lastRow - 1, 1);
      const ids = range.getValues();
      let n = 0;
      for (let i = 0; i < ids.length; i++) {
        const v = String(ids[i][0] || '').trim();
        if (OLD_TO_NEW[v]) { ids[i][0] = OLD_TO_NEW[v]; n++; }
      }
      if (n > 0) range.setValues(ids);
      log.push('Events.id: ' + n + ' rows migrated.');
    });

    // ── Guests.events column + per-event allocation columns ──
    tryStep('Guests', function() {
      const sheet = getSheet(TABS.guests);
      if (sheet.getLastRow() < 2) { log.push('Guests: empty, nothing to migrate.'); return; }
      const lastCol = sheet.getLastColumn();
      const lastRow = sheet.getLastRow();
      const numRows = lastRow - 1;
      const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];

      // Remap events-list cells (single column).
      let eventsRemapped = 0;
      const evCol = headers.indexOf('events');
      if (evCol > -1) {
        const evRange = sheet.getRange(2, evCol + 1, numRows, 1);
        const evVals = evRange.getValues();
        const evOut = new Array(numRows);
        let touched = false;
        for (let r = 0; r < numRows; r++) {
          const before = String(evVals[r][0] || '');
          if (!before) { evOut[r] = [evVals[r][0]]; continue; }
          const after = before.split(',').map(function(s) {
            const id = s.trim();
            return OLD_TO_NEW[id] || id;
          }).filter(Boolean).join(',');
          if (after !== before) { evOut[r] = [after]; eventsRemapped++; touched = true; }
          else { evOut[r] = [before]; }
        }
        if (touched) evRange.setValues(evOut);
      }

      // Copy {old}_guests / {old}_table values into {new}_guests / {new}_table
      // column-by-column to avoid triggering validation on unrelated columns.
      let allocCopied = 0;
      Object.keys(OLD_TO_NEW).forEach(function(oldId) {
        const newId = OLD_TO_NEW[oldId];
        ['_guests', '_table'].forEach(function(suffix) {
          const oldColIdx = headers.indexOf(oldId + suffix);
          const newColIdx = headers.indexOf(newId + suffix);
          if (oldColIdx < 0 || newColIdx < 0) return;
          const oldRange = sheet.getRange(2, oldColIdx + 1, numRows, 1);
          const newRange = sheet.getRange(2, newColIdx + 1, numRows, 1);
          const oldVals = oldRange.getValues();
          const newVals = newRange.getValues();
          const outNew = new Array(numRows);
          const outOld = new Array(numRows);
          let touched = false;
          for (let r = 0; r < numRows; r++) {
            const ov = oldVals[r][0];
            const nv = newVals[r][0];
            if (ov === '' || ov === null || ov === undefined) {
              outNew[r] = [nv];
              outOld[r] = [ov];
              continue;
            }
            if (nv === '' || nv === null || nv === undefined) {
              outNew[r] = [ov];
              allocCopied++;
            } else {
              outNew[r] = [nv];
            }
            outOld[r] = [''];
            touched = true;
          }
          if (touched) {
            newRange.setValues(outNew);
            oldRange.setValues(outOld);
          }
        });
      });

      log.push('Guests.events: ' + eventsRemapped + ' rows remapped; allocations copied: ' + allocCopied + ' cells.');
    });

    // ── RSVPs_by_family per-event columns ──
    tryStep('RSVPs_by_family', function() {
      const sheet = getSheet(TABS.rsvpByFamily);
      if (sheet.getLastRow() < 2) { log.push('RSVPs_by_family: empty, nothing to migrate.'); return; }
      const lastCol = sheet.getLastColumn();
      const lastRow = sheet.getLastRow();
      const numRows = lastRow - 1;
      const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];

      const SUFFIXES = [' Attending', ' Guests', ' Notes', ' Names'];
      let copied = 0;
      Object.keys(OLD_TO_NEW).forEach(function(oldId) {
        const newId = OLD_TO_NEW[oldId];
        SUFFIXES.forEach(function(suffix) {
          const oldColIdx = headers.indexOf(oldId + suffix);
          const newColIdx = headers.indexOf(newId + suffix);
          if (oldColIdx < 0 || newColIdx < 0) return;
          const oldRange = sheet.getRange(2, oldColIdx + 1, numRows, 1);
          const newRange = sheet.getRange(2, newColIdx + 1, numRows, 1);
          const oldVals = oldRange.getValues();
          const newVals = newRange.getValues();
          const outNew = new Array(numRows);
          const outOld = new Array(numRows);
          let touched = false;
          for (let r = 0; r < numRows; r++) {
            const ov = oldVals[r][0];
            const nv = newVals[r][0];
            if (ov === '' || ov === null || ov === undefined) {
              outNew[r] = [nv];
              outOld[r] = [ov];
              continue;
            }
            if (nv === '' || nv === null || nv === undefined) {
              outNew[r] = [ov];
              copied++;
            } else {
              outNew[r] = [nv];
            }
            outOld[r] = [''];
            touched = true;
          }
          if (touched) {
            newRange.setValues(outNew);
            oldRange.setValues(outOld);
          }
        });
      });

      log.push('RSVPs_by_family: ' + copied + ' cells migrated.');
    });

    // ── RSVPs_by_event.event_id ──
    tryStep('RSVPs_by_event', function() {
      const sheet = getSheet(TABS.rsvpByEvent);
      if (sheet.getLastRow() < 2) { log.push('RSVPs_by_event: empty, nothing to migrate.'); return; }
      const lastCol = sheet.getLastColumn();
      const lastRow = sheet.getLastRow();
      const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
      const idCol = headers.indexOf('event_id');
      if (idCol < 0) { log.push('RSVPs_by_event: no event_id column, skipping.'); return; }
      const range = sheet.getRange(2, idCol + 1, lastRow - 1, 1);
      const ids = range.getValues();
      let n = 0;
      for (let i = 0; i < ids.length; i++) {
        const v = String(ids[i][0] || '').trim();
        if (OLD_TO_NEW[v]) { ids[i][0] = OLD_TO_NEW[v]; n++; }
      }
      if (n > 0) range.setValues(ids);
      log.push('RSVPs_by_event.event_id: ' + n + ' rows migrated.');
    });

    bumpAdminCacheVersion();
    log.push('Cache version bumped — next admin read is fresh.');
  } finally {
    lock.releaseLock();
  }

  if (errors.length) {
    Logger.log('migrateEventIdsToV5 finished with errors:\n' + log.join('\n'));
    throw new Error('Migration completed with errors: ' + errors.join(' | '));
  }
  Logger.log('migrateEventIdsToV5 OK:\n' + log.join('\n'));
  return log;
}

// One-shot migration to add new columns for name capture + seating features.
// Safe to run multiple times — only adds missing columns, never overwrites.
// Run once from Apps Script editor, then you can delete this function.
function migrateToV2() {
  const ss = _spreadsheet();
  const log = [];

  function ensureColumns(sheet, requiredHeaders, defaults) {
    if (!sheet || sheet.getLastRow() < 1) return;
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const missing = requiredHeaders.filter(h => !headers.includes(h));
    if (missing.length === 0) return;
    sheet.getRange(1, headers.length + 1, 1, missing.length).setValues([missing]);
    log.push(sheet.getName() + ': added ' + missing.join(', '));

    // Backfill defaults for existing data rows, if any provided
    if (defaults && sheet.getLastRow() > 1) {
      const numRows = sheet.getLastRow() - 1;
      missing.forEach((col, i) => {
        if (defaults[col] !== undefined) {
          const colIdx = headers.length + 1 + i;
          const values = Array(numRows).fill([defaults[col]]);
          sheet.getRange(2, colIdx, numRows, 1).setValues(values);
        }
      });
    }
  }

  // Events: add 'seating' column, default FALSE
  ensureColumns(ss.getSheetByName(TABS.events), ['seating'], { seating: 'FALSE' });

  // Guests: add {id}_table columns for each event
  const tableCols = EVENT_IDS.map(id => id + '_table');
  ensureColumns(ss.getSheetByName(TABS.guests), tableCols);

  // RSVPs_by_event: add adult_names, child_names
  ensureColumns(ss.getSheetByName(TABS.rsvpByEvent), ['adult_names', 'child_names']);

  // RSVPs_by_family: add {id} Adult Names, {id} Child Names per event
  const familyNameCols = [];
  EVENT_IDS.forEach(id => {
    familyNameCols.push(id + ' Adult Names', id + ' Child Names');
  });
  ensureColumns(ss.getSheetByName(TABS.rsvpByFamily), familyNameCols);

  if (log.length === 0) {
    Logger.log('migrateToV2: nothing to do — all columns already present.');
  } else {
    Logger.log('migrateToV2 complete:\n' + log.join('\n'));
  }
  return log;
}

// ── migrateToV3 ──────────────────────────────────────────
// Merges adults/children columns into single guests columns.
// Safe to run multiple times — only adds missing columns, never overwrites.
function migrateToV3() {
  const ss = _spreadsheet();
  const log = [];

  function getHeaders(sheet) {
    if (!sheet || sheet.getLastRow() < 1) return [];
    return sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  }

  function addColumnIfMissing(sheet, headers, colName) {
    if (headers.includes(colName)) return -1;
    const idx = headers.length + 1;
    sheet.getRange(1, idx).setValue(colName);
    headers.push(colName);
    return idx;
  }

  // ── Guests sheet: add {id}_guests, backfill from _adults + _children ──
  const gSheet = ss.getSheetByName(TABS.guests);
  if (gSheet && gSheet.getLastRow() >= 1) {
    const gHeaders = getHeaders(gSheet);
    EVENT_IDS.forEach(id => {
      const colIdx = addColumnIfMissing(gSheet, gHeaders, id + '_guests');
      if (colIdx === -1) return;
      log.push('Guests: added ' + id + '_guests');
      if (gSheet.getLastRow() < 2) return;
      const adultsIdx = gHeaders.indexOf(id + '_adults');
      const childrenIdx = gHeaders.indexOf(id + '_children');
      const numRows = gSheet.getLastRow() - 1;
      const backfill = [];
      const adultsCol = adultsIdx >= 0 ? gSheet.getRange(2, adultsIdx + 1, numRows, 1).getValues() : null;
      const childrenCol = childrenIdx >= 0 ? gSheet.getRange(2, childrenIdx + 1, numRows, 1).getValues() : null;
      for (let r = 0; r < numRows; r++) {
        const a = adultsCol ? (Number(adultsCol[r][0]) || 0) : 0;
        const c = childrenCol ? (Number(childrenCol[r][0]) || 0) : 0;
        backfill.push([a + c]);
      }
      gSheet.getRange(2, colIdx, numRows, 1).setValues(backfill);
      log.push('Guests: backfilled ' + id + '_guests for ' + numRows + ' rows');
    });
  }

  // ── RSVPs_by_event: add guests, guest_names ──
  const evSheet = ss.getSheetByName(TABS.rsvpByEvent);
  if (evSheet && evSheet.getLastRow() >= 1) {
    const evHeaders = getHeaders(evSheet);
    const guestsIdx = addColumnIfMissing(evSheet, evHeaders, 'guests');
    const namesIdx = addColumnIfMissing(evSheet, evHeaders, 'guest_names');
    if (guestsIdx !== -1 || namesIdx !== -1) {
      log.push('RSVPs_by_event: added ' + [guestsIdx !== -1 ? 'guests' : '', namesIdx !== -1 ? 'guest_names' : ''].filter(Boolean).join(', '));
      if (evSheet.getLastRow() >= 2) {
        const numRows = evSheet.getLastRow() - 1;
        const adultsIdx = evHeaders.indexOf('adults');
        const childrenIdx = evHeaders.indexOf('children');
        const aNamesIdx = evHeaders.indexOf('adult_names');
        const cNamesIdx = evHeaders.indexOf('child_names');
        const adultsCol = adultsIdx >= 0 ? evSheet.getRange(2, adultsIdx + 1, numRows, 1).getValues() : null;
        const childrenCol = childrenIdx >= 0 ? evSheet.getRange(2, childrenIdx + 1, numRows, 1).getValues() : null;
        const aNamesCol = aNamesIdx >= 0 ? evSheet.getRange(2, aNamesIdx + 1, numRows, 1).getValues() : null;
        const cNamesCol = cNamesIdx >= 0 ? evSheet.getRange(2, cNamesIdx + 1, numRows, 1).getValues() : null;
        if (guestsIdx !== -1) {
          const backfill = [];
          for (let r = 0; r < numRows; r++) {
            const a = adultsCol ? (Number(adultsCol[r][0]) || 0) : 0;
            const c = childrenCol ? (Number(childrenCol[r][0]) || 0) : 0;
            backfill.push([a + c]);
          }
          evSheet.getRange(2, guestsIdx, numRows, 1).setValues(backfill);
        }
        if (namesIdx !== -1) {
          const backfill = [];
          for (let r = 0; r < numRows; r++) {
            const an = aNamesCol ? String(aNamesCol[r][0] || '') : '';
            const cn = cNamesCol ? String(cNamesCol[r][0] || '') : '';
            backfill.push([(an + '|' + cn).split('|').filter(Boolean).join('|')]);
          }
          evSheet.getRange(2, namesIdx, numRows, 1).setValues(backfill);
        }
        log.push('RSVPs_by_event: backfilled ' + numRows + ' rows');
      }
    }
  }

  // ── RSVPs_by_family: add {id} Guests, {id} Names ──
  const famSheet = ss.getSheetByName(TABS.rsvpByFamily);
  if (famSheet && famSheet.getLastRow() >= 1) {
    const famHeaders = getHeaders(famSheet);
    const numRows = famSheet.getLastRow() >= 2 ? famSheet.getLastRow() - 1 : 0;
    EVENT_IDS.forEach(id => {
      const gIdx = addColumnIfMissing(famSheet, famHeaders, id + ' Guests');
      const nIdx = addColumnIfMissing(famSheet, famHeaders, id + ' Names');
      if (gIdx === -1 && nIdx === -1) return;
      log.push('RSVPs_by_family: added ' + [gIdx !== -1 ? id + ' Guests' : '', nIdx !== -1 ? id + ' Names' : ''].filter(Boolean).join(', '));
      if (numRows === 0) return;
      const adultsIdx = famHeaders.indexOf(id + ' Adults');
      const childrenIdx = famHeaders.indexOf(id + ' Children');
      const aNamesIdx = famHeaders.indexOf(id + ' Adult Names');
      const cNamesIdx = famHeaders.indexOf(id + ' Child Names');
      if (gIdx !== -1) {
        const adultsCol = adultsIdx >= 0 ? famSheet.getRange(2, adultsIdx + 1, numRows, 1).getValues() : null;
        const childrenCol = childrenIdx >= 0 ? famSheet.getRange(2, childrenIdx + 1, numRows, 1).getValues() : null;
        const backfill = [];
        for (let r = 0; r < numRows; r++) {
          const a = adultsCol ? (Number(adultsCol[r][0]) || 0) : 0;
          const c = childrenCol ? (Number(childrenCol[r][0]) || 0) : 0;
          backfill.push([a + c]);
        }
        famSheet.getRange(2, gIdx, numRows, 1).setValues(backfill);
      }
      if (nIdx !== -1) {
        const aNamesCol = aNamesIdx >= 0 ? famSheet.getRange(2, aNamesIdx + 1, numRows, 1).getValues() : null;
        const cNamesCol = cNamesIdx >= 0 ? famSheet.getRange(2, cNamesIdx + 1, numRows, 1).getValues() : null;
        const backfill = [];
        for (let r = 0; r < numRows; r++) {
          const an = aNamesCol ? String(aNamesCol[r][0] || '') : '';
          const cn = cNamesCol ? String(cNamesCol[r][0] || '') : '';
          backfill.push([(an + '|' + cn).split('|').filter(Boolean).join('|')]);
        }
        famSheet.getRange(2, nIdx, numRows, 1).setValues(backfill);
      }
    });
  }

  if (log.length === 0) {
    Logger.log('migrateToV3: nothing to do — all columns already present.');
  } else {
    Logger.log('migrateToV3 complete:\n' + log.join('\n'));
  }
  return log;
}

function ensureStatusColumn(sheet) {
  if (!sheet || sheet.getLastRow() < 1) return;
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  if (!headers.includes('status')) {
    sheet.getRange(1, headers.length + 1).setValue('status');
  }
}

/*
  DAILY DIGEST SETUP:
  1. In Apps Script editor click the clock icon (Triggers) in the left sidebar
  2. Click "+ Add Trigger" (bottom right)
  3. Function to run: sendDailyDigest
  4. Event source: Time-driven
  5. Type: Day timer
  6. Time: 8:00 AM – 9:00 AM
  7. Click Save
  This will email NOTIFICATION_EMAIL every morning with an RSVP summary.
*/
function sendDailyDigest() {
  if (!NOTIFICATION_EMAIL) return;
  try {
    var stats = getStats();
    if (stats.totalGuests === 0) return;

    var allEventsData = getEvents();
    var eventLines = (stats.perEvent || []).map(function(ev) {
      var evtConfig = allEventsData.find(function(e) { return e.id === ev.id; }) || {};
      return '  ' + (evtConfig.icon || '') + ' ' + (evtConfig.name || ev.id) + ':' +
        ' ' + ev.attendingGuests + ' guests attending' +
        ', ' + ev.pending + ' pending';
    }).join('\n');

    var subject = 'Daily RSVP Update — ' +
      new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

    var body = [
      'Daily RSVP Summary',
      '══════════════════',
      'Total Guests:       ' + stats.totalGuests,
      'RSVPd:              ' + stats.rsvpd,
      'Pending:            ' + stats.pending,
      'Guests Confirmed:   ' + stats.confirmedGuests,
      stats.duplicates > 0 ? '⚠ Duplicates:     ' + stats.duplicates : '',
      '',
      'Per Event:',
      eventLines,
      '',
      '——',
      'View full details in your admin panel.',
    ].filter(Boolean).join('\n');

    MailApp.sendEmail({
      to:      NOTIFICATION_EMAIL,
      subject: subject,
      body:    body,
      name:    'Wedding RSVP System',
    });
  } catch (err) {
    Logger.log('Daily digest failed: ' + err.message);
  }
}

// ── setupProperties ─────────────────────────────────────
// Run once from Apps Script editor to store secrets securely.
// Security finding #1: this function used to WRITE the sheet ID and a
// default PIN as literals — in a public repo that IS the live secret. It is
// now a read-only checker. Set the two properties by hand in the editor:
//   gear icon → Project Settings → Script Properties → Add script property
//     SHEET_ID  = <your Google Sheet id from its URL>
//     ADMIN_PIN = <a strong PIN, 8+ chars; never '2027'>
// Then run this to confirm they're present. It never prints the PIN.
function setupProperties() {
  const props = PropertiesService.getScriptProperties();
  const sheetId = String(props.getProperty('SHEET_ID') || '').trim();
  const pin     = String(props.getProperty('ADMIN_PIN') || '').trim();
  const problems = [];
  if (!sheetId) problems.push('SHEET_ID is not set.');
  if (!pin)     problems.push('ADMIN_PIN is not set.');
  else if (pin === '2027') problems.push('ADMIN_PIN is still the old published default "2027" — rotate it.');
  else if (pin.length < 8) problems.push('ADMIN_PIN is shorter than 8 characters — choose a stronger one.');
  if (problems.length) {
    Logger.log('NOT READY:\n  - ' + problems.join('\n  - '));
    throw new Error(problems.join(' '));
  }
  Logger.log('OK — SHEET_ID set (' + sheetId.slice(0, 6) + '…), ADMIN_PIN set (' + pin.length + ' chars, not shown).');
  // Optional, but without it nobody hears about new RSVPs.
  const notify = _emailListProp('NOTIFICATION_EMAIL');
  Logger.log(notify
    ? 'NOTIFICATION_EMAIL set — RSVP alerts go to ' + notify.split(',').length + ' address(es): ' + notify
    : 'NOTE: NOTIFICATION_EMAIL is not set — no "New RSVP" emails will be sent. Add it in Script Properties.');
}

// ── Message Config (server-persisted) ───────────────────
const DEFAULT_MSG_CONFIG = {
  settings: {
    rsvpUrl: 'https://jainishanay.com',
    chaseDeadline: '30 October 2026',
    inviteDeadline: '30 October 2026',
    defaultCountryCode: '+254',
  },
  templates: [
    {
      id: 't_invite',
      name: 'Initial Invite',
      body:
        'Hi {{name}} \u{1F48C}\n\n' +
        'Jaini & Shanay would love for you to join them in celebrating their wedding this December.\n\n' +
        'You can see the full programme of events and RSVP here:\n' +
        '{{url}}\n\n' +
        'To sign in, use:\n' +
        '  Name: {{name}}\n' +
        '  Code: {{code}}\n\n' +
        'Please respond by {{deadline}} so we can finalise everything.\n\n' +
        'Any questions, just reply here.\n\n' +
        'With love,\nJaini & Shanay',
    },
    {
      id: 't_chase',
      name: 'Chase-Up',
      body:
        'Hi {{name}} \u{1F490}\n\n' +
        'Just a gentle nudge about our wedding RSVP \u2014 we\u2019d hate to miss you!\n\n' +
        'RSVP link: {{url}}\n\n' +
        'To sign in, use:\n' +
        '  Name: {{name}}\n' +
        '  Code: {{code}}\n\n' +
        'Please try to respond by {{deadline}}. A quick yes or no on the site really helps us lock in numbers.\n\n' +
        'Thank you!\nJaini & Shanay',
    },
    {
      id: 't_final_reminder',
      name: 'Final Reminder',
      body:
        'Hi {{name}} \u{23F0}\n\n' +
        'Final reminder \u2014 our RSVP deadline is {{deadline}}.\n\n' +
        'If you haven\u2019t yet, please take a moment to respond:\n' +
        '{{url}}\n\n' +
        'To sign in, use:\n' +
        '  Name: {{name}}\n' +
        '  Code: {{code}}\n\n' +
        'Thank you so much!\nJaini & Shanay',
    },
    {
      id: 't_thank_you',
      name: 'Thank You (post-RSVP)',
      body:
        'Hi {{name}} \u{1F49B}\n\n' +
        'Thank you so much for your RSVP \u2014 we can\u2019t wait to celebrate with you!\n\n' +
        'You can revisit the site anytime to see event details or your confirmed invitations:\n' +
        '{{url}}\n\n' +
        'We\u2019ll be in touch closer to the date with any updates.\n\n' +
        'With love,\nJaini & Shanay',
    },
    {
      id: 't_save_the_date',
      name: 'Save the Date',
      body:
        'Hi {{name}} \u{1F495}\n\n' +
        'Save the date \u2014 Jaini & Shanay are getting married this December!\n\n' +
        'Full invitation and RSVP details are here:\n' +
        '{{url}}\n\n' +
        'More to follow soon.\n\n' +
        'Love,\nJaini & Shanay',
    },
  ],
  relationshipDefaults: {},
};

// Force-write DEFAULT_MSG_CONFIG to script properties, overwriting whatever is
// currently saved. Run this once from the Apps Script editor to push refreshed
// templates into the live admin when the defaults above have changed (new
// templates added, wording tweaked, etc.). The admin reads from the saved
// property on load, so without this the admin keeps its old saved copy
// indefinitely.
function seedMessageConfig() {
  PropertiesService.getScriptProperties().setProperty(
    'MSG_CONFIG',
    JSON.stringify(DEFAULT_MSG_CONFIG)
  );
  Logger.log(
    'Seeded MSG_CONFIG with ' + DEFAULT_MSG_CONFIG.templates.length +
    ' templates and settings ' + JSON.stringify(DEFAULT_MSG_CONFIG.settings)
  );
}

function getMessageConfig() {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty('MSG_CONFIG');
    if (raw) {
      const cfg = JSON.parse(raw);
      if (cfg && cfg.templates && cfg.templates.length > 0) return cfg;
    }
  } catch (e) { Logger.log('getMessageConfig parse error: ' + e.message); }
  return JSON.parse(JSON.stringify(DEFAULT_MSG_CONFIG));
}

function saveMessageConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('Invalid config');
  if (!Array.isArray(config.templates)) throw new Error('templates must be an array');
  config.templates.forEach(function(t, i) {
    if (!t.id || !t.name || typeof t.body !== 'string') throw new Error('Template ' + i + ' missing id/name/body');
  });
  if (!config.settings || typeof config.settings !== 'object') config.settings = {};
  if (!config.relationshipDefaults || typeof config.relationshipDefaults !== 'object') config.relationshipDefaults = {};
  PropertiesService.getScriptProperties().setProperty('MSG_CONFIG', JSON.stringify(config));
  return { saved: true };
}
