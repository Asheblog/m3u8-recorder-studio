import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { AppError } from '../lib/errors.js';

const channelIdSchema = z.string().trim().min(1).max(128);
export const StreamTicketSchema = z.object({ channelId: channelIdSchema }).strict();
export const StreamProxyQuerySchema = StreamTicketSchema.extend({
  userId: z.string().min(1).max(128),
  url: z.string().min(1).max(4096).optional(),
  exp: z.coerce.number().int().positive(),
  sig: z.string().regex(/^[0-9a-f]{32}$/),
}).strip();

export const STREAM_TICKET_TTL_SECONDS = 6 * 60 * 60;
export const MAX_PROXIED_PLAYLIST_BYTES = 2 * 1024 * 1024;
export const MAX_PROXIED_SEGMENT_BYTES = 32 * 1024 * 1024;

type StreamTarget = Omit<z.infer<typeof StreamProxyQuerySchema>, 'sig'>;

function signStreamProxyTarget(secret: string, channelUrl: string, target: StreamTarget): string {
  const { channelId, userId, url, exp } = target;
  return createHmac('sha256', secret)
    .update('iptv-stream:v1\0')
    .update(JSON.stringify([channelId, userId, channelUrl, url ?? null, exp]))
    .digest('hex')
    .slice(0, 32);
}

export function verifyStreamProxyTarget(
  secret: string,
  channelUrl: string,
  target: z.infer<typeof StreamProxyQuerySchema>,
): boolean {
  if (target.exp <= Math.floor(Date.now() / 1000)) return false;
  const expected = signStreamProxyTarget(secret, channelUrl, target);
  // The query schema constrains the signature to 32 hex characters.
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(target.sig, 'hex'));
}

export function buildStreamProxyUrl(secret: string, channelUrl: string, target: StreamTarget): string {
  const query = new URLSearchParams({
    channelId: target.channelId,
    userId: target.userId,
    exp: String(target.exp),
    sig: signStreamProxyTarget(secret, channelUrl, target),
  });
  if (target.url !== undefined) query.set('url', target.url);
  // Child references resolve against the parent manifest, preserving any reverse-proxy prefix.
  return (target.url === undefined ? '/api/iptv/stream-proxy?' : '?') + query.toString();
}

export function looksLikeHlsPlaylist(body: Buffer, contentType: string, finalUrl: URL): boolean {
  const type = contentType.split(';', 1)[0]?.trim().toLowerCase();
  return type?.includes('mpegurl') === true || type === 'audio/x-m3u' || /\.m3u8?$/i.test(finalUrl.pathname) ||
    body.subarray(0, 16).toString('utf8').trimStart().startsWith('#EXTM3U');
}

/** Resolve child URLs against the upstream manifest, not the app's origin. */
export function rewriteHlsPlaylist(
  body: Buffer,
  baseUrl: URL,
  childUrl: (target: string) => string,
): string {
  const tooLarge = () => new AppError('UPSTREAM_ERROR', 'Playlist exceeds the proxy size limit');
  if (body.byteLength > MAX_PROXIED_PLAYLIST_BYTES) throw tooLarge();

  const relay = (uri: string): string => {
    let resolved: URL;
    try {
      resolved = new URL(uri, baseUrl);
    } catch {
      return uri;
    }
    return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? childUrl(resolved.href) : uri;
  };

  const lines = body.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  let rewrittenBytes = lines.length - 1; // newline separators
  return lines.map((line) => {
    const trimmed = line.trim();
    const rewritten = trimmed === '' ? line : trimmed.startsWith('#')
      ? line.replace(/URI="([^"]*)"/g, (_whole, uri: string) => 'URI="' + relay(uri) + '"')
      : relay(trimmed);
    rewrittenBytes += Buffer.byteLength(rewritten);
    if (rewrittenBytes > MAX_PROXIED_PLAYLIST_BYTES) throw tooLarge();
    return rewritten;
  }).join('\n');
}

/** Never echo a content type that can execute active content. */
export function segmentContentType(pathname: string, upstream: string): string {
  switch (pathname.split('.').pop()?.toLowerCase()) {
    case 'ts': return 'video/mp2t';
    case 'm4s':
    case 'mp4':
    case 'm4v': return 'video/mp4';
    case 'aac': return 'audio/aac';
    case 'mp3': return 'audio/mpeg';
    case 'vtt': return 'text/vtt';
    case 'key': return 'application/octet-stream';
    default: {
      const type = upstream.split(';', 1)[0]?.trim().toLowerCase() ?? '';
      return /^(video|audio)\/[a-z0-9.+-]+$/.test(type) || type === 'text/vtt'
        ? type : 'application/octet-stream';
    }
  }
}
