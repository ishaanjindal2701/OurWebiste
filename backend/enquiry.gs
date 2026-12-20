/** @OnlyCurrentDoc */
/* ============================================================================
   PrismRay Studios: website enquiry backend (Google Apps Script)

   What it does, for every enquiry the website sends:
     1. Checks it on the server (required fields, formats, spam traps, rate limit).
     2. Logs it as a new row in the "Enquiries" sheet, so no lead is ever lost.
     3. Emails Ishaan every detail, with one-tap WhatsApp / Call / Reply buttons.
     4. Emails the visitor a short confirmation with portfolio links.

   Setup: see backend/SETUP.md (about 5 minutes).

   QUOTAS: a free Gmail account can send roughly 100 emails a day through
   Apps Script (MailApp counts each recipient). Every enquiry uses 2 of them:
   the notification to Ishaan and the auto-reply to the visitor. That is plenty
   for enquiries, but if the quota ever runs out, the auto-reply is the first
   thing to switch off (set SEND_AUTOREPLY to false). The script also skips the
   auto-reply on its own when AUTOREPLY_QUOTA_RESERVE or fewer emails are left
   for the day, so Ishaan's notifications keep arriving.

   @OnlyCurrentDoc (first line) limits the script to the one Google Sheet it is
   attached to, instead of every spreadsheet in the account.
   ========================================================================== */

const CONFIG = {
  OWNER_EMAIL: "prismraystudios@gmail.com",
  OWNER_NAME: "Ishaan Jindal",
  STUDIO_NAME: "PrismRay Studios",
  SHEET_NAME: "Enquiries",
  WHATSAPP_NUMBER: "918641032960",
  PORTFOLIO: {
    auren: "https://www.youtube.com/watch?v=hW-YvOeF-y4",
    musicVideo: "https://www.youtube.com/watch?v=yM35HE9_R3M",
    ads: "https://drive.google.com/drive/folders/1RcwdoytwREgNX-njumFmmD7YEXQLhZYG?usp=sharing",
    full: "https://drive.google.com/drive/folders/1dYkV1Lm5A-XQbQyd_IsVfOmx1MRUeBbj?usp=sharing"
  },
  SEND_AUTOREPLY: true,
  SHARED_TOKEN: "" // set during setup; the website sends the same value
};

/* Less likely to need changing */
const TIME_ZONE = "Asia/Kolkata";
const MIN_ELAPSED_MS = 3000;           // faster than this from page load to submit = a bot
const RATE_LIMIT = { max: 3, windowSeconds: 3600 }; // per email address
const AUTOREPLY_QUOTA_RESERVE = 10;    // keep this many daily emails for Ishaan's notifications
const LIMITS = {
  name: 80, email: 254, phone: 30, company: 120, need: 60, budget: 60, timeline: 60,
  message: 3000, pageUrl: 500, referrer: 500, utm: 100, token: 200
};
const HEADERS = [
  "Timestamp (IST)", "Name", "Email", "Phone", "Company", "Need", "Budget", "Timeline",
  "Message", "Page URL", "Referrer / UTM source", "Status", "Notes"
];
const COL = { timestamp: 1, name: 2, email: 3, phone: 4, company: 5, need: 6, budget: 7,
  timeline: 8, message: 9, pageUrl: 10, source: 11, status: 12, notes: 13 };
const STATUS_OPTIONS = ["New", "Contacted", "Quoted", "Won", "Lost", "Spam"];

/* Colours used in the emails (the website's black and gold) */
const C = { void: "#07050A", gold: "#D4A017", paleGold: "#F0D060", champagne: "#E8D5A3",
  ink: "#1A1714", paper: "#FAF7F0", line: "#E6DCC6", muted: "#6B6256" };

/* ============================================================================
   Web app entry points
   ========================================================================== */

/** Open the web app URL in a browser to check it is live. */
function doGet() {
  return json_({ ok: true, service: "prismray-enquiry" });
}

/**
 * The website POSTs the enquiry as JSON with Content-Type text/plain
 * (text/plain avoids a CORS preflight, which Apps Script cannot answer).
 */
function doPost(e) {
  let raw;
  try {
    raw = JSON.parse((e && e.postData && e.postData.contents) || "");
  } catch (err) {
    return json_({ ok: false, error: "Invalid request." });
  }
  try {
    return json_(handleEnquiry_(raw));
  } catch (err) {
    console.error("Unexpected error: " + errMsg_(err));
    return json_({ ok: false, error: "Server error." });
  }
}

