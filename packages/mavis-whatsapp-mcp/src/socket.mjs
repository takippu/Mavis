import { createConnection, createServer } from 'node:net';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { ReaderError } from './reader.mjs';

const maxRequestBytes = 4096;
const maxResponseBytes = 512 * 1024;

export async function listen(path, reader) {
  // The owning process holds the state directory lock.
  try {
    const entry = await lstat(path);
    if (!entry.isSocket() || entry.uid !== process.getuid()) throw new Error('Invalid WhatsApp reader socket.');
    await unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const handlers = new Map([
    ['status', () => reader.status()],
    ['list', params => reader.listChats(params)],
    ['read', params => reader.readChat(params.id, params.limit)],
    ['search', params => reader.searchChat(params.id, params.query, params)],
  ]);
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(28_000, () => socket.destroy());
    socket.setEncoding('utf8');
    let request = '';
    const receive = async chunk => {
      request += chunk;
      if (Buffer.byteLength(request) > maxRequestBytes) return socket.destroy();
      const end = request.indexOf('\n');
      if (end === -1) return;
      socket.off('data', receive);
      try {
        const { method, params = {} } = JSON.parse(request.slice(0, end));
        const handler = handlers.get(method);
        if (!handler) throw new ReaderError('Unsupported WhatsApp reader operation.');
        const result = await handler(params);
        socket.end(JSON.stringify({ result }) + '\n');
      } catch (error) {
        const message = error instanceof ReaderError ? error.message : 'WhatsApp could not complete the request. Try again.';
        socket.end(JSON.stringify({ error: message }) + '\n');
      }
    };
    socket.on('data', receive);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => { server.removeListener('error', reject); resolve(); });
  });
  const close = () => {
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => server.close(() => resolve()));
  };
  try { await chmod(path, 0o600); } catch (error) { await close(); throw error; }
  return close;
}

export function call(path, method, params) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let response = '';
    socket.setEncoding('utf8');
    socket.setTimeout(26_000, () => socket.destroy(new ReaderError('WhatsApp took too long to respond. Try again.')));
    socket.once('connect', () => socket.write(JSON.stringify({ method, params }) + '\n'));
    socket.on('data', chunk => {
      response += chunk;
      if (Buffer.byteLength(response) > maxResponseBytes) socket.destroy(new ReaderError('The WhatsApp result was too large.'));
    });
    socket.once('error', error => reject(error instanceof ReaderError ? error : new ReaderError('The WhatsApp reader is offline. Open Mavis Settings → WhatsApp on the Mac.')));
    socket.once('end', () => {
      try {
        const packet = JSON.parse(response);
        if (typeof packet.error === 'string') reject(new ReaderError(packet.error));
        else if (packet.result !== undefined) resolve(packet.result);
        else throw new Error('Invalid result.');
      } catch {
        reject(new ReaderError('The WhatsApp reader closed unexpectedly. Try again.'));
      }
    });
  });
}
