/**
 * `SourceRail` — the IPTV subscription-source navigator.
 *
 * Why this exists: the old source list rendered up to five 24px icon buttons
 * inline in every row (verify / restore / sync / edit / delete). Even while they
 * were `opacity-0` until hover they still reserved layout width, so inside a
 * 224px card the source name collapsed to a single character ("v…", "G…").
 *
 * The redesign gives the name all the room it needs and moves every per-source
 * operation into one `⋯` menu (plus a right-click menu, the Windows-native
 * habit). Only ONE 24px trigger lives in a row, so names stay fully readable.
 *
 *   ≥ 1024px   vertical rail card, independently scrollable
 *   < 1024px   horizontal pill strip + one menu for the active source
 *
 * The menu is portalled to `document.body` so a scrollable rail can never clip
 * it, and it clamps itself inside the viewport.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Layers,
  MoreHorizontal,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  Tv,
  X,
} from 'lucide-react';
import type { IptvSource } from '@m3u8-studio/shared';

import { cn } from '@/lib/utils';
import { IconButton } from '@/components/ui/Button';

/* -------------------------------------------------------------------------- */
/* Types                                                                     */
/* -------------------------------------------------------------------------- */

export interface SourceRailProps {
  sources: IptvSource[];
  selectedId: string | null;
  onSelect: (source: IptvSource | null) => void;
  /** Channel total across every source, shown on the "全部频道" row. */
  totalChannelCount: number;
  isPending?: boolean;
  isAdmin: boolean;
  userId: string | undefined;
  /** A sync is in flight for this source id. */
  refreshingId: string | null;
  /** A sweep or restore is running: per-source mutations are disabled. */
  busy?: boolean;
  onCreate: () => void;
  onRefresh: (id: string) => void;
  onEdit: (source: IptvSource) => void;
  onDelete: (source: IptvSource) => void;
  onVerify: (source: IptvSource) => void;
  onRestore: (source: IptvSource) => void;
}

type MenuAnchor = { source: IptvSource; x: number; y: number };

/* -------------------------------------------------------------------------- */
/* Row metadata                                                              */
/* -------------------------------------------------------------------------- */

/** Second line of a source row: counts, exclusions and sync state in one place. */
function sourceMeta(source: IptvSource): string {
  const parts: string[] = [`${source.channelCount ?? 0} 频道`];
  const excluded = source.disabledChannelCount ?? 0;
  if (excluded > 0) parts.push(`排除 ${excluded}`);
  if (!source.isEnabled) parts.push('已停用');
  else if (source.syncStatus === 'syncing') parts.push('同步中');
  else if (source.syncStatus === 'failed') parts.push('同步失败');
  return parts.join(' · ');
}

function isManageable(source: IptvSource, isAdmin: boolean, userId: string | undefined): boolean {
  return isAdmin || (userId !== undefined && source.userId === userId);
}

/* -------------------------------------------------------------------------- */
/* Action menu                                                               */
/* -------------------------------------------------------------------------- */

interface SourceActionMenuProps {
  anchor: MenuAnchor;
  isAdmin: boolean;
  busy: boolean;
  refreshingId: string | null;
  onClose: () => void;
  onVerify: (source: IptvSource) => void;
  onRefresh: (id: string) => void;
  onRestore: (source: IptvSource) => void;
  onEdit: (source: IptvSource) => void;
  onDelete: (source: IptvSource) => void;
}

const MENU_WIDTH = 214;
const MENU_MARGIN = 8;

