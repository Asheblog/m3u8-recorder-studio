/**
 * `ChannelLogo` / `latencyTone` — the tiny visual vocabulary shared by the IPTV
 * channel grid, the list view and the preview panel.
 *
 * A channel's logo is proxied through the API (the `<img>` cannot send an
 * `Authorization` header, so the token travels as a query parameter). Every
 * channel also gets a deterministic gradient fallback derived from its id, so a
 * grid never looks unfinished while logos load or when a playlist ships none.
 */

import { useMemo, useState } from 'react';
import type { IptvChannel } from '@m3u8-studio/shared';

import { iptvApi } from '@/lib/api';
import { getAccessToken } from '@/lib/tokenStore';

/** Colour the measured round-trip so a slow-but-alive channel is obvious. */
export function latencyTone(latencyMs: number): string {
  if (latencyMs < 300) return 'text-[var(--status-success)]';
  if (latencyMs < 800) return 'text-[var(--status-warning)]';
  return 'text-[var(--text-muted)]';
}

/**
 * `4850 kbps` / `4850kbps`; `null` when the channel has no known bitrate.
 *
 * Kept in kbps end-to-end (no Mbps switching) because the figure exists to be
 * *compared* across near-identical channels — `4850 kbps` vs `1200 kbps` — and
 * one unit makes that a glance instead of a conversion. The compact form exists
 * for the grid card, where the metadata line is only ~200px wide.
 */
export function formatBitrateKbps(
  bitrateKbps: number | null | undefined,
  compact = false,
): string | null {
  if (bitrateKbps === null || bitrateKbps === undefined) return null;
  if (!Number.isFinite(bitrateKbps) || bitrateKbps <= 0) return null;
  const kbps = Math.round(bitrateKbps);
  return compact ? `${kbps}kbps` : `${kbps} kbps`;
}

export function ChannelLogo({ channel, size = 30 }: { channel: IptvChannel; size?: number }): React.JSX.Element {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const token = getAccessToken();

  const hue = useMemo(() => {
    let hash = 0;
    for (let index = 0; index < channel.id.length; index += 1) {
      hash = (hash * 31 + channel.id.charCodeAt(index)) % 360;
    }
    return hash;
  }, [channel.id]);

  const fallback = (
    <div
      className="grid shrink-0 place-items-center rounded-[var(--radius-xs)] font-semibold text-white/90"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.42,
        background: `linear-gradient(135deg, hsl(${hue} 62% 42%), hsl(${(hue + 40) % 360} 58% 32%))`,
      }}
      aria-hidden
    >
      {channel.name.slice(0, 1).toUpperCase()}
    </div>
  );

  const logoUrl = channel.logoUrl;
  if (logoUrl === null || logoUrl === undefined || failed) return fallback;

  if (!loaded) {
    // Render the fallback underneath and swap once the image decodes.
    return (
      <>
        {fallback}
        <img
          src={iptvApi.imageProxyUrl(logoUrl, token)}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          className="hidden"
        />
      </>
    );
  }

  return (
    <img
      src={iptvApi.imageProxyUrl(logoUrl, token)}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className="shrink-0 rounded-[var(--radius-xs)] bg-[var(--bg-canvas)] object-contain"
      style={{ width: size, height: size }}
    />
  );
}
