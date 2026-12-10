/**
 * `HlsPlayer` — the 16:9 preview stage for an IPTV channel.
 *
 * hls.js is loaded lazily (dynamic `import`) so the ~180kB player never lands in
 * the initial bundle for users who only record. Native HLS (Safari, and the
 * Electron shell when built with the codec) is preferred when available.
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
  /** Stream URL of the selected channel; `null` clears the stage. */
  src: string | null;
  /** Display name (channel title). */
  title?: string;
  /** Rendered bottom-left over the video, next to the name. */
  overlay?: React.ReactNode;
  /** Shown before any channel is chosen. */
  placeholder?: React.ReactNode;
  className?: string;
}

type PlayerStatus = 'idle' | 'loading' | 'ready' | 'error';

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

    const nativeHls = video.canPlayType('application/vnd.apple.mpegurl') !== '';

    if (nativeHls) {
      // Safari / Electron-with-codecs: let the platform handle it.
      video.src = src;
      void video
        .play()
        .then(() => {
          if (!cancelled) {
            setStatus('ready');
            setPlaying(true);
          }
        })
        .catch(() => {
          if (!cancelled) setStatus('ready'); // autoplay blocked, user presses play
        });
      return () => {
        cancelled = true;
        video.removeAttribute('src');
        video.load();
      };
    }

    // Chromium: dynamic import keeps hls.js out of the main chunk.
    void (async () => {
      try {
        const mod = await import('hls.js');
        const Hls = mod.default;
        if (cancelled) return;

        if (!Hls.isSupported()) {
          setStatus('error');
          setErrorMessage('当前浏览器不支持 HLS 播放');
          return;
        }

        const hls = new Hls({
          // Conservative buffer for LAN servers: fast start, bounded memory.
          maxBufferLength: 20,
          maxMaxBufferLength: 40,
          enableWorker: true,
          lowLatencyMode: false,
        });
        hlsRef.current = hls;

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (cancelled) return;
          setStatus('ready');
          void video.play().catch(() => {
            /* autoplay policy: the play button is the fallback */
          });
        });

        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (cancelled) return;
          if (data.fatal) {
            setStatus('error');
            setErrorMessage(
              data.type === Hls.ErrorTypes.NETWORK_ERROR
                ? '无法拉取直播流（可能是鉴权、跨域或源站不可达）'
                : '直播流解析失败，可能不是有效的 HLS 地址',
            );
            hls.destroy();
            hlsRef.current = null;
          }
        });

        hls.loadSource(src);
        hls.attachMedia(video);
      } catch {
        if (!cancelled) {
          setStatus('error');
          setErrorMessage('播放器加载失败');
        }
      }
    })();

    return () => {
      cancelled = true;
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
        onPlaying={() => setStatus('ready')}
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
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/70 px-6 text-center">
          <CircleAlert size={22} className="text-[var(--status-recording)]" />
          <p className="text-[12px] text-white/80">{errorMessage ?? '播放失败'}</p>
          <p className="max-w-[360px] text-[10px] leading-relaxed text-white/45">
            频道地址需要通过服务器侧代理访问，或该源站已失效。
          </p>
        </div>
      ) : null}

      {/* Overlay bar ------------------------------------------------ */}
      {hasSource ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between gap-3 bg-gradient-to-t from-black/80 via-black/35 to-transparent px-3 pb-2.5 pt-8">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-recording)] sf-recording-dot" aria-hidden />
              <span className="truncate text-[12px] font-medium text-white">{title ?? '直播预览'}</span>
            </div>
            {overlay !== undefined ? <div className="mt-1 flex items-center gap-1.5">{overlay}</div> : null}
          </div>

          <div className="pointer-events-auto flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={togglePlay}
              aria-label={playing ? '暂停' : '播放'}
              className="grid h-7 w-7 place-items-center rounded-[var(--radius-xs)] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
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
      ) : null}

      {/* Corner status chip ---------------------------------------- */}
      {hasSource && status === 'ready' ? (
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
