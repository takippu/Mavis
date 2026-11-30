import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import whatsapp from 'whatsapp-web.js';
import { openState, stateDir, socketPath } from './state.mjs';
import { createReader, ReaderError } from './reader.mjs';
import { listen } from './socket.mjs';
import { createMonitor } from './monitor.mjs';
import { openMonitorStore } from './monitor-store.mjs';
import { analyzeMessage } from './analyze.mjs';

if (!process.send) throw new Error('Start this service from Mavis Settings.');
process.umask(0o077);

const { Client, LocalAuth } = whatsapp;
const send = packet => { if (process.connected) process.send(packet, () => {}); };
let close;
let release;
let client;
let reader;
let monitor;
let stopping = false;
let starting;
let initializing = false;
let status = { phase: 'starting' };

function update(phase, details = {}) {
  status = { phase, ...details };
  send({ type: 'status', status });
}

function connectedStatus() {
  if (status.phase === 'connected') update('connected', { count: reader.status().allowedChats, monitor: monitor.status() });
}

function offline(phase, message) {
  reader?.disconnect();
  monitor?.disconnect();
  if (!stopping) update(phase, { message });
}

async function start() {
  const state = await openState(stateDir);
  release = await lockfile.lock(stateDir, { onCompromised: () => { void stop(); } }).catch(() => {
    throw new ReaderError('Another Mavis WhatsApp service is using this Mac profile.');
  });
  if (stopping) return;
  client = new Client({
    authStrategy: new LocalAuth({ dataPath: join(stateDir, 'browser') }),
    puppeteer: { headless: true, timeout: 12_000 },
    webVersionCache: { type: 'none' },
    deviceName: 'Mavis',
  });
  reader = createReader(client, state);
  monitor = createMonitor({
    client,
    store: openMonitorStore(stateDir),
    analyze: (input, options) => analyzeMessage(process.env.MAVIS_WHATSAPP_CODEX, input, options),
    onError: connectedStatus,
  });
  client.on('message_create', message => {
    if (stopping) return;
    const result = monitor.receive(message);
    if (result) void result.then(connectedStatus);
  });
  close = await listen(socketPath, reader);
  if (stopping) return;
  client.on('qr', qr => { if (!stopping) update('pairing', { qr }); });
  client.on('authenticated', () => { if (!stopping) update('starting'); });
  client.on('ready', () => {
    if (stopping) return;
    try {
      const accountId = client.info?.wid?._serialized;
      reader.connect(accountId);
      const startingMonitor = monitor.connect(accountId);
      update('connected', { count: reader.status().allowedChats, monitor: monitor.status() });
      void startingMonitor.then(connectedStatus);
    } catch {
      offline('error', 'Could not verify the linked WhatsApp account.');
    }
  });
  client.on('auth_failure', () => offline('error', 'WhatsApp could not restore the session. Restart the reader and link again.'));
  client.on('disconnected', () => offline('disconnected', 'WhatsApp disconnected. Restart the reader to reconnect.'));
  // Keep initialization outside the setup promise so Stop can close an in-progress browser.
  initializing = true;
  void client.initialize().catch(() => {
    if (!stopping) offline('error', 'Could not open WhatsApp Web. Restart the reader. If it keeps failing, check the local Chromium installation.');
  }).finally(() => { initializing = false; });
}

async function stop() {
  if (stopping) return;
  stopping = true;
  reader?.disconnect();
  monitor?.disconnect();
  await starting;
  await close?.().catch(() => {});
  // If Chromium is launching, let the client obtain its browser handle before closing it.
  for (let attempt = 0; attempt < 140 && initializing && !client.pupBrowser; attempt++) await delay(100);
  if (client?.pupBrowser) await client.destroy().catch(() => {});
  await release?.().catch(() => {});
  process.exit(0);
}

const operations = new Map([
  ['status', () => status],
  ['chats', async () => {
    const chats = await reader.manageChats();
    const watched = new Set(monitor.status().chats);
    const rows = chats.map(chat => ({ ...chat, monitored: watched.delete(chat.id) }));
    for (const id of watched) rows.push({ id, name: 'Unavailable chat', monitored: true, unavailable: true });
    return rows;
  }],
  ['monitorConfig', async input => {
    const result = await monitor.configure(input);
    connectedStatus();
    return result;
  }],
  ['setMonitored', async ({ id, monitored }) => {
    const result = await monitor.setMonitored(id, monitored);
    connectedStatus();
    return result;
  }],
  ['setAllowed', async ({ id, allowed }) => {
    const result = await reader.setAllowed(id, allowed);
    connectedStatus();
    return result;
  }],
]);

process.on('message', async packet => {
  if (packet?.action === 'stop') return void stop();
  if (stopping || !Number.isSafeInteger(packet?.requestId)) return;
  try {
    const operation = operations.get(packet.action);
    if (!operation) throw new ReaderError('Unknown WhatsApp settings action.');
    if (packet.action !== 'status' && status.phase !== 'connected') throw new ReaderError('Connect WhatsApp first.');
    send({ requestId: packet.requestId, result: await operation(packet) });
  } catch (error) {
    send({ requestId: packet.requestId, error: error instanceof ReaderError ? error.message : 'WhatsApp Settings could not complete the request.' });
  }
});
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('disconnect', stop);
starting = start().catch(error => offline('error', error instanceof ReaderError ? error.message : 'Could not start the local WhatsApp reader.'));
