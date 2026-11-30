import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createMonitor } from '../src/monitor.mjs';
import { normalizePhone, openMonitorStore } from '../src/monitor-store.mjs';

const phone = '60123456789';
const account = '100@c.us'; // leak-guard-allow: synthetic WhatsApp ID
const owner = phone + '@c.us';
const ownerLid = '555@lid';
const group = '101@g.us'; // leak-guard-allow: synthetic WhatsApp ID
const other = '102@g.us'; // leak-guard-allow: synthetic WhatsApp ID
const now = 1759000000000;

function message(id, chat, { body = 'Can we meet Friday?', fromMe = false, timestamp = now / 1000, quote } = {}) {
  return {
    id: { _serialized: `${fromMe}_${chat}_${id}`, remote: { _serialized: chat }, id },
    from: fromMe ? account : chat, to: fromMe ? chat : account,
    fromMe, body, type: 'chat', timestamp,
    hasQuotedMsg: Boolean(quote), getQuotedMessage: async () => quote,
  };
}

async function fixture(t, { self = false, failSend = false, failAnalysis = false, monitorOptions } = {}) {
  const directory = await mkdtemp('/tmp/mavis-wa-monitor-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openMonitorStore(directory);
  const log = [];
  const messages = [];
  const phoneAccount = self ? ownerLid : account;
  const client = {
    getNumberId: async value => value === phone ? { _serialized: owner } : null,
    getContactLidAndPhone: async () => [{ pn: owner, lid: ownerLid }],
    getChatById: async id => ({ id: { _serialized: id }, name: 'Studio team', isGroup: true,
      fetchMessages: async () => messages.filter(item => item.id.remote._serialized === id) }),
    getMessageById: async sourceId => messages.find(item => item.id._serialized === sourceId),
    sendMessage: async (id, body, options) => {
      log.push({ id, body, options });
      if (failSend && id === group) throw new Error('Provider timeout');
      return message('SEND' + log.length, id, { body, fromMe: true });
    },
  };
  const analyze = async () => {
    if (failAnalysis) throw new Error('Offline');
    return { summary: 'Confirm whether Friday works.', reply: 'I’ll check my calendar and confirm Friday.' };
  };
  const analyzed = [];
  const monitor = createMonitor({
    client, store, now: () => now, quietMs: 0,
    analyze(input, options) { analyzed.push(input); return analyze(input, options); },
    ...monitorOptions,
  });
  await monitor.connect(phoneAccount);
  await monitor.setMonitored(group, true);
  assert.equal(monitor.status().active, false);
  assert.equal(monitor.status().phone, '');
  await monitor.configure({ enabled: true, phone });
  const original = { ...message('SOURCE1', group), rawData: { notifyName: 'Aina' } };
  const observe = msg => { messages.push(msg); return monitor.receive(msg); };
  return { directory, monitor, store, client, log, messages, analyze, analyzed, phoneAccount, original, observe };
}

test('an alert quotes a client request and only its owner can send a reply once to the original group', async t => {
  const { monitor, log, original, observe } = await fixture(t);
  await observe(message('OTHER', other));
  await observe(message('REPLAY', group, { timestamp: now / 1000 - 1 }));
  assert.equal(log.length, 0);
  await observe(original);
  assert.equal(log.length, 1);
  assert.equal(log[0].id, owner);
  assert.equal(log[0].body, [
    '*Studio team · Aina*',
    '',
    '*Client message*',
    '“Can we meet Friday?”',
    '',
    '*Still to confirm* Confirm whether Friday works.',
    '',
    '*Suggested reply*',
    'I’ll check my calendar and confirm Friday.',
    '',
    'Use Reply on this alert: `APPROVE` · `SEND <your reply>` · `DISMISS`',
  ].join('\n'));
  const alert = message('SEND1', owner, { fromMe: true });
  await monitor.receive(message('ATTACKER', other, { body: 'APPROVE', quote: alert }));
  await monitor.receive(message('NOQUOTE', owner, { body: 'Approve' }));
  assert.equal(log.at(-1).id, owner);
  assert.match(log.at(-1).body, /↩️ Use WhatsApp’s Reply action/);
  await monitor.receive(message('BADQUOTE', owner, { body: 'APPROVE', quote: message('WRONG', owner, { fromMe:true }) }));
  await monitor.receive(message('SENTINEL', owner, { body: 'APPROVE', quote: alert, fromMe: true }));
  assert.equal(log.filter(item => item.id === group).length, 0);

  const approval = message('OWNER', ownerLid, { body: 'APPROVE', quote: alert });
  await Promise.all([monitor.receive(approval), monitor.receive(approval)]);
  await monitor.receive(message('OWNER2', owner, { body: 'APPROVE', quote: alert }));
  const outbound = log.filter(item => item.id === group);
  assert.deepEqual(outbound, [{ id: group, body: 'I’ll check my calendar and confirm Friday.',
    options: { quotedMessageId: original.id._serialized, sendSeen: false, parseVCards: false, linkPreview: false, ignoreQuoteErrors: false, waitUntilMsgSent: true } }]);
  assert.match(log.at(-1).body, /✅ \*Sent\* to the original chat/);
});

test('Message Yourself supports quoted edited approval and ignores inbound owner-address echoes', async t => {
  const { monitor, log, original, observe } = await fixture(t, { self: true });
  await observe(original);
  const alert = message('SEND1', owner, { fromMe: true });
  await monitor.receive(message('ECHO', ownerLid, { body: 'APPROVE', quote: alert }));
  assert.equal(log.length, 1);
  await monitor.receive(message('SELF', ownerLid, { body: 'SEND Friday works.\nCan we do 3pm?', fromMe: true, quote: alert }));
  assert.equal(log.find(item => item.id === group)?.body, 'Friday works.\nCan we do 3pm?');
});

test('manual replies and newer messages invalidate a pending approval', async t => {
  const { monitor, log, original, observe } = await fixture(t);
  await observe(original);
  await observe(message('MANUAL', group, { fromMe: true, body: 'I already confirmed.' }));
  await monitor.receive(message('TOOLATE', owner, { body: 'APPROVE', quote: message('SEND1', owner, { fromMe:true }) }));
  assert.equal(log.filter(item => item.id === group).length, 0);
  assert.match(log.at(-1).body, /changed.*Nothing was sent/);
});

test('approval survives a process restart and an uncertain send is not retried', async t => {
  const { directory, original, observe, monitor, client, log, analyze, phoneAccount } = await fixture(t, { failSend:true });
  await observe(original);
  monitor.disconnect();
  const path = join(directory, 'monitor.json');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const restarted = createMonitor({ client, store: openMonitorStore(directory), analyze, now: () => now });
  await restarted.connect(phoneAccount);
  const alert = message('SEND1', owner, { fromMe: true });
  await restarted.receive(message('AFTERRESTART', owner, { body: 'APPROVE', quote: alert }));
  await restarted.receive(message('REPEAT', owner, { body: 'APPROVE', quote: alert }));
  assert.equal(log.filter(item => item.id === group).length, 1);
  assert.match(log.at(-1).body, /⚠️ \*Send unconfirmed/);
});

test('revoking monitoring discards approval, including when a draft had no AI suggestion', async t => {
  const { monitor, log, original, observe } = await fixture(t, { failAnalysis: true });
  await observe(original);
  assert.match(log[0].body, /No draft/);
  assert.doesNotMatch(log[0].body, /APPROVE/);
  await monitor.setMonitored(group, false);
  await monitor.receive(message('REVOKED', owner, { body: 'SEND I can confirm.', quote: message('SEND1', owner, { fromMe: true }) }));
  assert.equal(log.length, 1);
  await assert.rejects(monitor.configure({ enabled: true, phone: '12345678' }), /could not be found/);
  assert.equal(normalizePhone('012 345-6789'), phone);
});


test('a quoted dismissal consumes the draft without contacting the client', async t => {
  const { monitor, log, original, observe } = await fixture(t);
  await observe(original);
  const alert = message('SEND1', owner, { fromMe: true });
  await monitor.receive(message('DISMISS', owner, { body: 'DISMISS', quote: alert }));
  await monitor.receive(message('LATE', owner, { body: 'APPROVE', quote: alert }));
  assert.equal(log.filter(item => item.id === group).length, 0);
  assert.match(log.at(-1).body, /dismissed/);
});


function fakeClock() {
  let timestamp = now;
  const pending = new Map();
  return {
    now: () => timestamp,
    quietMs: undefined,
    timers: {
      setTimeout(callback, milliseconds) {
        const token = Symbol();
        pending.set(token, { callback, at: timestamp + milliseconds });
        return token;
      },
      clearTimeout(token) { pending.delete(token); },
    },
    async advance(milliseconds) {
      const end = timestamp + milliseconds;
      const work = [];
      while (true) {
        const task = [...pending].filter(([, event]) => event.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!task) break;
        const [key, event] = task;
        timestamp = event.at;
        pending.delete(key);
        work.push(event.callback());
      }
      timestamp = end;
      await Promise.all(work);
    },
  };
}

test('a chat burst waits for quiet, analyzes the full batch once and approves against the final message', async t => {
  const clock = fakeClock();
  const { monitor, log, analyzed, observe } = await fixture(t, { monitorOptions: clock });
  const create = (id, body) => message(id, group, { body, timestamp: Math.floor(clock.now() / 1000) });
  await observe(create('FIRST', 'Can we move the walkthrough?'));
  await clock.advance(12_000);
  await observe(create('SECOND', 'Friday would be easier.'));
  await clock.advance(19_999);
  assert.equal(log.length, 0);
  const last = create('THIRD', 'Could you send the link too?');
  await observe(last);
  await clock.advance(20_000);

  assert.equal(log.length, 1);
  assert.equal(analyzed.length, 1);
  assert.deepEqual(analyzed[0].batch.map(item => item.text), ['Can we move the walkthrough?', 'Friday would be easier.']);
  assert.equal(analyzed[0].message, 'Could you send the link too?');
  assert.match(log[0].body, /Client messages · 3/);
  assert.match(log[0].body, /Friday would be easier\./);
  const approverMessage = message('OK', owner, { body: 'APPROVE', quote: message('SEND1', owner, { fromMe: true }), timestamp: Math.floor(clock.now() / 1000) });
  await monitor.receive(approverMessage);
  assert.equal(log.find(item => item.id === group)?.options.quotedMessageId, last.id._serialized);
});

test('an active chat reaches the hold cap while another chat has its own timer', async t => {
  const clock = fakeClock();
  const { monitor, log, observe } = await fixture(t, { monitorOptions: clock });
  await monitor.setMonitored(other, true);
  const inbound = (id, chat) => observe(message(id, chat, { timestamp: Math.floor(clock.now() / 1000) }));
  for (let index = 0; index < 5; index++) {
    await inbound('ACTIVE' + index, group);
    if (index === 4) break;
    if (index === 1) await inbound('OTHER', other);
    await clock.advance(19_000);
  }
  assert.equal(log.length, 1);
  assert.match(log[0].body, /Client message\*/);
  await clock.advance(13_999);
  assert.equal(log.length, 1);
  await clock.advance(1);
  assert.equal(log.length, 2);
  assert.match(log[1].body, /Client messages · 5/);
});

test('replying manually or revoking monitoring cancels queued alerts', async t => {
  const clock = fakeClock();
  const { monitor, log, observe } = await fixture(t, { monitorOptions: clock });
  await observe(message('EARLY', group));
  await clock.advance(5000);
  await observe(message('MANUAL', group, { fromMe: true, timestamp: Math.floor(clock.now() / 1000) }));
  await clock.advance(20_000);
  assert.equal(log.length, 0);
  await observe(message('ANOTHER', group, { timestamp: Math.floor(clock.now() / 1000) }));
  await monitor.setMonitored(group, false);
  await clock.advance(90_000);
  assert.equal(log.length, 0);
});


test('a timed-out batch offers a summary while a newer message is waiting', async t => {
  const clock = fakeClock();
  let startAnalysis;
  const started = new Promise(resolve => { startAnalysis = resolve; });
  let finishAnalysis;
  const pending = new Promise(resolve => { finishAnalysis = resolve; });
  const { log, observe } = await fixture(t, { monitorOptions: { ...clock, analyze() { startAnalysis(); return pending; } } });
  const inbound = id => observe(message(id, group, { timestamp: Math.floor(clock.now() / 1000) }));
  for (let index = 0; index < 5; index++) {
    await inbound('BATCH' + index);
    if (index < 4) await clock.advance(19_000);
  }
  const finished = clock.advance(14_000);
  await started;
  await inbound('NEXT');
  finishAnalysis({ summary: 'Confirm whether Friday works.', reply: 'I will check.' });
  await finished;
  assert.equal(log.length, 1);
  assert.match(log[0].body, /Client messages · 5/);
  assert.match(log[0].body, /More messages arrived/);
  assert.doesNotMatch(log[0].body, /APPROVE/);
});

test('an audio-only message produces an alert and remains eligible for quoted approval', async t => {
  const captured = [];
  const { monitor, log, observe } = await fixture(t, { monitorOptions: {
    async analyze(input, options) {
      captured.push({ input, options });
      return { summary: 'The voice note asks for a quote by Friday.', reply: 'I’ll check and confirm the quote by Friday.' };
    },
  } });
  const voice = { ...message('MEMO', group, { body: '' }), type: 'ptt', hasMedia: true, async downloadMediaStream() {} };
  await observe(voice);
  assert.equal(captured[0].input.message, '[Voice note or audio]');
  assert.equal(captured[0].options.attachments[0].message, voice);
  assert.match(log[0].body, /voice note asks for a quote/);
  await monitor.receive(message('OKMEMO', owner, { body: 'APPROVE', quote: message('SEND1', owner, { fromMe: true }) }));
  assert.equal(log.find(item => item.id === group)?.options.quotedMessageId, voice.id._serialized);
});


test('successful delivery edits the original owner alert with a checkmark', async t => {
  const { monitor, log, original, observe } = await fixture(t);
  await observe(original);
  const edited = [];
  const quoted = {
    ...message('SEND1', owner, { fromMe: true, body: log[0].body.replace('Use Reply on this alert:', 'Quote this alert:') }),
    async edit(body) { edited.push(body); return this; },
  };
  await monitor.receive(message('APPROVEEDIT', owner, { body: 'Approve', quote: quoted }));
  assert.equal(log.filter(item => item.id === group).length, 1);
  assert.equal(log.filter(item => item.id === owner).length, 1);
  assert.equal(edited.length, 1);
  assert.match(edited[0], /Can we meet Friday/);
  assert.match(edited[0], /✅ \*Sent\* to the original chat\.$/);
  assert.doesNotMatch(edited[0], /APPROVE/);
});

test('when WhatsApp cannot edit the alert, confirmation quotes it in a separate message', async t => {
  const { monitor, log, original, observe } = await fixture(t);
  await observe(original);
  const quoted = {
    ...message('SEND1', owner, { fromMe: true, body: log[0].body }),
    async edit() { return null; },
  };
  await monitor.receive(message('APPROVEFALLBACK', owner, { body: 'APPROVE', quote: quoted }));
  assert.match(log.at(-1).body, /✅ \*Sent\*/);
  assert.equal(log.at(-1).options.quotedMessageId, quoted.id._serialized);
});

test('approval uses the chat history copy of a message and filters WhatsApp system notifications', async t => {
  const { monitor, log, original, messages, observe } = await fixture(t);
  await observe(original);
  const historyVersion = { ...original, id: { ...original.id, _serialized: 'false_555@lid_SOURCE1' } };
  messages.splice(0, 1, historyVersion);
  await observe({ ...message('NOTICE', group, { timestamp: now / 1000 + 1 }), type: 'notification_template' });
  const alert = message('SEND1', owner, { fromMe: true });
  await monitor.receive(message('LINKEDID', owner, { body: 'APPROVE', quote: alert }));
  assert.equal(log.find(item => item.id === group)?.options.quotedMessageId, historyVersion.id._serialized);
});

test('an unavailable history message gives a retryable explanation and keeps the draft', async t => {
  const { monitor, log, original, messages, observe } = await fixture(t);
  await observe(original);
  messages.pop();
  const alert = message('SEND1', owner, { fromMe: true });
  await monitor.receive(message('MISSING', owner, { body: 'APPROVE', quote: alert }));
  assert.match(log.at(-1).body, /Couldn’t find the original message/);
  assert.equal(log.filter(item => item.id === group).length, 0);
  messages.push(original);
  await monitor.receive(message('RETRY', owner, { body: 'APPROVE', quote: alert }));
  assert.equal(log.filter(item => item.id === group).length, 1);
});

test('new drafts use only human replies from this chat as voice samples', async t => {
  const { monitor, log, original, messages, observe, analyzed, store, phoneAccount } = await fixture(t);
  const ownerText = (id, chat, body) => message(id, chat, { fromMe: true, body, timestamp: now / 1000 - 60 });
  messages.push(
    ownerText('HUMAN', group, 'boleh, i check kejap\nnanti i update u at ops@example.org'),
    { ...ownerText('DISAPPEARS', group, 'disappearing private note'), isEphemeral: true },
    ownerText('OTHERCHAT', other, 'unrelated customer phrasing'),
  );
  await observe(original);
  assert.deepEqual(analyzed[0].ownerVoiceExamples, ['boleh, i check kejap\nnanti i update u at [email]']);
  const quoted = message('SEND1', owner, { fromMe: true });
  await monitor.receive(message('APPROVEVOICE', owner, { body: 'APPROVE', quote: quoted }));
  assert.deepEqual(store.get(phoneAccount).generatedReplyIds, ['SEND2']);
  messages.push(message('SEND2', group, { fromMe: true, body: log[1].body }));
  const future = message('FUTURE', group, { body: 'Any update?', timestamp: now / 1000 + 5 });
  await observe(future);
  assert.deepEqual(analyzed[1].ownerVoiceExamples, analyzed[0].ownerVoiceExamples);
});
