'use strict';

const { fork } = require('node:child_process');
const { accessSync, constants, existsSync, readFileSync, statSync } = require('node:fs');
const { homedir } = require('node:os');
const { delimiter, dirname, isAbsolute, join } = require('node:path');
const QRCode = require('qrcode');
function resolveExecutable(command) {
  if (!command) return null;
  const candidates = isAbsolute(command) ? [command] :
    (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(directory => join(directory, command));
  return candidates.find(path => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
    catch { return false; }
  });
}

class WhatsAppSettings {
  constructor({ platform = process.platform, home = homedir(), codeRoot, spawn = fork, executable } = {}) {
    this.platform = platform;
    const repository = codeRoot && join(codeRoot, 'packages', 'mavis-whatsapp-mcp');
    const standalone = join(home, 'Developer', 'mavis-whatsapp-mcp');
    this.roots = [repository, standalone].filter(Boolean);
    this.spawn = spawn;
    this.executable = executable;
    this.pending = new Map();
    this.sequence = 0;
    this.current = { phase: 'stopped' };
  }

  connectorRoot() {
    return this.roots.find(root =>
      existsSync(join(root, 'src', 'service.mjs')) &&
      existsSync(join(root, 'node_modules', 'whatsapp-web.js', 'package.json')));
  }

  async status() {
    if (this.platform !== 'darwin') {
      return { phase: 'unavailable', message: 'The local WhatsApp connector is available on macOS.' };
    }
    if (!this.connectorRoot()) {
      return { phase: 'unavailable', message: 'Run npm ci in packages/mavis-whatsapp-mcp in your Mavis code checkout.' };
    }
    const state = this.current;
    if (state.phase !== 'pairing') return { ...state, running: Boolean(this.child) };
    this.qrImage ??= QRCode.toDataURL(state.qr, { width: 240, margin: 4, errorCorrectionLevel: 'M' });
    const qr = await this.qrImage;
    return this.current === state ? { phase: 'pairing', qr } : this.status();
  }

  start() {
    if (this.child) return this.status();
    const root = this.connectorRoot();
    if (this.platform !== 'darwin' || !root) return this.status();
    const entry = join(root, 'src', 'service.mjs');
    let installedNode;
    try { installedNode = readFileSync(join(root, '.node-path'), 'utf8').trim(); } catch { /* Fall back to PATH. */ }
    const node = this.executable || resolveExecutable(installedNode) || resolveExecutable('node');
    if (!node) throw new Error('Node.js 22.12 or newer is required. Reinstall the local WhatsApp connector.');
    const env = Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'LANG']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    const codex = resolveExecutable('codex');
    if (codex) env.MAVIS_WHATSAPP_CODEX = codex;
    const child = this.spawn(entry, [], {
      execPath: node, execArgv: [], cwd: dirname(entry), env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    this.child = child;
    this.current = { phase: 'starting' };
    child.on('message', packet => {
      if (this.child !== child) return;
      if (packet?.type === 'status') {
        if (this.current.phase === 'stopping') return;
        this.current = packet.status;
        this.qrImage = null;
        return;
      }
      if (!this.pending.has(packet?.requestId)) return;
      const finish = this.pending.get(packet.requestId);
      finish(packet.error ? new Error(packet.error) : null, packet.result);
    });
    const onExit = () => {
      if (this.child !== child) return;
      const stopping = this.current.phase === 'stopping';
      this.child = null;
      this.qrImage = null;
      this.current = stopping ? { phase: 'stopped' } : { phase: 'error', message: 'The WhatsApp reader stopped. Try again.' };
      for (const finish of this.pending.values()) finish(new Error('The WhatsApp reader stopped.'));
    };
    child.once('error', onExit);
    child.once('exit', onExit);
    return this.status();
  }

  stop() {
    const child = this.child;
    if (!child || this.current.phase === 'stopping') return this.status();
    this.current = { phase: 'stopping' };
    this.qrImage = null;
    child.send({ action: 'stop' }, error => { if (error) child.kill(); });
    const timer = setTimeout(() => { if (this.child === child) child.kill('SIGKILL'); }, 20_000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
    return this.status();
  }

  request(action, fields = {}) {
    const child = this.child;
    if (this.current.phase !== 'connected' || !child?.connected) throw new Error('Connect WhatsApp first.');
    const requestId = ++this.sequence;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        if (error) reject(error); else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error('WhatsApp Settings took too long to respond. Refresh the chat list.')), 20_000);
      this.pending.set(requestId, finish);
      child.send({ action, requestId, ...fields }, error => {
        if (error) finish(new Error('The WhatsApp reader stopped.'));
      });
    });
  }
}

function installWhatsAppSettings({ ipcMain, getWindow, codeRoot, settings = new WhatsAppSettings({ codeRoot }) }) {
  ipcMain.handle('whatsapp-settings', async (event, packet) => {
    const contents = getWindow()?.webContents;
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) return { error: 'Invalid sender.' };
    try {
      switch (packet?.action) {
        case 'status': return await settings.status();
        case 'start': return await settings.start();
        case 'stop': return await settings.stop();
        case 'chats': return await settings.request('chats');
        case 'monitorConfig':
          if (typeof packet.enabled !== 'boolean' || typeof packet.phone !== 'string' || packet.phone.length > 32) break;
          return await settings.request('monitorConfig', { enabled: packet.enabled, phone: packet.phone });
        case 'setMonitored':
          if (typeof packet.monitored !== 'boolean' || typeof packet.id !== 'string' || packet.id.length > 80) break;
          return await settings.request('setMonitored', { id: packet.id, monitored: packet.monitored });
        case 'setAllowed':
          if (typeof packet.id !== 'string' || packet.id.length > 80 || typeof packet.allowed !== 'boolean') break;
          return await settings.request('setAllowed', { id: packet.id, allowed: packet.allowed });
      }
      return { error: 'Invalid WhatsApp settings action.' };
    } catch (error) {
      return { error: error.message };
    }
  });
  return settings;
}

module.exports = { installWhatsAppSettings, WhatsAppSettings };
