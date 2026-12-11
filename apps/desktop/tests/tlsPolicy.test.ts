/**
 * One user decision (`allowInsecureTls`) drives three transports: the Node
 * health probe, the Node downloader, and Chromium's own requests. These tests
 * pin the precedence and the scope so the three cannot drift.
 *
 * The scope is an **exact origin** — scheme + host + port, with 443 normalised
 * in — not a hostname. The reviewed defect was the opposite: the draft matched
 * on `hostname` alone, so opting out for `https://nas.local:8443` also trusted
 * `https://nas.local` (443, usually the NAS admin UI) and
 * `https://nas.local:9000` (an unrelated service).
 */

import { describe, expect, it } from 'vitest';
import {
  certificateErrorIsAllowed,
  HTTPS_DEFAULT_PORT,
  originAllowsInsecureTls,
  probeAllowsInsecureTls,
  profileTlsOrigins,
  tlsOriginOf,
  type TlsProfile,
} from '../src/tlsPolicy.js';

const STRICT: TlsProfile = { baseUrl: 'https://cloud.example.com', allowInsecureTls: false };
const SELF_SIGNED: TlsProfile = {
  baseUrl: 'https://nas.local:5001',
  wsUrl: 'wss://nas.local:5001/ws',
  allowInsecureTls: true,
};
const PLAIN: TlsProfile = { baseUrl: 'http://nas.local:3000', allowInsecureTls: true };
const SERVERS: readonly TlsProfile[] = [STRICT, SELF_SIGNED, PLAIN];

describe('tlsOriginOf', () => {
  it('normalises the HTTPS default port into an explicit 443', () => {
    expect(tlsOriginOf('https://nas.local')).toBe(`https://nas.local:${HTTPS_DEFAULT_PORT}`);
    expect(tlsOriginOf('https://nas.local:443/x')).toBe(`https://nas.local:${HTTPS_DEFAULT_PORT}`);
    expect(tlsOriginOf('https://nas.local/')).toBe(`https://nas.local:${HTTPS_DEFAULT_PORT}`);
  });

  it('keeps an explicit non-default port', () => {
    expect(tlsOriginOf('https://nas.local:8443')).toBe('https://nas.local:8443');
    expect(tlsOriginOf('https://nas.local:8443/studio/api/health')).toBe('https://nas.local:8443');
  });

  it('folds wss: onto the https: origin it shares a certificate with', () => {
    expect(tlsOriginOf('wss://nas.local:8443/ws')).toBe('https://nas.local:8443');
    expect(tlsOriginOf('wss://nas.local/ws')).toBe(`https://nas.local:${HTTPS_DEFAULT_PORT}`);
    expect(tlsOriginOf('wss://nas.local:443/ws')).toBe(`https://nas.local:${HTTPS_DEFAULT_PORT}`);
  });

  it('is case-insensitive on the host', () => {
    expect(tlsOriginOf('HTTPS://NAS.LOCAL:8443/a')).toBe('https://nas.local:8443');
  });

  it('returns null for non-TLS schemes and unparseable input', () => {
    for (const bad of ['http://nas.local:3000', 'ws://nas.local:3000/ws', 'file:///etc/passwd', '', 'not a url']) {
      expect(tlsOriginOf(bad), bad).toBeNull();
    }
  });

  it('never matches a malformed or plain-http URL', () => {
    expect(originAllowsInsecureTls('http://nas.local:5001', SERVERS)).toBe(false);
    expect(originAllowsInsecureTls('ws://nas.local:5001/ws', SERVERS)).toBe(false);
  });
});

describe('profileTlsOrigins', () => {
  it('is empty for a strict profile', () => {
    expect(profileTlsOrigins(STRICT)).toEqual([]);
  });

  it('contributes the base and WebSocket origins of an opted-in profile', () => {
    expect(profileTlsOrigins(SELF_SIGNED)).toEqual(['https://nas.local:5001']);
  });

  it('keeps both origins when the base and ws URLs differ in port', () => {
    const split: TlsProfile = {
      baseUrl: 'https://nas.local:8443',
      wsUrl: 'wss://nas.local:9443/ws',
      allowInsecureTls: true,
    };
    expect(profileTlsOrigins(split)).toEqual(['https://nas.local:8443', 'https://nas.local:9443']);
  });

  it('yields nothing for a plain http profile, even when the flag is set', () => {
    expect(profileTlsOrigins(PLAIN)).toEqual([]);
  });
});

describe('probeAllowsInsecureTls', () => {
  it('is strict by default', () => {
    expect(probeAllowsInsecureTls('https://new.example.com', SERVERS, undefined)).toBe(false);
  });

  it('lets a stored profile be authoritative in both directions', () => {
    // Saved strict server: a renderer argument cannot downgrade it.
    expect(probeAllowsInsecureTls(STRICT.baseUrl, SERVERS, { allowInsecureTls: true })).toBe(false);
    // Saved self-signed server: stays permissive even without an argument.
    expect(probeAllowsInsecureTls(SELF_SIGNED.baseUrl, SERVERS, undefined)).toBe(true);
  });

  it('honours an explicit argument only for an unsaved URL', () => {
    expect(
      probeAllowsInsecureTls('https://nas.local:9443', SERVERS, { allowInsecureTls: true }),
    ).toBe(true);
  });

  it('never treats a non-boolean as opting out', () => {
    for (const bad of ['true', 1, {}, []]) {
      expect(
        probeAllowsInsecureTls('https://new.example.com', SERVERS, { allowInsecureTls: bad }),
      ).toBe(false);
    }
  });
});

