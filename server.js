const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    initAuthCreds,
    makeCacheableSignalKeyStore,
    isJidBroadcast,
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
let isConnecting = false;
let connectedAt = null;
let lastEventAt = null;
let memKeyCount = 0;

const lidToPn = new Map();
const jidToName = new Map();
const recentEvents = [];

function recordDebugEvent(evt) {
    lastEventAt = new Date().toISOString();
    recentEvents.unshift({ at: lastEventAt, ...evt });
    if (recentEvents.length > 15) recentEvents.pop();
}

// --- In-Memory Write-Through Supabase Auth State Adapter for Baileys ---
function sbHeaders(extra = {}) {
    return {
        apikey: SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json',
        ...extra
    };
}

async function sbLoadAllKeys() {
    const map = new Map();
    if (!SUPABASE_SECRET_KEY) return map;
    const pageSize = 1000;
    let offset = 0;
    while (true) {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/wa_auth_state?select=key,value&order=key.asc`, {
            headers: sbHeaders({ Range: `${offset}-${offset + pageSize - 1}` })
        });
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            throw new Error(`Supabase auth preload failed (${res.status}): ${txt.slice(0, 200)}`);
        }
        const rows = await res.json();
        if (!Array.isArray(rows) || rows.length === 0) break;
        for (const r of rows) {
            if (r && typeof r.key === 'string') {
                map.set(r.key, r.value);
            }
        }
        if (rows.length < pageSize) break;
        offset += pageSize;
    }
    return map;
}

async function sbUpsertKeys(rows) {
    if (!SUPABASE_SECRET_KEY || !rows.length) return;
    const dedup = new Map();
    const now = new Date().toISOString();
    for (const r of rows) {
        dedup.set(r.key, { key: r.key, value: r.value, updated_at: now });
    }
    const payload = Array.from(dedup.values());
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const res = await fetch(`${SUPABASE_URL}/rest/v1/wa_auth_state?on_conflict=key`, {
                method: 'POST',
                headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
                body: JSON.stringify(payload)
            });
            if (res.ok) return;
            const txt = await res.text().catch(() => '');
            console.error(`Supabase auth upsert failed (try ${attempt}):`, res.status, txt.slice(0, 200));
        } catch (err) {
            console.error(`Supabase auth upsert error (try ${attempt}):`, err?.message || err);
        }
        if (attempt < 3) await new Promise((r) => setTimeout(r, 400 * attempt));
    }
}

async function sbDeleteKeys(keys) {
    if (!SUPABASE_SECRET_KEY || !keys.length) return;
    const uniqueKeys = Array.from(new Set(keys));
    const chunkSize = 80;
    for (let i = 0; i < uniqueKeys.length; i += chunkSize) {
        const chunk = uniqueKeys.slice(i, i + chunkSize);
        const inClause = chunk.map((k) => `"${k.replace(/"/g, '\\"')}"`).join(',');
        const url = `${SUPABASE_URL}/rest/v1/wa_auth_state?key=in.(${encodeURIComponent(inClause)})`;
        await fetch(url, { method: 'DELETE', headers: sbHeaders() }).catch(() => {});
    }
}

async function clearSupabaseAuthState() {
    if (!SUPABASE_SECRET_KEY) return;
    await fetch(`${SUPABASE_URL}/rest/v1/wa_auth_state?key=neq.__none__`, {
        method: 'DELETE',
        headers: sbHeaders()
    }).catch(() => {});
}