/* ============================================================================
   The enquiry pipeline
   ========================================================================== */

function handleEnquiry_(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Invalid request." };
  }

  // 1. Spam traps. Bots get a silent "ok" so they learn nothing; nothing is logged or sent.
  if (clean_(raw.website, 200)) return { ok: true };
  const elapsed = Number(raw.elapsedMs);
  if (!isFinite(elapsed) || elapsed < MIN_ELAPSED_MS) return { ok: true };

  // 2. Shared token (only checked when one is set)
  if (CONFIG.SHARED_TOKEN && String(raw.token || "") !== CONFIG.SHARED_TOKEN) {
    return { ok: false, error: "Unauthorised." };
  }

  // 3. Server-side validation
  const v = validateEnquiry_(raw);
  if (!v.ok) return { ok: false, error: v.errors.join(" "), fields: v.fields };
  const d = v.data;
  const notes = v.notes.slice();

  // 4. Rate limit + sheet row, under a lock so simultaneous enquiries don't clash
  let saved = null;
  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    try { lock.waitLock(20000); locked = true; } catch (err) { notes.push("Saved without lock (busy)."); }
    if (isRateLimited_(d.email)) {
      return { ok: false, code: "rate_limited", retry: false,
        error: "Too many enquiries from this email address in the last hour. Please WhatsApp us instead." };
    }
    try {
      saved = logRow_(d, notes);
    } catch (err) {
      notes.push("Sheet error: " + errMsg_(err));
      console.error("Sheet error: " + errMsg_(err));
    }
  } finally {
    if (locked) lock.releaseLock();
  }

  // 5. Notification to Ishaan (sent even if the sheet failed, so the lead survives)
  let ownerSent = false;
  try {
    sendOwnerEmail_(d, saved, notes);
    ownerSent = true;
  } catch (err) {
    notes.push("Notification email failed: " + errMsg_(err));
    console.error("Notification email failed: " + errMsg_(err));
  }

  // 6. Auto-reply to the visitor
  let autoreply = false;
  if (!CONFIG.SEND_AUTOREPLY) {
    // switched off in CONFIG
  } else if (d.possibleSpam) {
    notes.push("Auto-reply not sent (possible spam).");
  } else if (remainingQuota_() <= AUTOREPLY_QUOTA_RESERVE) {
    notes.push("Auto-reply skipped: daily email quota is low.");
  } else {
    try {
      sendAutoReply_(d);
      autoreply = true;
    } catch (err) {
      notes.push("Auto-reply failed: " + errMsg_(err));
      console.error("Auto-reply failed: " + errMsg_(err));
    }
  }

  // 7. Record anything that went wrong next to the lead
  if (saved && notes.length) {
    try { saved.sheet.getRange(saved.row, COL.notes).setValue(sheetSafe_(notes.join(" "))); } catch (err) { /* row is saved; notes are a bonus */ }
  }

  if (!saved && !ownerSent) return { ok: false, error: "Could not save the enquiry." };
  return { ok: true, autoreply: autoreply };
}

/* ============================================================================
   Validation and cleaning
   ========================================================================== */

/** Trims, strips control characters and cuts a value to a maximum length. */
function clean_(value, max, multiline) {
  if (value === null || value === undefined || typeof value === "object") return "";
  let s = String(value).replace(/\r\n?/g, "\n");
  if (multiline) {
    s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\n{4,}/g, "\n\n\n");
  } else {
    s = s.replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s{2,}/g, " ");
  }
  s = s.trim();
  return s.length > max ? s.slice(0, max).trim() : s;
}

/** Same rule as the HTML email input. */
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

function phoneDigits_(phone) {
  const stripped = String(phone || "").replace(/[\s+\-()]/g, "");
  return /^\d{7,15}$/.test(stripped) ? stripped : "";
}

