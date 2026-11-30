import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const runtime = fileURLToPath(new URL('../.runtime/', import.meta.url));
const maxAttachmentBytes = 25 * 1024 * 1024;
const maxAttachments = 3;
const maxAudioSeconds = 180;
const mediaBudget = 75_000;
const reduceFrame = 'scale=1280:1280:force_original_aspect_ratio=decrease';
const localInput = [
  '-protocol_whitelist', 'file,pipe',
  '-format_whitelist', 'mov,matroska,webm,avi,mp3,ogg,wav,flac,aac,gif,image2,jpeg_pipe,png_pipe,webp_pipe,bmp_pipe',
];
const labels = { image: 'Image', video: 'Video', audio: 'Voice note or audio' };

export function mediaKind(message) {
  if (!message.hasMedia || message.isEphemeral || message.isViewOnce || message.rawData?.isViewOnce ||
      typeof message.downloadMediaStream !== 'function') return null;
  if (message.type === 'ptt' || message.type === 'audio') return 'audio';
  if (message.type === 'image' || message.type === 'video') return message.type;
  if (message.type === 'document' && /^audio\/(?:mpeg|mp4|ogg|wav|x-wav|webm|aac|flac)$/i.test(message.rawData?.mimetype || '')) {
    return 'audio';
  }
  return null;
}

export function messageText(message) {
  const kind = mediaKind(message);
  const body = typeof message.body === 'string' ? message.body.trim() : '';
  return kind ? '[' + labels[kind] + ']' + (body ? ' ' + body : '') : body;
}

function ensureCurrent(options) {
  options.signal?.throwIfAborted();
  if (options.isCurrent && !options.isCurrent()) throw new Error('The monitored chat changed.');
}

function ffmpeg(args, signal) {
  return run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-threads', '2', ...args], {
    timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024, signal,
  });
}

async function describeVideo(file, signal) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', ...localInput, '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file,
  ], { timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024, signal });
  return JSON.parse(stdout);
}

async function download(message, target, signal) {
  signal.throwIfAborted();
  if (Number(message.rawData?.size) > maxAttachmentBytes) throw new Error('Media exceeds the size limit.');
  const media = await new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void message.downloadMediaStream({ chunkSize: 256 * 1024 }).then(result => {
      if (signal.aborted) result?.stream?.destroy();
      else resolve(result);
    }, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  if (!media?.stream) throw new Error('Media unavailable.');
  if (signal.aborted || Number(media.filesize) > maxAttachmentBytes) {
    media.stream.destroy();
    throw new Error('Media exceeded its limits.');
  }
  let bytes = 0;
  const cap = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxAttachmentBytes) callback(new Error('Media exceeds the size limit.'));
      else callback(null, chunk);
    },
  });
  await pipeline(media.stream, cap, createWriteStream(target, { mode: 0o600, flags: 'wx' }), { signal });
}

async function frame(input, output, signal, time) {
  await ffmpeg([
    ...localInput, ...(time === undefined ? [] : ['-ss', String(time)]), '-i', input,
    '-map', '0:v:0', '-vf', reduceFrame, '-frames:v', '1', '-q:v', '3', '-f', 'image2', output,
  ], signal);
  await access(output);
  return output;
}

async function transcribe(input, directory, index, signal) {
  const whisper = join(runtime, 'whisper-cli');
  const model = join(runtime, 'ggml-small-q5_1.bin');
  await Promise.all([access(whisper), access(model)]);
  const wav = join(directory, `${index}-converted.wav`);
  const prefix = join(directory, `${index}-transcript`);
  await ffmpeg([
    ...localInput, '-i', input, '-map', '0:a:0', '-vn', '-t', String(maxAudioSeconds),
    '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav,
  ], signal);
  await run(whisper, [
    '-m', model, '-f', wav, '-l', 'auto', '-nt', '-otxt', '-of', prefix, '-t', '4', '-np',
  ], { timeout: 50_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024, signal });
  return (await readFile(prefix + '.txt', 'utf8')).trim().slice(0, 5000);
}

export async function withPreparedMedia(attachments, options, use) {
  const evidence = [];
  const images = [];
  if (!attachments?.length) return use({ evidence, images });
  const directory = await mkdtemp('/tmp/mavis-wa-media-');
  try {
    const timeout = AbortSignal.timeout(mediaBudget);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const selected = attachments.slice(-maxAttachments);
    if (attachments.length > selected.length) evidence.push({
      note: `Only the last ${maxAttachments} attachments in this batch were reviewed.`,
    });
    for (const [index, attachment] of selected.entries()) {
      ensureCurrent(options);
      const { message, position } = attachment;
      const kind = mediaKind(message);
      if (!kind) continue;
      const item = { position, kind };
      const inputPath = join(directory, `${index}-input`);
      try {
        await download(message, inputPath, signal);
        ensureCurrent(options);
        if (kind === 'image') {
          images.push(await frame(inputPath, join(directory, `${index}-image.jpg`), signal));
          item.images = [images.length];
        } else if (kind === 'video') {
          const video = await describeVideo(inputPath, signal);
          const duration = Number(video.format?.duration);
          const seconds = Number.isFinite(duration) && duration > 1
            ? [0.1, 0.5, 0.9].map(fraction => Math.round(duration * fraction * 1000) / 1000) : [0];
          item.images = [];
          item.frameSeconds = [];
          for (const [number, time] of seconds.entries()) {
            try {
              images.push(await frame(inputPath, join(directory, `${index}-frame-${number}.jpg`), signal, time));
              item.images.push(images.length);
              item.frameSeconds.push(time);
            } catch { /* An unreadable frame does not discard frames already decoded. */ }
          }
          if (item.images.length) item.note = 'Sampled frames, not a continuous view of the video.';
          if (video.streams?.some(stream => stream.codec_type === 'audio')) {
            try { item.transcript = await transcribe(inputPath, directory, index, signal); } catch { item.audioUnavailable = true; }
          }
          if (!item.images.length) item.unavailable = true;
          if (item.transcript && duration > maxAudioSeconds) item.transcriptLimitSeconds = maxAudioSeconds;
        } else {
          item.transcript = await transcribe(inputPath, directory, index, signal);
          if (!item.transcript) item.unavailable = true;
          if (Number(message.duration) > maxAudioSeconds) item.transcriptLimitSeconds = maxAudioSeconds;
        }
      } catch {
        ensureCurrent(options);
        item.unavailable = true;
      }
      evidence.push(item);
    }
    ensureCurrent(options);
    return await use({ evidence, images });
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}
