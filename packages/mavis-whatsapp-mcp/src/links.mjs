import { isIP } from 'node:net';

const urlToken = /(?:https?:\/\/|(?<![\w@])www\.)[^\s<>"`“”]+/gi;
const privateSegment = /^(auth|login|sign-in|reset|invite|share|token|checkout|private|wp-admin|joinchat)$/i;
const sharingHosts = new Set(['chat.whatsapp.com', 'wa.me', 'meet.google.com', 'drive.google.com', 'docs.google.com', 'app.slack.com']);
const privateHosts = /\.(?:local|localhost|internal|lan|onion|test|invalid|example|home|corp|arpa)$/i;

export function publicUrl(value) {
  try {
    const url = new URL(/^www\./i.test(value) ? 'https://' + value : value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const host = url.hostname.replace(/\.$/, '');
    if (isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || privateHosts.test(host) || sharingHosts.has(host) ||
        !/\.[a-z]{2,63}$/i.test(host)) return null;
    const isVideo = ['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(host) && url.pathname === '/watch';
    const videoId = isVideo ? url.searchParams.get('v') : null;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.some(segment => {
      const decoded = decodeURIComponent(segment);
      return privateSegment.test(decoded) || /[^a-z0-9_.~-]/i.test(decoded) ||
        (/^[a-z0-9_-]{22,}$/i.test(decoded) && !/^[a-z]+(?:-[a-z]+)+$/.test(decoded));
    })) return null;
    url.search = '';
    url.hash = '';
    if (isVideo && /^[\w-]{11}$/.test(videoId)) url.searchParams.set('v', videoId);
    return url.href.length <= 240 ? url.href : null;
  } catch {
    return null;
  }
}

export function findPublicLinks(texts) {
  const urls = new Set();
  for (const text of texts) {
    for (const match of String(text ?? '').matchAll(urlToken)) {
      const url = publicUrl(match[0].replace(/[.,;!?)}\]]+$/, ''));
      if (url) urls.add(url);
      if (urls.size >= 3) return [...urls];
    }
  }
  return [...urls];
}
