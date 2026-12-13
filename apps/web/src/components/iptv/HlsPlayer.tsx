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
import { CircleAlert, Loader2, Pause, Play, Volume2, VolumeX } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/Badge';

export interface HlsPlayerProps {
  /** Relay URL of the selected channel; `null` clears the stage. */
  src: string | null;
  /** Display name (channel title). */
  title?: string;
  /** Rendered above the title bar, inside the video overlay. */
  overlay?: React.ReactNode;
  /** Shown before any channel is chosen. */
  placeholder?: React.ReactNode;
  className?: string;
}

type PlayerStatus = 'idle' | 'loading' | 'ready' | 'error';

/** How long a manifest may take before the stage reports a stall. */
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

export function HlsPlayer({ src, title, overlay, placeholder, className }: HlsPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<{ destroy: () => void } | null>(null);

  const [status, setStatus] = useState<PlayerStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (video === null) return undefined;

    // Tear down the previous stream before attaching a new one.
    hlsRef.current?.destroy();
    hlsRef.current = null;
    setErrorMessage(null);
    setPlaying(false);

    if (src === null) {
      setStatus('idle');
      video.removeAttribute('src');
      video.load();
      return undefined;
    }

    setStatus('loading');
    let cancelled = false;
    let startTimer: ReturnType<typeof setTimeout> | null = null;
    /** Details key of the network error hls.js already retried once for. */
    let retriedNetwork: string | null = null;

    const clearStartTimer = (): void => {
      if (startTimer !== null) {
        clearTimeout(startTimer);
        startTimer = null;
      }
    };

    const fail = (message: string): void => {
      if (cancelled) return;
      clearStartTimer();
      setStatus('error');
      setErrorMessage(message);
      setPlaying(false);
      hlsRef.current?.destroy();
      hlsRef.current = null;
    };

    // A manifest that never arrives must not leave the stage "loading" forever.
    startTimer = setTimeout(() => {
      fail(`拉流超时（${START_TIMEOUT_MS / 1000} 秒内没有收到直播数据）`);
    }, START_TIMEOUT_MS);

    const onNativeError = (): void => fail('浏览器无法解码该直播流');

    const startNative = (): void => {
      // Safari / iOS has native HLS; Chromium does not.
      video.src = src;
      void video
        .play()
        .then(() => {
          if (!cancelled) {
            clearStartTimer();
            setStatus('ready');
            setPlaying(true);
          }
        })
        .catch(() => {
          // Autoplay policy may block us; the play button is the fallback.
          if (!cancelled) clearStartTimer();
        });
    };

    void (async () => {
      try {
        const mod = await import('hls.js');
        const Hls = mod.default;
        if (cancelled) return;

        if (!Hls.isSupported()) {
          // No MSE: only a browser with native HLS can still play this.
          if (video.canPlayType('application/vnd.apple.mpegurl') !== '') {
            video.addEventListener('error', onNativeError, { once: true });
            startNative();
            return;
          }
          fail('当前浏览器不支持 HLS 播放（缺少 MSE 支持）');
          return;
        }

        const hls = new Hls({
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
        hlsRef.current = hls;

        let recoveredMedia = false;

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (cancelled) return;
          clearStartTimer();
          setStatus('ready');
          void video.play().catch(() => {
            /* autoplay policy: the play button is the fallback */
          });
        });

        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (cancelled || !data.fatal) return;

          // One recovery attempt for a decoder hiccup; everything else fails.
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recoveredMedia) {
            recoveredMedia = true;
            hls.recoverMediaError();
            return;
          }

          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            // Let hls.js retry each distinct network failure once, then report it.
            const key = `${data.details ?? 'unknown'}:${data.response?.code ?? ''}`;
            if (retriedNetwork !== key) {
              retriedNetwork = key;
              hls.startLoad();
              return;
            }
          }

          fail(describeHlsError(data));
        });

        hls.loadSource(src);
        hls.attachMedia(video);
        video.addEventListener('error', onNativeError, { once: true });
      } catch {
        fail('播放器加载失败');
      }
    })();

    return () => {
      cancelled = true;
      clearStartTimer();
      video.removeEventListener('error', onNativeError);
      hlsRef.current?.destroy();
      hlsRef.current = null;
    };
  }, [src]);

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
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onWaiting={() => setStatus((current) => (current === 'ready' ? 'loading' : current))}
        onPlaying={() => {
          setStatus('ready');
          setPlaying(true);
        }}
        className="h-full w-full bg-black object-contain"
      />

      {/* Idle / placeholder ---------------------------------------- */}
      {!hasSource ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <span className="grid h-12 w-12 place-items-center rounded-full border border-white/15 bg-white/5 text-white/60">
            <Play size={20} />
          </span>
          <div className="text-[12px] text-white/70">{placeholder ?? '从下方频道网格中选择一个频道开始预览'}</div>
        </div>
      ) : null}

      {/* Loading ---------------------------------------------------- */}
      {hasSource && status === 'loading' ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/40">
          <Loader2 size={22} className="animate-[sf-spin_0.8s_linear_infinite] text-white/80" />
          <p className="text-[11px] text-white/60">正在拉流…</p>
        </div>
      ) : null}

      {/* Error ------------------------------------------------------ */}
      {status === 'error' ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 px-6 text-center">
          <CircleAlert size={22} className="text-[var(--status-recording)]" />
          <p className="text-[12px] text-white/85">{errorMessage ?? '播放失败'}</p>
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
