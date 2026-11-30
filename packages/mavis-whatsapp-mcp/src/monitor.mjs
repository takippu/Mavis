import { createHash } from 'node:crypto';
import { chatIdPattern } from './state.mjs';
import { normalizePhone } from './monitor-store.mjs';
import { ReaderError } from './reader.mjs';
import { mediaKind, messageText } from './media.mjs';

const draftLifetime = 24 * 60 * 60 * 1000;
const quietWindow = 20_000;
const maxHold = 90_000;
const maxBurstMessages = 40;
const conversationContextLimit = 8;
const voiceHistoryLimit = 32;
const voiceSampleLimit = 6;
const textOnly = { sendSeen: false, parseVCards: false, linkPreview: false };
const alertPrompt = 'Use Reply on this alert: ';
const alertFooter = /\n\n(?:Quote this alert|Use Reply on this alert): [^\n]*$/;
const sentStatus = '✅ *Sent* to the original chat.';
const uncertainStatus = '⚠️ *Send unconfirmed.* Check the original chat before retrying.';
const bareId = message => typeof message?.id?.id === 'string' ? message.id.id : '';
const serializedId = value => typeof value === 'string' ? value : value?._serialized;
const messageChat = message => serializedId(message.id?.remote) || (message.fromMe ? message.to : message.from);
const directId = id => typeof id === 'string' && /^\d+@(?:c\.us|lid|s\.whatsapp\.net)$/.test(id);
const textMessage = message => message.type === 'chat' && typeof message.body === 'string' && message.body.trim();
const analyzable = message => !message.isEphemeral && (textMessage(message) || mediaKind(message));
const digest = message => createHash('sha256').update(typeof message.body === 'string' ? message.body : '').digest('hex');
const display = (text, limit) => String(text ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, limit);
const senderName = message => display(message.rawData?.notifyName || message.author, 90);
const systemEvents = new Set(['e2e_notification', 'notification_template', 'gp2']);
const conversational = message => message.rawData?.isNotification !== true && !systemEvents.has(message.type);
const providerKey = id => typeof id === 'string' ? /^(true|false)_[^_]+_([^_]+)/.exec(id)?.slice(1).join('_') : null;

function sameMessageId(first, second) {
  if (first === second) return true;
  const key = providerKey(first);
  return Boolean(key && key === providerKey(second));
}


function voiceExamples(history, generatedReplyIds) {
  const generated = new Set(generatedReplyIds);
  return history
    .filter(message => message.fromMe && !message.isEphemeral && textMessage(message) && !generated.has(bareId(message)))
    .slice(-voiceSampleLimit)
    .map(message => message.body.trim()
      .replace(/(?:https?:\/\/|www\.)[^\s]+/gi, '[link]')
      .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[email]')
      .replace(/\+?\d[\d .()-]{5,}\d/g, '[number]')
      .slice(0, 380));
}

async function resolveOwner(client, accountId, phone) {
  const address = (await client.getNumberId(phone))?._serialized;
  if (!directId(address)) throw new ReaderError('That number could not be found on WhatsApp.');
  const aliases = new Set([address, phone + '@c.us', phone + '@s.whatsapp.net']);
  const ids = await client.getContactLidAndPhone([address]);
  for (const row of ids ?? []) {
    // Never accept an alias that resolves to a different phone number.
    const pn = /^\d+$/.test(row.pn) ? row.pn + '@c.us' : row.pn;
    const lid = /^\d+$/.test(row.lid) ? row.lid + '@lid' : row.lid;
    if (pn && !aliases.has(pn)) throw new ReaderError('The WhatsApp number could not be verified.');
    if (directId(lid)) aliases.add(lid);
  }
  return { address, aliases, self: aliases.has(accountId) };
}

function parseApproval(message) {
  if (!textMessage(message)) return null;
  const text = message.body.trim();
  if (/^APPROVE$/i.test(text)) return { action: 'approve' };
  if (/^DISMISS$/i.test(text)) return { action: 'dismiss' };
  const edited = text.match(/^SEND\s+([\s\S]{1,1800})$/i)?.[1].trim();
  return edited ? { action: 'edit', edited } : null;
}

