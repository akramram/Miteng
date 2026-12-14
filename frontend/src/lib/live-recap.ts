/**
 * Periodic "what did I miss" recaps during a live call. Windows are measured
 * on the active recording clock (pauses excluded) and filled with transcript
 * lines whose start time (seconds from recording start) falls inside them.
 * Each recap gets only its own window plus the previous recap as context.
 * Recaps live in localStorage for the current recording only, like live notes;
 * they are not saved with the meeting.
 */

export type RecapStatus = 'pending' | 'running' | 'done' | 'empty' | 'error';

export interface LiveRecap {
  /** Window start/end in seconds of active recording. */
  start: number;
  end: number;
  status: RecapStatus;
  text?: string;
  error?: string;
}

export interface RecapPrefs {
  enabled: boolean;
  minutes: number;
}

export const RECAP_PRESET_MINUTES = 5;
export const RECAP_MIN_MINUTES = 1;
export const RECAP_MAX_MINUTES = 60;
/** Wait after a window closes so ASR lines that arrive late still land in it. */
export const RECAP_GRACE_SECONDS = 20;

const PREFS_KEY = 'af-live-recap-prefs';
const RECAPS_KEY = 'af-live-recaps';

const storage = () => (typeof window === 'undefined' ? undefined : window.localStorage);

export function clampMinutes(value: number): number {
  if (!Number.isFinite(value)) return RECAP_PRESET_MINUTES;
  return Math.min(RECAP_MAX_MINUTES, Math.max(RECAP_MIN_MINUTES, Math.round(value)));
}

export function readRecapPrefs(): RecapPrefs {
  try {
    const raw = storage()?.getItem(PREFS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<RecapPrefs>) : {};
    return { enabled: parsed.enabled === true, minutes: clampMinutes(parsed.minutes ?? RECAP_PRESET_MINUTES) };
  } catch {
    return { enabled: false, minutes: RECAP_PRESET_MINUTES };
  }
}

export function writeRecapPrefs(prefs: RecapPrefs) {
  try {
    storage()?.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Only this session remembers it.
  }
}

/** Recaps of the given recording; another recording's recaps are ignored. */
export function readRecaps(session: string): LiveRecap[] {
  try {
    const raw = storage()?.getItem(RECAPS_KEY);
    const parsed = raw ? (JSON.parse(raw) as { session?: string; recaps?: LiveRecap[] }) : null;
    if (parsed?.session !== session || !Array.isArray(parsed.recaps)) return [];
    // A call interrupted by a reload is retried.
    return parsed.recaps.map((recap) => (recap.status === 'running' ? { ...recap, status: 'pending' } : recap));
  } catch {
    return [];
  }
}

export function writeRecaps(session: string, recaps: LiveRecap[] | null) {
  try {
    if (recaps) storage()?.setItem(RECAPS_KEY, JSON.stringify({ session, recaps }));
    else storage()?.removeItem(RECAPS_KEY);
  } catch {
    // Recaps are a convenience; losing them on reload is acceptable.
  }
}

export function clearRecaps() {
  writeRecaps('', null);
}

/**
 * Where the next window starts when recapping is (re)enabled: after the last
 * recap, or at the latest interval boundary, so turning it on late does not
 * fire a burst of catch-up windows.
 */
export function nextWindowStart(recaps: LiveRecap[], elapsed: number, minutes: number): number {
  const length = minutes * 60;
  const lastEnd = recaps.length ? recaps[recaps.length - 1].end : 0;
  return Math.max(lastEnd, Math.floor(Math.max(0, elapsed) / length) * length);
}

/** The recap a window uses as context: the last successful one before it. */
export function previousRecapText(recaps: LiveRecap[], index: number): string | undefined {
  for (let i = index - 1; i >= 0; i--) {
    if (recaps[i].status === 'done' && recaps[i].text) return recaps[i].text;
  }
  return undefined;
}
