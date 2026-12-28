import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';

export interface DiarizationEngineStatus {
  active_engine: string;
  pyannote_available?: boolean;
  nemotron_available?: boolean;
  current_available?: boolean;
  nemotron_download_size?: number;
  pyannote_download_size?: number;
}

/** Refresh when a speaker dialog opens, so its controls match the selected engine. */
export function useDiarizationEngine(active: boolean) {
  const [status, setStatus] = useState<DiarizationEngineStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revisionRef = useRef(0);
  const refresh = useCallback(() => {
    const request = ++revisionRef.current;
    void invoke<DiarizationEngineStatus>('diarization_get_status')
      .then((next) => {
        if (request === revisionRef.current) {
          setStatus(next);
          setError(null);
        }
      })
      .catch(() => {
        if (request === revisionRef.current) {
          setError('Could not load the selected diarization engine. Reopen this dialog to retry.');
        }
      });
  }, []);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let stop: UnlistenFn | undefined;
    setStatus(null);
    setError(null);
    const handleRefresh = () => {
      if (!cancelled) refresh();
    };
    void listen('diarization-engine-changed', handleRefresh).then(unlisten => {
      if (cancelled) unlisten(); else { stop = unlisten; handleRefresh(); }
    }).catch(err => { console.error('Could not listen for engine changes:', err); handleRefresh(); });
    return () => {
      cancelled = true;
      revisionRef.current += 1;
      stop?.();
    };
  }, [active, refresh]);
  const engine = status?.active_engine ?? null;
  return { engine, status, error, isNemotron: engine === 'nemotron', refresh };
}
