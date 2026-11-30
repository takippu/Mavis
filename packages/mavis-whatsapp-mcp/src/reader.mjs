import { chatIdPattern, validAccountId } from './state.mjs';

export const maxMessages = 25;
export const maxChats = 50;

export class ReaderError extends Error {}

function validateId(id) {
  if (typeof id !== 'string' || id.length > 80 || !chatIdPattern.test(id)) {
    throw new ReaderError('Choose a valid WhatsApp chat.');
  }
}

function chatMetadata(chat) {
  const id = chat?.id?._serialized;
  if (!id || !chatIdPattern.test(id) || chat.isLocked) return null;
  return {
    id,
    name: typeof chat.name === 'string' && chat.name.trim() ? chat.name.slice(0, 180) : 'Unnamed chat',
    group: chat.isGroup === true,
  };
}

const messageMetadata = message => ({
  timestamp: message.timestamp,
  fromMe: message.fromMe === true,
  senderId: typeof message.author === 'string' ? message.author.slice(0, 80) : undefined,
  type: typeof message.type === 'string' ? message.type.slice(0, 30) : undefined,
  text: typeof message.body === 'string' ? message.body.slice(0, 2000) : '',
  truncated: typeof message.body === 'string' && message.body.length > 2000,
  hasMedia: message.hasMedia === true,
});

export function createReader(client, state) {
  let accountId = null;
  let revision = 0;
  let edits = Promise.resolve();

  function connected() {
    if (!accountId) throw new ReaderError('Open Mavis Settings → WhatsApp and connect WhatsApp on the Mac.');
    return { id: accountId, revision };
  }

  function sameConnection(connection) {
    if (connection.revision !== revision) throw new ReaderError('The WhatsApp connection changed. Try again.');
  }

  function permitted(connection, id) {
    sameConnection(connection);
    if (!state.allowed(connection.id).has(id)) throw new ReaderError('This chat is not allowed in Mavis Settings.');
  }

  function limit(value, fallback, max) {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new ReaderError('Choose a limit between 1 and ' + max + '.');
    }
    return value;
  }

  return {
    connect(id) {
      if (!validAccountId(id)) throw new Error('Could not verify the linked account.');
      accountId = id;
      revision++;
    },
    disconnect() {
      accountId = null;
      revision++;
    },
    status() {
      return accountId ? { connected: true, allowedChats: state.allowed(accountId).size } : { connected: false };
    },
    async manageChats() {
      const connection = connected();
      const available = (await client.getChats()).map(chatMetadata).filter(Boolean);
      sameConnection(connection);
      const allowed = state.allowed(connection.id);
      const rows = available.map(chat => ({ ...chat, allowed: allowed.delete(chat.id) }));
      for (const id of allowed) rows.push({ id, name: 'Unavailable chat', allowed: true, unavailable: true });
      return rows.sort((a, b) => Number(b.allowed) - Number(a.allowed) || a.name.localeCompare(b.name));
    },
    setAllowed(id, allowed) {
      validateId(id);
      if (typeof allowed !== 'boolean') throw new ReaderError('Choose whether the chat is allowed.');
      const connection = connected();
      const edit = edits.then(async () => {
        sameConnection(connection);
        const current = state.allowed(connection.id);
        if (current.has(id) === allowed) return { id, allowed, count: current.size };
        if (allowed) {
          const chat = chatMetadata(await client.getChatById(id));
          sameConnection(connection);
          if (chat?.id !== id) throw new ReaderError('This chat is unavailable or locked.');
          current.add(id);
        } else {
          current.delete(id);
        }
        await state.save(connection.id, current);
        return { id, allowed, count: current.size };
      });
      edits = edit.catch(() => {});
      return edit;
    },
    async listChats(options = {}) {
      const connection = connected();
      const pageSize = limit(options.limit, 25, maxChats);
      if (options.query !== undefined && (typeof options.query !== 'string' || options.query.length > 120)) {
        throw new ReaderError('Enter a shorter chat search.');
      }
      const query = (options.query || '').trim().toLowerCase();
      const allowed = state.allowed(connection.id);
      if (!allowed.size) return { chats: [], total: 0 };
      const available = (await client.getChats()).map(chatMetadata).filter(Boolean);
      sameConnection(connection);
      const current = state.allowed(connection.id);
      const matches = available.filter(chat => allowed.has(chat.id) && current.has(chat.id) && chat.name.toLowerCase().includes(query));
      return { chats: matches.slice(0, pageSize), total: matches.length };
    },
    async searchChat(id, query, options = {}) {
      validateId(id);
      if (typeof query !== 'string' || !query.trim() || query.length > 160) throw new ReaderError('Enter a search term up to 160 characters.');
      const pageSize = limit(options.limit, 15, maxMessages);
      const page = options.page ?? 0;
      if (!Number.isSafeInteger(page) || page < 0 || page > 10) throw new ReaderError('Choose a page from 0 to 10.');
      const connection = connected();
      permitted(connection, id);
      const chat = await client.getChatById(id);
      permitted(connection, id);
      const metadata = chatMetadata(chat);
      if (metadata?.id !== id) throw new ReaderError('This chat is unavailable or locked.');
      const result = await client.searchMessages(query.trim(), { chatId: id, page, limit: pageSize });
      permitted(connection, id);
      const messages = result.filter(message => {
        const remote = typeof message.id?.remote === 'string' ? message.id.remote : message.id?.remote?._serialized;
        return (remote || (message.fromMe ? message.to : message.from)) === id;
      }).slice(0, pageSize).map(messageMetadata);
      return { chat: metadata, messages, page };
    },
    async readChat(id, size) {
      validateId(id);
      const pageSize = limit(size, 15, maxMessages);
      const connection = connected();
      permitted(connection, id);
      const chat = await client.getChatById(id);
      permitted(connection, id);
      const metadata = chatMetadata(chat);
      if (metadata?.id !== id) throw new ReaderError('This chat is unavailable or locked.');
      const fetched = await chat.fetchMessages({ limit: pageSize });
      // A revocation or disconnect during a history load must also block the result.
      permitted(connection, id);
      const messages = fetched.slice(-pageSize).map(messageMetadata);
      return { chat: metadata, messages };
    },
  };
}
