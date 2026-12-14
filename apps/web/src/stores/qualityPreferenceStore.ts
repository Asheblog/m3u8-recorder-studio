/**
 * `qualityPreferenceStore` — how the UI behaves when a stream has several
 * qualities, remembered across sessions.
 *
 * Deliberately a *behaviour* preference, not a per-task option: the user is
 * answering "should I be asked?" once, not picking 1080p for every future
 * recording. The concrete per-task choice lives in the task's
 * `RecordingOptions.qualityPolicy` / `selectedVariant`.
 *
 * `ask` is the default because it is the only mode that can surface a real
 * choice, but it stays silent whenever there is nothing to choose — measured
 * against the built-in sources, the three domestic subscriptions (vbskycn /
 * Guovin / suxuang) are single-bitrate almost everywhere, so the dialog only
 * appears for genuine multi-variant masters (mostly the `iptv-org` lists and
 * pasted VOD playlists).
 */

import { create } from 'zustand';
import type { QualityPolicy } from '@m3u8-studio/shared';

export type QualityPromptMode = 'ask' | QualityPolicy;

const STORAGE_KEY = 'streamforge.recording.qualityPreference';
const DEFAULT_MODE: QualityPromptMode = 'ask';

const VALID_MODES: ReadonlySet<string> = new Set<QualityPromptMode>([
  'ask',
  'best',
  'max_1080p',
  'max_720p',
  'max_480p',
  'worst',
] satisfies QualityPromptMode[]);

/** Options for the behaviour selector (advanced drawer / batch / settings). */
export const QUALITY_MODE_OPTIONS: ReadonlyArray<{ value: QualityPromptMode; label: string }> = [
  { value: 'ask', label: '多清晰度时询问（默认最高）' },
  { value: 'best', label: '始终录最高清晰度，不询问' },
  { value: 'max_1080p', label: '最高 1080p，不询问' },
  { value: 'max_720p', label: '最高 720p，不询问' },
  { value: 'max_480p', label: '最高 480p，不询问' },
  { value: 'worst', label: '最低清晰度（省流）' },
];

/** Options for a preset / schedule that pins a policy without the "ask" mode. */
export const QUALITY_POLICY_OPTIONS: ReadonlyArray<{ value: QualityPolicy; label: string }> = [
  { value: 'best', label: '最高清晰度（默认）' },
  { value: 'max_1080p', label: '最高 1080p' },
  { value: 'max_720p', label: '最高 720p' },
  { value: 'max_480p', label: '最高 480p' },
  { value: 'worst', label: '最低清晰度（省流）' },
];

/**
 * The policy to send when the user should **not** be prompted.
 *
 * `ask` has no policy of its own; when a caller has already decided not to ask
 * (batch of many channels, an error during probing, a headless schedule) it
 * records the highest quality, which is the documented default.
 */
export function defaultQualityPolicyFor(mode: QualityPromptMode): QualityPolicy {
  return mode === 'ask' ? 'best' : mode;
}

function readMode(): QualityPromptMode {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored !== null && VALID_MODES.has(stored) ? (stored as QualityPromptMode) : DEFAULT_MODE;
  } catch {
    // Private mode / quota: fall back to asking for this session only.
    return DEFAULT_MODE;
  }
}

function persistMode(mode: QualityPromptMode): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    /* the in-memory state still works for this session */
  }
}

export interface QualityPreferenceState {
  mode: QualityPromptMode;
  setMode: (mode: QualityPromptMode) => void;
}

export const useQualityPreferenceStore = create<QualityPreferenceState>((set) => ({
  mode: readMode(),
  setMode: (mode) => {
    persistMode(mode);
    set({ mode });
  },
}));

/** Test helper: reset the persisted preference and the in-memory state. */
export function __resetQualityPreferenceForTests(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  useQualityPreferenceStore.setState({ mode: DEFAULT_MODE });
}