function validateEnquiry_(raw) {
  const errors = [];
  const fields = [];
  const notes = [];

  const rawMessage = clean_(raw.message, 20000, true);
  const d = {
    name: clean_(raw.name, 200),
    email: clean_(raw.email, 300),
    phone: clean_(raw.phone, LIMITS.phone),
    company: clean_(raw.company, LIMITS.company),
    need: clean_(raw.need, LIMITS.need),
    budget: clean_(raw.budget, LIMITS.budget),
    timeline: clean_(raw.timeline, LIMITS.timeline),
    message: rawMessage.length > LIMITS.message ? rawMessage.slice(0, LIMITS.message) : rawMessage,
    pageUrl: clean_(raw.pageUrl, LIMITS.pageUrl),
    referrer: clean_(raw.referrer, LIMITS.referrer),
    utmSource: clean_(raw.utm_source, LIMITS.utm),
    utmMedium: clean_(raw.utm_medium, LIMITS.utm),
    utmCampaign: clean_(raw.utm_campaign, LIMITS.utm),
    receivedAt: new Date()
  };

  if (d.name.length < 2 || d.name.length > LIMITS.name) {
    errors.push("Please enter your name (2 to 80 characters).");
    fields.push("name");
  }
  if (!d.email || d.email.length > LIMITS.email || !EMAIL_RE.test(d.email)) {
    errors.push("Please enter a valid email address.");
    fields.push("email");
  }
  d.phoneDigits = phoneDigits_(d.phone);
  if (!d.phoneDigits) {
    errors.push("Please enter a phone number with 7 to 15 digits.");
    fields.push("phone");
  }
  if (rawMessage.length > LIMITS.message) {
    notes.push("Message was " + rawMessage.length + " characters; cut to " + LIMITS.message + ".");
  }

  // Looks like spam: still logged (never lose a lead), but no auto-reply is sent
  const links = (d.message.match(/https?:\/\/|www\./gi) || []).length;
  d.possibleSpam = links >= 3 || /https?:\/\/|www\./i.test(d.name);
  if (d.possibleSpam) notes.push("Possible spam (" + links + " links).");

  d.firstName = d.name.split(" ")[0] || d.name;
  return { ok: errors.length === 0, errors: errors, fields: fields, notes: notes, data: d };
}

/** Lowercase-friendly phrase for "your enquiry about …". */
function needPhrase_(need) {
  const map = {
    "AI ad creatives": "AI ad creatives",
    "Micro-drama series": "a micro-drama series",
    "Brand film": "a brand film",
    "Music video": "a music video",
    "Animation": "animation"
  };
  if (map[need]) return map[need];
  return need && need !== "Something else" ? need : "your project";
}

/** WhatsApp number: digits only, with 91 added to a 10-digit Indian number. */
function waNumber_(digits) {
  let n = String(digits || "").replace(/\D/g, "");
  if (n.length === 11 && n.charAt(0) === "0") n = n.slice(1);
  if (n.length === 10) n = "91" + n;
  return n;
}

/* ============================================================================
   Rate limit (CacheService): at most RATE_LIMIT.max enquiries per email per hour
   ========================================================================== */

function isRateLimited_(email) {
  const cache = CacheService.getScriptCache();
  const key = "rl_" + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(email).toLowerCase()));
  const now = Date.now();
  let stamps = [];
  try { stamps = JSON.parse(cache.get(key) || "[]"); } catch (err) { stamps = []; }
  stamps = stamps.filter(function (t) { return now - t < RATE_LIMIT.windowSeconds * 1000; });
  if (stamps.length >= RATE_LIMIT.max) return true;
  stamps.push(now);
  cache.put(key, JSON.stringify(stamps), RATE_LIMIT.windowSeconds);
  return false;
}

/* ============================================================================
   Google Sheet
   ========================================================================== */

/** Finds the Enquiries tab, creating it with a bold, frozen header row on first run. */
function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error("Create this script from the Google Sheet (Extensions → Apps Script).");
  let sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(CONFIG.SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS])
      .setFontWeight("bold").setBackground(C.void).setFontColor(C.paleGold);
    sheet.setFrozenRows(1);
    const rows = Math.max(1, sheet.getMaxRows() - 1);
    sheet.getRange(2, COL.timestamp, rows, 1).setNumberFormat("dd mmm yyyy, hh:mm");
    sheet.getRange(2, COL.status, rows, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(STATUS_OPTIONS, true).setAllowInvalid(true).build());
    [150, 160, 220, 140, 150, 150, 130, 110, 380, 220, 220, 100, 260].forEach(function (w, i) {
      sheet.setColumnWidth(i + 1, w);
    });
    try { ss.setSpreadsheetTimeZone(TIME_ZONE); } catch (err) { /* keep the account's time zone */ }
  }
  return { ss: ss, sheet: sheet };
}

