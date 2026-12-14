/**
 * `HlsPlayer` — the 16:9 preview stage for an IPTV channel.
 *
 * hls.js is loaded lazily (dynamic `import`) so the ~180kB player never lands in
 * the initial bundle for users who only record.
 *
 * Playback URL: callers hand over the server's same-origin relay URL
 * (`/api/iptv/stream-proxy?channelId=…`), which fixes both mixed content on an
 * `https://` console and CORS-less upstreams. See `iptvApi.streamProxyUrl`.
 *
 * Status honesty: hls.js reports load failures through `Hls.Events.ERROR`, not
 * through the `<video>` element, so a dead channel used to sit on a black screen
 * that still showed the LIVE badge. Every failure path — native media error,
 * hls.js network/media error, stalled manifest — now lands in `status: 'error'`
 * with a message that names the cause, and LIVE is only shown while frames are
 * actually playing.
 *
 * The stage keeps `--bg-video-stage` — cinema black in *both* themes — with a
 * subtle letterbox and a status chip, so the preview never washes out in Light
 * Studio.
 */

import { useEffect, useRef, useState } from 'react';
import { CircleAlert, Loader2, Pause, Play, Settings2, Volume2, VolumeX } from 'lucide-react';
import type { StreamVariant } from '@m3u8-studio/shared';

import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/Badge';

export interface HlsPlayerProps {
  /** Relay URL of the selected channel; `null` clears the stage. */
  src: string | null;
  /** Display name (channel title). */
  title?: string;
  preparing?: boolean;
  sourceError?: string | undefined;
  /** Rendered above the title bar, inside the video overlay. */
  overlay?: React.ReactNode;
  /** Shown before any channel is chosen. */
  placeholder?: React.ReactNode;
  /**
   * Reports the playlist's selectable qualities once the manifest is parsed.
   * Lets the record action reuse an already-loaded list (no extra probe) — and
   * keeps the preview and the quality dialog in agreement about what exists.
   */
  onVariantsDetected?: (info: { variants: StreamVariant[]; hasSeparateAudio: boolean }) => void;
  className?: string;
}

type PlayerStatus = 'idle' | 'loading' | 'ready' | 'error';

/** How long playback can wait for the first playable media. */
const START_TIMEOUT_MS = 15_000;

/** Turn an hls.js error into a message a user can act on. */
function describeHlsError(data: {
  type?: string;
  details?: string;
  response?: { code?: number; text?: string } | undefined;
}): string {
  const status = data.response?.code;
  if (typeof status === 'number' && status >= 400) {
    return `直播源返回 HTTP ${status}，源站可能已失效或被限制访问`;
  }
  if (data.details === 'manifestLoadError' || data.details === 'manifestLoadTimeOut') {
    return '无法加载直播清单，源站可能已失效或不可达';
  }
  if (data.details === 'manifestParsingError' || data.details === 'noLevelsFound') {
    return '直播流解析失败，可能不是有效的 HLS 地址';
  }
  if (data.type === 'networkError') {
    return '无法拉取直播流（网络错误、鉴权失败或源站不可达）';
  }
  if (data.type === 'mediaError') {
    return '直播流解码失败，编码格式可能不受支持';
  }
  return '播放失败，请更换频道或稍后重试';
}

/** `6.80 Mbps` / `720 kbps`; `null` when the manifest declares no bandwidth. */
function formatLevelBitrate(bandwidth: number | undefined): string | null {
  if (bandwidth === undefined || !Number.isFinite(bandwidth) || bandwidth <= 0) return null;
  if (bandwidth >= 1_000_000) {
    const mbps = bandwidth / 1_000_000;
    return `${mbps >= 10 ? mbps.toFixed(1) : mbps.toFixed(2)} Mbps`;
  }
  return `${Math.round(bandwidth / 1000)} kbps`;
}

/**
 * Convert hls.js levels into the same `StreamVariant` shape the probe endpoint
 * returns, so the preview switcher and the record dialog describe one stream
 * identically (and the record action can reuse this list without a round trip).
 *
 * Each item keeps the **original** `levelIndex` from `player.levels`. The list is
 * deduplicated and sorted highest-to-lowest, so the display index and the engine
 * index differ whenever the manifest is not already ordered that way — using the
 * display index as `player.currentLevel` would switch to the wrong rendition.
 */
export interface QualityChoice {
  readonly variant: StreamVariant;
  /** Index into `player.levels`; this is what `currentLevel` expects. */
  readonly levelIndex: number;
}

