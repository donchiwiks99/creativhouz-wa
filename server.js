const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    initAuthCreds,
    BufferJSON,
    proto
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const QRCode = require('qrcode');

// Prevent transient WhatsApp/network blips from crashing Render with Exit status 1
process.on('unhandledRejection', (err) => {
    console.error('Unhandled rejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err?.message || err);
});

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || "CH_waha_secret_token_9981";
const WEBHOOK_URL = process.env.WEBHOOK_URL || "https://www.creativhouz.com/whatsapp_webhook.php";
const SUPABASE_URL = (process.env.SUPABASE_URL || "https://xpixryjarqcwsquldlxy.supabase.co").replace(/\/+$/, '');
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "";

let sock = null;
let latestQr = null;
let connectionStatus = "DISCONNECTED";
let reconnectTimer = null;

const lidToPn = new Map();
const jidToName = new Map();
const recentEvents = [];

function recordDebugEvent(evt) {
    recentEvents.unshift({ at: new Date().toISOString(), ...evt });
    if (recentEvents.length > 10) recentEvents.pop();
}

// --- Real-time Supabase Auth State Adapter for Baileys ---
function sbHeaders(extra = {}) {
    return {
        apikey: SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json',
        ...extra
    };
}

async function sbGetKeys(keys) {
    if (!SUPABASE_SECRET_KEY || !keys.length) return {};
    const out = {};
    const chunkSize = 80;
    for (let i = 0; i < keys.length; i += chunkSize) {
        const chunk = keys.slice(i, i + chunkSize);
        const inClause = chunk.map((k) => `"${k.replace(/"/g, '\\"')}"`).join(',');
        const url = `${SUPABASE_URL}/rest/v1/wa_auth_state?key=in.(${encodeURIComponent(inClause)})&select=key,value`;
        const res = await fetch(url, { headers: sbHeaders() });
        if (!res.ok) continue;
        const rows = await res.json();
        for (const r of rows) {
            out[r.key] = r.value;
        }
    }
    return out;
}

async function sbUpsertKeys(rows) {
    if (!SUPABASE_SECRET_KEY || !rows.length) return;
    const now = new Date().toISOString();
    const payload = rows.map((r) => ({ key: r.key, value: r.value, updated_at: now }));
    const res = await fetch(`${SUPABASE_URL}/rest/v1/wa_auth_state?on_conflict=key`, {
        method: 'POST',
        headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify(payload)
    });
    if (!res.ok) {
        const txt = await res.text().catch(() => '');
        console.error('Supabase auth upsert failed:', res.status, txt.slice(0, 200));
    }
}

async function sbDeleteKeys(keys) {
    if (!SUPABASE_SECRET_KEY || !keys.length) return;
    const inClause = keys.map((k) => `"${k.replace(/"/g, '\\"')}"`).join(',');
    const url = `${SUPABASE_URL}/rest/v1/wa_auth_state?key=in.(${encodeURIComponent(inClause)})`;
    await fetch(url, { method: 'DELETE', headers: sbHeaders() }).catch(() => {});
}

async function clearSupabaseAuthState() {
    if (!SUPABASE_SECRET_KEY) return;
    await fetch(`${SUPABASE_URL}/rest/v1/wa_auth_state?key=neq.__none__`, {
        method: 'DELETE',
        headers: sbHeaders()
    }).catch(() => {});
}

async function useSupabaseAuthState() {
    const existing = await sbGetKeys(['creds']);
    const creds = existing.creds
        ? JSON.parse(existing.creds, BufferJSON.reviver)
        : initAuthCreds();

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const dbKeys = ids.map((id) => `${type}-${id}`);
                    const found = await sbGetKeys(dbKeys);
                    const data = {};
                    for (const id of ids) {
                        const raw = found[`${type}-${id}`];
                        if (raw) {
                            let value = JSON.parse(raw, BufferJSON.reviver);
                            if (type === 'app-state-sync-key' && value) {
                                value = proto.Message.AppStateSyncKeyData.fromObject(value);
                            }
                            data[id] = value;
                        }
                    }
                    return data;
                },
                set: async (data) => {
                    const toUpsert = [];
                    const toDelete = [];
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const key = `${category}-${id}`;
                            if (value) {
                                toUpsert.push({ key, value: JSON.stringify(value, BufferJSON.replacer) });
                            } else {
                                toDelete.push(key);
                            }
                        }
                    }
                    if (toUpsert.length) await sbUpsertKeys(toUpsert);
                    if (toDelete.length) await sbDeleteKeys(toDelete);
                }
            }
        },
        saveCreds: async () => {
            await sbUpsertKeys([{ key: 'creds', value: JSON.stringify(creds, BufferJSON.replacer) }]);
        }
    };
}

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

function scheduleReconnect(delayMs) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectToWhatsApp().catch((err) => {
            console.error('Reconnect error:', err?.message || err);
            scheduleReconnect(10000);
        });
    }, delayMs);
}

async function connectToWhatsApp() {
    if (!SUPABASE_SECRET_KEY) {
        console.error('Missing SUPABASE_SECRET_KEY environment variable!');
        connectionStatus = "MISSING_SUPABASE_KEY";
        return;
    }

    const { state, saveCreds } = await useSupabaseAuthState();
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            latestQr = await QRCode.toDataURL(qr);
            connectionStatus = "WAITING_QR";
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error)?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            connectionStatus = "DISCONNECTED";
            latestQr = null;
            if (!shouldReconnect) {
                await clearSupabaseAuthState();
                scheduleReconnect(3000);
            } else {
                scheduleReconnect(5000);
            }
        } else if (connection === 'open') {
            connectionStatus = "CONNECTED";
            latestQr = null;
            console.log("WhatsApp online (Supabase auth state).");
        }
    });

    sock.ev.on('creds.update', saveCreds);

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
        authBackend: "supabase",
        supabaseConfigured: Boolean(SUPABASE_SECRET_KEY),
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
            .DISCONNECTED, .MISSING_SUPABASE_KEY { background: #dc2626; }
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
                <p style="color: #4ade80;">&#10004; Gateway is active and connected (Supabase Auth)!</p>
            ` : connectionStatus === 'MISSING_SUPABASE_KEY' ? `
                <p style="color: #f87171;">Add SUPABASE_SECRET_KEY in Render Environment Variables.</p>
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
