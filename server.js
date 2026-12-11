const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = "CH_waha_secret_token_9981";
const WEBHOOK_URL = "https://www.creativhouz.com/whatsapp_webhook.php";
const SESSION_DIR = path.join(__dirname, 'auth_session');

let sock = null;
let latestQr = null;
let connectionStatus = "DISCONNECTED";
let backupTimer = null;

const lidToPn = new Map();
const jidToName = new Map();
const recentEvents = [];

function recordDebugEvent(evt) {
    recentEvents.unshift({ at: new Date().toISOString(), ...evt });
    if (recentEvents.length > 10) recentEvents.pop();
}

async function restoreSessionFromCpanel() {
    try {
        if (fs.existsSync(path.join(SESSION_DIR, 'creds.json'))) {
            return;
        }
        const res = await fetch(`${WEBHOOK_URL}?mode=session_load`, {
            headers: { 'X-Api-Key': API_KEY }
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data?.status === 'ok' && data.files && data.files['creds.json']) {
            fs.mkdirSync(SESSION_DIR, { recursive: true });
            let count = 0;
            for (const [name, content] of Object.entries(data.files)) {
                const safe = path.basename(name);
                if (safe && typeof content === 'string') {
                    fs.writeFileSync(path.join(SESSION_DIR, safe), content, 'utf8');
                    count++;
                }
            }
            console.log(`Restored ${count} auth_session files from cPanel.`);
        }
    } catch (err) {
        console.error('Session restore failed:', err.message);
    }
}

async function backupSessionToCpanel(clear = false) {
    try {
        if (clear) {
            await fetch(`${WEBHOOK_URL}?mode=session_save`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Api-Key': API_KEY },
                body: JSON.stringify({ clear: true })
            });
            return;
        }
        if (!fs.existsSync(path.join(SESSION_DIR, 'creds.json'))) return;
        const files = {};
        for (const name of fs.readdirSync(SESSION_DIR)) {
            const full = path.join(SESSION_DIR, name);
            if (fs.statSync(full).isFile()) {
                files[name] = fs.readFileSync(full, 'utf8');
            }
        }
        if (!files['creds.json']) return;
        await fetch(`${WEBHOOK_URL}?mode=session_save`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Api-Key': API_KEY },
            body: JSON.stringify({ files })
        });
    } catch (err) {
        console.error('Session backup failed:', err.message);
    }
}

function scheduleSessionBackup() {
    if (backupTimer) clearTimeout(backupTimer);
    backupTimer = setTimeout(() => {
        if (connectionStatus === 'CONNECTED') {
            backupSessionToCpanel(false);
        }
    }, 5000);
}

setInterval(() => {
    if (connectionStatus === 'CONNECTED') {
        backupSessionToCpanel(false);
    }
}, 120000);

function saveContacts(contacts = []) {
    for (const c of contacts) {
        if (!c) continue;
        const id = c.id || "";
        const lid = c.lid || "";
        const pn = c.phoneNumber || (id.endsWith('@s.whatsapp.net') ? id : "");
        const bestName = (c.notify || c.verifiedName || c.name || "").trim();

        if (lid && pn) lidToPn.set(lid, pn);
        if (id && bestName) jidToName.set(id, bestName);
        if (lid && bestName) jidToName.set(lid, bestName);
        if (pn && bestName) jidToName.set(pn, bestName);
    }
}

function unwrapMessage(rawMsg) {
    let m = rawMsg || {};
    for (let i = 0; i < 4; i++) {
        if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
        else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
        else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
        else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
        else if (m.deviceSentMessage?.message) m = m.deviceSentMessage.message;
        else if (m.editedMessage?.message?.protocolMessage?.editedMessage) m = m.editedMessage.message.protocolMessage.editedMessage;
        else break;
    }
    return m;
}

function extractMessageText(msg) {
    const m = unwrapMessage(msg.message);
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        m.documentWithCaptionMessage?.message?.documentMessage?.caption ||
        m.buttonsResponseMessage?.selectedDisplayText ||
        m.listResponseMessage?.title ||
        ""
    );
}

async function resolveFromJid(rawFrom, altJid) {
    if (!rawFrom.endsWith('@lid')) return rawFrom;
    if (altJid && altJid.endsWith('@s.whatsapp.net')) {
        lidToPn.set(rawFrom, altJid);
        return altJid;
    }
    if (lidToPn.has(rawFrom)) return lidToPn.get(rawFrom);
    return rawFrom;
}

