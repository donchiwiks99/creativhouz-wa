const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const QRCode = require('qrcode');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = "CH_waha_secret_token_9981";
const WEBHOOK_URL = "https://www.creativhouz.com/whatsapp_webhook.php";

let sock = null;
let latestQr = null;
let connectionStatus = "DISCONNECTED";

const lidToPn = new Map();
const jidToName = new Map();
const recentRawKeys = [];
const sampleContacts = [];

function saveContacts(contacts = []) {
    for (const c of contacts) {
        if (!c) continue;
        if (sampleContacts.length < 15) sampleContacts.push(c);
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

function extractMessageText(msg) {
    const m = msg.message || {};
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
    try {
        const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(rawFrom);
        if (pn) {
            const norm = pn.includes('@') ? pn : `${pn}@s.whatsapp.net`;
            lidToPn.set(rawFrom, norm);
            return norm;
        }
    } catch (_) {}
    return rawFrom;
}

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_session');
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
            if (shouldReconnect) setTimeout(connectToWhatsApp, 5000);
        } else if (connection === 'open') {
            connectionStatus = "CONNECTED";
            latestQr = null;
            console.log("WhatsApp online.");
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('contacts.upsert', saveContacts);
    sock.ev.on('contacts.update', saveContacts);
    sock.ev.on('messaging-history.set', ({ contacts }) => {
        if (Array.isArray(contacts)) saveContacts(contacts);
    });

    sock.ev.on('messages.upsert', async (m) => {
        if (m.type !== 'notify') return;
        for (const msg of m.messages) {
            if (!msg.message) continue;
            const rawFrom = msg.key?.remoteJid || "";
            if (!rawFrom || rawFrom === 'status@broadcast' || rawFrom.includes('@newsletter')) continue;

            recentRawKeys.unshift({
                time: new Date().toISOString(),
                key: msg.key,
                pushName: msg.pushName || "",
                participant: msg.participant || ""
            });
            if (recentRawKeys.length > 10) recentRawKeys.pop();

            const text = extractMessageText(msg).trim();
            if (!text) continue;

            const altJid = msg.key?.remoteJidAlt || "";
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
                await fetch(WEBHOOK_URL, {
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
            } catch (err) {}
        }
    });
}

app.get('/debug', (req, res) => {
    if (req.headers['x-api-key'] !== API_KEY) return res.status(401).json({ error: "Unauthorized" });
    res.json({
        status: connectionStatus,
        lidToPnCount: lidToPn.size,
        jidToNameCount: jidToName.size,
        hasLidMapping: Boolean(sock?.signalRepository?.lidMapping),
        lidMappingMethods: sock?.signalRepository?.lidMapping ? Object.getOwnPropertyNames(Object.getPrototypeOf(sock.signalRepository.lidMapping)) : [],
        recentRawKeys,
        sampleContacts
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
        const jid = chatId.includes('@') ? chatId : `${chatId}@s.whatsapp.net`;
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