export function collectQualityVariants(
  levels: ReadonlyArray<{
    height?: number;
    width?: number;
    bitrate?: number;
    attrs?: { RESOLUTION?: string; 'FRAME-RATE'?: string; CODECS?: string };
  }>,
): { choices: QualityChoice[]; hasSeparateAudio: boolean } {
  const seen = new Map<string, QualityChoice>();
  levels.forEach((level, levelIndex) => {
    const height = typeof level.height === 'number' && level.height > 0 ? level.height : null;
    const width = typeof level.width === 'number' && level.width > 0 ? level.width : null;
    if (height === null) return;
    const resolution = width !== null ? `${width}x${height}` : null;
    const bandwidth =
      typeof level.bitrate === 'number' && Number.isFinite(level.bitrate) && level.bitrate > 0
        ? Math.round(level.bitrate)
        : null;
    const frameRateRaw = level.attrs?.['FRAME-RATE'];
    const frameRate =
      frameRateRaw !== undefined && Number.isFinite(Number(frameRateRaw)) && Number(frameRateRaw) > 0
        ? Number(frameRateRaw)
        : null;
    const codecs = level.attrs?.CODECS ?? null;
    const id = `${resolution ?? 'unknown'}@${bandwidth ?? 0}@${frameRate ?? 0}`;
    if (seen.has(id)) return;
    const bitrate = formatLevelBitrate(bandwidth ?? undefined);
    const parts: string[] = [`${height >= 2000 ? `4K (${height}p)` : `${height}p`}`];
    if (bitrate !== null) parts.push(bitrate);
    if (frameRate !== null) parts.push(`${frameRate}fps`);
    seen.set(id, {
      levelIndex,
      variant: {
        id,
        resolution,
        width,
        height,
        bandwidth,
        frameRate,
        codecs,
        label: parts.join(' · '),
        duplicateResolution: false,
      },
    });
  });

  const sorted = [...seen.values()].sort((a, b) => {
    const heightDelta = (b.variant.height ?? 0) - (a.variant.height ?? 0);
    if (heightDelta !== 0) return heightDelta;
    const bandwidthDelta = (b.variant.bandwidth ?? 0) - (a.variant.bandwidth ?? 0);
    if (bandwidthDelta !== 0) return bandwidthDelta;
    return (b.variant.frameRate ?? 0) - (a.variant.frameRate ?? 0);
  });

  const counts = new Map<string, number>();
  for (const { variant } of sorted) {
    if (variant.resolution === null) continue;
    counts.set(variant.resolution, (counts.get(variant.resolution) ?? 0) + 1);
  }

  return {
    choices: sorted.map(({ variant, levelIndex }) => ({
      levelIndex,
      variant: {
        ...variant,
        duplicateResolution:
          variant.resolution !== null && (counts.get(variant.resolution) ?? 0) > 1,
      },
    })),
    hasSeparateAudio: false,
  };
}

