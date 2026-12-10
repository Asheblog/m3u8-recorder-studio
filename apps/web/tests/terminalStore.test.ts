import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_LOG_LINES,
  __resetTerminalForTests,
  appendTaskLog,
  clearTaskLog,
  connectTerminalStore,
  getTaskLogLine,
  getTaskLogLines,
  getTaskLogMeta,
  replaceTaskLog,
  subscribeTaskLog,
  useTerminalStore,
} from '@/stores/terminalStore';

describe('terminal ring buffer', () => {
  beforeEach(() => {
    __resetTerminalForTests();
  });

  it('starts empty', () => {
    expect(getTaskLogLines('t1')).toEqual([]);
    expect(getTaskLogMeta('t1').size).toBe(0);
  });

  it('appends lines in order', () => {
    appendTaskLog('t1', ['a', 'b', 'c']);
    expect(getTaskLogLines('t1')).toEqual(['a', 'b', 'c']);
    expect(getTaskLogMeta('t1').size).toBe(3);
    expect(getTaskLogMeta('t1').startIndex).toBe(0);
  });

  it('replaces the buffer on a snapshot', () => {
    appendTaskLog('t1', ['old']);
    replaceTaskLog('t1', ['new-1', 'new-2']);
    expect(getTaskLogLines('t1')).toEqual(['new-1', 'new-2']);
    expect(getTaskLogMeta('t1').hasSnapshot).toBe(true);
  });

  it('keeps only the last MAX_LOG_LINES of an oversized snapshot', () => {
    const lines = Array.from({ length: MAX_LOG_LINES + 250 }, (_, index) => `line-${index}`);
    replaceTaskLog('t1', lines);

    const stored = getTaskLogLines('t1');
    expect(stored).toHaveLength(MAX_LOG_LINES);
    expect(stored[0]).toBe('line-250');
    expect(stored[stored.length - 1]).toBe(`line-${MAX_LOG_LINES + 249}`);
    // Evicted lines are still addressable by absolute index.
    expect(getTaskLogMeta('t1').startIndex).toBe(250);
  });

  it('overwrites the oldest line once the ring is full', () => {
    const initial = Array.from({ length: MAX_LOG_LINES }, (_, index) => `line-${index}`);
    appendTaskLog('t1', initial);
    appendTaskLog('t1', ['newest']);

    const stored = getTaskLogLines('t1');
    expect(stored).toHaveLength(MAX_LOG_LINES);
    expect(stored[0]).toBe('line-1');
    expect(stored[stored.length - 1]).toBe('newest');
    expect(getTaskLogMeta('t1').startIndex).toBe(1);
  });

  it('never exceeds the cap when a chunk is larger than the whole ring', () => {
    const chunk = Array.from({ length: MAX_LOG_LINES * 2 }, (_, index) => `bulk-${index}`);
    appendTaskLog('t1', chunk);

    expect(getTaskLogLines('t1')).toHaveLength(MAX_LOG_LINES);
    expect(getTaskLogLines('t1')[0]).toBe(`bulk-${MAX_LOG_LINES}`);
    expect(getTaskLogMeta('t1').totalAppended).toBe(MAX_LOG_LINES * 2);
  });

  it('addresses lines by absolute index across reallocation', () => {
    appendTaskLog('t1', ['a', 'b']);
    expect(getTaskLogLine('t1', 0)).toBe('a');
    expect(getTaskLogLine('t1', 1)).toBe('b');
    // Out of range resolves to undefined instead of throwing.
    expect(getTaskLogLine('t1', 2)).toBeUndefined();
    expect(getTaskLogLine('t1', -1)).toBeUndefined();
  });

  it('returns undefined for an unknown task', () => {
    expect(getTaskLogLine('missing', 0)).toBeUndefined();
    expect(getTaskLogLines('missing')).toEqual([]);
  });

  it('ignores an empty append', () => {
    appendTaskLog('t1', []);
    expect(getTaskLogMeta('t1').version).toBe(0);
  });

  it('bumps the version on every mutation so views can invalidate', () => {
    appendTaskLog('t1', ['a']);
    const first = getTaskLogMeta('t1').version;
    appendTaskLog('t1', ['b']);
    expect(getTaskLogMeta('t1').version).toBe(first + 1);
  });

  it('drops a task buffer on clear', () => {
    appendTaskLog('t1', ['a']);
    clearTaskLog('t1');
    expect(getTaskLogLines('t1')).toEqual([]);
    expect(getTaskLogMeta('t1').size).toBe(0);
  });

  it('keeps per-task buffers isolated', () => {
    appendTaskLog('t1', ['a']);
    appendTaskLog('t2', ['b']);
    expect(getTaskLogLines('t1')).toEqual(['a']);
    expect(getTaskLogLines('t2')).toEqual(['b']);
  });

  it('notifies subscribers only about the mutated task', () => {
    const seen: string[] = [];
    const unsubscribe = subscribeTaskLog((taskId) => seen.push(taskId));
    appendTaskLog('t1', ['a']);
    appendTaskLog('t2', ['b']);
    expect(seen).toEqual(['t1', 't2']);
    unsubscribe();
    appendTaskLog('t1', ['c']);
    expect(seen).toEqual(['t1', 't2']);
  });

  it('survives a throwing subscriber', () => {
    const good = vi.fn();
    const unsubscribeBad = subscribeTaskLog(() => {
      throw new Error('boom');
    });
    const unsubscribeGood = subscribeTaskLog(good);

    expect(() => appendTaskLog('t1', ['a'])).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);

    unsubscribeBad();
    unsubscribeGood();
  });
});

