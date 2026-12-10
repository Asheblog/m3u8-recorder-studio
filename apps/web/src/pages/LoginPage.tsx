/**
 * `LoginPage` — the two-panel authentication screen (`/login`).
 *
 * Desktop (≥1024px): marketing/identity panel on the left, form card on the
 * right. The left panel is a deep "space" gradient in both themes (the same
 * `--bg-video-stage` family) so the brand reads consistently.
 *
 * Mobile: the identity panel collapses to a compact header; the form fills the
 * viewport, with 44px tap targets and the theme toggle in the top-right corner.
 *
 * Desktop client: a direct-connect server URL field appears above the form and is
 * validated/probed through `window.streamForgeDesktop` before the login attempt.
 * Web: a slim banner points the user at the Windows client instead.
 */

import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  CircleAlert,
  Download,
  Eye,
  EyeOff,
  Lock,
  MonitorDown,
  Server,
  ShieldCheck,
  User,
  Wifi,
  Zap,
} from 'lucide-react';
import { LoginRequestSchema, RegisterRequestSchema } from '@m3u8-studio/shared';

import { cn } from '@/lib/utils';
import { useAuthStore } from '@/stores/authStore';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Form';
import { ThemeToggle } from '@/components/ThemeToggle';
import {
  desktopFiles,
  desktopServers,
  isDesktop,
  refreshDesktopBootstrap,
  type HealthProbeResult,
} from '@/lib/desktopBridge';
import { getRuntimeServer } from '@/lib/runtimeConfig';

type Mode = 'login' | 'register';

const FEATURES = [
  { icon: Zap, title: '实时任务终端', text: 'WebSocket 增量推送 ANSI 彩色日志，1000 行环形缓冲' },
  { icon: ShieldCheck, title: '一次性签名下载', text: '下载票据短时有效，JWT 永不进入 URL 与访问日志' },
  { icon: MonitorDown, title: 'Windows 桌面直连', text: '多服务器配置、DPAPI 凭据加密、本地播放器增强' },
] as const;

