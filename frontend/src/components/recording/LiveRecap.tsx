'use client';

/**
 * Periodic recaps while recording. `useLiveRecaps` owns the schedule and the
 * queue and must live in a component that stays mounted for the whole call
 * (LivePanel), so recaps keep coming while another tab is shown. The schedule
 * follows the active recording clock; windows run one at a time because each
 * one needs the previous recap as context. See lib/live-recap.ts.
 */
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { RotateCcw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Switch } from '@/components/ui/switch';
import { useRecordingState } from '@/contexts/RecordingStateContext';
import { useRecordingClock } from '@/components/recording/RecordingPill';
import { buildLiveContext, stamp, type LiveLine } from '@/lib/live-context';
import {
  RECAP_GRACE_SECONDS,
  RECAP_MAX_MINUTES,
  RECAP_MIN_MINUTES,
  RECAP_PRESET_MINUTES,
  clampMinutes,
  nextWindowStart,
  previousRecapText,
  readRecapPrefs,
  readRecaps,
  writeRecapPrefs,
  writeRecaps,
  type LiveRecap,
  type RecapPrefs,
} from '@/lib/live-recap';

export interface LiveRecapsState {
  prefs: RecapPrefs;
  setPrefs: (next: RecapPrefs) => void;
  recaps: LiveRecap[];
  retry: (start: number) => void;
}

export function useLiveRecaps(
  sessionKey: string,
  linesRef: MutableRefObject<LiveLine[]>,
  label: (speaker: string) => string,
): LiveRecapsState {
  const { isRecording, isPaused } = useRecordingState();
  const elapsed = useRecordingClock();
  const [prefs, setPrefsState] = useState<RecapPrefs>(readRecapPrefs);
  const [recaps, setRecaps] = useState<LiveRecap[]>(() => readRecaps(sessionKey));
  /** Start of the next window to schedule; null while recapping is off. */
  const windowStart = useRef<number | null>(null);
  const sessionRef = useRef(sessionKey);
  const labelRef = useRef(label);
  labelRef.current = label;

  // A new recording starts with no recaps and a fresh schedule.
  useEffect(() => {
    if (sessionRef.current === sessionKey) return;
    sessionRef.current = sessionKey;
    const stored = readRecaps(sessionKey);
    setRecaps(stored);
    windowStart.current = null;
  }, [sessionKey]);

  useEffect(() => {
    writeRecaps(sessionKey, recaps);
  }, [sessionKey, recaps]);

  // Schedule: a window closes once the active clock passes its end plus grace.
  useEffect(() => {
    if (!prefs.enabled || !isRecording) {
      windowStart.current = null;
      return;
    }
    if (windowStart.current === null) windowStart.current = nextWindowStart(recaps, elapsed, prefs.minutes);
    if (isPaused) return;
    const length = prefs.minutes * 60;
    const start = windowStart.current;
    if (elapsed < start + length + RECAP_GRACE_SECONDS) return;
    windowStart.current = start + length;
    setRecaps((current) => [...current, { start, end: start + length, status: 'pending' }]);
  }, [elapsed, prefs.enabled, prefs.minutes, isRecording, isPaused, recaps]);

  // Queue: one call at a time, oldest pending first.
  useEffect(() => {
    if (recaps.some((recap) => recap.status === 'running')) return;
    const index = recaps.findIndex((recap) => recap.status === 'pending');
    if (index < 0) return;
    const { start, end } = recaps[index];
    const session = sessionKey;
    const update = (patch: Partial<LiveRecap>) => {
      if (sessionRef.current !== session) return;
      setRecaps((current) => current.map((recap) => (recap.start === start ? { ...recap, ...patch } : recap)));
    };
    const windowLines = linesRef.current.filter((line) => line.time >= start && line.time < end && line.text.trim());
    if (windowLines.length === 0) {
      update({ status: 'empty', text: undefined, error: undefined });
      return;
    }
    update({ status: 'running', error: undefined });
    invoke<string>('live_recap', {
      rangeLabel: `${stamp(start)}–${stamp(end)}`,
      transcript: buildLiveContext(windowLines, '', 12_000, labelRef.current),
      previousRecap: previousRecapText(recaps, index) ?? null,
    })
      .then((text) => update({ status: 'done', text: text.trim() }))
      .catch((error) => update({ status: 'error', error: error instanceof Error ? error.message : String(error) }));
  }, [recaps, sessionKey, linesRef]);

  const setPrefs = (next: RecapPrefs) => {
    const clean = { enabled: next.enabled, minutes: clampMinutes(next.minutes) };
    writeRecapPrefs(clean);
    setPrefsState(clean);
  };

  const retry = (start: number) =>
    setRecaps((current) => current.map((recap) => (recap.start === start ? { ...recap, status: 'pending', error: undefined } : recap)));

  return { prefs, setPrefs, recaps, retry };
}

