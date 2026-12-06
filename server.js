'use strict';
/**
 * Eduvia Studio — 24/7 Cloud Bridge (WhatsApp Business + CEO Gmail eduviastudio@gmail.com + Drive/Video -> Gemini Files API)
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const pino = require('pino');
const QRCode = require('qrcode');
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  downloadMediaMessage
} = require('@whiskeysockets/baileys');

const PORT = Number(process.env.PORT || 8787);
const BRAIN_URL = String(process.env.BRAIN_URL || 'https://eduvia-brain.eduviastudio.workers.dev').replace(/\/+$/, '');
const GAS_URL = String(process.env.GAS_URL || 'https://script.google.com/macros/s/AKfycbxeAYr5fsJtouaDQKwzZ08GS2n_VQHdrIzcGLKwzXqEPKdeLuDIREpOH21DVxNadXC80Q/exec').trim();
const BRAIN_SECRET = String(process.env.BRAIN_SECRET || '').trim();
const AUTH_DIR = path.join(__dirname, 'auth_info');

const BLOCKED_NAMES = /\b(mujahid|tahir)\b/i;
const ACTIVE_ALLOW_RE = new RegExp(
  process.env.ALLOWED_CHATS_REGEX ||
  '(eduvia|al\\s*amin|audi|rupayen|rupayan|rami|lisa|mitch|irfan|akash|abbas|jobayar|arafat|sajib|hammad|arbab|priyom|sladjana|gaetan|katar|darius|nazmul|amin)',
  'i'
);

let sock = null;
let latestQr = '';
let isConnected = false;
let connectedUser = '';
let saveTimer = null;
let cachedGeminiKey = String(process.env.GEMINI_API_KEY || '').trim();
let cachedMailCfg = null;
const groupSubjectCache = new Map();
const startedAt = Date.now();

async function callGas(op) {
  if (!GAS_URL || !BRAIN_SECRET) return null;
  const res = await fetch(GAS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ brainSecret: BRAIN_SECRET, action: 'cloudBrainAct', op })
  });
  return res.json().catch(() => null);
}

async function resolveGeminiKey(passedKey) {
  let k = String(passedKey || cachedGeminiKey || '').trim();
  if (!k) {
    const r = await callGas({ type: 'geminiKey' }).catch(() => null);
    if (r && r.geminiKey) {
      cachedGeminiKey = String(r.geminiKey).trim();
      k = cachedGeminiKey;
    }
  }
  return k;
}

async function resolveCeoMailCfg() {
  const envPass = String(process.env.CEO_MAIL_APP_PASS || '').replace(/\s+/g, '').trim();
  if (envPass) {
    return { email: String(process.env.CEO_MAIL_ADDRESS || 'eduviastudio@gmail.com').trim(), appPassword: envPass };
  }
  if (cachedMailCfg && cachedMailCfg.appPassword) return cachedMailCfg;
  const r = await callGas({ type: 'ceoMailCfg' }).catch(() => null);
  if (r && r.appPassword) {
    cachedMailCfg = { email: String(r.email || 'eduviastudio@gmail.com').trim(), appPassword: String(r.appPassword).replace(/\s+/g, '').trim() };
    return cachedMailCfg;
  }
  throw new Error('CEO Gmail app password not configured in GAS ceo_mail_cfg');
}

async function uploadBufferToGeminiFiles(buf, mimeType, displayName, passedKey) {
  const apiKey = await resolveGeminiKey(passedKey);
  if (!apiKey) throw new Error('GEMINI_API_KEY not configured');
  const mime = String(mimeType || 'application/octet-stream').split(';')[0].trim();
  const startRes = await fetch('https://generativelanguage.googleapis.com/upload/v1beta/files?key=' + encodeURIComponent(apiKey), {
    method: 'POST',
    headers: {
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(buf.length),
      'X-Goog-Upload-Header-Content-Type': mime,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ file: { display_name: String(displayName || 'media').slice(0, 120) } })
  });
  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    const errTxt = await startRes.text().catch(() => '');
    throw new Error('Gemini resumable init failed (' + startRes.status + '): ' + errTxt.slice(0, 200));
  }
  const finRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'X-Goog-Upload-Command': 'upload, finalize',
      'X-Goog-Upload-Offset': '0',
      'Content-Type': mime
    },
    body: buf
  });
  const finJson = await finRes.json().catch(() => ({}));
  let fileObj = finJson.file || finJson;
  if (!fileObj || !fileObj.uri) {
    throw new Error('Gemini upload finalize failed (' + finRes.status + '): ' + JSON.stringify(finJson).slice(0, 220));
  }
  let tries = 0;
  while (fileObj.state === 'PROCESSING' && tries < 22) {
    await new Promise((r) => setTimeout(r, 2000));
    tries++;
    const chk = await fetch('https://generativelanguage.googleapis.com/v1beta/' + fileObj.name + '?key=' + encodeURIComponent(apiKey));
    const chkJ = await chk.json().catch(() => ({}));
    if (chkJ && chkJ.uri) fileObj = chkJ;
  }
  return { ok: true, fileUri: fileObj.uri, name: fileObj.name, mimeType: fileObj.mimeType || mime, bytes: buf.length, state: fileObj.state || 'ACTIVE' };
}

async function restoreAuthFromDrive() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const existing = fs.readdirSync(AUTH_DIR).filter((f) => f.endsWith('.json'));
  if (existing.length > 0) return;
  try {
    const r = await callGas({ type: 'waAuthLoad' });
    if (r && r.found && r.files) {
      let n = 0;
      for (const [name, content] of Object.entries(r.files)) {
        if (!/^[a-zA-Z0-9._-]+\.json$/.test(name)) continue;
        fs.writeFileSync(path.join(AUTH_DIR, name), typeof content === 'string' ? content : JSON.stringify(content));
        n++;
      }
      console.log('[WA-Bridge] Restored', n, 'auth files from Company Drive.');
    }
  } catch (e) {
    console.warn('[WA-Bridge] Drive auth restore skipped:', e.message);
  }
}

function scheduleAuthBackupToDrive() {
  if (!BRAIN_SECRET || !GAS_URL) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const files = {};
      for (const name of fs.readdirSync(AUTH_DIR)) {
        if (!name.endsWith('.json')) continue;
        if (Object.keys(files).length >= 120) break;
        files[name] = fs.readFileSync(path.join(AUTH_DIR, name), 'utf8');
      }
      if (Object.keys(files).length) {
        const r = await callGas({ type: 'waAuthSave', files });
        if (r && r.saved) console.log('[WA-Bridge] Synced', r.keys, 'auth files to Drive.');
      }
    } catch (e) {
      console.warn('[WA-Bridge] Drive auth save error:', e.message);
    }
  }, 8000);
}

async function getGroupSubject(jid) {
  if (!jid.endsWith('@g.us')) return '';
  if (groupSubjectCache.has(jid)) return groupSubjectCache.get(jid);
  try {
    const meta = await sock.groupMetadata(jid);
    const subj = String(meta?.subject || '');
    if (subj) groupSubjectCache.set(jid, subj);
    return subj;
  } catch (_) {
    return '';
  }
}

async function startWhatsApp() {
  await restoreAuthFromDrive();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestWaWebVersion({}).catch(() => ({ version: [2, 3000, 1020608496] }));
  console.log('[WA-Bridge] Using WA Web version:', JSON.stringify(version));

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Eduvia Studio', 'Chrome', '126.0.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false
  });

  sock.ev.on('creds.update', async () => {
    await saveCreds();
    scheduleAuthBackupToDrive();
  });

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      latestQr = qr;
      isConnected = false;
      console.log('[WA-Bridge] New QR ready — open /qr?secret=YOUR_SECRET to scan.');
    }
    if (connection === 'open') {
      isConnected = true;
      latestQr = '';
      connectedUser = sock.user?.id || 'connected';
      console.log('[WA-Bridge] Connected to WhatsApp as', connectedUser);
      scheduleAuthBackupToDrive();
    }
    if (connection === 'close') {
      isConnected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      console.log('[WA-Bridge] Disconnected, code=', code, 'loggedOut=', loggedOut);
      if (!loggedOut) {
        setTimeout(() => startWhatsApp().catch((e) => console.error(e)), 4000);
      } else {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        setTimeout(() => startWhatsApp().catch((e) => console.error(e)), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;
    for (const msg of messages) {
      try {
        if (!msg.message || msg.key.fromMe) continue;
        const jid = String(msg.key.remoteJid || '');
        if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue;

        const isGroup = jid.endsWith('@g.us');
        const senderName = String(msg.pushName || '').trim();
        const chatName = isGroup ? (await getGroupSubject(jid)) : senderName;

        if (BLOCKED_NAMES.test(chatName) || BLOCKED_NAMES.test(senderName)) continue;
        if (!ACTIVE_ALLOW_RE.test(chatName) && !ACTIVE_ALLOW_RE.test(senderName)) continue;

        const m = msg.message;
        const text = String(
          m.conversation ||
          m.extendedTextMessage?.text ||
          m.imageMessage?.caption ||
          m.videoMessage?.caption ||
          m.documentMessage?.caption ||
          ''
        ).trim();

        let audioBase64 = '';
        let audioMime = 'audio/ogg';
        let imageBase64 = '';
        let imageMime = 'image/jpeg';
        let mediaUri = '';
        let mediaMime = '';

        const MAX_GEMINI_BYTES = 80 * 1024 * 1024;
        if (m.audioMessage) {
          const len = Number(m.audioMessage.fileLength || 0);
          const mime = String(m.audioMessage.mimetype || 'audio/ogg').split(';')[0];
          if (len > 0 && len < 4 * 1024 * 1024) {
            try {
              const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
              audioBase64 = buf.toString('base64');
              audioMime = mime;
            } catch (_) {}
          } else if (len < MAX_GEMINI_BYTES) {
            try {
              const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
              const up = await uploadBufferToGeminiFiles(buf, mime, 'wa-audio');
              mediaUri = up.fileUri; mediaMime = up.mimeType;
            } catch (_) {}
          }
        } else if (m.imageMessage) {
          const len = Number(m.imageMessage.fileLength || 0);
          const mime = String(m.imageMessage.mimetype || 'image/jpeg').split(';')[0];
          if (len > 0 && len < 3 * 1024 * 1024) {
            try {
              const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
              imageBase64 = buf.toString('base64');
              imageMime = mime;
            } catch (_) {}
          } else if (len < MAX_GEMINI_BYTES) {
            try {
              const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
              const up = await uploadBufferToGeminiFiles(buf, mime, 'wa-image');
              mediaUri = up.fileUri; mediaMime = up.mimeType;
            } catch (_) {}
          }
        } else if (m.videoMessage) {
          const len = Number(m.videoMessage.fileLength || 0);
          const mime = String(m.videoMessage.mimetype || 'video/mp4').split(';')[0];
          if (len < MAX_GEMINI_BYTES) {
            try {
              const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
              const up = await uploadBufferToGeminiFiles(buf, mime, 'wa-bug-video.mp4');
              mediaUri = up.fileUri; mediaMime = up.mimeType;
            } catch (eVid) { console.warn('[WA-Bridge] Video upload err:', eVid.message); }
          }
        } else if (m.documentMessage) {
          const len = Number(m.documentMessage.fileLength || 0);
          const mime = String(m.documentMessage.mimetype || '').split(';')[0];
          if (/^(video|image|audio)\/|application\/pdf/i.test(mime) && len < MAX_GEMINI_BYTES) {
            try {
              const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
              const up = await uploadBufferToGeminiFiles(buf, mime, m.documentMessage.fileName || 'wa-doc');
              mediaUri = up.fileUri; mediaMime = up.mimeType;
            } catch (_) {}
          }
        }

        if (!text && !audioBase64 && !imageBase64 && !mediaUri) continue;

        const res = await fetch(`${BRAIN_URL}/whatsapp-event`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-brain-secret': BRAIN_SECRET },
          body: JSON.stringify({ jid, chatName, senderName, isGroup, text, audioBase64, audioMime, imageBase64, imageMime, mediaUri, mediaMime })
        });
        const decision = await res.json().catch(() => ({}));
        if (decision && decision.shouldReply && decision.replyText) {
          await sock.sendPresenceUpdate('composing', jid).catch(() => {});
          await new Promise((r) => setTimeout(r, 1400));
          await sock.sendMessage(jid, { text: decision.replyText }, { quoted: msg });
          await sock.sendPresenceUpdate('paused', jid).catch(() => {});
          console.log('[WA-Bridge] Auto-replied to app bug in', chatName || jid);
        }
      } catch (e) {
        console.error('[WA-Bridge] Message handling error:', e.message);
      }
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 10 * 1024 * 1024) reject(new Error('Body too large')); });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

async function handleCeoMail(body) {
  const cfg = await resolveCeoMailCfg();
  const action = String(body.action || 'send').trim();
  if (action === 'verify') {
    const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: cfg.email, pass: cfg.appPassword } });
    await tr.verify();
    const ic = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: cfg.email, pass: cfg.appPassword }, logger: false });
    await ic.connect();
    await ic.logout();
    return { ok: true, email: cfg.email, smtp: true, imap: true };
  }
  if (action === 'send') {
    const to = String(body.to || '').trim();
    const subject = String(body.subject || '').trim();
    const text = String(body.body || '');
    const html = body.htmlBody ? String(body.htmlBody) : undefined;
    const fromName = String(body.fromName || 'MD Azmir Hossain - Eduvia Studio').trim();
    if (!to || !subject || (!text && !html)) throw new Error('Missing to, subject, or body');
    const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: cfg.email, pass: cfg.appPassword } });
    const info = await tr.sendMail({
      from: `"${fromName.replace(/"/g, '')}" <${cfg.email}>`,
      to,
      replyTo: String(body.replyTo || cfg.email),
      subject,
      text,
      ...(html ? { html } : {})
    });
    return { ok: true, sent: true, from: cfg.email, to, messageId: info.messageId };
  }
  if (action === 'checkReplies') {
    const known = new Set((Array.isArray(body.knownEmails) ? body.knownEmails : []).map((x) => String(x || '').toLowerCase()).filter(Boolean));
    const ic = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: cfg.email, pass: cfg.appPassword }, logger: false });
    await ic.connect();
    const newReplies = [];
    let checked = 0;
    const lock = await ic.getMailboxLock('INBOX');
    try {
      const since = new Date(Date.now() - 3 * 86400000);
      const uids = await ic.search({ since }, { uid: true });
      const recent = (Array.isArray(uids) ? uids : []).slice(-35);
      for await (const m of ic.fetch(recent, { uid: true, envelope: true, source: true }, { uid: true })) {
        checked++;
        const fromAddr = String(m.envelope?.from?.[0]?.address || '').toLowerCase();
        if (!fromAddr || fromAddr === cfg.email.toLowerCase()) continue;
        if (/no-?reply|mailer-daemon|postmaster|notifications@|alerts@|google\.com|github\.com|cloudflare\.com|upwork\.com/i.test(fromAddr)) continue;
        const subj = String(m.envelope?.subject || '');
        const isReply = known.has(fromAddr) || (/^re:/i.test(subj) && !/security alert|verification/i.test(subj));
        if (!isReply) continue;
        let snippet = '';
        try {
          const parsed = await simpleParser(m.source);
          snippet = String(parsed.text || '').replace(/\s+/g, ' ').trim().slice(0, 420);
        } catch (_) {}
        newReplies.push({
          uid: String(m.uid),
          from: fromAddr,
          subject: subj.slice(0, 140),
          snippet,
          date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : ''
        });
      }
    } finally {
      lock.release();
      await ic.logout().catch(() => {});
    }
    return { ok: true, email: cfg.email, checkedThreads: checked, newReplies };
  }
  throw new Error('Unknown ceo-mail action: ' + action);
}

async function handleGeminiMedia(body) {
  const raw = String(body.driveFileId || body.driveUrl || '').trim();
  const idMatch = raw.match(/\/d\/([A-Za-z0-9_-]{10,})/) || raw.match(/[?&]id=([A-Za-z0-9_-]{10,})/) || raw.match(/^([A-Za-z0-9_-]{10,})$/);
  if (!idMatch) throw new Error('Invalid driveFileId or driveUrl');
  const fileId = idMatch[1];
  const driveToken = String(body.driveToken || '').trim();
  const url = driveToken
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`
    : `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
  const dlRes = await fetch(url, {
    headers: driveToken ? { Authorization: `Bearer ${driveToken}` } : {}
  });
  if (!dlRes.ok) throw new Error('Drive download failed: HTTP ' + dlRes.status);
  const ab = await dlRes.arrayBuffer();
  if (ab.byteLength > 130 * 1024 * 1024) throw new Error('Drive file exceeds 130 MB Render RAM guard (' + Math.round(ab.byteLength / 1048576) + ' MB)');
  const buf = Buffer.from(ab);
  const mime = String(body.mimeType || dlRes.headers.get('content-type') || 'video/mp4').split(';')[0];
  return uploadBufferToGeminiFiles(buf, mime, body.fileName || ('drive-' + fileId), body.geminiKey);
}

function checkSecret(req, urlObj) {
  if (!BRAIN_SECRET) return true;
  const h = String(req.headers['x-brain-secret'] || '').trim();
  const q = String(urlObj.searchParams.get('secret') || '').trim();
  return h === BRAIN_SECRET || q === BRAIN_SECRET;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  if (urlObj.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true,
      service: 'eduvia-whatsapp-cloud-bridge',
      version: '1.1.0',
      connected: isConnected,
      user: connectedUser ? connectedUser.split(':')[0] : '',
      hasQr: !!latestQr,
      ceoMailEndpoint: true,
      geminiMediaEndpoint: true,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
    }));
  }

  if (!checkSecret(req, urlObj)) {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
  }

  if (urlObj.pathname === '/qr') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (isConnected) {
      return res.end(`<html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0b141a;color:#e9edef"><h2>✅ WhatsApp Connected 24/7!</h2><p>Account: ${connectedUser.split(':')[0]}</p><p>You can close this page and turn off your PC.</p></body></html>`);
    }
    const qrDataUrl = latestQr ? await QRCode.toDataURL(latestQr, { width: 300 }) : '';
    const sec = encodeURIComponent(urlObj.searchParams.get('secret') || '');
    return res.end(`<html><head><meta http-equiv="refresh" content="6"></head><body style="font-family:sans-serif;text-align:center;padding:30px;background:#0b141a;color:#e9edef">
      <h2>Eduvia Studio — 24/7 WhatsApp Link</h2>
      ${qrDataUrl ? `<p>WhatsApp Business › Linked Devices › Link a Device › Scan:</p><img src="${qrDataUrl}" style="border-radius:12px;background:#fff;padding:12px" />` : '<p>Generating QR code... (auto-refreshing)</p>'}
      <hr style="border-color:#233138;margin:24px auto;max-width:360px" />
      <form action="/pair" method="GET"><input type="hidden" name="secret" value="${sec}" />
        <p style="font-size:14px">Or link with Phone Number (no QR camera needed):</p>
        <input name="phone" placeholder="8801XXXXXXXXX" style="padding:8px 12px;border-radius:6px;border:none;width:180px" />
        <button type="submit" style="padding:8px 14px;border-radius:6px;border:none;background:#00a884;color:#fff;cursor:pointer">Get 8-Digit Code</button>
      </form>
    </body></html>`);
  }

  if (urlObj.pathname === '/pair') {
    const phone = String(urlObj.searchParams.get('phone') || '').replace(/\D+/g, '');
    if (!phone || phone.length < 10 || !sock || isConnected) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      return res.end('Invalid phone number or already connected.');
    }
    try {
      const code = await sock.requestPairingCode(phone);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0b141a;color:#e9edef"><h2>WhatsApp Pairing Code</h2><h1 style="letter-spacing:6px;color:#00a884">${code}</h1><p>WhatsApp Business › Linked Devices › Link with phone number instead › Enter this code.</p></body></html>`);
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      return res.end('Pairing failed: ' + e.message);
    }
  }

  if (req.method === 'POST' && urlObj.pathname === '/ceo-mail') {
    try {
      const body = await readJsonBody(req);
      if (BRAIN_SECRET && String(body.brainSecret || req.headers['x-brain-secret'] || '').trim() !== BRAIN_SECRET) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      }
      const out = await handleCeoMail(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  if (req.method === 'POST' && urlObj.pathname === '/gemini-media') {
    try {
      const body = await readJsonBody(req);
      const out = await handleGeminiMedia(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  if (req.method === 'POST' && urlObj.pathname === '/send') {
    try {
      const body = await readJsonBody(req);
      if (!isConnected || !sock) throw new Error('WhatsApp not connected');
      const jid = String(body.jid || '').includes('@') ? String(body.jid) : `${String(body.phone || '').replace(/\D+/g, '')}@s.whatsapp.net`;
      await sock.sendMessage(jid, { text: String(body.text || '') });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, sent: true, jid }));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

server.listen(PORT, () => {
  console.log(`[WA-Bridge] HTTP listening on :${PORT}`);
  startWhatsApp().catch((e) => console.error('[WA-Bridge] Boot error:', e));
});
