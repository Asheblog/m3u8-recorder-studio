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
import { ChevronDown, CircleAlert, Loader2, Pause, Play, Volume2, VolumeX } from 'lucide-react';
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
   * Live average bitrate of what is playing right now, kbps.
   *
   * Emitted from segment sizes the player already downloaded, so it costs no
   * extra traffic; `null` means "nothing measurable yet". Both callbacks are
   * held in refs internally, so passing a fresh arrow function every render can
   * never restart the player.
   */
  onLiveBitrateChange?: (bitrateKbps: number | null) => void;
  /**
   * The bitrate worth remembering for the *channel* (not the current level).
   *
   * Fired at most twice per session: once as soon as a real figure exists, and
   * once more only if a later sample moved by 10% or more.
   */
  onChannelBitrateDetected?: (bitrateKbps: number) => void;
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

/* -------------------------------------------------------------------------- */
/* Live bitrate measurement                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Same plausibility window the server uses, so a broken manifest cannot make the
 * UI claim "900 Gbps" and cannot make a display-only readout read `0 kbps`.
 */
const MIN_BITRATE_KBPS = 16;
const MAX_BITRATE_KBPS = 200_000;
/** A live chunk longer than this is not a live chunk; the estimate is noise. */
const MAX_SAMPLE_DURATION_SEC = 600;
/** Below this a "segment" is a stub (an empty init response), not media. */
const MIN_SAMPLE_BYTES = 512;
/** Sliding window: enough to smooth ABR noise, short enough to react. */
const MAX_BITRATE_SAMPLES = 5;

function clampBitrateKbps(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const kbps = Math.round(value);
  if (kbps < MIN_BITRATE_KBPS || kbps > MAX_BITRATE_KBPS) return null;
  return kbps;
}

/**
 * Average kbps of a set of downloaded segments.
 *
 * Summing both sides before dividing (rather than averaging per-segment rates)
 * keeps a short segment — an ABR probe, or the tail of a live window — from
 * skewing the figure.
 */
export function computeAverageBitrateKbps(
  samples: ReadonlyArray<{ bytes: number; duration: number }>,
): number | null {
  let bytes = 0;
  let seconds = 0;
  for (const sample of samples) {
    if (!Number.isFinite(sample.bytes) || sample.bytes < MIN_SAMPLE_BYTES) continue;
    if (
      !Number.isFinite(sample.duration) ||
      sample.duration <= 0 ||
      sample.duration > MAX_SAMPLE_DURATION_SEC
    ) {
      continue;
    }
    bytes += sample.bytes;
    seconds += sample.duration;
  }
  if (seconds <= 0) return null;
  return clampBitrateKbps((bytes * 8) / (seconds * 1000));
}

/**
 * Declared bitrate of one hls.js level, in kbps.
 *
 * `attrs['AVERAGE-BANDWIDTH']` is what the broadcaster actually averages, while
 * `level.bitrate` mirrors the peak `BANDWIDTH`; prefer the former when present,
 * exactly like the server's manifest parser does.
 */
export function levelBitrateKbps(
  level: { bitrate?: number; attrs?: Record<string, string | undefined> } | undefined,
): number | null {
  if (level === undefined) return null;
  const averageRaw = level.attrs?.['AVERAGE-BANDWIDTH'];
  const average = averageRaw === undefined ? NaN : Number(averageRaw);
  if (Number.isFinite(average) && average > 0) {
    const kbps = clampBitrateKbps(average / 1000);
    if (kbps !== null) return kbps;
  }
  if (typeof level.bitrate !== 'number' || !Number.isFinite(level.bitrate) || level.bitrate <= 0) {
    return null;
  }
  return clampBitrateKbps(level.bitrate / 1000);
}