export function HlsPlayer({
  src,
  title,
  preparing,
  sourceError,
  overlay,
  placeholder,
  onVariantsDetected,
  className,
}: HlsPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  /** Live hls.js instance, needed by the quality switcher below. */
  const playerRef = useRef<{ currentLevel: number } | null>(null);

  const [status, setStatus] = useState<PlayerStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  const [playing, setPlaying] = useState(false);
  /** Selectable qualities reported by the manifest; empty for a single-bitrate source. */
  const [qualities, setQualities] = useState<QualityChoice[]>([]);
  /** `-1` = adaptive (ABR), otherwise the chosen `player.levels` index. */
  const [manualLevel, setManualLevel] = useState(-1);
  /** Level currently being played, for the "自动 (720p)" readout. */
  const [playingLevel, setPlayingLevel] = useState(-1);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (video === null) return undefined;

    setErrorMessage(null);
    setPlaying(false);
    setQualities([]);
    setManualLevel(-1);
    setPlayingLevel(-1);
    setQualityMenuOpen(false);
    playerRef.current = null;

    if (src === null) {
      setStatus('idle');
      return undefined;
    }

    setStatus('loading');
    let stopped = false;
    let native = false;
    let hls: { destroy: () => void } | undefined;

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      clearTimeout(startTimer);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onNativeError);
      hls?.destroy();
      if (native) {
        video.removeAttribute('src');
        video.load();
      }
    };

    const fail = (message: string): void => {
      if (stopped) return;
      stop();
      setStatus('error');
      setErrorMessage(message);
      setPlaying(false);
    };

    const startTimer = setTimeout(() => {
      fail(`拉流超时（${START_TIMEOUT_MS / 1000} 秒内没有收到直播数据）`);
    }, START_TIMEOUT_MS);

    const onNativeError = (): void => fail('浏览器无法解码该直播流');
    const onCanPlay = (): void => {
      clearTimeout(startTimer);
      setStatus('ready');
    };
    const onPlaying = (): void => {
      onCanPlay();
      setPlaying(true);
    };
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('error', onNativeError);
    const autoplay = (): void => {
      if (stopped) return;
      void video.play().catch(() => {
        // If autoplay is blocked, the play button remains available.
      });
    };

    void (async () => {
      try {
        const mod = await import('hls.js');
        const Hls = mod.default;
        if (stopped) return;

        if (!Hls.isSupported()) {
          // No MSE: only a browser with native HLS can still play this.
          if (video.canPlayType('application/vnd.apple.mpegurl') !== '') {
            native = true;
            video.src = src;
            autoplay();
            return;
          }
          fail('当前浏览器不支持 HLS 播放（缺少 MSE 支持）');
          return;
        }

        const player = new Hls({
          // Conservative buffer for LAN servers: fast start, bounded memory.
          maxBufferLength: 20,
          maxMaxBufferLength: 40,
          enableWorker: true,
          lowLatencyMode: false,
          // A dead source should surface quickly instead of retrying forever.
          manifestLoadingTimeOut: 12_000,
          manifestLoadingMaxRetry: 2,
          fragLoadingMaxRetry: 3,
        });
        hls = player;
        playerRef.current = player as unknown as typeof playerRef.current;
        player.on(Hls.Events.MANIFEST_PARSED, () => {
          // Report the real qualities instead of trusting the channel name: the
          // built-in lists label a 1080p master as "(720p)" and vice versa.
          const detected = collectQualityVariants(player.levels);
          setQualities(detected.choices);
          setPlayingLevel(player.currentLevel);
          onVariantsDetected?.({
            variants: detected.choices.map((choice) => choice.variant),
            hasSeparateAudio:
              Array.isArray(player.audioTracks) && player.audioTracks.length > 0,
          });
          autoplay();
        });
        player.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          setPlayingLevel(typeof data.level === 'number' ? data.level : player.currentLevel);
        });
        player.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) fail(describeHlsError(data));
        });
        player.loadSource(src);
        player.attachMedia(video);
      } catch {
        fail('播放器加载失败');
      }
    })();

    return stop;
    // `onVariantsDetected` is deliberately not a dependency: callers pass an
    // inline callback, and re-running this effect would tear down a live stream.
  }, [src]);

  /** Switch the preview to one quality, or back to adaptive bitrate. */
  const selectQuality = (levelIndex: number): void => {
    const player = playerRef.current;
    setQualityMenuOpen(false);
    setManualLevel(levelIndex);
    if (player === null) return;
    // `-1` restores ABR; anything else pins that level immediately.
    player.currentLevel = levelIndex;
  };

  const playingQuality = qualities.find((choice) => choice.levelIndex === playingLevel);
  const qualityLabel =
    manualLevel === -1
      ? playingQuality === undefined
        ? '自动'
        : `自动 ${playingQuality.variant.height}p`
      : `${qualities.find((choice) => choice.levelIndex === manualLevel)?.variant.height ?? '?'}p`;

  const togglePlay = (): void => {
    const video = videoRef.current;
    if (video === null) return;
    if (video.paused) {
      void video.play().catch(() => undefined);
    } else {
      video.pause();
    }
  };

  const hasSource = src !== null;
  const isLive = status === 'ready' && playing;

  return (
    <div
      className={cn(
        'relative w-full overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-strong)]',
        'bg-[var(--bg-video-stage)]',
        className,
      )}
      style={{ aspectRatio: '16 / 9' }}
    >
      <video
        ref={videoRef}
        muted={muted}
        playsInline
        controls={false}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onWaiting={() => {
          setPlaying(false);
          setStatus((current) => (current === 'ready' ? 'loading' : current));
        }}
        className="h-full w-full bg-black object-contain"
      />

      {/* Idle / placeholder ---------------------------------------- */}
      {!hasSource && !preparing && sourceError === undefined ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <span className="grid h-12 w-12 place-items-center rounded-full border border-white/15 bg-white/5 text-white/60">
            <Play size={20} />
          </span>
          <div className="text-[12px] text-white/70">{placeholder ?? '从下方频道网格中选择一个频道开始预览'}</div>
        </div>
      ) : null}

      {/* Loading ---------------------------------------------------- */}
      {preparing || (hasSource && status === 'loading') ? (
        <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/40">
          <Loader2 size={22} className="animate-[sf-spin_0.8s_linear_infinite] text-white/80" />
          <p className="text-[11px] text-white/60">正在拉流…</p>
        </div>
      ) : null}

      {/* Error ------------------------------------------------------ */}
      {sourceError !== undefined || status === 'error' ? (
        <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 px-6 text-center">
          <CircleAlert size={22} className="text-[var(--status-recording)]" />
          <p className="text-[12px] text-white/85">{sourceError ?? errorMessage ?? '播放失败'}</p>
          <p className="max-w-[360px] text-[10px] leading-relaxed text-white/45">
            该频道当前无法播放，可尝试其他频道或稍后重试。
          </p>
        </div>
      ) : null}

      {/* Overlay bar ------------------------------------------------ */}
      {hasSource ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-1.5 bg-gradient-to-t from-black/85 via-black/40 to-transparent px-3 pb-2.5 pt-10">
          {overlay !== undefined && status !== 'error' ? (
            <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">{overlay}</div>
          ) : null}
          <div className="flex items-end justify-between gap-3">
            <div className="flex min-w-0 items-center gap-1.5">
              {isLive ? (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-recording)] sf-recording-dot"
                  aria-hidden
                />
              ) : null}
              <span className="truncate text-[12px] font-medium text-white">{title ?? '直播预览'}</span>
            </div>

            <div className="pointer-events-auto flex shrink-0 items-center gap-0.5">
              {/* Quality switcher — only when the manifest really offers choices. */}
              {qualities.length >= 2 ? (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setQualityMenuOpen((open) => !open)}
                    aria-label="切换预览画质"
                    aria-expanded={qualityMenuOpen}
                    className="flex h-7 items-center gap-1 rounded-[var(--radius-xs)] px-1.5 text-[10.5px] font-medium text-white/85 transition-colors hover:bg-white/15 hover:text-white"
                  >
                    <Settings2 size={12} />
                    {qualityLabel}
                  </button>
                  {qualityMenuOpen ? (
                    <ul
                      role="menu"
                      aria-label="预览画质"
                      className="absolute bottom-8 right-0 z-20 w-[180px] overflow-hidden rounded-[var(--radius-sm)] border border-white/15 bg-black/85 py-1 backdrop-blur"
                    >
                      <li>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={manualLevel === -1}
                          onClick={() => selectQuality(-1)}
                          className={cn(
                            'flex w-full items-center justify-between px-2.5 py-1 text-left text-[11px] transition-colors hover:bg-white/15',
                            manualLevel === -1 ? 'text-[var(--accent-primary)]' : 'text-white/85',
                          )}
                        >
                          自动
                          <span className="text-[10px] text-white/45">ABR</span>
                        </button>
                      </li>
                      {qualities.map((choice) => (
                        <li key={choice.variant.id}>
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={manualLevel === choice.levelIndex}
                            onClick={() => selectQuality(choice.levelIndex)}
                            className={cn(
                              'flex w-full items-center justify-between gap-2 px-2.5 py-1 text-left text-[11px] transition-colors hover:bg-white/15',
                              manualLevel === choice.levelIndex
                                ? 'text-[var(--accent-primary)]'
                                : 'text-white/85',
                            )}
                          >
                            <span className="truncate">
                              {choice.variant.height !== null ? `${choice.variant.height}p` : choice.variant.label}
                            </span>
                            <span className="shrink-0 tabular-nums text-[10px] text-white/45">
                              {formatLevelBitrate(choice.variant.bandwidth ?? undefined) ??
                                choice.variant.resolution ??
                                ''}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
              <button
                type="button"
                onClick={togglePlay}
                disabled={status === 'error'}
                aria-label={playing ? '暂停' : '播放'}
                className="grid h-7 w-7 place-items-center rounded-[var(--radius-xs)] text-white/80 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-40"
              >
                {playing ? <Pause size={14} /> : <Play size={14} />}
              </button>
              <button
                type="button"
                onClick={() => setMuted((value) => !value)}
                aria-label={muted ? '取消静音' : '静音'}
                className="grid h-7 w-7 place-items-center rounded-[var(--radius-xs)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
              >
                {muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Corner status chip — only while frames are really playing --- */}
      {isLive ? (
        <div className="pointer-events-none absolute right-2 top-2">
          <Badge tone="recording" className="!bg-black/60 !text-[var(--status-recording)] backdrop-blur">
            <span className="h-1.5 w-1.5 rounded-full bg-current sf-recording-dot" aria-hidden />
            LIVE
          </Badge>
        </div>
      ) : null}
    </div>
  );
}