export function RecapTab({ state }: { state: LiveRecapsState }) {
  const { prefs, setPrefs, recaps, retry } = state;
  const [custom, setCustom] = useState(String(prefs.minutes));
  const listEnd = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listEnd.current?.scrollIntoView({ block: 'end' });
  }, [recaps.length]);

  const commitCustom = () => {
    const minutes = clampMinutes(Number(custom));
    setCustom(String(minutes));
    if (minutes !== prefs.minutes) setPrefs({ ...prefs, minutes });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b border-af-border px-3 py-3">
        <label className="flex items-center justify-between gap-3 text-sm font-medium text-af-text">
          <span>Recap every {prefs.minutes} min</span>
          <Switch checked={prefs.enabled} onCheckedChange={(enabled) => setPrefs({ ...prefs, enabled })} aria-label="Periodic recap" />
        </label>
        <div className="flex items-center gap-2 text-xs text-af-text-3">
          <button
            type="button"
            onClick={() => {
              setCustom(String(RECAP_PRESET_MINUTES));
              setPrefs({ ...prefs, minutes: RECAP_PRESET_MINUTES });
            }}
            className={cn(
              'rounded-md border px-2 py-1 transition-colors hover:bg-af-hover',
              prefs.minutes === RECAP_PRESET_MINUTES ? 'border-af-accent text-af-text' : 'border-af-border',
            )}
          >
            {RECAP_PRESET_MINUTES} min
          </button>
          <span>or</span>
          <input
            type="number"
            min={RECAP_MIN_MINUTES}
            max={RECAP_MAX_MINUTES}
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
            onBlur={commitCustom}
            onKeyDown={(event) => event.key === 'Enter' && commitCustom()}
            aria-label="Recap interval in minutes"
            className="h-7 w-14 rounded-md border border-af-border bg-transparent px-2 tabular-nums text-af-text"
          />
          <span>min</span>
        </div>
        <p className="text-[11px] text-af-text-4">
          A short recap of each window, using the previous recap as context. Uses the Ask AI model; pauses do not count.
        </p>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {recaps.length === 0 && (
          <p className="text-xs text-af-text-3">
            {prefs.enabled ? `The first recap appears after ${prefs.minutes} minutes of recording.` : 'Turn on recaps to catch up without stopping to listen.'}
          </p>
        )}
        {recaps.map((recap) => (
          <section key={recap.start} className="rounded-md border border-af-border px-3 py-2">
            <h3 className="mb-1 text-[11px] font-medium tabular-nums text-af-text-3">
              {stamp(recap.start)}–{stamp(recap.end)}
            </h3>
            {recap.status === 'done' && (
              <div className="prose prose-sm max-w-none text-sm text-af-text-2">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{recap.text ?? ''}</ReactMarkdown>
              </div>
            )}
            {(recap.status === 'pending' || recap.status === 'running') && <p className="text-xs text-af-text-3">Summarizing…</p>}
            {recap.status === 'empty' && <p className="text-xs text-af-text-4">Nothing was said.</p>}
            {recap.status === 'error' && (
              <div className="flex items-start justify-between gap-2 text-xs text-af-warning">
                <span>{recap.error || 'The recap failed.'}</span>
                <button type="button" onClick={() => retry(recap.start)} className="inline-flex shrink-0 items-center gap-1 text-af-text-2 hover:text-af-text">
                  <RotateCcw className="h-3 w-3" />
                  Retry
                </button>
              </div>
            )}
          </section>
        ))}
        <div ref={listEnd} />
      </div>
    </div>
  );
}