function alertText(label, group, burst, suggested, canReply) {
  const senders = new Set(group ? burst.messages.map(senderName) : []);
  const name = [label, senders.size === 1 ? senders.values().next().value : ''].filter(Boolean).join(' · ');
  const single = burst.count === 1;
  const excerpts = burst.messages.slice(-3).map(message => {
    const author = senders.size > 1 ? senderName(message) : '';
    return (author ? author + ' · ' : '') + '“' + display(messageText(message), single ? 700 : 220) + '”';
  });
  const actions = suggested.reply ? ['APPROVE', 'SEND <your reply>', 'DISMISS'] : ['SEND <your reply>', 'DISMISS'];
  const commands = actions.map(action => '`' + action + '`').join(' · ');
  return [
    '*' + name + '*',
    '',
    single ? '*Client message*' : '*Client messages · ' + burst.count + '*',
    ...excerpts,
    '',
    '*Still to confirm* ' + display(suggested.summary, 500),
    ...(suggested.sources?.length ? ['', '*Sources*', ...suggested.sources] : []),
    '',
    ...(canReply ? [
      '*Suggested reply*',
      suggested.reply || 'No draft. You can write your own reply.',
      '',
      alertPrompt + commands,
    ] : ['More messages arrived while this summary was prepared. Check the next alert before replying.']),
  ].join('\n');
}