describe('terminal tab store', () => {
  beforeEach(() => {
    __resetTerminalForTests();
  });

  it('opens a tab, focuses it and expands the dock', () => {
    useTerminalStore.getState().openTab('t1');
    const state = useTerminalStore.getState();
    expect(state.openTabs).toEqual(['t1']);
    expect(state.activeTaskId).toBe('t1');
    expect(state.collapsed).toBe(false);
  });

  it('does not duplicate an already open tab', () => {
    useTerminalStore.getState().openTab('t1');
    useTerminalStore.getState().openTab('t1');
    expect(useTerminalStore.getState().openTabs).toEqual(['t1']);
  });

  it('activates the previous tab when the active one closes', () => {
    const store = useTerminalStore.getState();
    store.openTab('t1');
    store.openTab('t2');
    useTerminalStore.getState().closeTab('t2');

    const state = useTerminalStore.getState();
    expect(state.openTabs).toEqual(['t1']);
    expect(state.activeTaskId).toBe('t1');
  });

  it('collapses the dock when the last tab closes', () => {
    const store = useTerminalStore.getState();
    store.openTab('t1');
    useTerminalStore.getState().closeTab('t1');

    const state = useTerminalStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.activeTaskId).toBeNull();
    expect(state.collapsed).toBe(true);
  });

  it('toggles collapsed state', () => {
    const store = useTerminalStore.getState();
    store.openTab('t1');
    expect(useTerminalStore.getState().collapsed).toBe(false);
    useTerminalStore.getState().toggleCollapsed();
    expect(useTerminalStore.getState().collapsed).toBe(true);
    useTerminalStore.getState().toggleCollapsed();
    expect(useTerminalStore.getState().collapsed).toBe(false);
  });

  it('pushes buffer metadata into React state only for open tabs', () => {
    const disconnect = connectTerminalStore();

    appendTaskLog('closed-task', ['ignored']);
    expect(useTerminalStore.getState().buffers['closed-task']).toBeUndefined();

    useTerminalStore.getState().openTab('open-task');
    appendTaskLog('open-task', ['visible']);
    expect(useTerminalStore.getState().buffers['open-task']?.size).toBe(1);

    disconnect();
  });

  it('syncMeta exposes a buffer that was populated before the tab opened', () => {
    appendTaskLog('t1', ['a', 'b']);
    useTerminalStore.getState().openTab('t1');
    useTerminalStore.getState().syncMeta('t1');
    expect(useTerminalStore.getState().buffers['t1']?.size).toBe(2);
  });
});
