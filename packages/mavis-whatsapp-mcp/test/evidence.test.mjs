import assert from 'node:assert/strict';
import test from 'node:test';
import { findPublicLinks, publicUrl } from '../src/links.mjs';
import { mediaKind, messageText, withPreparedMedia } from '../src/media.mjs';

test('only sanitized public references reach link research', () => {
  const links = findPublicLinks([
    'See https://docs.python.org/3/library/pathlib.html?secret=test#private and www.python.org.',
    'Skip http://127.0.0.1/private or https://app.internal/pages or https://user:pass@public.org.', // leak-guard-allow: synthetic URL
    'Also skip https://chat.whatsapp.com/ShortInvite and https://docs.google.com/document/d/test.',
    'https://www.youtube.com/watch?v=abcDEF01234&tracking=secret',
  ]);
  assert.deepEqual(links, [
    'https://docs.python.org/3/library/pathlib.html',
    'https://www.python.org/',
    'https://www.youtube.com/watch?v=abcDEF01234',
  ]);
  assert.equal(publicUrl('https://public.org/account/reset/tokens'), null);
  assert.equal(publicUrl('https://public.org/%2Fsecret'), null);
  assert.equal(publicUrl('https://public.org/123456789012345678901234'), null);
  assert.equal(publicUrl('https://[::1]/path'), null);
});

test('voice notes and media captions enter the batch, with view-once and ephemeral attachments skipped', () => {
  const downloadMediaStream = async () => { throw new Error('The test should never open protected media.'); };
  const voice = { hasMedia: true, type: 'ptt', downloadMediaStream };
  assert.equal(mediaKind(voice), 'audio');
  assert.equal(messageText(voice), '[Voice note or audio]');
  assert.equal(messageText({ ...voice, type:'image', body:'New draft' }), '[Image] New draft');
  assert.equal(mediaKind({ ...voice, isEphemeral: true }), null);
  assert.equal(mediaKind({ ...voice, rawData:{ isViewOnce: true } }), null);
  assert.equal(mediaKind({ ...voice, type:'document', rawData:{ mimetype:'audio/mpeg' } }), 'audio');
  assert.equal(mediaKind({ ...voice, type:'document', rawData:{ mimetype:'application/pdf' } }), null);
});

test('revocation prevents attachment processing and missing media leaves explicit evidence', async () => {
  let downloads = 0;
  const attachments = [{ position:1, message:{ hasMedia: true, type: 'ptt',
    async downloadMediaStream() { downloads++; throw new Error('Unavailable'); },
  } }];
  await assert.rejects(withPreparedMedia(attachments, { isCurrent: () => false }, () => assert.fail()), /changed/);
  assert.equal(downloads, 0);
  await withPreparedMedia(attachments, {}, ({ evidence, images }) => {
    assert.deepEqual(images, []);
    assert.deepEqual(evidence, [{ position:1, kind:'audio', unavailable:true }]);
  });
  assert.equal(downloads, 1);
});