function SourceActionMenu({
  anchor,
  isAdmin,
  busy,
  refreshingId,
  onClose,
  onVerify,
  onRefresh,
  onRestore,
  onEdit,
  onDelete,
}: SourceActionMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const { source } = anchor;
  const excluded = source.disabledChannelCount ?? 0;
  const offline = !source.isEnabled;
  const syncing = refreshingId === source.id || source.syncStatus === 'syncing';

  // Keep the menu inside the viewport (jsdom reports zeros, which is harmless:
  // the fallback position is simply near the anchor).
  const position = useMemo(() => {
    const viewportWidth = typeof window === 'undefined' ? 0 : window.innerWidth;
    const viewportHeight = typeof window === 'undefined' ? 0 : window.innerHeight;
    const left =
      viewportWidth > 0
        ? Math.max(MENU_MARGIN, Math.min(anchor.x, viewportWidth - MENU_WIDTH - MENU_MARGIN))
        : Math.max(MENU_MARGIN, anchor.x);
    const top = viewportHeight > 0 ? Math.max(MENU_MARGIN, Math.min(anchor.y, viewportHeight - 260)) : Math.max(MENU_MARGIN, anchor.y);
    return { left, top };
  }, [anchor.x, anchor.y]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (target !== null && menuRef.current?.contains(target) === true) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onClose);
    // Capture-phase scroll: any scrolling ancestor invalidates the anchor.
    window.addEventListener('scroll', onClose, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
    };
  }, [onClose]);

  const run = (action: () => void): void => {
    onClose();
    action();
  };

  const item =
    'flex w-full items-center gap-2 rounded-[var(--radius-xs)] px-2 py-[7px] text-left text-[12px] ' +
    'text-[var(--text-secondary)] transition-colors hover:bg-[var(--status-neutral-soft)] ' +
    'hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-40';

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={`订阅源操作 · ${source.name}`}
      className={cn(
        'sf-animate-in fixed w-[214px] rounded-[var(--radius-md)] border border-[var(--border-strong)]',
        'bg-[var(--bg-elevated)] p-1 shadow-[var(--shadow-lg)]',
      )}
      style={{ left: position.left, top: position.top, zIndex: 'var(--z-dropdown)' }}
    >
      <p className="truncate px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
        {source.name}
      </p>

      <button
        type="button"
        role="menuitem"
        disabled={offline || busy}
        onClick={() => run(() => onVerify(source))}
        className={item}
      >
        <ShieldCheck size={13} className="shrink-0" aria-hidden />
        验证频道可用性
      </button>

      <button
        type="button"
        role="menuitem"
        disabled={offline || busy || refreshingId !== null}
        onClick={() => run(() => onRefresh(source.id))}
        className={item}
      >
        <RefreshCw
          size={13}
          className={cn('shrink-0', syncing && 'animate-[sf-spin_0.8s_linear_infinite]')}
          aria-hidden
        />
        {syncing ? '正在同步频道…' : '重新同步频道'}
      </button>

      {excluded > 0 ? (
        <button
          type="button"
          role="menuitem"
          disabled={offline || busy}
          onClick={() => run(() => onRestore(source))}
          className={item}
        >
          <RotateCcw size={13} className="shrink-0" aria-hidden />
          恢复已排除频道（{excluded}）
        </button>
      ) : null}

      {isAdmin ? (
        <>
          <span className="my-1 block h-px bg-[var(--border-subtle)]" role="separator" />
          <button type="button" role="menuitem" onClick={() => run(() => onEdit(source))} className={item}>
            <Pencil size={13} className="shrink-0" aria-hidden />
            编辑订阅源
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => run(() => onDelete(source))}
            className={cn(item, 'hover:bg-[var(--status-recording-soft)] hover:text-[var(--status-recording)]')}
          >
            <Trash2 size={13} className="shrink-0" aria-hidden />
            删除订阅源
          </button>
        </>
      ) : null}

      {offline ? (
        <p className="px-2 pb-1 pt-1.5 text-[10px] leading-snug text-[var(--text-muted)]">
          该订阅源已停用，请先启用再同步或验源。
        </p>
      ) : null}
    </div>,
    document.body,
  );
}

/* -------------------------------------------------------------------------- */
/* Rail                                                                      */
/* -------------------------------------------------------------------------- */

/** Only render the local filter once the list is long enough to need it. */
const RAIL_SEARCH_THRESHOLD = 8;