export function LoginPage(): React.JSX.Element {
  const navigate = useNavigate();
  const desktop = isDesktop();

  const login = useAuthStore((state) => state.login);
  const register = useAuthStore((state) => state.register);
  const status = useAuthStore((state) => state.status);
  const storeError = useAuthStore((state) => state.error);
  const pendingApproval = useAuthStore((state) => state.pendingApproval);

  const [mode, setMode] = useState<Mode>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Desktop-only server configuration.
  const [serverUrl, setServerUrl] = useState('');
  const [serverProbe, setServerProbe] = useState<HealthProbeResult | null>(null);
  const [probing, setProbing] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    void (async () => {
      const profile = await desktopServers.getActive();
      setServerUrl(profile?.baseUrl ?? getRuntimeServer().baseUrl);
    })();
  }, [desktop]);

  useEffect(() => {
    document.title = mode === 'login' ? '登录 · StreamForge Studio' : '注册 · StreamForge Studio';
  }, [mode]);

  const busy = status === 'loading';

  const probeServer = async (): Promise<void> => {
    if (serverUrl.trim() === '') {
      setFormError('请填写服务器地址');
      return;
    }
    setProbing(true);
    setFormError(null);
    try {
      const validation = await desktopServers.validateUrl(serverUrl.trim());
      if (!validation.ok) {
        setServerProbe(null);
        setFormError(validation.error);
        return;
      }
      const result = await desktopServers.probe(validation.baseUrl);
      setServerProbe(result);
      if (result === null) {
        setFormError('无法探测该服务器');
      } else if (!result.ok) {
        setFormError(result.error ?? '服务器不可达');
      }
    } finally {
      setProbing(false);
    }
  };

  /** Persist the typed server URL as the active profile before logging in. */
  const ensureServer = async (): Promise<boolean> => {
    if (!desktop) return true;
    const trimmed = serverUrl.trim();
    if (trimmed === '') {
      setFormError('请先填写服务器地址');
      return false;
    }
    try {
      const servers = await desktopServers.list();
      const match = servers.find((server) => server.baseUrl.replace(/\/+$/, '') === trimmed.replace(/\/+$/, ''));
      if (match !== undefined) {
        await desktopServers.activate(match.id);
      } else {
        const created = await desktopServers.add({ name: new URL(trimmed).host, baseUrl: trimmed });
        await desktopServers.activate(created.id);
      }
      await refreshDesktopBootstrap();
      return true;
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '服务器配置失败');
      return false;
    }
  };

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setFormError(null);

    if (mode === 'login') {
      const parsed = LoginRequestSchema.safeParse({ username: username.trim(), password });
      if (!parsed.success) {
        setFormError(parsed.error.issues[0]?.message ?? '请填写用户名和密码');
        return;
      }
      if (!(await ensureServer())) return;
      try {
        await login(parsed.data.username, parsed.data.password);
        navigate('/', { replace: true });
      } catch {
        /* message lands in the store and renders below */
      }
      return;
    }

    const parsed = RegisterRequestSchema.safeParse({
      username: username.trim(),
      password,
      ...(email.trim() === '' ? {} : { email: email.trim() }),
      ...(inviteCode.trim() === '' ? {} : { inviteCode: inviteCode.trim() }),
    });
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? '请检查注册信息');
      return;
    }
    if (!(await ensureServer())) return;
    try {
      const result = await register(parsed.data);
      if (!result.pending) navigate('/', { replace: true });
    } catch {
      /* store error renders below */
    }
  };

  const errorMessage = formError ?? storeError;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-canvas)]">
      {/* Mobile / web top bar ---------------------------------------- */}
      <div className="flex shrink-0 items-center gap-2 px-3 py-2.5">
        <span
          className="grid h-7 w-7 place-items-center rounded-[9px]"
          style={{ background: 'var(--accent-gradient)' }}
          aria-hidden
        >
          <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 text-white" fill="none">
            <path d="M12 3.5 21 20H3L12 3.5Z" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
            <circle cx="12" cy="15" r="2.1" fill="currentColor" />
          </svg>
        </span>
        <span className="text-[12px] font-semibold text-[var(--text-primary)]">StreamForge Studio</span>
        <div className="ml-auto">
          <ThemeToggle />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* Identity panel ------------------------------------------- */}
        <aside
          className={cn(
            'relative hidden overflow-hidden lg:flex lg:w-[46%] lg:flex-col lg:justify-between',
            'px-10 py-12',
          )}
          style={{
            backgroundColor: 'var(--bg-video-stage)',
            // Deliberate deep-space panel: identical in both themes so the brand
            // block never loses contrast.
            backgroundImage:
              'radial-gradient(120% 90% at 12% 8%, rgb(109 139 255 / 0.28), transparent 60%), radial-gradient(90% 80% at 92% 96%, rgb(79 209 197 / 0.2), transparent 62%)',
          }}
        >
          <div>
            <div className="flex items-center gap-2.5">
              <span
                className="grid h-10 w-10 place-items-center rounded-[12px] shadow-[var(--shadow-md)]"
                style={{ background: 'var(--accent-gradient)' }}
                aria-hidden
              >
                <svg viewBox="0 0 24 24" className="h-5 w-5 text-white" fill="none">
                  <path d="M12 3.5 21 20H3L12 3.5Z" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
                  <circle cx="12" cy="15" r="2.1" fill="currentColor" />
                </svg>
              </span>
              <div>
                <p className="text-[15px] font-semibold leading-tight text-white">StreamForge Studio</p>
                <p className="text-[10px] font-medium uppercase tracking-[0.14em] text-white/50">
                  M3U8 Recording Console
                </p>
              </div>
            </div>

            <h1 className="mt-12 max-w-[440px] text-[30px] font-semibold leading-[1.2] tracking-[-0.02em] text-white">
              把每一场直播
              <br />
              <span style={{ background: 'var(--accent-gradient)', WebkitBackgroundClip: 'text', color: 'transparent' }}>
                完整留在本地
              </span>
            </h1>
            <p className="mt-3 max-w-[400px] text-[13px] leading-relaxed text-white/60">
              多任务并发录制、IPTV 频道预览、一次性签名下载与细粒度配额管理，全部集中在一个控制台里。
            </p>

            <ul className="mt-8 flex flex-col gap-3">
              {FEATURES.map((feature) => {
                const Icon = feature.icon;
                return (
                  <li key={feature.title} className="flex items-start gap-2.5">
                    <span className="mt-[1px] grid h-7 w-7 shrink-0 place-items-center rounded-[8px] border border-white/12 bg-white/6 text-white/80">
                      <Icon size={13} />
                    </span>
                    <div>
                      <p className="text-[12px] font-medium text-white/85">{feature.title}</p>
                      <p className="mt-0.5 max-w-[340px] text-[11px] leading-relaxed text-white/45">
                        {feature.text}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>

          <p className="text-[10px] text-white/35">
            StreamForge Studio · 自托管 · 数据不出内网
          </p>
        </aside>

        {/* Form panel ----------------------------------------------- */}
        <main className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-4 py-6">
          <div className="w-full max-w-[380px]">
            {/* Desktop client vs web banner ------------------------ */}
            {desktop ? (
              <div className="mb-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="mb-1.5 flex items-center gap-1.5">
                  <Server size={12} className="text-[var(--accent-primary)]" />
                  <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
                    直连服务器
                  </span>
                </div>
                <div className="flex gap-1.5">
                  <Input
                    value={serverUrl}
                    onChange={(event) => {
                      setServerUrl(event.target.value);
                      setServerProbe(null);
                      setFormError(null);
                    }}
                    onBlur={() => {
                      if (serverUrl.trim() !== '') void probeServer();
                    }}
                    placeholder="http://192.168.1.9:3000"
                    mono
                    className="!h-8 !text-[12px]"
                    aria-label="服务器地址"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={probing}
                    onClick={() => void probeServer()}
                    icon={<Wifi size={12} />}
                  >
                    探测
                  </Button>
                </div>
                {serverProbe !== null ? (
                  <p
                    className={cn(
                      'mt-1.5 text-[10px]',
                      serverProbe.ok ? 'text-[var(--status-success)]' : 'text-[var(--status-recording)]',
                    )}
                  >
                    {serverProbe.ok
                      ? `连接正常 · ${serverProbe.latencyMs ?? '—'}ms · v${serverProbe.version ?? '未知'}${
                          serverProbe.engineAvailable === false ? ' · 服务端未检测到下载引擎' : ''
                        }`
                      : (serverProbe.error ?? '服务器不可达')}
                  </p>
                ) : null}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void desktopFiles.openExternal('https://github.com/asheblog/m3u8-recorder-studio/releases')}
                className="mb-3 flex w-full items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-left transition-colors hover:border-[var(--border-strong)]"
              >
                <Download size={13} className="shrink-0 text-[var(--accent-primary)]" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[11px] font-medium text-[var(--text-primary)]">
                    下载 Windows 桌面客户端
                  </span>
                  <span className="block truncate text-[10px] text-[var(--text-muted)]">
                    多服务器直连 · 本地播放器 · 托盘后台录制
                  </span>
                </span>
                <ArrowRight size={12} className="shrink-0 text-[var(--text-muted)]" />
              </button>
            )}

            {/* Card ------------------------------------------------- */}
            <div className="rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-md)]">
              <div className="mb-4">
                <h2 className="text-[16px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                  {mode === 'login' ? '登录控制台' : '创建账号'}
                </h2>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  {mode === 'login'
                    ? '使用管理员分配的账号登录'
                    : '注册后可能需要管理员审核通过才能登录'}
                </p>
              </div>

              {pendingApproval ? (
                <div className="mb-3 rounded-[var(--radius-sm)] border border-[var(--status-success)]/30 bg-[var(--status-success-soft)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--status-success)]">
                  注册成功，账号已进入审核队列。管理员通过后即可登录。
                </div>
              ) : null}

              {errorMessage !== null && !pendingApproval ? (
                <div className="mb-3 flex items-start gap-1.5 rounded-[var(--radius-sm)] border border-[var(--status-recording)]/30 bg-[var(--status-recording-soft)] px-2.5 py-2">
                  <CircleAlert size={12} className="mt-[2px] shrink-0 text-[var(--status-recording)]" />
                  <p className="text-[11px] leading-relaxed text-[var(--status-recording)]">{errorMessage}</p>
                </div>
              ) : null}

              <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3">
                <Field label="用户名" required htmlFor="sf-username">
                  <Input
                    id="sf-username"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    placeholder="请输入用户名"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    leading={<User size={13} />}
                    className="!h-9"
                  />
                </Field>

                <Field label="密码" required htmlFor="sf-password">
                  <Input
                    id="sf-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={mode === 'login' ? '请输入密码' : '至少 8 位字符'}
                    autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                    leading={<Lock size={13} />}
                    className="!h-9"
                    trailing={
                      <button
                        type="button"
                        onClick={() => setShowPassword((value) => !value)}
                        aria-label={showPassword ? '隐藏密码' : '显示密码'}
                        className="text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
                      >
                        {showPassword ? <EyeOff size={13} /> : <Eye size={13} />}
                      </button>
                    }
                  />
                </Field>

                {mode === 'register' ? (
                  <>
                    <Field label="邮箱（可选）" htmlFor="sf-email">
                      <Input
                        id="sf-email"
                        type="email"
                        value={email}
                        onChange={(event) => setEmail(event.target.value)}
                        placeholder="用于接收通知"
                        autoComplete="email"
                        className="!h-9"
                      />
                    </Field>
                    <Field label="邀请码（可选）" htmlFor="sf-invite">
                      <Input
                        id="sf-invite"
                        value={inviteCode}
                        onChange={(event) => setInviteCode(event.target.value)}
                        placeholder="如果管理员提供了邀请码"
                        maxLength={64}
                        className="!h-9"
                      />
                    </Field>
                  </>
                ) : null}

                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  block
                  loading={busy}
                  trailingIcon={<ArrowRight size={14} />}
                  className="mt-1"
                >
                  {mode === 'login' ? '登录' : '注册账号'}
                </Button>
              </form>

              <div className="mt-3 flex items-center justify-center gap-1 text-[11px] text-[var(--text-muted)]">
                <span>{mode === 'login' ? '还没有账号？' : '已有账号？'}</span>
                <button
                  type="button"
                  onClick={() => {
                    setMode((current) => (current === 'login' ? 'register' : 'login'));
                    setFormError(null);
                  }}
                  className="font-medium text-[var(--accent-primary)] hover:underline"
                >
                  {mode === 'login' ? '立即注册' : '返回登录'}
                </button>
              </div>
            </div>

            <p className="mt-3 text-center text-[10px] leading-relaxed text-[var(--text-muted)]">
              {desktop
                ? '登录凭据由 Windows DPAPI 加密后保存在本机，不会上传到任何第三方'
                : '在同一局域网内可直接访问服务器 IP:3000，无需公网暴露'}
            </p>
          </div>
        </main>
      </div>
    </div>
  );
}
