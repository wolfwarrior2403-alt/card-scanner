/**
 * Card Scanner – Google Apps Script backend
 * ------------------------------------------------------------
 * Bind this script to the Google Sheet (Extensions > Apps Script).
 * It receives card photos from the PWA, reads them, stores the
 * photo in Google Drive and appends a row to the "Contacts" tab.
 *
 * Script Properties (Project Settings > Script properties):
 *   APP_TOKEN       – shared secret the PWA must send (setup() creates one)
 *   GEMINI_API_KEY  – optional but recommended: AI card reading
 *                     (get a key at https://aistudio.google.com/apikey).
 *                     Without it the script uses Google Drive OCR + rules.
 */

const CONFIG = {
  SHEET_NAME: 'Contacts',
  FOLDER_NAME: 'Business Card Photos',
  GEMINI_MODEL: 'gemini-2.5-flash',   // change if Google renames the model
  PUBLIC_PREVIEW: true,                // true = photo thumbnail shows inside the Sheet
                                       // (photo becomes viewable by anyone with its link)
};

const HEADERS = [
  'Timestamp', 'Name', 'Email', 'Company', 'Title', 'Phone', 'Country',
  'Event', 'Card Photo', 'Card Photo Link', 'Notes',
];

/* ---------------- entry points ---------------- */

