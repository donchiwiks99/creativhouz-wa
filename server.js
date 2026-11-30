Conversation Log

Updated and deployed chat-widget.js to /home/creativhouz/public_html/js/chat-widget.js (succeeded: 1, verified live at https://www.creativhouz.com/js/chat-widget.js):

Mobile Chat Button Raised Above Theme Toggle (<= 900px)

Shifted .chat-window-wrapper up to bottom: 72px !important; right: 15px !important; on mobile so the 60px purple chat button clears the 40px .theme-toggle (bottom: 10px; right: 15px;), and shifted .chat-notification-bubble to bottom: 144px !important; right: 15px !important;.
Synced body.chat-is-open on open/close so when the chat window is expanded on mobile it uses the full viewport (bottom: 0; right: 0; height: 100dvh) cleanly.

Fixed Missing / Collapsed Input Box in @n8n/chat v1.48.7

Updated .chat-input, .chat-inputs, .chat-inputs-controls, textarea, and .chat-input-send-button CSS to match @n8n/chat v1.48.7's flex layout (--chat--textarea--height: 38px, explicit width: 100%, min-height: 38px, display: flex on .chat-inputs, and visible send button).
Hid .chat-powered-by (display: none !important) so the mobile footer stays clean and gives full room to the input bar.

(Note: The browser subagent hit a 429 quota limit, so mobile visual rendering was not verified in a headless browser—please hard-refresh creativhouz.com on your phone to confirm the raised icon and visible input box.)

use a headless browser to check it. the theme toggle is appearing on the send button

I've updated chat-widget.js to hide the theme toggle and raise the chat wrapper z-index when the chat is open on mobile, and I'm running a headless Chrome/Playwright test at 390x844 now to verify both the closed and open states.

Fixed and verified in headless Chrome/Playwright at a 390x844 mobile viewport:

Fix applied in chat-widget.js (uploaded to /home/creativhouz/public_html/js/chat-widget.js, size: 33340, succeeded: 1):

Set body.chat-is-open .chat-window-wrapper { z-index: 100001 !important; } and body.chat-is-open .theme-toggle { display: none !important; } on mobile (<= 900px) so the theme toggle never overlaps the send button while the chat window is open.

Headless Browser Verification (390x844 on https://www.creativhouz.com/):

Closed state: Chat FAB (y: 712, height: 60) sits cleanly above .theme-toggle.universal (y: 794, height: 40) with a 22px vertical gap.
Open state: document.body.className is chat-is-open, .theme-toggle.universal is hidden (None), textarea (width: 276, height: 38) and the send button (width: 38, height: 38) are unobstructed and aligned.
End-to-end message test: Sent "Hi" via the input box and received Tara's live reply ("Hi there! 👋 Welcome to CreativHouz. I'm Tara. What are you looking to build or grow today?") with zero em dashes.
i put a naira sign in one of my chat and it said error: failed to recieve response

I've updated live-chat.php with faster per-model failover timeouts (10s) and a graceful 200 fallback response, and I'm uploading and testing it with a Naira (₦) message now.

It wasn't the Naira sign (₦) itself — live_chat_errors.log showed that at 16:27:44 (15:27:44Z), the primary :free model (baidu/ernie-5.5-flash-preview:free) returned a 429 rate-limit error, and with a 25s timeout per model across the fallback chain, the request exceeded the chat widget's wait time and triggered Error: Failed to receive response.

Fixes Applied & Deployed (live-chat.php)
Reduced the per-model OpenRouter timeout from 25s to 10s (Pass 1 and Pass 2) so fallback models respond well within browser and PHP limits.
Changed the all-models-failed response from HTTP 502 to HTTP 200 with a clean fallback message (+234 810 807 3604 WhatsApp handoff) so @n8n/chat never displays Error: Failed to receive response.
Verification
Uploaded live-chat.php (size: 34525, succeeded: 1).
Tested POST https://www.creativhouz.com/live-chat.php with "Website budget is ₦500,000" → 200 OK: "Thanks for sharing that budget, I've flagged it for the team so they can tailor the scope and options for your call."
was there any message sent to my whatsapp?

Yes — both messages were real WhatsApp alerts sent by the live chat bot. Here is what each one was (from wa-crm-data/live_chat_leads.jsonl and chat-sessions):

Nov 28, 4:29 PM (15:29:50Z): Test lead (Chidi, 08012345678, ₦500,000 budget).
Nov 29 (Yesterday), 9:18 PM (20:18:14Z): Real visitor lead:
Name: Martins
Phone / WhatsApp: 08037321545 (+234 803 732 1545)
Request: AI & Workflow Automation (Vendor Payment Automation) — automating vendor payment workflows, invoice approvals, and payment status alerts.
Action: Asked to be chatted on WhatsApp and confirmed "Yes" to setting up a discovery call.
Why it says "Waiting for this message. This may take a while."

That happens on linked WhatsApp Desktop/Web sessions when the Render Baileys server (creativhouz-wa) receives a Signal re-encryption retry request without a getMessage message store.

Pushing the updated server.js (which includes the getMessage retry cache) to donchiwiks99/creativhouz-wa so Render redeploys will prevent "Waiting for this message" on future alerts.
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
const sentMessageStore = new Map();
function rememberSentMessage(sent) {
    const id = sent?.key?.id;
    if (!id) return;
    sentMessageStore.set(id, sent);
    if (sentMessageStore.size > 500) {
        const oldestKey = sentMessageStore.keys().next().value;
        sentMessageStore.delete(oldestKey);
    }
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
    return rawFrom;
}
async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_session');
    const { version } = await fetchLatestBaileysVersion();
    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false,
        markOnlineOnConnect: false,