async function connectToWhatsApp() {
    await restoreSessionFromCpanel();
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            latestQr = await QRCode.toDataURL(qr);
            connectionStatus = "WAITING_QR";
        }

        if (connection === 'close') {
            const shouldReconnect = (lastDisconnect?.error)?.output?.statusCode !== DisconnectReason.loggedOut;
            connectionStatus = "DISCONNECTED";
            latestQr = null;
            if (!shouldReconnect) {
                fs.rmSync(SESSION_DIR, { recursive: true, force: true });
                await backupSessionToCpanel(true);
                setTimeout(connectToWhatsApp, 3000);
            } else {
                setTimeout(connectToWhatsApp, 5000);
            }
        } else if (connection === 'open') {
            connectionStatus = "CONNECTED";
            latestQr = null;
            console.log("WhatsApp online.");
            scheduleSessionBackup();
        }
    });

    sock.ev.on('creds.update', async () => {
        await saveCreds();
        scheduleSessionBackup();
    });

    sock.ev.on('contacts.upsert', saveContacts);
    sock.ev.on('contacts.update', saveContacts);
    sock.ev.on('messaging-history.set', ({ contacts }) => {
        if (Array.isArray(contacts)) saveContacts(contacts);
    });

    sock.ev.on('messages.upsert', async (m) => {
        for (const msg of (m.messages || [])) {
            if (!msg.message) continue;
            const rawFrom = msg.key?.remoteJid || "";
            if (!rawFrom || rawFrom === 'status@broadcast' || rawFrom.includes('@newsletter')) continue;

            if (m.type !== 'notify') {
                recordDebugEvent({ type: m.type, skipped: 'non_notify', from: rawFrom });
                continue;
            }

            const text = extractMessageText(msg).trim();
            if (!text) {
                recordDebugEvent({ type: m.type, skipped: 'empty_text', from: rawFrom, keys: Object.keys(msg.message || {}) });
                continue;
            }

            const altJid = msg.key?.senderPn || msg.key?.recipientPn || msg.key?.remoteJidAlt || "";
            const from = await resolveFromJid(rawFrom, altJid);
            const fromMe = Boolean(msg.key?.fromMe);

            let pushName = fromMe ? "" : (msg.pushName || "").trim();
            if (!fromMe && pushName) {
                jidToName.set(from, pushName);
                jidToName.set(rawFrom, pushName);
            }
            if (!pushName) {
                pushName = jidToName.get(from) || jidToName.get(rawFrom) || "";
            }

            try {
                const whRes = await fetch(WEBHOOK_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        event: 'message',
                        payload: {
                            from,
                            originalJid: rawFrom,
                            id: msg.key?.id || "",
                            fromMe,
                            pushName,
                            body: text,
                            timestamp: msg.messageTimestamp
                        }
                    })
                });
                recordDebugEvent({ type: m.type, from, fromMe, whStatus: whRes.status });
            } catch (err) {
                recordDebugEvent({ type: m.type, from, fromMe, whError: err.message });
            }
        }
    });
}

app.get('/debug', (req, res) => {
    if (req.headers['x-api-key'] !== API_KEY) return res.status(401).json({ error: "Unauthorized" });
    res.json({
        status: connectionStatus,
        lidToPnCount: lidToPn.size,
        jidToNameCount: jidToName.size,
        lidToPnSample: Array.from(lidToPn.entries()).slice(0, 10),
        recentEvents
    });
});

app.get('/', (req, res) => {
    res.send(`<!DOCTYPE html>
    <html>
    <head>
        <title>Creativhouz WA Gateway</title>
        <meta http-equiv="refresh" content="5">
        <style>
            body { font-family: sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0f172a; color: #fff; }
            .card { background: #1e293b; padding: 2rem; border-radius: 12px; text-align: center; }
            .status { font-weight: bold; padding: 0.5rem 1rem; border-radius: 20px; display: inline-block; margin-bottom: 1rem; }
            .CONNECTED { background: #16a34a; }
            .WAITING_QR { background: #ca8a04; }
            .DISCONNECTED { background: #dc2626; }
            img { border: 8px solid #fff; border-radius: 8px; margin-top: 1rem; }
        </style>
    </head>
    <body>
        <div class="card">
            <h2>Creativhouz WhatsApp Gateway</h2>
            <div class="status ${connectionStatus}">Status: ${connectionStatus}</div>
            ${connectionStatus === 'WAITING_QR' && latestQr ? `
                <p>Scan with WhatsApp (Settings -> Linked Devices):</p>
                <img src="${latestQr}" alt="Scan QR" />
            ` : connectionStatus === 'CONNECTED' ? `
                <p style="color: #4ade80;">&#10004; Gateway is active and connected!</p>
            ` : `
                <p>Initializing... auto-refreshing.</p>
            `}
        </div>
    </body>
    </html>`);
});

app.post('/api/sendText', async (req, res) => {
    if (req.headers['x-api-key'] !== API_KEY) return res.status(401).json({ error: "Unauthorized" });
    const { chatId, text } = req.body;
    if (!chatId || !text) return res.status(400).json({ error: "Missing parameters" });
    if (connectionStatus !== 'CONNECTED' || !sock) return res.status(503).json({ error: "Not connected" });

    try {
        let jid = chatId.includes('@') ? chatId : `${chatId}@s.whatsapp.net`;
        if (!jid.endsWith('@g.us') && !jid.endsWith('@lid')) {
            try {
                const [info] = await sock.onWhatsApp(jid);
                if (info?.exists) {
                    jid = info.lid || info.jid || jid;
                }
            } catch (_) {}
        }
        const sent = await sock.sendMessage(jid, { text });
        return res.json({ status: "success", message_payload: sent });
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
});

app.listen(PORT, () => {
    console.log(`Listening on ${PORT}`);
    connectToWhatsApp();
});
