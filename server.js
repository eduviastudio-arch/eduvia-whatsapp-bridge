'use strict';
/**
 * Eduvia Studio — 24/7 Unofficial WhatsApp Cloud Bridge (Baileys)
 * - Links to your existing WhatsApp Business via 1-time QR Code or 8-digit Phone Pairing Code
 * - Syncs session auth to Company Google Drive (GAS waAuthLoad / waAuthSave) so restarts never log out
 * - Listens to active staff/client chats & groups (text + decrypted .ogg voice notes + screenshots)
 * - Sends events to Cloudflare Brain (/whatsapp-event) and auto-replies ONLY for app-related bugs
 *   in CEO's exact natural human style (05 Dec 2026 CEO order)
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const pino = require('pino');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} = require('@whiskeysockets/baileys');

const PORT = Number(process.env.PORT || 8787);
const BRAIN_URL = String(process.env.BRAIN_URL || 'https://eduvia-brain.eduviastudio.workers.dev').replace(/\/+$/, '');
const GAS_URL = String(process.env.GAS_URL || 'https://script.google.com/macros/s/AKfycbxeAYr5fsJtouaDQKwzZ08GS2n_VQHdrIzcGLKwzXqEPKdeLuDIREpOH21DVxNadXC80Q/exec').trim();
const BRAIN_SECRET = String(process.env.BRAIN_SECRET || '').trim();
const AUTH_DIR = path.join(__dirname, 'auth_info');

// Active Eduvia Studio staff, clients & work groups (NEVER reply to former/blocked/unknown people)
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
        // Keep creds + essential app-state/session keys compact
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
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));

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

        // Hard security gate: NEVER reply to former/blocked or unknown/non-active contacts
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

        if (m.audioMessage && (Number(m.audioMessage.fileLength || 0) < 4 * 1024 * 1024)) {
          try {
            const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
            audioBase64 = buf.toString('base64');
            audioMime = String(m.audioMessage.mimetype || 'audio/ogg').split(';')[0];
          } catch (_) { /* skip audio download error */ }
        } else if (m.imageMessage && (Number(m.imageMessage.fileLength || 0) < 3 * 1024 * 1024)) {
          try {
            const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
            imageBase64 = buf.toString('base64');
            imageMime = String(m.imageMessage.mimetype || 'image/jpeg').split(';')[0];
          } catch (_) { /* skip image download error */ }
        }

        if (!text && !audioBase64 && !imageBase64) continue;

        const res = await fetch(`${BRAIN_URL}/whatsapp-event`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-brain-secret': BRAIN_SECRET },
          body: JSON.stringify({ jid, chatName, senderName, isGroup, text, audioBase64, audioMime, imageBase64, imageMime })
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
      connected: isConnected,
      user: connectedUser ? connectedUser.split(':')[0] : '',
      hasQr: !!latestQr,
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

  if (req.method === 'POST' && urlObj.pathname === '/send') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      try {
        const body = JSON.parse(raw || '{}');
        if (!isConnected || !sock) throw new Error('WhatsApp not connected');
        const jid = String(body.jid || '').includes('@') ? String(body.jid) : `${String(body.phone || '').replace(/\D+/g, '')}@s.whatsapp.net`;
        await sock.sendMessage(jid, { text: String(body.text || '') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sent: true, jid }));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

server.listen(PORT, () => {
  console.log(`[WA-Bridge] HTTP listening on :${PORT}`);
  startWhatsApp().catch((e) => console.error('[WA-Bridge] Boot error:', e));
});
