import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const stateDir = join(homedir(), '.mavis-whatsapp');
export const socketPath = join(stateDir, 'reader.sock');
export const chatIdPattern = /^\d+(?:-\d+)?@(?:c\.us|lid|g\.us)$/;
const accountIdPattern = /^\d+@(?:c\.us|lid|s\.whatsapp\.net)$/;
export const validAccountId = value => typeof value === 'string' && accountIdPattern.test(value);

export async function openState(directory) {
  await mkdir(directory, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('The WhatsApp state directory must be private and owned by this Mac user.');
  }
  const file = join(directory, 'allowed-chats.json');
  let saved = null;
  try {
    saved = JSON.parse(await readFile(file, 'utf8'));
    if (!validAccountId(saved?.accountId) || !Array.isArray(saved.chatIds) ||
        saved.chatIds.some(id => typeof id !== 'string' || !chatIdPattern.test(id))) {
      throw new Error('Invalid access settings.');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('The WhatsApp access settings could not be read.');
  }

  return {
    allowed(accountId) {
      return new Set(accountId && saved?.accountId === accountId ? saved.chatIds : []);
    },
    async save(accountId, chatIds) {
      const next = { accountId, chatIds: [...chatIds].sort() };
      const temp = join(directory, randomUUID());
      try {
        await writeFile(temp, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(temp, file);
        saved = next;
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
    },
  };
}