export function createMonitor({
  client, store, analyze, now = Date.now, quietMs = quietWindow, maxHoldMs = maxHold,
  timers = { setTimeout, clearTimeout }, onError = () => {},
}) {
  let session = null;
  let drafts = Promise.resolve();
  let approvals = Promise.resolve();

  function active(current, chatId) {
    if (!current || session !== current || !current.owner) return false;
    const settings = store.get(current.id);
    return settings.enabled && settings.phone === current.phone &&
      (!chatId || (settings.chats.includes(chatId) && !current.owner.aliases.has(chatId)));
  }

  function status() {
    if (!session) return { enabled: false, active: false };
    const { enabled, phone, chats } = store.get(session.id);
    return { enabled, phone, active: active(session), chats: [...chats], error: session.error };
  }

  function remember(current, key) {
    if (current.seen.has(key)) return false;
    current.seen.add(key);
    if (current.seen.size > 2048) current.seen.delete(current.seen.values().next().value);
    return true;
  }

  async function receipt(current, generation, text, alert) {
    const valid = () => active(current) && current.generation === generation;
    if (!valid()) return;
    const ownerAlert = alert?.fromMe === true && current.owner.aliases.has(messageChat(alert)) ? alert : null;
    const footer = typeof ownerAlert?.body === 'string' ? ownerAlert.body.search(alertFooter) : -1;
    if (footer >= 0 && typeof ownerAlert.edit === 'function') {
      const edited = await ownerAlert.edit(ownerAlert.body.slice(0, footer) + '\n\n' + text, { linkPreview: false }).catch(() => null);
      if (edited) return;
    }
    if (!valid()) return;
    const quotedMessageId = ownerAlert?.id?._serialized;
    await client.sendMessage(current.owner.address, text, { ...textOnly, ...(quotedMessageId && { quotedMessageId }) }).catch(() => {});
  }

  async function handleApproval(current, message, approval, generation) {
    if (!active(current) || current.generation !== generation) return;
    if (!message.hasQuotedMsg) {
      const pending = Object.values(store.get(current.id).drafts).some(draft => draft.expiresAt > now() && active(current, draft.chatId));
      if (pending) await receipt(current, generation, '↩️ Use WhatsApp’s Reply action on the Mavis alert, then send your command.');
      return;
    }

    const quoted = await message.getQuotedMessage().catch(() => null);
    if (quoted?.fromMe !== true || !active(current) || current.generation !== generation) return;
    const alertId = bareId(quoted);
    const draft = Object.hasOwn(store.get(current.id).drafts, alertId) ? store.get(current.id).drafts[alertId] : null;
    if (!draft || !active(current, draft.chatId)) return;
    const showStatus = text => receipt(current, generation, text, quoted);
    if (approval.action === 'dismiss' || draft.expiresAt <= now()) {
      store.change(current.id, config => { delete config.drafts[alertId]; });
      await showStatus(approval.action === 'dismiss' ? '🗑️ *Draft dismissed.*' : '⌛ *Draft expired.* Nothing was sent.');
      return;
    }
    const reply = approval.edited ?? draft.reply;
    if (!reply) {
      await receipt(current, generation, '✏️ This alert has no suggested reply. Quote it and use SEND followed by your text.');
      return;
    }

    let recent;
    try {
      const chat = await client.getChatById(draft.chatId);
      if (chat?.id?._serialized === draft.chatId && !chat.isLocked && !chat.isReadOnly) {
        recent = (await chat.fetchMessages({ limit: 12 })).filter(conversational);
      }
    } catch { /* An approval can be retried when history is available again. */ }
    if (!active(current, draft.chatId) || current.generation !== generation || store.get(current.id).drafts[alertId]?.sourceId !== draft.sourceId) return;
    if (!recent) {
      await receipt(current, generation, '⚠️ The original chat is unavailable. Open it, then reply to the alert again.');
      return;
    }

    // The original is looked up in the verified chat's history. WhatsApp can represent the
    // same message with either a phone ID or a linked ID in its serialized key.
    const found = recent.findIndex(item => sameMessageId(item.id?._serialized, draft.sourceId));
    const original = recent[found];
    const latest = current.latest.get(draft.chatId);
    const newer = (latest && !sameMessageId(latest, draft.sourceId)) ||
      recent.some((item, index) => !sameMessageId(item.id?._serialized, draft.sourceId) &&
        (item.timestamp > draft.sourceTimestamp || (found >= 0 && index > found && item.timestamp === draft.sourceTimestamp)));
    let blocked;
    if (draft.expiresAt <= now()) blocked = '⌛ *Draft expired.* Nothing was sent.';
    else if (newer) blocked = '⚠️ *Chat changed.* A newer message arrived. Nothing was sent.';
    else if (!original) {
      await receipt(current, generation, '⚠️ Couldn’t find the original message. Open the chat, then reply to the alert again.');
      return;
    } else if (original.fromMe || !analyzable(original) || original.timestamp !== draft.sourceTimestamp || digest(original) !== draft.sourceHash) {
      blocked = '⚠️ *Original message changed.* Nothing was sent.';
    }

    // Consume durably before dispatch. An uncertain outcome is never retried automatically.
    store.change(current.id, config => { delete config.drafts[alertId]; });
    if (blocked) {
      await showStatus(blocked);
      return;
    }
    let result;
    try {
      result = await client.sendMessage(draft.chatId, reply, { ...textOnly, quotedMessageId: original.id._serialized, ignoreQuoteErrors: false, waitUntilMsgSent: true });
    } catch {
      await showStatus(uncertainStatus);
      return;
    }
    if (result?.id && approval.action === 'approve' && active(current) && current.generation === generation) {
      try { store.rememberGeneratedReply(current.id, bareId(result)); }
      catch { /* A voice sample marker must not prevent the send confirmation. */ }
    }
    await showStatus(result?.id ? sentStatus : uncertainStatus);
  }

  async function makeDraft(current, chatId, burst, capped) {
    const message = burst.messages.at(-1);
    const sourceId = message.id._serialized;
    const latest = () => current.latest.get(chatId) === sourceId;
    const valid = () => active(current, chatId) && current.generation === burst.generation &&
      current.lastOwner.get(chatId) === burst.lastOwner &&
      current.chatVersions.get(chatId) === burst.chatVersion && (capped || latest());
    if (!valid()) return;
    const chat = await client.getChatById(chatId);
    if (chat?.id?._serialized !== chatId || chat.isLocked || chat.isReadOnly || !valid()) return;
    const context = await chat.fetchMessages({ limit: voiceHistoryLimit }).catch(() => []);
    if (!valid()) return;
    const sourceIndex = context.findIndex(item => sameMessageId(item.id?._serialized, sourceId));
    const preceding = sourceIndex < 0 ? context.filter(item => item.timestamp < message.timestamp) : context.slice(0, sourceIndex);
    const examples = voiceExamples(preceding, store.get(current.id).generatedReplyIds ?? []);
    const included = new Set(burst.messages.map(item => item.id._serialized));
    const sourceHash = digest(message);
    const earlier = burst.messages.slice(0, -1).map(item => ({
      sender: chat.isGroup ? senderName(item) : undefined,
      text: messageText(item).slice(0, 700),
    }));
    const suggested = await analyze({
      message: messageText(message).slice(0, 3000),
      ...(earlier.length ? { batch: earlier, omittedFromBatch: burst.count - burst.messages.length } : {}),
      ...(examples.length ? { ownerVoiceExamples: examples } : {}),
      recent: preceding.filter(item => !included.has(item.id?._serialized) && !item.isEphemeral && textMessage(item))
        .slice(-conversationContextLimit).map(item => ({ by: item.fromMe ? 'owner' : 'client', text: item.body.slice(0, 1000) })),
    }, {
      signal: current.abort.signal,
      isCurrent: valid,
      attachments: burst.messages.map((item, index) => ({ message: item, position: index + 1 }))
        .filter(item => mediaKind(item.message)),
    }).catch(() => ({
      summary: 'Draft generation is unavailable. Review the client’s messages.',
      reply: '',
    }));
    if (!valid()) return;
    const label = display(chat.name, 120) || 'WhatsApp chat';
    const reply = suggested.reply.replace(/[\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 1800);
    const canReply = latest();
    const alert = await client.sendMessage(current.owner.address, alertText(label, chat.isGroup, burst, { ...suggested, reply }, canReply),
      { ...textOnly, waitUntilMsgSent: true });
    const alertId = bareId(alert);
    if (!alertId || !canReply || !active(current, chatId) || current.generation !== burst.generation ||
        current.chatVersions.get(chatId) !== burst.chatVersion) return;
    store.change(current.id, config => {
      for (const [id, draft] of Object.entries(config.drafts)) {
        if (draft.chatId === chatId || draft.expiresAt <= now()) delete config.drafts[id];
      }
      const entries = Object.keys(config.drafts);
      if (entries.length >= 100) delete config.drafts[entries[0]];
      config.drafts[alertId] = { alertId, chatId, sourceId, sourceHash, sourceTimestamp: message.timestamp, expiresAt: now() + draftLifetime, reply };
    });
  }

  function queue(job, current, isApproval = false) {
    const work = (isApproval ? approvals : drafts).then(job).catch(() => {
      if (session === current) {
        current.error = 'A monitoring action could not finish. Check the WhatsApp connection.';
        onError();
      }
    });
    if (isApproval) approvals = work;
    else drafts = work;
    return work;
  }

  function clearBurst(current, chatId) {
    const burst = current.bursts.get(chatId);
    if (!burst) return;
    timers.clearTimeout(burst.timer);
    current.bursts.delete(chatId);
    return burst;
  }

  function buffer(current, chatId, message) {
    const receivedAt = now();
    const burst = clearBurst(current, chatId) || {
      firstAt: receivedAt,
      generation: current.generation,
      lastOwner: current.lastOwner.get(chatId),
      chatVersion: current.chatVersions.get(chatId),
      messages: [],
      count: 0,
    };
    burst.count++;
    burst.messages.push(message);
    if (burst.messages.length > maxBurstMessages) burst.messages.splice(1, 1);
    const remaining = Math.max(0, burst.firstAt + maxHoldMs - receivedAt);
    const flush = capped => queue(() => makeDraft(current, chatId, burst, capped), current);
    if (!quietMs || !remaining) return flush(!remaining);
    burst.timer = timers.setTimeout(() => {
      if (current.bursts.get(chatId) !== burst) return;
      current.bursts.delete(chatId);
      return flush(remaining <= quietMs);
    }, Math.min(quietMs, remaining));
    current.bursts.set(chatId, burst);
  }

  return {
    status,
    async connect(id) {
      this.disconnect();
      const config = store.get(id);
      const current = { id, phone: config.phone, start: Math.ceil(now() / 1000), seen: new Set(), latest: new Map(), lastOwner: new Map(), chatVersions: new Map(), bursts: new Map(), abort: new AbortController(), generation: 0, configRequest: 0 };
      session = current;
      if (config.enabled) {
        const generation = current.generation;
        try {
          const owner = await resolveOwner(client, id, config.phone);
          if (session === current && current.generation === generation) current.owner = owner;
        } catch (error) {
          if (session === current && current.generation === generation) current.error = error instanceof ReaderError ?
            error.message : 'The alert number could not be verified. Save the number again in Settings.';
        }
      }
    },
    disconnect() {
      if (session) {
        for (const chatId of session.bursts.keys()) clearBurst(session, chatId);
        session.abort.abort();
      }
      session = null;
    },
    async configure({ phone, enabled }) {
      const current = session;
      const normalized = enabled === false && typeof phone === 'string' && !phone.trim() ? '' : normalizePhone(phone);
      if (!current || normalized === null || typeof enabled !== 'boolean') throw new ReaderError('Enter a valid WhatsApp number and choose whether monitoring is on.');
      const request = ++current.configRequest;
      const owner = enabled ? await resolveOwner(client, current.id, normalized) : null;
      if (session !== current || current.configRequest !== request) throw new ReaderError('The WhatsApp configuration changed. Try again.');
      current.generation++;
      for (const chatId of current.bursts.keys()) clearBurst(current, chatId);
      current.owner = null;
      store.change(current.id, config => {
        if (config.phone !== normalized || !enabled) config.drafts = {};
        config.phone = normalized;
        config.enabled = enabled;
      });
      current.phone = normalized;
      current.owner = owner;
      current.error = undefined;
      return status();
    },
    async setMonitored(id, monitored) {
      const current = session;
      if (!current || typeof id !== 'string' || id.length > 80 || !chatIdPattern.test(id) || typeof monitored !== 'boolean') {
        throw new ReaderError('Choose a valid chat to monitor.');
      }
      if (monitored) {
        const chat = await client.getChatById(id);
        if (chat?.id?._serialized !== id || chat.isLocked || chat.isReadOnly || current.owner?.aliases.has(id)) {
          throw new ReaderError('This chat cannot be monitored.');
        }
      }
      if (session !== current) throw new ReaderError('The WhatsApp connection changed. Try again.');
      store.change(current.id, config => {
        config.chats = monitored ? [...new Set([...config.chats, id])] : config.chats.filter(chatId => chatId !== id);
        if (!monitored) {
          for (const [key, draft] of Object.entries(config.drafts)) if (draft.chatId === id) delete config.drafts[key];
        }
      });
      if (!monitored) {
        current.chatVersions.set(id, (current.chatVersions.get(id) || 0) + 1);
        clearBurst(current, id);
        current.latest.delete(id);
      }
      return { id, monitored };
    },
    receive(message) {
      const current = session;
      if (!active(current) || !Number.isSafeInteger(message.timestamp) || message.timestamp < current.start) return;
      const sourceId = message.id?._serialized;
      if (typeof sourceId !== 'string' || !/^[\w@.-]{1,160}$/.test(sourceId)) return;
      const chatId = messageChat(message);
      const generation = current.generation;
      if (current.owner.aliases.has(chatId)) {
        if (message.fromMe !== current.owner.self) return;
        const approval = parseApproval(message);
        if (approval && remember(current, sourceId)) return queue(() => handleApproval(current, message, approval, generation), current, true);
        return;
      }
      if (!active(current, chatId) || !conversational(message) || !remember(current, sourceId)) return;
      current.latest.set(chatId, sourceId);
      if (message.fromMe) {
        current.lastOwner.set(chatId, sourceId);
        clearBurst(current, chatId);
      } else if (analyzable(message)) {
        return buffer(current, chatId, message);
      }
    },
  };
}
