#!/usr/bin/env node
/*
  Local test harness for backend/enquiry.gs.

  Runs the real script inside a Node sandbox, with small stand-ins for the
  Google services it uses (SpreadsheetApp, MailApp, CacheService, LockService,
  ContentService, Utilities). Nothing is sent and no Google account is needed.

  Usage:  node backend/test-enquiry.js
*/
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const SOURCE = fs.readFileSync(path.join(__dirname, 'enquiry.gs'), 'utf8');
const SPEC = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-payloads.json'), 'utf8'));

/* ---------- Fake Google services ---------- */
function makeEnv(opts = {}) {
  const sent = [];
  const cache = new Map();
  const sheets = {};

  function makeSheet(name) {
    const data = [];
    const sheet = {
      name, data, frozen: 0,
      getLastRow: () => data.length,
      getMaxRows: () => 1000,
      getSheetId: () => 777,
      appendRow: (vals) => { data.push(vals.slice()); return sheet; },
      setFrozenRows: (n) => { sheet.frozen = n; },
      setColumnWidth: () => sheet,
      getRange: (r, c, nr = 1, nc = 1) => {
        const range = {
          setValues: (vals) => {
            vals.forEach((row, i) => row.forEach((v, j) => {
              while (data.length < r + i) data.push([]);
              data[r - 1 + i][c - 1 + j] = v;
            }));
            return range;
          },
          setValue: (v) => range.setValues([[v]]),
          getValues: () => {
            const out = [];
            for (let i = 0; i < nr; i++) {
              const row = data[r - 1 + i] || [];
              out.push(Array.from({ length: nc }, (_, j) => (row[c - 1 + j] === undefined ? '' : row[c - 1 + j])));
            }
            return out;
          },
          setFontWeight: () => range, setBackground: () => range, setFontColor: () => range,
          setNumberFormat: () => range, setDataValidation: () => range
        };
        return range;
      }
    };
    return sheet;
  }

  const ss = {
    tz: null,
    getSheetByName: (n) => sheets[n] || null,
    insertSheet: (n) => (sheets[n] = makeSheet(n)),
    getUrl: () => 'https://docs.google.com/spreadsheets/d/TEST_SHEET_ID/edit',
    setSpreadsheetTimeZone: (tz) => { ss.tz = tz; }
  };
  const dvBuilder = { requireValueInList: () => dvBuilder, setAllowInvalid: () => dvBuilder, build: () => ({}) };

  const ctx = {
    console: { log: () => {}, error: () => {} },
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, newDataValidation: () => dvBuilder },
    MailApp: {
      sendEmail: (m) => {
        if (opts.mailFails) throw new Error('Service invoked too many times for one day: email.');
        sent.push(m);
      },
      getRemainingDailyQuota: () => (opts.quota === undefined ? 100 : opts.quota)
    },
    CacheService: { getScriptCache: () => ({ get: (k) => (cache.has(k) ? cache.get(k) : null), put: (k, v) => cache.set(k, v) }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (s) => ({ content: s, mime: null, setMimeType(m) { this.mime = m; return this; } })
    },
    Utilities: {
      DigestAlgorithm: { MD5: 'md5' },
      computeDigest: (alg, s) => Array.from(crypto.createHash(alg).update(String(s)).digest()),
      base64EncodeWebSafe: (bytes) => Buffer.from(bytes).toString('base64url'),
      formatDate: (d, tz) => new Intl.DateTimeFormat('en-IN', { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d)
    }
  };
  vm.createContext(ctx);
  vm.runInContext(SOURCE, ctx, { filename: 'enquiry.gs' });
  if (opts.config) {
    for (const [k, v] of Object.entries(opts.config)) vm.runInContext(`CONFIG[${JSON.stringify(k)}] = ${JSON.stringify(v)};`, ctx);
  }
  const rows = () => {
    const sh = sheets[vm.runInContext('CONFIG.SHEET_NAME', ctx)];
    return sh ? sh.data.slice(1) : [];
  };
  const headers = vm.runInContext('HEADERS', ctx);
  return { ctx, sent, rows, headers, sheets, ss };
}

function post(env, payload) {
  const out = env.ctx.doPost({ postData: { contents: typeof payload === 'string' ? payload : JSON.stringify(payload) } });
  return { body: JSON.parse(out.content), mime: out.mime };
}

function expand(v) {
  if (v && typeof v === 'object' && Array.isArray(v.$repeat)) return v.$repeat[0].repeat(v.$repeat[1]);
  return v;
}

/* ---------- Checks ---------- */
function check(name, env, res, exp) {
  const fails = [];
  const body = res.body;
  const rows = env.rows();
  const owner = env.sent.find((m) => m.to === 'prismraystudios@gmail.com');
  const reply = env.sent.find((m) => m.to !== 'prismraystudios@gmail.com');
  const col = (h) => env.headers.indexOf(h);
  const lastRow = rows[rows.length - 1] || [];
  const is = (cond, msg) => { if (!cond) fails.push(msg); };

  is(res.mime === 'application/json', 'response is not JSON');
  if ('ok' in exp) is(body.ok === exp.ok, `ok=${body.ok}, expected ${exp.ok}`);
  if (exp.silent) { is(rows.length === 0, `${rows.length} rows logged`); is(env.sent.length === 0, `${env.sent.length} emails sent`); }
  if ('rows' in exp) is(rows.length === exp.rows, `${rows.length} rows, expected ${exp.rows}`);
  if ('emails' in exp) is(env.sent.length === exp.emails, `${env.sent.length} emails, expected ${exp.emails}`);
  if ('autoreply' in exp) is(!!body.autoreply === exp.autoreply, `autoreply=${body.autoreply}`);
  if (exp.code) is(body.code === exp.code, `code=${body.code}`);
  if (exp.error) is(body.error === exp.error, `error=${body.error}`);
  if (exp.errorFields) is(JSON.stringify(body.fields) === JSON.stringify(exp.errorFields), `fields=${JSON.stringify(body.fields)}`);
  if (exp.ownerSubject) is(owner && owner.subject === exp.ownerSubject, `owner subject "${owner && owner.subject}"`);
  if (exp.ownerReplyTo) is(owner && owner.replyTo === exp.ownerReplyTo, `owner replyTo ${owner && owner.replyTo}`);
  if (exp.autoReplyFromName) is(reply && reply.name === exp.autoReplyFromName, `auto-reply name ${reply && reply.name}`);
  if (exp.autoReplySubject) is(reply && reply.subject === exp.autoReplySubject, `auto-reply subject "${reply && reply.subject}"`);
  for (const s of exp.ownerHtmlContains || []) is(owner && owner.htmlBody.includes(s), `owner HTML missing: ${s}`);
  for (const s of exp.ownerHtmlNotContains || []) is(owner && !owner.htmlBody.includes(s), `owner HTML contains raw: ${s}`);
  for (const s of exp.autoReplyHtmlNotContains || []) is(reply && !reply.htmlBody.includes(s), `auto-reply HTML contains raw: ${s}`);
  for (const s of exp.autoReplyTextContains || []) is(reply && reply.body.includes(s), `auto-reply text missing: ${s}`);
  for (const [h, v] of Object.entries(exp.cellEquals || {})) is(lastRow[col(h)] === v, `${h} = "${lastRow[col(h)]}"`);
  for (const [h, v] of Object.entries(exp.cellStartsWith || {})) is(String(lastRow[col(h)]).startsWith(v), `${h} = "${lastRow[col(h)]}"`);
  if (exp.messageLength) is(String(lastRow[col('Message')]).length === exp.messageLength, `message length ${String(lastRow[col('Message')]).length}`);
  if (exp.notesContain) is(String(lastRow[col('Notes')]).includes(exp.notesContain), `notes "${lastRow[col('Notes')]}"`);
  // Every email must have a plain-text version, and no subject may contain a line break
  for (const m of env.sent) {
    is(typeof m.body === 'string' && m.body.length > 20, `email "${m.subject}" has no plain-text body`);
    is(!/[\r\n]/.test(m.subject), `subject has a line break: ${m.subject}`);
  }
  return fails;
}

/* ---------- Run ---------- */
const results = [];
const record = (name, fails, detail = '') => results.push({ name, pass: fails.length === 0, fails, detail });

for (const tc of SPEC.cases) {
  const env = makeEnv({ config: tc.config, mailFails: tc.mailFails });
  const payload = { ...SPEC.base };
  for (const [k, v] of Object.entries(tc.payload)) payload[k] = expand(v);
  let res;
  for (let i = 0; i < (tc.repeat || 1); i++) res = post(env, payload);
  const detail = JSON.stringify(res.body);
  record(tc.name, check(tc.name, env, res, tc.expect), detail);
}

/* doGet health check */
{
  const env = makeEnv();
  const out = env.ctx.doGet();
  const body = JSON.parse(out.content);
  record('Extra: doGet health check', body.ok === true && body.service === 'prismray-enquiry' && out.mime === 'application/json' ? [] : ['bad doGet'], out.content);
}

/* Broken JSON body */
{
  const env = makeEnv();
  const res = post(env, '{not json');
  record('Extra: request body is not JSON', res.body.ok === false && env.rows().length === 0 ? [] : ['accepted bad JSON'], JSON.stringify(res.body));
}

/* Sheet header row created on first run */
{
  const env = makeEnv();
  post(env, SPEC.base);
  const sh = env.sheets.Enquiries;
  const ok = sh && JSON.stringify(sh.data[0]) === JSON.stringify(env.headers) && sh.frozen === 1 && env.ss.tz === 'Asia/Kolkata';
  record('Extra: sheet + bold frozen header created on first run', ok ? [] : ['header row missing'], sh ? sh.data[0].join(' | ') : 'no sheet');
}

/* Daily digest */
{
  const env = makeEnv();
  post(env, SPEC.base); // creates the sheet and one fresh row
  const sh = env.sheets.Enquiries;
  const old = (h) => new Date(Date.now() - h * 3600 * 1000);
  const blank = (ts, name, status) => [ts, name, `${name.toLowerCase()}@example.com`, '98765 43210', '', 'Music video', '', '', '', '', 'Direct', status, ''];
  sh.data.push(blank(old(30), 'Arjun', 'New'), blank(old(50), 'Meera', 'New'), blank(old(40), 'Kabir', 'Contacted'));
  env.sent.length = 0;
  const n = env.ctx.dailyDigest();
  const m = env.sent[0];
  const ok = n === 2 && env.sent.length === 1 && m.subject === 'Follow up: 2 enquiries waiting' && m.htmlBody.includes('Arjun') && m.htmlBody.includes('Meera') && !m.htmlBody.includes('Kabir') && !m.htmlBody.includes('Priya');
  record('Extra: dailyDigest lists only "New" rows older than 24 h', ok ? [] : ['digest wrong'], m ? m.subject : 'no email');

  const env2 = makeEnv();
  post(env2, SPEC.base);
  env2.sent.length = 0;
  const n2 = env2.ctx.dailyDigest();
  record('Extra: dailyDigest sends nothing when no rows are waiting', n2 === 0 && env2.sent.length === 0 ? [] : ['sent anyway'], `${env2.sent.length} emails`);
}

/* Print */
const width = Math.max(...results.map((r) => r.name.length));
for (const r of results) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.pass ? '' : r.fails.join('; ')}`);
}
const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} passed`);
if (process.argv.includes('--show-emails')) {
  const env = makeEnv();
  post(env, SPEC.base);
  for (const m of env.sent) {
    const file = path.join(process.argv[process.argv.indexOf('--show-emails') + 1] || '.', `${m.to === 'prismraystudios@gmail.com' ? 'owner' : 'autoreply'}-email.html`);
    fs.writeFileSync(file, m.htmlBody);
    console.log('wrote', file);
  }
}
process.exit(passed === results.length ? 0 : 1);