export function SourceRail({
  sources,
  selectedId,
  onSelect,
  totalChannelCount,
  isPending = false,
  isAdmin,
  userId,
  refreshingId,
  busy = false,
  onCreate,
  onRefresh,
  onEdit,
  onDelete,
  onVerify,
  onRestore,
}: SourceRailProps): React.JSX.Element {
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [filter, setFilter] = useState('');

  const closeMenu = useCallback(() => setMenu(null), []);

  const visibleSources = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (needle === '') return sources;
    return sources.filter((source) => source.name.toLowerCase().includes(needle));
  }, [sources, filter]);

  const openMenuAt = useCallback((source: IptvSource, x: number, y: number) => {
    setMenu({ source, x, y });
  }, []);

  const activeSource = selectedId === null ? null : sources.find((source) => source.id === selectedId) ?? null;

  const openMenuFromButton = (source: IptvSource, element: HTMLElement): void => {
    const rect = element.getBoundingClientRect();
    openMenuAt(source, rect.right - MENU_WIDTH, rect.bottom + 4);
  };

  const renderRow = (source: IptvSource): React.JSX.Element => {
    const active = source.id === selectedId;
    const manageable = isManageable(source, isAdmin, userId);

    return (
      <div
        key={source.id}
        className={cn(
          'group relative flex items-start gap-2 rounded-[var(--radius-sm)]',
          'text-[var(--text-secondary)] transition-colors',
          active ? 'bg-[var(--accent-primary-soft)]' : 'hover:bg-[var(--status-neutral-soft)]',
          !source.isEnabled && !active && 'opacity-60',
        )}
        onContextMenu={
          manageable
            ? (event) => {
                event.preventDefault();
                openMenuAt(source, event.clientX, event.clientY);
              }
            : undefined
        }
      >
        {active ? (
          <span
            className="absolute left-0 top-1/2 h-5 w-[2px] -translate-y-1/2 rounded-full bg-[var(--accent-primary)]"
            aria-hidden
          />
        ) : null}

        <button
          type="button"
          onClick={() => onSelect(source)}
          title={source.name}
          className="flex min-w-0 flex-1 items-start gap-2 py-1.5 pl-2 text-left"
        >
          <Radio
            size={13}
            className={cn(
              'mt-[3px] shrink-0',
              active
                ? 'text-[var(--accent-primary)]'
                : source.syncStatus === 'failed'
                  ? 'text-[var(--status-recording)]'
                  : source.syncStatus === 'syncing'
                    ? 'text-[var(--status-warning)]'
                    : 'text-[var(--text-muted)]',
            )}
            aria-hidden
          />
          <span className="min-w-0 flex-1">
            <span
              className={cn(
                'block truncate text-[12.5px] leading-tight',
                active ? 'font-medium text-[var(--accent-primary)]' : 'text-[var(--text-primary)]',
              )}
            >
              {source.name}
            </span>
            <span className="mt-0.5 block truncate text-[10.5px] leading-tight tabular-nums text-[var(--text-muted)]">
              {sourceMeta(source)}
            </span>
          </span>
        </button>

        {manageable ? (
          <IconButton
            label={`管理订阅源 ${source.name}`}
            size="sm"
            aria-haspopup="menu"
            aria-expanded={menu?.source.id === source.id}
            onClick={(event) => openMenuFromButton(source, event.currentTarget)}
            className={cn(
              'mr-1 mt-0.5 transition-opacity',
              menu?.source.id === source.id
                ? 'opacity-100'
                : 'opacity-45 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100',
            )}
          >
            <MoreHorizontal size={13} />
          </IconButton>
        ) : null}
      </div>
    );
  };

  return (
    <>
      {/* Desktop rail ------------------------------------------------------- */}
      <aside
        className={cn(
          'hidden min-h-0 shrink-0 flex-col lg:flex lg:w-[248px] xl:w-[262px]',
          'rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]',
        )}
        aria-label="IPTV 订阅源"
      >
        <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] px-3 py-2">
          <Tv size={13} className="shrink-0 text-[var(--accent-primary)]" aria-hidden />
          <h2 className="text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">订阅源</h2>
          <span className="rounded-[var(--radius-pill)] bg-[var(--status-neutral-soft)] px-1.5 text-[10px] tabular-nums text-[var(--text-muted)]">
            {sources.length}
          </span>
          {isAdmin ? (
            <IconButton label="新增订阅源" size="sm" onClick={onCreate} className="ml-auto">
              <Plus size={13} />
            </IconButton>
          ) : null}
        </div>

        {sources.length >= RAIL_SEARCH_THRESHOLD ? (
          <div className="px-2 pt-2">
            <div className="relative flex items-center">
              <Search size={12} className="pointer-events-none absolute left-2 text-[var(--text-muted)]" aria-hidden />
              <input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="筛选订阅源…"
                aria-label="筛选订阅源"
                spellCheck={false}
                className={cn(
                  'h-7 w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]',
                  'pl-7 pr-6 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]',
                  'focus:border-[var(--accent-primary)] focus:outline-none',
                )}
              />
              {filter !== '' ? (
                <button
                  type="button"
                  onClick={() => setFilter('')}
                  aria-label="清除筛选"
                  className="absolute right-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X size={11} />
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto sf-scroll-thin p-1.5">
          {isPending ? (
            <div className="flex flex-col gap-1">
              {Array.from({ length: 4 }, (_, index) => (
                <div
                  key={index}
                  className="h-10 animate-pulse rounded-[var(--radius-sm)] bg-[var(--status-neutral-soft)]"
                />
              ))}
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              <button
                type="button"
                onClick={() => onSelect(null)}
                className={cn(
                  'flex items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-[12.5px] transition-colors',
                  selectedId === null
                    ? 'bg-[var(--accent-primary-soft)] font-medium text-[var(--accent-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--status-neutral-soft)]',
                )}
              >
                <Layers size={13} className="shrink-0" aria-hidden />
                <span className="flex-1 truncate">全部频道</span>
                <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--text-muted)]">
                  {totalChannelCount}
                </span>
              </button>

              {visibleSources.map(renderRow)}

              {visibleSources.length === 0 && filter.trim() !== '' ? (
                <p className="px-2 py-3 text-[11px] text-[var(--text-muted)]">没有匹配的订阅源</p>
              ) : null}
            </div>
          )}
        </div>

        <div className="border-t border-[var(--border-subtle)] px-3 py-2 text-[10px] leading-snug text-[var(--text-muted)]">
          右键订阅源可快速验源、同步或编辑
        </div>
      </aside>

      {/* Compact strip (mobile / narrow desktop window) --------------------- */}
      <div className="flex flex-col gap-1.5 lg:hidden">
        <div className="flex items-center gap-1.5">
          <Tv size={13} className="shrink-0 text-[var(--accent-primary)]" aria-hidden />
          <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">订阅源</span>
          <span className="text-[10px] tabular-nums text-[var(--text-muted)]">{sources.length}</span>
          <div className="ml-auto flex items-center gap-1">
            {activeSource !== null && isManageable(activeSource, isAdmin, userId) ? (
              <IconButton
                label={`管理订阅源 ${activeSource.name}`}
                size="sm"
                aria-haspopup="menu"
                aria-expanded={menu?.source.id === activeSource.id}
                onClick={(event) => openMenuFromButton(activeSource, event.currentTarget)}
              >
                <MoreHorizontal size={13} />
              </IconButton>
            ) : null}
            {isAdmin ? (
              <IconButton label="新增订阅源" size="sm" onClick={onCreate}>
                <Plus size={13} />
              </IconButton>
            ) : null}
          </div>
        </div>

        <div className="-mx-1 flex items-center gap-1 overflow-x-auto px-1 pb-0.5 sf-scroll-thin">
          <button
            type="button"
            onClick={() => onSelect(null)}
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 py-1 text-[11.5px] transition-colors',
              selectedId === null
                ? 'border-[var(--accent-primary)]/40 bg-[var(--accent-primary-soft)] font-medium text-[var(--accent-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]',
            )}
          >
            <Layers size={12} aria-hidden />
            全部频道
            <span className="tabular-nums text-[10px] opacity-70">{totalChannelCount}</span>
          </button>
          {sources.map((source) => (
            <button
              key={source.id}
              type="button"
              onClick={() => onSelect(source)}
              title={source.name}
              className={cn(
                'inline-flex max-w-[220px] shrink-0 items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 py-1 text-[11.5px] transition-colors',
                source.id === selectedId
                  ? 'border-[var(--accent-primary)]/40 bg-[var(--accent-primary-soft)] font-medium text-[var(--accent-primary)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]',
                !source.isEnabled && source.id !== selectedId && 'opacity-60',
              )}
            >
              <Radio size={12} className="shrink-0" aria-hidden />
              <span className="truncate">{source.name}</span>
              <span className="shrink-0 tabular-nums text-[10px] opacity-70">{source.channelCount ?? 0}</span>
            </button>
          ))}
        </div>
      </div>

      {menu !== null ? (
        <SourceActionMenu
          anchor={menu}
          isAdmin={isAdmin}
          busy={busy}
          refreshingId={refreshingId}
          onClose={closeMenu}
          onVerify={onVerify}
          onRefresh={onRefresh}
          onRestore={onRestore}
          onEdit={onEdit}
          onDelete={onDelete}
        />
      ) : null}
    </>
  );
}
