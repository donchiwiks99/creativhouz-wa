const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const QRCode = require('qrcode');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = "CH_waha_secret_token_9981";
const WEBHOOK_URL = "https://creativhouz.com/whatsapp_webhook.php";

let sock = null;
let latestQr = null;
let connectionStatus = "DISCONNECTED";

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

    sock.ev.on('messages.upsert', async (m) => {
        if (m.type === 'notify') {
            for (const msg of m.messages) {
                if (!msg.key.fromMe && msg.message) {
                    const text = msg.message.conversation || msg.message.extendedTextMessage?.text || "";
                    const from = msg.key.remoteJid;
                    try {
                        await fetch(WEBHOOK_URL, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                event: 'message',
                                payload: { from, body: text, timestamp: msg.messageTimestamp }
                            })
                        });
                    } catch (err) {}
                }
            }
        }
    });
}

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
        await sock.sendMessage(jid, { text });
        return res.json({ status: "success" });
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
});

app.listen(PORT, () => {
    console.log(`Listening on ${PORT}`);
    connectToWhatsApp();
});