describe('originAllowsInsecureTls', () => {
  it('matches the opted-in origin case-insensitively', () => {
    expect(originAllowsInsecureTls('https://NAS.local:5001', SERVERS)).toBe(true);
    expect(originAllowsInsecureTls('https://nas.local:5001/api/health', SERVERS)).toBe(true);
  });

  it('rejects the same host on the default HTTPS port', () => {
    // `https://nas.local` means 443 — a different listener, so no opt-out.
    expect(originAllowsInsecureTls('https://nas.local', SERVERS)).toBe(false);
    expect(originAllowsInsecureTls('https://nas.local:443', SERVERS)).toBe(false);
    expect(originAllowsInsecureTls('https://nas.local:443/api/health', SERVERS)).toBe(false);
  });

  it('rejects the same host on any other port', () => {
    for (const port of ['9000', '9443', '1', '65535', '80']) {
      expect(originAllowsInsecureTls(`https://nas.local:${port}`, SERVERS), port).toBe(false);
    }
  });

  it('is scoped to the exact host — no leaking to other hosts', () => {
    expect(originAllowsInsecureTls('https://evil.example:5001', SERVERS)).toBe(false);
    expect(originAllowsInsecureTls('https://nas.local.evil.example:5001', SERVERS)).toBe(false);
    expect(originAllowsInsecureTls('https://evil.example', SERVERS)).toBe(false);
  });

  it('does not let a plain http profile relax a same-host https request', () => {
    expect(originAllowsInsecureTls('https://nas.local:3000', [PLAIN])).toBe(false);
  });

  it('accepts the wss: origin of an opted-in profile but not a different ws port', () => {
    const withWs: TlsProfile = {
      baseUrl: 'https://nas.local:8443',
      wsUrl: 'wss://nas.local:8443/ws',
      allowInsecureTls: true,
    };
    expect(originAllowsInsecureTls('wss://nas.local:8443/ws', [withWs])).toBe(true);
    expect(originAllowsInsecureTls('wss://nas.local:9443/ws', [withWs])).toBe(false);
    expect(originAllowsInsecureTls('wss://nas.local/ws', [withWs])).toBe(false);
  });

  it('normalises an implicit default port on both sides of the comparison', () => {
    // The profile spells out 443; the request does not (and vice versa).
    const explicit: TlsProfile = {
      baseUrl: 'https://nas.local:443',
      allowInsecureTls: true,
    };
    const implicit: TlsProfile = { baseUrl: 'https://nas.local', allowInsecureTls: true };
    expect(originAllowsInsecureTls('https://nas.local', [explicit])).toBe(true);
    expect(originAllowsInsecureTls('https://nas.local:443', [explicit])).toBe(true);
    expect(originAllowsInsecureTls('https://nas.local:443', [implicit])).toBe(true);
    // ...but 8443 is still a different origin from either spelling.
    expect(originAllowsInsecureTls('https://nas.local:8443', [explicit])).toBe(false);
    expect(originAllowsInsecureTls('https://nas.local:8443', [implicit])).toBe(false);
  });

  it('handles an IPv6 literal without collapsing the brackets', () => {
    const v6: TlsProfile = { baseUrl: 'https://[::1]:8443', allowInsecureTls: true };
    expect(originAllowsInsecureTls('https://[::1]:8443', [v6])).toBe(true);
    expect(originAllowsInsecureTls('https://[::1]', [v6])).toBe(false);
    expect(originAllowsInsecureTls('https://[::2]:8443', [v6])).toBe(false);
  });
});

describe('certificateErrorIsAllowed', () => {
  it('rejects an untrusted certificate for an origin that did not opt out', () => {
    expect(
      certificateErrorIsAllowed('https://evil.example/api/health', SERVERS),
    ).toBe(false);
  });

  it('accepts an untrusted certificate only for the opted-in origin', () => {
    expect(certificateErrorIsAllowed('https://nas.local:5001/api/health', SERVERS)).toBe(true);
  });

  it('rejects the same host on a different port (the reviewed defect)', () => {
    // Opted out for :5001 only — 443 and 9000 must stay verified.
    expect(certificateErrorIsAllowed('https://nas.local/api/health', SERVERS)).toBe(false);
    expect(certificateErrorIsAllowed('https://nas.local:443/api/health', SERVERS)).toBe(false);
    expect(certificateErrorIsAllowed('https://nas.local:9000/api/health', SERVERS)).toBe(false);
  });

  it('rejects every certificate when no profile opted out', () => {
    expect(certificateErrorIsAllowed('https://nas.local:5001/api/health', [STRICT])).toBe(false);
    expect(certificateErrorIsAllowed('https://nas.local:5001/api/health', [])).toBe(false);
  });

  it('matches the wss: handshake URL Electron actually reports', () => {
    // `certificate-error` hands over `wss://…` for a socket and `https://…` for
    // a fetch; both must resolve to the same opted-in TLS origin.
    expect(certificateErrorIsAllowed('wss://nas.local:5001/ws', SERVERS)).toBe(true);
    expect(certificateErrorIsAllowed('wss://nas.local/ws', SERVERS)).toBe(false);
  });
});