function doGet() {
  return json_({ ok: true, app: 'Card Scanner backend', time: new Date().toISOString() });
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    const token = PropertiesService.getScriptProperties().getProperty('APP_TOKEN');
    if (!token || body.token !== token) return json_({ ok: false, error: 'Unauthorized – check the access code in Settings.' });

    switch (body.action) {
      case 'ping':    return json_({ ok: true, ai: !!geminiKey_() });
      case 'extract': return json_(extract_(body));
      case 'save':    return json_(save_(body));
      default:        return json_({ ok: false, error: 'Unknown action' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

/** Run once from the editor: creates the tab, the Drive folder and an access code. */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('APP_TOKEN');
  if (!token) {
    token = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    props.setProperty('APP_TOKEN', token);
  }
  getSheet_();
  getFolder_();
  Logger.log('Setup complete. Access code for the app: ' + token);
  Logger.log(geminiKey_() ? 'AI card reading: ON (Gemini key found)' : 'AI card reading: OFF – using Drive OCR fallback. Add GEMINI_API_KEY for better results.');
}

/* ---------------- actions ---------------- */

function extract_(body) {
  if (!body.image) throw new Error('No image received');
  const b64 = stripDataUrl_(body.image);
  const blob = Utilities.newBlob(Utilities.base64Decode(b64), 'image/jpeg', 'card-' + Date.now() + '.jpg');
  const file = getFolder_().createFile(blob);
  let fields = {};
  try { fields = readCard_(b64, blob); } catch (err) { fields = { _error: String(err) }; }
  return { ok: true, fileId: file.getId(), fields: fields };
}

function save_(body) {
  let fields = clean_(body.fields || {});
  let fileId = body.fileId || '';

  // Offline-queued items arrive with the raw image and maybe blank fields.
  if (!fileId && body.image) {
    const r = extract_(body);
    fileId = r.fileId;
    Object.keys(r.fields || {}).forEach(function (k) {
      if (!fields[k] && r.fields[k] && k.charAt(0) !== '_') fields[k] = String(r.fields[k]);
    });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet_();
    let link = '';
    if (fileId) {
      const file = DriveApp.getFileById(fileId);
      const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
      file.setName((fields.name || 'Unknown') + ' - ' + stamp + '.jpg');
      if (CONFIG.PUBLIC_PREVIEW) file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      link = file.getUrl();
    }

    const ts = body.capturedAt ? new Date(body.capturedAt) : new Date();
    sheet.appendRow([
      ts, safe_(fields.name), safe_(fields.email), safe_(fields.company), safe_(fields.title),
      safe_(fields.phone), safe_(fields.country), safe_(body.event), '', link, safe_(fields.notes),
    ]);
    const row = sheet.getLastRow();
    if (fileId && CONFIG.PUBLIC_PREVIEW) {
      sheet.getRange(row, 9).setFormula('=IMAGE("https://drive.google.com/thumbnail?id=' + fileId + '&sz=w400")');
      sheet.setRowHeight(row, 110);
    }
    return { ok: true, row: row, fields: fields };
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- card reading ---------------- */

function readCard_(b64, blob) {
  if (geminiKey_()) {
    try { return gemini_(b64); } catch (err) { Logger.log('Gemini failed, falling back to OCR: ' + err); }
  }
  return parseText_(ocr_(blob));
}

function gemini_(b64) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + CONFIG.GEMINI_MODEL +
              ':generateContent?key=' + encodeURIComponent(geminiKey_());
  const prompt =
    'This is a photo of a business card (often of a lawyer or law firm). Extract the details and reply ONLY with JSON:\n' +
    '{"name":"","email":"","company":"","title":"","phone":"","country":""}\n' +
    'Rules: name = the person\'s full name (not the firm). email = the person\'s email in lowercase. ' +
    'country = full English country name; if not written, infer it from the address, city or phone country code; empty string if unknown. ' +
    'phone = main phone with country code if shown. Use "" for anything missing. Do not invent details.';
  const payload = {
    contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: b64 } }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json' },
  };
  const res = UrlFetchApp.fetch(url, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error('Gemini HTTP ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300));
  const data = JSON.parse(res.getContentText());
  const text = data.candidates[0].content.parts.map(function (p) { return p.text || ''; }).join('');
  const out = JSON.parse(text.replace(/^```json|```$/g, '').trim());
  return clean_(out);
}

/** Google Drive OCR (needs the "Drive API" advanced service enabled). */
function ocr_(blob) {
  const doc = Drive.Files.create(
    { name: 'ocr-temp-' + Date.now(), mimeType: 'application/vnd.google-apps.document' },
    blob, { ocrLanguage: 'en' }
  );
  try {
    return DocumentApp.openById(doc.id).getBody().getText();
  } finally {
    try { DriveApp.getFileById(doc.id).setTrashed(true); } catch (e) {}
  }
}

function parseText_(text) {
  const lines = String(text || '').split(/\n+/).map(function (l) { return l.trim(); }).filter(Boolean);
  const all = lines.join('\n');

  const emailM = all.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const phoneM = all.match(/(\+\d[\d\s().-]{7,}\d)|(\(?\d{2,4}\)?[\s.-]\d{3,4}[\s.-]\d{3,4})/);
  const firmWords = /\b(llp|llc|law|legal|associates|advocates?|attorneys?|solicitors?|chambers|partners|ltd|limited|inc|firm|group|gmbh|s\.?a\.?|abogados|avocats|rechtsanw)/i;
  const titleWords = /\b(partner|associate|counsel|attorney|advocate|solicitor|director|managing|senior|founder|ceo|head|lawyer|barrister|of counsel)\b/i;

  let name = '', company = '', title = '';
  lines.forEach(function (l) {
    if (/[@\d]|www\.|http/i.test(l)) return;
    const words = l.split(/\s+/);
    if (!company && firmWords.test(l)) { company = l; return; }
    if (!title && titleWords.test(l) && words.length <= 6) { title = l; return; }
    if (!name && words.length >= 2 && words.length <= 4 && /^[A-Za-zÀ-ÿ.'’\- ]+$/.test(l)) name = titleCase_(l);
  });

  return {
    name: name,
    email: emailM ? emailM[0].toLowerCase() : '',
    company: company,
    title: title,
    phone: phoneM ? phoneM[0].trim() : '',
    country: guessCountry_(all, phoneM ? phoneM[0] : ''),
  };
}

const COUNTRIES_ = ['United States','United Kingdom','India','Canada','Australia','New Zealand','Ireland','Germany','France','Italy','Spain',
  'Portugal','Netherlands','Belgium','Switzerland','Austria','Sweden','Norway','Denmark','Finland','Poland','Czech Republic','Greece','Turkey',
  'Russia','Ukraine','Israel','United Arab Emirates','Saudi Arabia','Qatar','Kuwait','Bahrain','Oman','Egypt','South Africa','Nigeria','Kenya',
  'Ghana','Morocco','China','Hong Kong','Taiwan','Japan','South Korea','Singapore','Malaysia','Indonesia','Thailand','Vietnam','Philippines',
  'Pakistan','Bangladesh','Sri Lanka','Nepal','Brazil','Argentina','Chile','Colombia','Peru','Mexico','Luxembourg','Cyprus','Malta','Hungary','Romania'];

const ALIASES_ = { 'USA': 'United States', 'U.S.A': 'United States', 'U.S.': 'United States', 'UK': 'United Kingdom', 'U.K.': 'United Kingdom',
  'England': 'United Kingdom', 'London': 'United Kingdom', 'UAE': 'United Arab Emirates', 'Dubai': 'United Arab Emirates', 'New York': 'United States',
  'Deutschland': 'Germany', 'Korea': 'South Korea', 'Holland': 'Netherlands', 'Mumbai': 'India', 'New Delhi': 'India', 'Ahmedabad': 'India' };

const DIAL_ = { '1': 'United States', '7': 'Russia', '20': 'Egypt', '27': 'South Africa', '30': 'Greece', '31': 'Netherlands', '32': 'Belgium',
  '33': 'France', '34': 'Spain', '39': 'Italy', '41': 'Switzerland', '43': 'Austria', '44': 'United Kingdom', '45': 'Denmark', '46': 'Sweden',
  '47': 'Norway', '48': 'Poland', '49': 'Germany', '52': 'Mexico', '54': 'Argentina', '55': 'Brazil', '56': 'Chile', '57': 'Colombia', '60': 'Malaysia',
  '61': 'Australia', '62': 'Indonesia', '63': 'Philippines', '64': 'New Zealand', '65': 'Singapore', '66': 'Thailand', '81': 'Japan', '82': 'South Korea',
  '84': 'Vietnam', '86': 'China', '90': 'Turkey', '91': 'India', '92': 'Pakistan', '94': 'Sri Lanka', '234': 'Nigeria', '254': 'Kenya', '351': 'Portugal',
  '352': 'Luxembourg', '353': 'Ireland', '357': 'Cyprus', '358': 'Finland', '852': 'Hong Kong', '880': 'Bangladesh', '886': 'Taiwan', '965': 'Kuwait',
  '966': 'Saudi Arabia', '968': 'Oman', '971': 'United Arab Emirates', '972': 'Israel', '973': 'Bahrain', '974': 'Qatar', '977': 'Nepal' };

function guessCountry_(text, phone) {
  for (let i = 0; i < COUNTRIES_.length; i++) {
    if (new RegExp('\\b' + COUNTRIES_[i] + '\\b', 'i').test(text)) return COUNTRIES_[i];
  }
  for (const a in ALIASES_) {
    if (new RegExp('(^|[^A-Za-z])' + a.replace(/\./g, '\\.') + '([^A-Za-z]|$)').test(text)) return ALIASES_[a];
  }
  const m = String(phone || '').match(/^\+\s?(\d{1,3})/);
  if (m) {
    const d = m[1];
    for (let len = 3; len >= 1; len--) { if (DIAL_[d.slice(0, len)]) return DIAL_[d.slice(0, len)]; }
  }
  return '';
}

/* ---------------- helpers ---------------- */

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sh) sh = ss.insertSheet(CONFIG.SHEET_NAME);
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADERS);
    sh.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold').setBackground('#1f2a44').setFontColor('#ffffff');
    sh.setFrozenRows(1);
    sh.setColumnWidth(9, 180);
  }
  return sh;
}

function getFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  const it = DriveApp.getFoldersByName(CONFIG.FOLDER_NAME);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(CONFIG.FOLDER_NAME);
  props.setProperty('FOLDER_ID', folder.getId());
  return folder;
}

function geminiKey_() { return PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY'); }
function stripDataUrl_(s) { return String(s).replace(/^data:image\/\w+;base64,/, ''); }
function titleCase_(s) { return s.toLowerCase().replace(/(^|[\s'’-])([a-zà-ÿ])/g, function (m, a, b) { return a + b.toUpperCase(); }); }
function safe_(v) { v = v == null ? '' : String(v).trim(); return /^[=+\-@]/.test(v) ? "'" + v : v; }
function clean_(o) {
  const out = {};
  ['name', 'email', 'company', 'title', 'phone', 'country', 'notes'].forEach(function (k) { out[k] = o && o[k] ? String(o[k]).trim() : ''; });
  if (out.email) out.email = out.email.toLowerCase();
  return out;
}
function json_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