/**
 * Describe hls.js levels for the preview switcher. Recording uses the server's
 * probe instead because the playback and recording engines can see different levels.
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
  const hasKnownHeight = levels.some((level) => (level.height ?? 0) > 0);
  levels.forEach((level, levelIndex) => {
    const height = typeof level.height === 'number' && level.height > 0 ? level.height : null;
    const width = typeof level.width === 'number' && level.width > 0 ? level.width : null;
    if (height === null && hasKnownHeight) return;
    const resolution = width !== null && height !== null ? `${width}x${height}` : null;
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
    if (height === null && bitrate === null) return;
    const parts: string[] = [];
    if (height !== null) parts.push(height >= 2000 ? `4K (${height}p)` : `${height}p`);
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
  onLiveBitrateChange,
  onChannelBitrateDetected,
  className,
}: HlsPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  /** Live hls.js instance, needed by the quality switcher below. */
  const playerRef = useRef<{ currentLevel: number } | null>(null);
  /**
   * Callbacks live in refs so `[src]` can stay the only effect dependency.
   * Depending on the props directly would tear down and rebuild the HLS session
   * every time the parent re-renders with a new inline arrow function.
   */
  const onLiveBitrateChangeRef = useRef(onLiveBitrateChange);
  const onChannelBitrateDetectedRef = useRef(onChannelBitrateDetected);
  onLiveBitrateChangeRef.current = onLiveBitrateChange;
  onChannelBitrateDetectedRef.current = onChannelBitrateDetected;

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

  useEffect(() => {
    const video = videoRef.current;
    if (video === null) return undefined;

    setErrorMessage(null);
    setPlaying(false);
    setQualities([]);
    setManualLevel(-1);
    setPlayingLevel(-1);
    playerRef.current = null;
    // A new channel has no measurement yet; a stale figure from the previous
    // stream would be displayed as if it belonged to this one.
    onLiveBitrateChangeRef.current?.(null);

    if (src === null) {
      setStatus('idle');
      return undefined;
    }

    setStatus('loading');
    let stopped = false;
    let native = false;
    let hls: { destroy: () => void } | undefined;

    /** Segments downloaded in this session, for the rolling average. */
    const samples: Array<{ bytes: number; duration: number }> = [];
    /** Multi-variant masters report the top level's declared rate once. */
    let multiVariantMaster = false;
    /** 0 = nothing reported yet, 1 = first figure sent, 2 = final figure sent. */
    let reportedCount = 0;
    let lastReportedKbps: number | null = null;

    const reportChannelBitrate = (kbps: number): void => {
      lastReportedKbps = kbps;
      reportedCount += 1;
      onChannelBitrateDetectedRef.current?.(kbps);
    };

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      playerRef.current = null;
      clearTimeout(startTimer);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onNativeError);
      hls?.destroy();
      onLiveBitrateChangeRef.current?.(null);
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

          // A master that really offers choices already answers "how fast is
          // this channel" in its manifest: record the top level once, so a user
          // who later pins 480p does not shrink the channel's stored bitrate.
          if (detected.choices.length >= 2) {
            multiVariantMaster = true;
            for (const choice of detected.choices) {
              const topKbps = levelBitrateKbps(player.levels[choice.levelIndex]);
              if (topKbps !== null) {
                reportChannelBitrate(topKbps);
                break;
              }
            }
          }

          // Seed the readout immediately: waiting for the first segment would
          // leave the chip blank for several seconds on a slow manifest.
          const activeIndex = player.currentLevel >= 0 ? player.currentLevel : player.firstLevel;
          const seed = levelBitrateKbps(player.levels[activeIndex]);
          if (seed !== null) onLiveBitrateChangeRef.current?.(seed);

          autoplay();
        });
        player.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          const nextLevel = typeof data.level === 'number' ? data.level : player.currentLevel;
          setPlayingLevel(nextLevel);
          // A level change invalidates the window: mixing 480p and 1080p
          // segments would report a rate no level actually delivers.
          samples.length = 0;
          const switched = levelBitrateKbps(player.levels[nextLevel]);
          if (switched !== null) onLiveBitrateChangeRef.current?.(switched);
        });
        player.on(Hls.Events.FRAG_LOADED, (_event, data) => {
          if (stopped) return;
          // Only main-playlist media counts: an init segment carries no frames
          // and an audio track would halve the measured video rate.
          if (data.frag.type !== 'main') return;
          if (data.frag.sn === 'initSegment') return;

          const duration = data.part?.duration ?? data.frag.duration;
          // `payload` is the bytes that actually arrived; `frag.byteLength` is
          // the manifest's declared size, which is absent on a live playlist that
          // omits `EXT-X-BYTERANGE`.
          const bytes = data.payload?.byteLength ?? data.frag.byteLength ?? 0;
          if (
            !Number.isFinite(duration) ||
            duration <= 0 ||
            duration > MAX_SAMPLE_DURATION_SEC ||
            !Number.isFinite(bytes) ||
            bytes < MIN_SAMPLE_BYTES
          ) {
            return;
          }

          samples.push({ bytes, duration });
          if (samples.length > MAX_BITRATE_SAMPLES) samples.shift();

          const average = computeAverageBitrateKbps(samples);
          if (average === null) return;
          onLiveBitrateChangeRef.current?.(average);

          // A single-variant stream declares nothing, so playback is the only
          // evidence. One figure is enough, plus one correction if the first
          // segment was an outlier (a CDN burst or a very short probe chunk).
          if (multiVariantMaster) return;
          if (reportedCount === 0) {
            reportChannelBitrate(average);
            return;
          }
          if (reportedCount === 1 && samples.length >= 3 && lastReportedKbps !== null) {
            const drift = Math.abs(average - lastReportedKbps) / lastReportedKbps;
            if (drift >= 0.1) reportChannelBitrate(average);
          }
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
  }, [src]);

  /** Switch the preview to one quality, or back to adaptive bitrate. */
  const selectQuality = (levelIndex: number): void => {
    const player = playerRef.current;
    setManualLevel(levelIndex);
    if (player === null) return;
    // `-1` restores ABR; anything else pins that level immediately.
    player.currentLevel = levelIndex;
  };

  const playingQuality = qualities.find((choice) => choice.levelIndex === playingLevel)?.variant;
  const playingLabel = playingQuality?.height == null ? playingQuality?.label : `${playingQuality.height}p`;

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
              {qualities.length >= 2 && status !== 'error' ? (
                <div className="relative">
                  <select
                    value={manualLevel}
                    onChange={(event) => selectQuality(Number(event.target.value))}
                    aria-label="切换预览画质"
                    className="h-7 max-w-[min(35vw,10rem)] cursor-pointer appearance-none truncate rounded-[var(--radius-xs)] bg-transparent pl-1.5 pr-5 text-[11px] font-medium text-white/85 [color-scheme:dark] hover:bg-white/15 focus-visible:outline-1 focus-visible:outline-white"
                  >
                    <option value={-1}>{playingLabel ? `自动 · ${playingLabel}` : '自动'}</option>
                    {qualities.map(({ levelIndex, variant }) => (
                      <option key={variant.id} value={levelIndex}>{variant.label}</option>
                    ))}
                  </select>
                  <ChevronDown aria-hidden size={12} className="pointer-events-none absolute right-1 top-2 text-white/80" />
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
