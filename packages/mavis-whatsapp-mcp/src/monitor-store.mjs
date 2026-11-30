import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chatIdPattern, validAccountId } from './state.mjs';

const maxGeneratedReplyIds = 250;

export function normalizePhone(value) {
  if (typeof value !== 'string' || !/^[+\d ()-]{6,32}$/.test(value)) return null;
  const digits = value.replace(/\D/g, '').replace(/^00/, '').replace(/^0/, '60');
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

const empty = () => ({ phone: '', enabled: false, chats: [], drafts: {}, generatedReplyIds: [] });
const idIsValid = id => typeof id === 'string' && id.length <= 160 && /^[\w@.-]+$/.test(id);
const draftIsValid = draft => draft && idIsValid(draft.alertId) && idIsValid(draft.sourceId) &&
  chatIdPattern.test(draft.chatId) && typeof draft.reply === 'string' && draft.reply.length <= 1800 &&
  typeof draft.sourceHash === 'string' && /^[a-f0-9]{64}$/.test(draft.sourceHash) &&
  Number.isSafeInteger(draft.sourceTimestamp) && Number.isSafeInteger(draft.expiresAt);

export function openMonitorStore(directory) {
  const path = join(directory, 'monitor.json');
  let saved;
  try {
    saved = JSON.parse(readFileSync(path, 'utf8'));
    if (!validAccountId(saved?.accountId) || (!/^[1-9]\d{7,14}$/.test(saved?.phone ?? '') && (saved?.phone !== '' || saved?.enabled !== false)) ||
        typeof saved.enabled !== 'boolean' || !Array.isArray(saved.chats) ||
        saved.chats.some(id => !chatIdPattern.test(id)) || !saved.drafts ||
        typeof saved.drafts !== 'object' || Array.isArray(saved.drafts) ||
        Object.entries(saved.drafts).some(([key, draft]) => key !== draft.alertId || !draftIsValid(draft)) ||
        (saved.generatedReplyIds !== undefined && (!Array.isArray(saved.generatedReplyIds) ||
          saved.generatedReplyIds.length > maxGeneratedReplyIds || saved.generatedReplyIds.some(id => !idIsValid(id))))) {
      throw new Error('Invalid monitoring settings.');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('WhatsApp monitoring settings could not be read.');
  }

  const get = accountId => saved?.accountId === accountId ? saved : { accountId, ...empty() };

  function change(accountId, edit) {
    const next = structuredClone(get(accountId));
    edit(next);
    const temporary = join(directory, randomUUID());
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(next) + '\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
      saved = next;
      const dirFd = openSync(directory, 'r');
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } finally {
      rmSync(temporary, { force: true });
    }
    return next;
  }

  function rememberGeneratedReply(accountId, id) {
    if (!idIsValid(id)) return;
    change(accountId, config => {
      config.generatedReplyIds = [...(config.generatedReplyIds ?? []).filter(seen => seen !== id), id].slice(-maxGeneratedReplyIds);
    });
  }

  return { get, change, rememberGeneratedReply };
}