async function useSupabaseAuthState(logger) {
    const memStore = await sbLoadAllKeys();
    memKeyCount = memStore.size;
    console.log(`Loaded ${memStore.size} auth keys from Supabase into memory.`);

    const rawCreds = memStore.get('creds');
    const creds = rawCreds
        ? JSON.parse(rawCreds, BufferJSON.reviver)
        : initAuthCreds();

    let writeChain = Promise.resolve();
    const enqueueWrite = (fn) => {
        writeChain = writeChain.then(fn).catch((err) => {
            console.error('Auth write queue error:', err?.message || err);
        });
        return writeChain;
    };

    const rawKeys = {
        get: async (type, ids) => {
            const data = {};
            for (const id of ids) {
                const raw = memStore.get(`${type}-${id}`);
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
                        const serialized = JSON.stringify(value, BufferJSON.replacer);
                        memStore.set(key, serialized);
                        toUpsert.push({ key, value: serialized });
                    } else {
                        memStore.delete(key);
                        toDelete.push(key);
                    }
                }
            }
            memKeyCount = memStore.size;
            enqueueWrite(async () => {
                if (toUpsert.length) await sbUpsertKeys(toUpsert);
                if (toDelete.length) await sbDeleteKeys(toDelete);
            });
        }
    };

    return {
        state: {
            creds,
            keys: makeCacheableSignalKeyStore(rawKeys, logger)
        },
        saveCreds: async () => {
            const serialized = JSON.stringify(creds, BufferJSON.replacer);
            memStore.set('creds', serialized);
            memKeyCount = memStore.size;
            await enqueueWrite(() => sbUpsertKeys([{ key: 'creds', value: serialized }]));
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
    if (isConnecting) return;
    if (!SUPABASE_SECRET_KEY) {
        console.error('Missing SUPABASE_SECRET_KEY environment variable!');
        connectionStatus = "MISSING_SUPABASE_KEY";
        return;
    }

    isConnecting = true;
    try {
        if (sock) {
            try { sock.ev.removeAllListeners(); } catch (_) {}
            try { sock.end(undefined); } catch (_) {}
            sock = null;
        }

        const logger = pino({ level: 'silent' });
        const { state, saveCreds } = await useSupabaseAuthState(logger);
        const { version } = await fetchLatestBaileysVersion();

        const currentSock = makeWASocket({
            version,
            logger,
            auth: state,
            printQRInTerminal: false,
            syncFullHistory: false,
            markOnlineOnConnect: false,
            shouldIgnoreJid: (jid) => isJidBroadcast(jid) || jid === 'status@broadcast' || jid.endsWith('@newsletter')
        });
        sock = currentSock;

        // Acknowledge WhatsApp top-level <status> stanzas so the server never stalls
        // the incoming message queue or drops the stream every 50 min with statusCode 500.
        currentSock.ws.on('CB:status', async (node) => {
            if (sock !== currentSock) return;
            try {
                const a = node?.attrs || {};
                if (a.id && a.from) {
                    const ackAttrs = {
                        to: a.from,
                        id: a.id,
                        class: node.tag || 'status'
                    };
                    if (a.participant) ackAttrs.participant = a.participant;
                    if (a.recipient) ackAttrs.recipient = a.recipient;
                    if (a.type && a.type !== 'message') ackAttrs.type = a.type;
                    await currentSock.sendNode({ tag: 'ack', attrs: ackAttrs });
                    recordDebugEvent({ type: 'status_stanza_acked', id: a.id, from: a.from });
                }
            } catch (err) {
                console.error('CB:status ack error:', err?.message || err);
            }
        });

        currentSock.ev.on('connection.update', async (update) => {
            if (sock !== currentSock) return;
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
                recordDebugEvent({ type: 'connection_close', statusCode, shouldReconnect });
                if (!shouldReconnect) {
                    await clearSupabaseAuthState();
                    scheduleReconnect(3000);
                } else {
                    scheduleReconnect(5000);
                }
            } else if (connection === 'open') {
                connectionStatus = "CONNECTED";
                connectedAt = new Date().toISOString();
                latestQr = null;
                console.log("WhatsApp online (Supabase cached auth state).");
                recordDebugEvent({ type: 'connection_open' });
            }
        });

        currentSock.ev.on('creds.update', saveCreds);

        currentSock.ev.on('contacts.upsert', saveContacts);
        currentSock.ev.on('contacts.update', saveContacts);
        currentSock.ev.on('messaging-history.set', ({ contacts }) => {
            if (Array.isArray(contacts)) saveContacts(contacts);
        });

        currentSock.ev.on('messages.upsert', async (m) => {
            if (sock !== currentSock) return;
            for (const msg of (m.messages || [])) {
                const rawFrom = msg.key?.remoteJid || "";
                if (!rawFrom || rawFrom === 'status@broadcast' || rawFrom.includes('@newsletter')) continue;

                if (!msg.message) {
                    recordDebugEvent({
                        type: m.type,
                        skipped: 'no_message_body',
                        from: rawFrom,
                        stubType: msg.messageStubType || null
                    });
                    continue;
                }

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
    } finally {
        isConnecting = false;
    }
}

app.get('/debug', (req, res) => {
    if (req.headers['x-api-key'] !== API_KEY) return res.status(401).json({ error: "Unauthorized" });
    res.json({
        status: connectionStatus,
        authBackend: "supabase-cached",
        supabaseConfigured: Boolean(SUPABASE_SECRET_KEY),
        memKeyCount,
        connectedAt,
        lastEventAt,
        uptimeSeconds: Math.round(process.uptime()),
        lidToPnCount: lidToPn.size,
        jidToNameCount: jidToName.size,
        lidToPnSample: Array.from(lidToPn.entries()).slice(0, 10),
        recentEvents
    });
});

app.post('/api/reconnect', (req, res) => {
    if (req.headers['x-api-key'] !== API_KEY) return res.status(401).json({ error: "Unauthorized" });
    scheduleReconnect(500);
    res.json({ status: "reconnecting" });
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
                <p style="color: #4ade80;">&#10004; Gateway is active and connected (Supabase Cached Auth)!</p>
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
    connectToWhatsApp().catch((err) => {
        console.error('Initial connect failed:', err?.message || err);
        scheduleReconnect(10000);
    });
});
