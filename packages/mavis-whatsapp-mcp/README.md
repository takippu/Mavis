# Mavis WhatsApp

Mavis desktop owns the Mac-local WhatsApp Web session. Codex and the Mavis Mobile host use the same MCP registration for reading and searching allowed chats.

1. On the Mac, open **Settings → WhatsApp → Connect WhatsApp**.
2. In WhatsApp on your phone, open **Linked Devices → Link a device** and scan the Mac's QR code.
3. Tick **Read** for chats Mavis may look up on demand. Ask “Catch me up on my client chats” or “Find the agreed price in the website project chat.”
4. Tick **Monitor** separately for chats whose new messages should produce alerts. Review the alert number under **Client message alerts**, tick **Send WhatsApp alerts**, and save. Monitoring starts off. Keep Mavis desktop open to receive alerts.

## Approving replies on WhatsApp

Alerts go to the configured WhatsApp number. If that is the account linked to Mavis, look under **Message Yourself**. Each alert shows the chat, a short excerpt, what still needs confirmation, and a suggested reply when one can be generated. New messages in the same chat are grouped after 20 seconds of quiet, with a 90-second maximum collection window.

Use WhatsApp’s **Reply** action on the specific Mavis alert. A standalone command receives a reminder when you have a pending draft. Send one of these commands from the configured number:

- `APPROVE` sends the exact suggestion.
- `SEND <your text>` sends the reply you supplied, preserving line breaks.
- `DISMISS` removes the draft.

The client receives a text reply quoting the original message in the original chat. Mavis marks the alert ✅ Sent after the send succeeds. When WhatsApp cannot edit the alert, Mavis replies to it with the status. If the conversation changed, you answered yourself, or the draft is older than 24 hours, Mavis will not send it. A draft can be used once. If a send is uncertain, check the original chat before trying again.

Pause access in Settings to disconnect the reader and monitoring. To remove the linked session completely, remove Mavis in WhatsApp's **Linked Devices**.

## Reply voice

Mavis samples up to six of your recent text replies from the same client chat to match your language, phrasing, and level of formality. When you edit a suggestion with `SEND <your text>`, that message can teach Mavis your voice on later drafts. Approval-only suggestions are excluded from future voice samples after they’re recorded. The samples are fetched when drafting, outside the Mavis brain.

## Data and boundaries

The MCP exposes read-only status, chat lookup, recent messages and per-chat search. Monitoring is separate from MCP and sends client replies only after a quoted approval from the configured WhatsApp account. Monitoring analyzes recent text through the local Codex CLI. A pending draft and its message identifiers are stored under `~/.mavis-whatsapp` on the Mac. Chromium's local profile can retain synced WhatsApp data, and text read by Codex can appear in its conversation history.

## Links and media

A monitored batch can use public link research, image content, sampled video frames, and transcripts of voice notes, audio files, or video speech. Link lookup receives sanitized public URLs only. The analysis sees any verified observations and citations without browsing the web itself. Private sharing links, credentials, fragments, and most query parameters are left out of research.

Audio is transcribed locally using a multilingual Whisper model. The drafting model can use the resulting text and temporary images. It does not receive original audio or video files. Media preparation uses up to three recent attachments per batch, caps files at 25 MiB, samples up to three frames per video, and transcribes up to the first three minutes of each audio track. View-once and disappearing media are excluded. Referenced sources appear in the alert when public link research succeeds.

The connector uses the unofficial [WhatsApp Web.js client](https://wwebjs.dev/guide/). WhatsApp can interrupt or block unofficial clients.

## Local setup

Use Node 22.12 or newer. From `packages/mavis-whatsapp-mcp` in the Mavis code checkout:

```sh
npm ci
npm run setup:voice
node -p 'process.execPath' > .node-path
codex mcp add mavis-whatsapp -- "$(cat .node-path)" "$PWD/src/mcp.mjs"
npm test
```

Mavis-Terminal finds the connector under its configured Mavis code root after the package dependencies are installed. Enter your alert number in desktop Settings after pairing. `.node-path` lets Finder launches use the same runtime. The installation omits the optional RemoteAuth archive utilities because this connector uses LocalAuth.

The voice setup builds a pinned Whisper executable and downloads a verified multilingual model into this checkout. FFmpeg and FFprobe must be available on the Mac's PATH for media preparation.