/** Stops a cell from being read as a formula (e.g. "=HYPERLINK(...)" or "+91 …"). */
function sheetSafe_(value) {
  if (typeof value !== "string") return value;
  return /^[=+\-@]/.test(value) ? "'" + value : value;
}

function sourceText_(d) {
  const utm = [d.utmSource, d.utmMedium, d.utmCampaign].filter(String).join(" / ");
  const parts = [];
  if (utm) parts.push("utm: " + utm);
  if (d.referrer) parts.push("ref: " + d.referrer);
  return parts.join(" · ") || "Direct";
}

function logRow_(d, notes) {
  const s = getSheet_();
  const values = [
    d.receivedAt, d.name, d.email, d.phone, d.company, d.need, d.budget, d.timeline,
    d.message, d.pageUrl, sourceText_(d), "New", notes.join(" ")
  ].map(sheetSafe_);
  s.sheet.appendRow(values);
  const row = s.sheet.getLastRow();
  return {
    sheet: s.sheet,
    row: row,
    url: s.ss.getUrl() + "#gid=" + s.sheet.getSheetId() + "&range=A" + row
  };
}

/* ============================================================================
   Email helpers
   ========================================================================== */

/** Escapes text for HTML. Every piece of visitor input goes through this. */
function esc_(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Escaped text with line breaks kept. */
function escLines_(value) {
  return esc_(value).replace(/\n/g, "<br>");
}

function formatIST_(date) {
  return Utilities.formatDate(date, TIME_ZONE, "d MMM yyyy, h:mm a") + " IST";
}

function formatIndianNumber_(digits) {
  const n = String(digits || "");
  return /^91\d{10}$/.test(n) ? "+91 " + n.slice(2, 7) + " " + n.slice(7) : "+" + n;
}

function mailtoHref_(email, subject) {
  const parts = String(email).split("@");
  const address = encodeURIComponent(parts[0]) + "@" + encodeURIComponent(parts.slice(1).join("@"));
  return "mailto:" + address + "?subject=" + encodeURIComponent(subject);
}

function button_(href, label, bg, fg, border) {
  return '<a href="' + esc_(href) + '" style="display:inline-block;margin:0 8px 10px 0;padding:14px 20px;' +
    "min-width:132px;text-align:center;border-radius:6px;font:600 15px/1.2 Arial,Helvetica,sans-serif;" +
    "text-decoration:none;background:" + bg + ";color:" + fg + ";border:1px solid " + border + ';">' + label + "</a>";
}

function remainingQuota_() {
  try { return MailApp.getRemainingDailyQuota(); } catch (err) { return Infinity; }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function errMsg_(err) {
  return err && err.message ? err.message : String(err);
}

/* ============================================================================
   1. Notification to Ishaan
   ========================================================================== */

function ownerEmailParts_(d, saved, notes) {
  const ownerFirst = CONFIG.OWNER_NAME.split(" ")[0];
  const wa = waNumber_(d.phoneDigits);
  const greeting = "Hi " + d.firstName + ", this is " + ownerFirst + " from " + CONFIG.STUDIO_NAME +
    ". Thanks for your enquiry about " + needPhrase_(d.need) + ". When's a good time for a quick call?";
  const waHref = "https://wa.me/" + wa + "?text=" + encodeURIComponent(greeting);
  const telHref = "tel:+" + wa;
  const replySubject = "Re: your enquiry to " + CONFIG.STUDIO_NAME;
  const mailHref = mailtoHref_(d.email, replySubject);
  const when = formatIST_(d.receivedAt);
  const subject = "New enquiry: " + [d.name, d.need, d.budget].filter(String).join(" · ");
  const source = sourceText_(d);

  const rows = [
    ["Name", esc_(d.name)],
    ["Company", esc_(d.company || "—")],
    ["Email", '<a href="' + esc_(mailHref) + '" style="color:' + C.ink + ';">' + esc_(d.email) + "</a>"],
    ["Phone", '<a href="' + esc_(telHref) + '" style="color:' + C.ink + ';">' + esc_(d.phone) + "</a>"],
    ["What they need", esc_(d.need || "—")],
    ["Budget", esc_(d.budget || "—")],
    ["Timeline", esc_(d.timeline || "—")],
    ["Message", d.message ? escLines_(d.message) : "—"],
    ["Submitted", esc_(when)],
    ["Page", /^https?:\/\//i.test(d.pageUrl)
      ? '<a href="' + esc_(d.pageUrl) + '" style="color:' + C.ink + ';">' + esc_(d.pageUrl) + "</a>"
      : esc_(d.pageUrl || "—")],
    ["Source", esc_(source)]
  ];

  const flags = notes.length
    ? '<tr><td style="padding:12px 24px;background:#FFF4D6;color:#7A5200;font:14px/1.5 Arial,Helvetica,sans-serif;">' +
      esc_(notes.join(" ")) + "</td></tr>"
    : "";

  const sheetLink = saved
    ? '<p style="margin:18px 0 0;font:14px/1.5 Arial,Helvetica,sans-serif;"><a href="' + esc_(saved.url) +
      '" style="color:' + C.ink + ';">Open in Google Sheet (row ' + saved.row + ")</a></p>"
    : '<p style="margin:18px 0 0;font:14px/1.5 Arial,Helvetica,sans-serif;color:#9B1C1C;">This enquiry could not be saved to the sheet. Keep this email.</p>';

  const html =
    '<!DOCTYPE html><html><body style="margin:0;padding:0;background:' + C.paper + ';">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:' + C.paper + ';"><tr><td align="center" style="padding:16px 8px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#FFFFFF;border:1px solid ' + C.line + ';">' +
    '<tr><td style="background:' + C.void + ';padding:18px 24px;font:700 18px/1.3 Georgia,\'Times New Roman\',serif;color:' + C.paleGold + ';">' +
    'PrismRay <span style="color:' + C.champagne + ';font-weight:400;">· New enquiry</span></td></tr>' +
    flags +
    '<tr><td style="padding:20px 24px 6px;">' +
    button_(waHref, "WhatsApp them", "#1F8F4E", "#FFFFFF", "#1F8F4E") +
    button_(telHref, "Call", C.gold, C.void, C.gold) +
    button_(mailHref, "Reply by email", "#FFFFFF", C.ink, C.ink) +
    "</td></tr>" +
    '<tr><td style="padding:6px 24px 24px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">' +
    rows.map(function (r) {
      return '<tr><td valign="top" style="padding:10px 12px 10px 0;width:120px;border-bottom:1px solid ' + C.line +
        ';font:600 12px/1.5 Arial,Helvetica,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:' + C.muted + ';">' + r[0] +
        '</td><td valign="top" style="padding:10px 0;border-bottom:1px solid ' + C.line + ';font:15px/1.55 Arial,Helvetica,sans-serif;color:' + C.ink + ';">' +
        r[1] + "</td></tr>";
    }).join("") +
    "</table>" + sheetLink + "</td></tr>" +
    "</table></td></tr></table></body></html>";

  const text = [
    "New enquiry from the PrismRay website",
    notes.length ? "Note: " + notes.join(" ") : "",
    "",
    "Name: " + d.name,
    "Company: " + (d.company || "—"),
    "Email: " + d.email,
    "Phone: " + d.phone,
    "What they need: " + (d.need || "—"),
    "Budget: " + (d.budget || "—"),
    "Timeline: " + (d.timeline || "—"),
    "Message:",
    d.message || "—",
    "",
    "Submitted: " + when,
    "Page: " + (d.pageUrl || "—"),
    "Source: " + source,
    "",
    "WhatsApp them: " + waHref,
    "Call: " + telHref,
    "Reply: just reply to this email (it goes to " + d.email + ")",
    saved ? "Sheet row " + saved.row + ": " + saved.url : "Not saved to the sheet. Keep this email."
  ].filter(function (line, i, all) { return !(line === "" && all[i - 1] === ""); }).join("\n");

  return { subject: subject, html: html, text: text, waHref: waHref, telHref: telHref, mailHref: mailHref };
}

function sendOwnerEmail_(d, saved, notes) {
  const p = ownerEmailParts_(d, saved, notes);
  MailApp.sendEmail({
    to: CONFIG.OWNER_EMAIL,
    subject: p.subject,
    body: p.text,
    htmlBody: p.html,
    replyTo: d.email,            // pressing Reply writes straight to the visitor
    name: CONFIG.STUDIO_NAME + " website"
  });
}

/* ============================================================================
   2. Auto-reply to the visitor
   ========================================================================== */

function autoReplyParts_(d) {
  const ownerFirst = CONFIG.OWNER_NAME.split(" ")[0];
  const waDisplay = formatIndianNumber_(CONFIG.WHATSAPP_NUMBER);
  const waHref = "https://wa.me/" + CONFIG.WHATSAPP_NUMBER;
  const about = needPhrase_(d.need);
  const subject = "Got your enquiry, " + d.firstName + " · " + CONFIG.STUDIO_NAME;
  const P = CONFIG.PORTFOLIO;
  const links = [
    ["AUREN, our original AI film", P.auren],
    ["Featured music video", P.musicVideo],
    ["Brand ads", P.ads],
    ["Full portfolio", P.full]
  ];

  // TODO(Ishaan): to promise a reply time, change "soon" below (in both the HTML and the text)
  // to e.g. "within 24 hours". Only do this if you can keep that promise.
  const replyWhen = "soon";

  const html =
    '<!DOCTYPE html><html><body style="margin:0;padding:0;background:' + C.paper + ';">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:' + C.paper + ';"><tr><td align="center" style="padding:16px 8px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFFFF;border:1px solid ' + C.line + ';">' +
    '<tr><td style="background:' + C.void + ';padding:22px 28px;font:700 22px/1.2 Georgia,\'Times New Roman\',serif;color:' + C.paleGold + ';letter-spacing:.02em;">' +
    esc_(CONFIG.STUDIO_NAME) + "</td></tr>" +
    '<tr><td style="padding:28px;font:16px/1.65 Arial,Helvetica,sans-serif;color:' + C.ink + ';">' +
    "<p style=\"margin:0 0 16px;\">Hi " + esc_(d.firstName) + ",</p>" +
    '<p style="margin:0 0 16px;">Thanks for reaching out to ' + esc_(CONFIG.STUDIO_NAME) + ". I've got your enquiry about " +
    esc_(about) + " and I'll get back to you personally " + replyWhen + ". If it's urgent, WhatsApp me at " +
    '<a href="' + esc_(waHref) + '" style="color:' + C.ink + ';font-weight:600;">' + esc_(waDisplay) + "</a>.</p>" +
    '<p style="margin:0 0 10px;">While you wait, here\'s some of our work:</p>' +
    '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;">' +
    links.map(function (l) {
      return '<tr><td style="padding:6px 0;font:16px/1.5 Arial,Helvetica,sans-serif;">' +
        '<span style="color:' + C.gold + ';">&#9656;</span>&nbsp; <a href="' + esc_(l[1]) + '" style="color:' + C.ink +
        ';text-decoration:underline;">' + esc_(l[0]) + "</a></td></tr>";
    }).join("") +
    "</table>" +
    '<p style="margin:0;padding-top:16px;border-top:1px solid ' + C.line + ';">' +
    '<strong style="font-family:Georgia,\'Times New Roman\',serif;font-size:17px;">' + esc_(CONFIG.OWNER_NAME) + "</strong><br>" +
    '<span style="color:' + C.muted + ';font-size:14px;">Founder, ' + esc_(CONFIG.STUDIO_NAME) + " · Gurugram, India</span></p>" +
    "</td></tr></table></td></tr></table></body></html>";

  const text = [
    "Hi " + d.firstName + ",",
    "",
    "Thanks for reaching out to " + CONFIG.STUDIO_NAME + ". I've got your enquiry about " + about +
      " and I'll get back to you personally " + replyWhen + ". If it's urgent, WhatsApp me at " + waDisplay + " (" + waHref + ").",
    "",
    "While you wait, here's some of our work:",
    links.map(function (l) { return "· " + l[0] + " → " + l[1]; }).join("\n"),
    "",
    CONFIG.OWNER_NAME,
    "Founder, " + CONFIG.STUDIO_NAME + " · Gurugram, India"
  ].join("\n");

  return { subject: subject, html: html, text: text, fromName: ownerFirst + " from " + CONFIG.STUDIO_NAME };
}

function sendAutoReply_(d) {
  const p = autoReplyParts_(d);
  MailApp.sendEmail({
    to: d.email,
    subject: p.subject,
    body: p.text,
    htmlBody: p.html,
    replyTo: CONFIG.OWNER_EMAIL,
    name: p.fromName             // shows as "Ishaan from PrismRay Studios"
  });
}

/* ============================================================================
   3. Daily safety net: run by a time-driven trigger at 9 AM IST (see SETUP.md)
   Emails Ishaan the enquiries still marked "New" after 24 hours. Sends nothing if there are none.
   ========================================================================== */

function dailyDigest() {
  const s = getSheet_();
  const last = s.sheet.getLastRow();
  if (last < 2) return 0;
  const values = s.sheet.getRange(2, 1, last - 1, HEADERS.length).getValues();
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const waiting = [];
  values.forEach(function (r, i) {
    const status = String(r[COL.status - 1] || "").trim();
    const ts = r[COL.timestamp - 1] && typeof r[COL.timestamp - 1].getTime === "function"
      ? r[COL.timestamp - 1] : new Date(r[COL.timestamp - 1]);
    if (status === "New" && !isNaN(ts.getTime()) && ts.getTime() < cutoff) {
      waiting.push({
        row: i + 2, ts: ts, name: String(r[COL.name - 1]), email: String(r[COL.email - 1]),
        phone: String(r[COL.phone - 1]), need: String(r[COL.need - 1] || "")
      });
    }
  });
  if (!waiting.length) return 0;

  const n = waiting.length;
  const subject = "Follow up: " + n + (n === 1 ? " enquiry" : " enquiries") + " waiting";
  const base = s.ss.getUrl() + "#gid=" + s.sheet.getSheetId() + "&range=A";
  const items = waiting.map(function (w) {
    const wa = "https://wa.me/" + waNumber_(phoneDigits_(w.phone));
    return '<tr><td style="padding:12px 0;border-bottom:1px solid ' + C.line + ';font:15px/1.5 Arial,Helvetica,sans-serif;color:' + C.ink + ';">' +
      "<strong>" + esc_(w.name) + "</strong>" + (w.need ? " · " + esc_(w.need) : "") + "<br>" +
      '<span style="color:' + C.muted + ';font-size:13px;">' + esc_(formatIST_(w.ts)) + "</span><br>" +
      '<a href="' + esc_(wa) + '" style="color:#1F8F4E;font-weight:600;">WhatsApp</a> · ' +
      '<a href="' + esc_(mailtoHref_(w.email, "Re: your enquiry to " + CONFIG.STUDIO_NAME)) + '" style="color:' + C.ink + ';">Email</a> · ' +
      '<a href="' + esc_(base + w.row) + '" style="color:' + C.ink + ';">Sheet row ' + w.row + "</a></td></tr>";
  }).join("");
  const html =
    '<!DOCTYPE html><html><body style="margin:0;padding:16px 8px;background:' + C.paper + ';">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid ' + C.line + ';">' +
    '<tr><td style="background:' + C.void + ';padding:18px 24px;font:700 18px/1.3 Georgia,serif;color:' + C.paleGold + ';">PrismRay <span style="color:' + C.champagne + ';font-weight:400;">· ' + esc_(subject) + "</span></td></tr>" +
    '<tr><td style="padding:12px 24px 20px;"><p style="font:14px/1.5 Arial,Helvetica,sans-serif;color:' + C.muted + ';">Still marked "New" after 24 hours. Change the Status in the sheet once you have replied.</p>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">' + items + "</table></td></tr></table></body></html>";
  const text = subject + "\n\n" + waiting.map(function (w) {
    return "· " + w.name + (w.need ? " (" + w.need + ")" : "") + ", " + formatIST_(w.ts) + ", " + w.email + ", " + w.phone + "\n  " + base + w.row;
  }).join("\n") + "\n\nChange the Status in the sheet once you have replied.";

  MailApp.sendEmail({ to: CONFIG.OWNER_EMAIL, subject: subject, body: text, htmlBody: html, name: CONFIG.STUDIO_NAME + " website" });
  return n;
}

/* ============================================================================
   Optional helpers to run from the Apps Script editor (Run ▶)
   ========================================================================== */

/** Creates the Enquiries tab and its header row, and asks for permissions. */
function setup() {
  const s = getSheet_();
  console.log("Ready: sheet '" + CONFIG.SHEET_NAME + "' in " + s.ss.getUrl());
}

/** Sends a test enquiry through the whole pipeline, as if it came from the website. */
function testEnquiry() {
  const result = handleEnquiry_({
    name: CONFIG.OWNER_NAME + " (test)",
    email: CONFIG.OWNER_EMAIL,
    phone: "+" + CONFIG.WHATSAPP_NUMBER,
    company: "Test company",
    need: "Brand film",
    budget: "Not sure yet",
    timeline: "Just exploring",
    message: "This is a test enquiry sent from the Apps Script editor.",
    pageUrl: "https://example.com/#contact",
    referrer: "",
    elapsedMs: 10000,
    website: "",
    token: CONFIG.SHARED_TOKEN
  });
  console.log(JSON.stringify(result));
}
