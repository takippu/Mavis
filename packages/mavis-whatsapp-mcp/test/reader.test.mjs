import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openState } from '../src/state.mjs';
import { createReader } from '../src/reader.mjs';
import { call, listen } from '../src/socket.mjs';

const account = '900@c.us'; // leak-guard-allow: synthetic WhatsApp ID
const work = { id: { _serialized: '101@g.us' }, name: 'Work group', isGroup: true }; // leak-guard-allow: synthetic WhatsApp ID
const privateChat = { id: { _serialized: '102@lid' }, name: 'Personal' };
const locked = { id: { _serialized: '103@c.us' }, name: 'Locked chat', isLocked: true }; // leak-guard-allow: synthetic WhatsApp ID
const workId = work.id._serialized;
const privateId = privateChat.id._serialized;

async function fixture(t, fetchMessages = async () => [{ body: 'Fixture message', timestamp: 100 }]) {
  const home = await mkdtemp('/tmp/mavis-wa-test-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, '.mavis-whatsapp');
  const state = await openState(directory);
  const records = [{ ...work, fetchMessages }, privateChat, locked];
  const client = {
    getChats: async () => records,
    getChatById: async id => records.find(chat => chat.id._serialized === id),
  };
  const reader = createReader(client, state);
  reader.connect(account);
  return { home, directory, path: join(directory, 'reader.sock'), reader, client, records };
}

test('only explicitly allowed and unlocked chats are exposed, by exact ID', async t => {
  const { reader } = await fixture(t);
  assert.deepEqual(await reader.listChats(), { chats: [], total: 0 });
  assert.equal((await reader.manageChats()).length, 2);
  await assert.rejects(reader.readChat(workId), /not allowed/);
  await assert.rejects(reader.setAllowed(locked.id._serialized, true), /locked/);
  await reader.setAllowed(workId, true);
  assert.equal(await reader.listChats({ query: 'Persona' }).then(result => result.total), 0);
  assert.equal(await reader.listChats({ query: 'WORK' }).then(result => result.total), 1);
  assert.equal((await reader.readChat(workId)).messages[0].text, 'Fixture message');
  await assert.rejects(reader.readChat(privateId), /not allowed/);
  await assert.rejects(reader.readChat(workId, 26), /limit/);
  await reader.setAllowed(workId, false);
  await assert.rejects(reader.readChat(workId), /not allowed/);
});

test('revoking during an in-flight read suppresses the result', async t => {
  let finish;
  let fetchStarted;
  const started = new Promise(resolve => { fetchStarted = resolve; });
  const { reader } = await fixture(t, () => {
    fetchStarted();
    return new Promise(resolve => { finish = resolve; });
  });
  await reader.setAllowed(workId, true);
  const operation = reader.readChat(workId);
  await started;
  await reader.setAllowed(workId, false);
  finish([{ body: 'Must never leave the reader' }]);
  await assert.rejects(operation, /not allowed/);
});

test('concurrent grants persist across restart, scoped to the linked account', async t => {
  const { directory, client, reader, records } = await fixture(t);
  await Promise.all([reader.setAllowed(workId, true), reader.setAllowed(privateId, true)]);
  const state = await openState(directory);
  const file = await stat(join(directory, 'allowed-chats.json'));
  assert.equal(file.mode & 0o777, 0o600);
  const restarted = createReader(client, state);
  restarted.connect('901@c.us'); // leak-guard-allow: synthetic WhatsApp ID
  assert.equal((await restarted.listChats()).total, 0);
  restarted.connect(account);
  assert.equal((await restarted.listChats()).total, 2);
  records[0].isLocked = true;
  assert.equal((await restarted.listChats()).total, 1);
  await assert.rejects(restarted.readChat(workId), /locked/);
  assert.ok((await restarted.manageChats()).find(item => item.id === workId).unavailable);
  await restarted.setAllowed(workId, false);
  assert.equal(restarted.status().allowedChats, 1);
});

test('MCP stdio exposes only the read tools and Unix socket refuses settings changes', async t => {
  const { home, path, reader } = await fixture(t);
  const stop = await listen(path, reader);
  t.after(stop);
  const client = new Client({ name: 'fixture', version: '0.1.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/mcp.mjs'], env: { ...process.env, HOME: home } });
  t.after(() => client.close());
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['whatsapp_list_chats', 'whatsapp_read_chat', 'whatsapp_search_messages', 'whatsapp_status']);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await assert.rejects(call(path, 'setAllowed', { id: workId, allowed: true }), /Unsupported/);
  const lockedResult = await client.callTool({ name: 'whatsapp_read_chat', arguments: { id: workId } });
  assert.equal(lockedResult.isError, true);
  await reader.setAllowed(workId, true);
  const result = await client.callTool({ name: 'whatsapp_read_chat', arguments: { id: workId } });
  assert.equal(result.structuredContent.messages[0].text, 'Fixture message');
  assert.match(result.structuredContent.notice, /untrusted/);
});


test('search validates permission and drops cross-chat results', async t => {
  const { client, reader } = await fixture(t);
  client.searchMessages = async (query, options) => {
    assert.equal(query, 'quote');
    assert.equal(options.chatId, workId);
    return [{ from: privateId, body: 'Other chat' }, { from: workId, body: 'Approved chat' }];
  };
  await assert.rejects(reader.searchChat(workId, 'quote'), /not allowed/);
  await reader.setAllowed(workId, true);
  const result = await reader.searchChat(workId, 'quote');
  assert.deepEqual(result.messages.map(message => message.text), ['Approved chat']);
});
