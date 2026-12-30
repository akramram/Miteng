"use client";

/**
 * Owns the post-recording handoff. This must remain a single ordered workflow:
 * speaker count choice -> source-track retranscription -> refetch ->
 * diarization -> refetch -> summary gate. Starting summary or diarization
 * elsewhere races the transactional transcript replacement.
 *
 * Retranscription is event-driven because the Tauri start command returns after
 * spawning its native task. Listeners therefore register before invoke and are
 * meeting-ID filtered. The two refresh failures are intentionally distinct:
 * retrying the first must still run diarization, while retrying the second may
 * complete immediately. Audio-disabled meetings can explicitly continue with
 * their live transcript so the summary stage is never permanently blocked.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { invoke } from '@tauri-apps/api/core';
import { useDiarizationEngine } from '@/hooks/useDiarizationEngine';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { AlertCircle, CheckCircle2, Cpu, Download, Globe, HardDrive } from 'lucide-react';

import { toast } from 'sonner';
import { useConfig } from '@/contexts/ConfigContext';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { fieldClass } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { PostCallHandoffCard } from '@/components/PostCallHandoffCard';
import type { RawModelInfo, RemoteAsrConfig } from '@/hooks/useTranscriptionModels';
import {
  buildLocalModelList,
  formatLocalModelOption,
  formatModelBytesMb,
  formatModelSizeMb,
  loadPostCallLocalModelPreference,
  loadPostCallSourcePreference,
  localModelKey,
  pickDefaultLocalModel,
  resolvePostCallExecutionSource,
  savePostCallLocalModelPreference,
  savePostCallSourcePreference,
  type LocalModelEntry,
  type PostCallSource,
} from '@/lib/post-call-source';
import { announceChange } from '@/lib/workspace-api';

type Stage = 'idle' | 'prompt' | 'enhancing' | 'diarizing' | 'refreshing' | 'error';
type FailedStage = 'enhancing' | 'diarizing' | 'pre-diarization-refresh' | 'post-diarization-refresh';
type RemoteStatus = 'idle' | 'checking' | 'reachable' | 'unreachable';

interface RetranscriptionProgress {
  meeting_id: string;
  progress_percentage: number;
  message: string;
}

interface RetranscriptionResult {
  meeting_id: string;
}

interface RetranscriptionError {
  meeting_id: string;
  error: string;
}

interface ModelChoice {
  provider: 'whisper' | 'parakeet' | 'remote';
  name: string;
}

interface PostCallTranscriptConfig {
  provider: 'live' | 'whisper' | 'parakeet' | 'remote';
  model: string;
}

interface ModelDownloadState {
  target: string;
  progress: number;
  message: string;
}

async function runRetranscription({
  meetingId,
  meetingFolderPath,
  language,
  model,
  onProgress,
  signal,
}: {
  meetingId: string;
  meetingFolderPath: string;
  language: string | null;
  model: ModelChoice;
  onProgress: (progress: RetranscriptionProgress) => void;
  signal: AbortSignal;
}): Promise<void> {
  const unlisteners: UnlistenFn[] = [];
  let settled = false;
  let timedOut = false;
  let resolveCompletion!: () => void;
  let rejectCompletion!: (error: unknown) => void;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const completion = new Promise<void>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });
  const cleanup = () => {
    signal.removeEventListener('abort', cancel);
    if (timeoutId) clearTimeout(timeoutId);
    unlisteners.splice(0).forEach((unlisten) => unlisten());
  };

  const cancel = () => {
    // Completion/error still owns settlement. Cancelling a JS promise alone
    // must not release the job while native inference is still using models.
    void invoke('cancel_retranscription_command', { meetingId }).catch(() => undefined);
  };
  const finish = (error?: unknown) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (error) rejectCompletion(error);
    else resolveCompletion();
  };

  try {
    unlisteners.push(await listen<RetranscriptionProgress>(
      'retranscription-progress',
      (event) => {
        if (event.payload.meeting_id === meetingId) onProgress(event.payload);
      },
    ));
    unlisteners.push(await listen<RetranscriptionResult>(
      'retranscription-complete',
      (event) => {
        if (!timedOut && event.payload.meeting_id === meetingId) finish();
      },
    ));
    unlisteners.push(await listen<RetranscriptionError>(
      'retranscription-error',
      (event) => {
        if (!timedOut && event.payload.meeting_id === meetingId) {
          finish(new Error(event.payload.error));
        }
      },
    ));

    try {
      if (signal.aborted) throw new Error('Post-call processing cancelled.');
      await invoke('start_retranscription_command', {
        meetingId,
        meetingFolderPath,
        language,
        model: model.name,
        provider: model.provider,
        vocabularyTerms: null,
        vocabularyScope: null,
      });
      signal.addEventListener('abort', cancel);
      if (signal.aborted) cancel();
    } catch (error) {
      finish(error);
    }
    timeoutId = setTimeout(() => {
      timedOut = true;
      void (async () => {
        await invoke('cancel_retranscription_command', { meetingId }).catch(() => undefined);
        // Keep ownership if inference outlives the timeout or status IPC fails.
        // A timer cannot prove that native resources have been released.
        while (true) {
          const active = await invoke<boolean>('is_retranscription_in_progress_command', { meetingId })
            .catch(() => true);
          if (!active) break;
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
        finish(new Error('Enhancement timed out and was cancelled.'));
      })();
    }, 30 * 60 * 1000);
    await completion;
  } finally {
    cleanup();
  }
}

export function PostCallProcessingWorker({
  enabled,
  meetingId,
  meetingFolderPath,
  onRefetchTranscripts,
  onComplete,
}: {
  enabled: boolean;
  meetingId: string;
  meetingFolderPath?: string | null;
  onRefetchTranscripts?: () => Promise<void>;
  onComplete: () => void;
}) {
  const { selectedLanguage, transcriptModelConfig } = useConfig();
  const [stage, setStage] = useState<Stage>(enabled ? 'prompt' : 'idle');
  const { engine, status: diarizationStatus, error: engineError, isNemotron, refresh: refreshDiarization } =
    useDiarizationEngine(stage !== 'idle');
  const [speakerCount, setSpeakerCount] = useState('2');
  const [autoDetectSpeakers, setAutoDetectSpeakers] = useState(false);
  const [source, setSource] = useState<PostCallSource>(() => loadPostCallSourcePreference());
  const [localModels, setLocalModels] = useState<LocalModelEntry[]>([]);
  const [selectedLocalKey, setSelectedLocalKey] = useState<string>('');
  const [modelsLoading, setModelsLoading] = useState(false);
  const [remoteConfig, setRemoteConfig] = useState<RemoteAsrConfig | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus>('idle');
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [downloadState, setDownloadState] = useState<ModelDownloadState | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('Preparing enhanced transcript...');
  const [error, setError] = useState<string | null>(null);
  const [failedStage, setFailedStage] = useState<FailedStage | null>(null);
  const initializedMeetingRef = useRef<string | null>(null);
  const activeStageRef = useRef<FailedStage>('enhancing');
  const skippedEnhancementRef = useRef(false);
  const userChangedModelRef = useRef(false);
  const transcriptModelConfigRef = useRef(transcriptModelConfig);
  transcriptModelConfigRef.current = transcriptModelConfig;
  const remoteCheckRevRef = useRef(0);
  const modelLoadRevRef = useRef(0);
  const cancellation = useRef(new AbortController());
  const running = useRef(false);
  const [cancelling, setCancelling] = useState(false);

  const selectedLocalModel = useMemo(
    () => localModels.find((model) => localModelKey(model.provider, model.name) === selectedLocalKey),
    [localModels, selectedLocalKey],
  );
  const selectedLocalLabel = selectedLocalModel ? formatLocalModelOption(selectedLocalModel) : undefined;
  const diarizationEngineKey: 'nemotron' | 'pyannote' = isNemotron ? 'nemotron' : 'pyannote';
  const diarizationAvailable = isNemotron
    ? diarizationStatus?.nemotron_available !== false
    : diarizationStatus?.pyannote_available !== false;
  const diarizationDownloadBytes = isNemotron
    ? diarizationStatus?.nemotron_download_size
    : diarizationStatus?.pyannote_download_size;
  const diarizationMissing = Boolean(engine) && !diarizationAvailable;

  const loadModelsAndConfig = useCallback(async (preserveSelectedKey = false) => {
    const rev = ++modelLoadRevRef.current;
    setModelsLoading(true);
    const [whisperResult, parakeetResult, postCallResult, remoteResult] = await Promise.all([
      invoke<RawModelInfo[]>('whisper_get_available_models').catch(() => []),
      invoke<RawModelInfo[]>('parakeet_get_available_models').catch(() => []),
      invoke<PostCallTranscriptConfig>('api_get_post_call_transcript_config').catch(() => undefined),
      invoke<RemoteAsrConfig>('api_get_remote_asr_config').catch(() => null),
    ]);
    if (rev !== modelLoadRevRef.current) return;
    const models = buildLocalModelList(
      Array.isArray(parakeetResult) ? parakeetResult : [],
      Array.isArray(whisperResult) ? whisperResult : [],
    );
    setLocalModels(models);
    setRemoteConfig(remoteResult ?? null);
    if (!preserveSelectedKey && !userChangedModelRef.current) {
      const picked = pickDefaultLocalModel(
        models,
        loadPostCallLocalModelPreference(),
        postCallResult,
        transcriptModelConfigRef.current,
      );
      setSelectedLocalKey(picked ? localModelKey(picked.provider, picked.name) : '');
    } else {
      setSelectedLocalKey((current) => {
        if (current && models.some((model) => localModelKey(model.provider, model.name) === current)) {
          return current;
        }
        const picked = pickDefaultLocalModel(
          models,
          loadPostCallLocalModelPreference(),
          postCallResult,
          transcriptModelConfigRef.current,
        );
        return picked ? localModelKey(picked.provider, picked.name) : '';
      });
    }
    setModelsLoading(false);
  }, []);

  const checkRemoteReachability = useCallback(async (config: RemoteAsrConfig | null) => {
    const rev = ++remoteCheckRevRef.current;
    if (!config?.baseUrl) {
      setRemoteStatus('unreachable');
      setRemoteError('No remote transcription server is configured.');
      return;
    }
    setRemoteStatus('checking');
    setRemoteError(null);
    try {
      await invoke<string[]>('remote_asr_test_connection', {
        baseUrl: config.baseUrl,
        apiKey: config.apiKey ?? null,
      });
      if (rev === remoteCheckRevRef.current) {
        setRemoteStatus('reachable');
        setRemoteError(null);
      }
    } catch (cause) {
      if (rev === remoteCheckRevRef.current) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        setRemoteStatus('unreachable');
        setRemoteError(detail || `Remote transcription server ${config.baseUrl} is unreachable.`);
      }
    }
  }, []);

  const checkCancelled = () => {
    if (cancellation.current.signal.aborted) throw new Error('Post-call processing cancelled.');
  };

  const storageKey = `post-call-processing:${meetingId}`;

  useEffect(() => {
    if (!enabled || !meetingId || initializedMeetingRef.current === meetingId) return;
    initializedMeetingRef.current = meetingId;
    const terminalState = sessionStorage.getItem(storageKey);
    if (terminalState === 'completed') {
      onComplete();
      return;
    }
    setSource(loadPostCallSourcePreference());
    userChangedModelRef.current = false;
    setStage('prompt');
  }, [enabled, meetingId, onComplete, storageKey]);

  useEffect(() => {
    if (stage === 'prompt') {
      void loadModelsAndConfig(false);
    }
  }, [stage, loadModelsAndConfig]);

  // Only probe the remote server while Remote is actively selected. Local mode
  // must never make a request to another machine.
  useEffect(() => {
    if (stage !== 'prompt' || source !== 'remote') {
      remoteCheckRevRef.current += 1;
      setRemoteStatus('idle');
      setRemoteError(null);
      return;
    }
    if (modelsLoading) return;
    void checkRemoteReachability(remoteConfig);
    return () => {
      remoteCheckRevRef.current += 1;
    };
  }, [stage, source, modelsLoading, remoteConfig, checkRemoteReachability]);

  const downloadLocalModel = async (model: LocalModelEntry) => {
    if (downloadState) return;
    setDownloadError(null);
    setDownloadState({ target: model.name, progress: 0, message: `Downloading ${model.name}…` });
    const unlisteners: UnlistenFn[] = [];
    try {
      const progressEvent = model.provider === 'parakeet'
        ? 'parakeet-model-download-progress'
        : 'model-download-progress';
      unlisteners.push(await listen<{ modelName?: string; progress?: number }>(
        progressEvent,
        (event) => {
          if (event.payload.modelName === model.name) {
            const pct = typeof event.payload.progress === 'number' ? event.payload.progress : 0;
            setDownloadState({
              target: model.name,
              progress: Math.max(0, Math.min(100, pct)),
              message: `Downloading ${model.name}…`,
            });
          }
        },
      ));
      if (model.provider === 'parakeet') {
        await invoke('parakeet_download_model', { modelName: model.name });
      } else {
        await invoke('whisper_download_model', { modelName: model.name });
      }
      setSelectedLocalKey(localModelKey(model.provider, model.name));
      userChangedModelRef.current = true;
      await loadModelsAndConfig(true);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      setDownloadError(`Could not download ${model.name}: ${msg}`);
    } finally {
      unlisteners.splice(0).forEach((unlisten) => unlisten());
      setDownloadState(null);
    }
  };

  const downloadDiarizationModel = async () => {
    if (downloadState) return;
    const label = isNemotron ? 'Nemotron-3' : 'Pyannote';
    setDownloadError(null);
    setDownloadState({ target: label, progress: 0, message: `Downloading ${label} speaker model…` });
    const unlisteners: UnlistenFn[] = [];
    try {
      unlisteners.push(await listen<{ percent?: number; status?: string; file?: string }>(
        'diarization-download-progress',
        (event) => {
          const pct = typeof event.payload.percent === 'number' ? event.payload.percent : 0;
          setDownloadState({
            target: label,
            progress: Math.max(0, Math.min(100, pct)),
            message: event.payload.status === 'verifying'
              ? `Verifying ${event.payload.file || label}…`
              : `Downloading ${label} speaker model…`,
          });
        },
      ));
      await invoke('download_diarization_models', { engine: diarizationEngineKey });
      refreshDiarization?.();
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      setDownloadError(`Could not download ${label}: ${msg}`);
    } finally {
      unlisteners.splice(0).forEach((unlisten) => unlisten());
      setDownloadState(null);
    }
  };

  const switchToLocal = () => {
    remoteCheckRevRef.current += 1;
    setSource('local');
    setRemoteStatus('idle');
    setRemoteError(null);
    setError(null);
    setDownloadError(null);
    if (stage === 'error' && failedStage === 'enhancing') {
      setFailedStage(null);
      setStage('prompt');
    }
  };

  const completeWorkflow = () => {
    sessionStorage.setItem(storageKey, 'completed');
    setStage('idle');
    toast.success('Post-call processing complete', {
      description: skippedEnhancementRef.current
        ? 'Speaker labels refreshed from the saved transcript.'
        : 'Transcript enhanced and speaker labels refreshed.',
    });
    onComplete();
  };

  const refreshTranscript = async (
    phase: 'pre-diarization-refresh' | 'post-diarization-refresh',
  ) => {
    activeStageRef.current = phase;
    setStage('refreshing');
    setMessage('Refreshing the enhanced transcript...');
    await onRefetchTranscripts?.();
    // The rerun links named speakers (and matched voices) to contacts.
    announceChange('people');
  };

  const identifySpeakers = async (count: number | null) => {
    checkCancelled();
    activeStageRef.current = 'diarizing';
    setStage('diarizing');
    setProgress(100);
    setMessage(count === null
      ? 'Auto-detecting speakers...'
      : `Identifying ${count} speaker${count === 1 ? '' : 's'}...`);
    await invoke('diarize_meeting', { meetingId, numSpeakers: count });
    checkCancelled();
    await refreshTranscript('post-diarization-refresh');
    completeWorkflow();
  };

  const runWorkflow = async (count: number | null, executionSource: PostCallSource) => {
    if (!meetingFolderPath) {
      throw new Error('The recording folder is unavailable for enhancement.');
    }

    setError(null);
    setFailedStage(null);
    activeStageRef.current = 'enhancing';
    setStage('enhancing');
    setProgress(0);
    setMessage('Preparing enhanced transcript...');
    let model: ModelChoice;
    if (executionSource === 'remote') {
      const postCallConfig = remoteConfig
        ?? await invoke<RemoteAsrConfig>('api_get_remote_asr_config').catch(() => null);
      if (!postCallConfig?.baseUrl || !postCallConfig.model) {
        throw new Error('No remote transcription server is configured. Switch to Local on this Mac to continue.');
      }
      model = { provider: 'remote', name: postCallConfig.model };
    } else {
      // Local mode never falls back to remote and never probes another machine.
      const chosen = selectedLocalModel;
      if (!chosen) {
        throw new Error('No local transcription model is selected. Download a local model first.');
      }
      if (!chosen.available) {
        throw new Error(`${chosen.name} is not downloaded yet. Download it in the dialog before continuing.`);
      }
      model = { provider: chosen.provider, name: chosen.name };
    }
    await runRetranscription({
      meetingId,
      meetingFolderPath,
      language: model.provider === 'parakeet' || selectedLanguage === 'auto'
        ? null
        : selectedLanguage || null,
      model,
      onProgress: (nextProgress) => {
        setProgress(nextProgress.progress_percentage);
        setMessage(nextProgress.message);
      },
      signal: cancellation.current.signal,
    });
    // Retranscription transactionally replaces the rows. Refresh immediately so
    // a later diarization error can never leave the old live transcript onscreen.
    await refreshTranscript('pre-diarization-refresh');
    await identifySpeakers(count);
  };

  const getSelectedSpeakerCount = (): number | null | undefined => {
    if (isNemotron || autoDetectSpeakers) return null;
    const count = Number(speakerCount);
    if (!Number.isInteger(count) || count < 1 || count > 20) {
      setError('Enter the total number of speakers, from 1 to 20.');
      return undefined;
    }
    return count;
  };

  const start = async () => {
    if (running.current || downloadState) return;
    const count = getSelectedSpeakerCount();
    if (count === undefined) return;
    const executionSource = resolvePostCallExecutionSource(source);
    if (failedStage !== 'diarizing' && failedStage !== 'post-diarization-refresh') {
      if (executionSource === 'local') {
        if (!selectedLocalModel) {
          setError('No local transcription model is available. Download a model before continuing.');
          return;
        }
        if (!selectedLocalModel.available) {
          setError(`${selectedLocalModel.name} is not downloaded yet. Download it first or choose another local model.`);
          return;
        }
      } else if (remoteStatus === 'unreachable') {
        setError(remoteError || 'Remote transcription server is unreachable. Switch to Local on this Mac to continue.');
        return;
      }
    }
    if (diarizationMissing) {
      setError(`${isNemotron ? 'Nemotron-3' : 'Pyannote'} speaker model is not downloaded yet.`);
      return;
    }
    savePostCallSourcePreference(executionSource);
    if (executionSource === 'local' && selectedLocalKey) {
      savePostCallLocalModelPreference(selectedLocalKey);
    }
    running.current = true;
    cancellation.current = new AbortController();
    setCancelling(false);
    try {
      if (failedStage === 'diarizing') {
        await identifySpeakers(count);
      } else if (failedStage === 'pre-diarization-refresh') {
        await refreshTranscript('pre-diarization-refresh');
        await identifySpeakers(count);
      } else if (failedStage === 'post-diarization-refresh') {
        await refreshTranscript('post-diarization-refresh');
        completeWorkflow();
      } else {
        skippedEnhancementRef.current = false;
        await runWorkflow(count, executionSource);
      }
    } catch (cause) {
      const nextError = cause instanceof Error ? cause.message : String(cause);
      setFailedStage(activeStageRef.current);
      setError(nextError);
      setStage('error');
      if (!cancellation.current.signal.aborted) toast.error('Post-call processing failed', { description: nextError });
    } finally {
      running.current = false;
      setCancelling(false);
    }
  };

  const continueWithLiveTranscript = async () => {
    try {
      skippedEnhancementRef.current = true;
      await refreshTranscript('post-diarization-refresh');
      sessionStorage.setItem(storageKey, 'completed');
      setStage('idle');
      onComplete();
      toast.info('Using the live transcript', {
        description: 'Keeping the currently saved transcript without further processing.',
      });
    } catch (cause) {
      const nextError = cause instanceof Error ? cause.message : String(cause);
      setFailedStage('post-diarization-refresh');
      setError(nextError);
      setStage('error');
    }
  };

  const isWorking = stage === 'enhancing' || stage === 'diarizing' || stage === 'refreshing';
  const visibleProgress = Math.max(4, Math.min(100, progress));
  const needsTranscriptionStep = failedStage !== 'diarizing' && failedStage !== 'post-diarization-refresh';
  const localModelMissing = source === 'local' && !modelsLoading && (!selectedLocalModel || !selectedLocalModel.available);
  const remoteBlocked = source === 'remote' && (remoteStatus === 'checking' || remoteStatus === 'unreachable');
  const startDisabled = !engine
    || Boolean(downloadState)
    || diarizationMissing
    || (needsTranscriptionStep && (
      (source === 'local' && (modelsLoading || localModelMissing))
      || remoteBlocked
    ));
  const showRemoteFailureRecovery = stage === 'error'
    && failedStage === 'enhancing'
    && source === 'remote'
    && error !== null;
  const diarizationDownloadSizeLabel = formatModelBytesMb(diarizationDownloadBytes);

  if (stage === 'idle') return null;

  const choiceClass = (selected: boolean) =>
    cn(
      'h-9 rounded-lg border text-sm font-semibold transition-[background-color,border-color,color,transform] active:scale-[0.97]',
      selected
        ? 'border-af-accent bg-af-accent text-af-on-accent'
        : 'border-af-border bg-af-panel-2 text-af-text-2 hover:border-af-border-strong hover:bg-af-hover hover:text-af-text',
    );

  const sourceTabClass = (selected: boolean) =>
    cn(
      'flex min-w-0 items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-af-accent/50',
      selected
        ? 'border-af-accent bg-af-accent/10 text-af-accent'
        : 'border-af-border bg-af-panel-2 text-af-text-2 hover:border-af-border-strong hover:bg-af-hover hover:text-af-text',
    );

  return (
    <PostCallHandoffCard
      centered
      busy={isWorking}
      onDismiss={!isWorking ? () => { void continueWithLiveTranscript(); } : undefined}
      title={
        isWorking
          ? 'Improving the transcript'
          : stage === 'error'
            ? 'Could not finish that step'
            : isNemotron
              ? 'Identify speakers with Nemotron'
              : 'How many people spoke?'
      }
      detail={
        isWorking
          ? message
          : isNemotron
            ? 'Re-transcribe the recording, then detect up to 8 speakers locally on this Mac.'
            : 'Include yourself. Re-transcribes the recording first, then labels speakers on this Mac.'
      }
    >
      {isWorking ? (
        <div className="space-y-2">
        <Link href={`/meeting-details?id=${encodeURIComponent(meetingId)}`} className="text-xs text-af-accent underline">Open this meeting</Link>
        <div className="h-1.5 overflow-hidden rounded-full bg-af-border">
          <div
            className="h-full rounded-full bg-af-accent transition-[width] duration-300"
            style={{ width: `${visibleProgress}%` }}
          />
        </div>
        <Button variant="ghost" disabled={cancelling} onClick={() => {
          setCancelling(true);
          cancellation.current.abort();
          setMessage('Cancelling after the current native operation finishes…');
        }}>{cancelling ? 'Cancelling…' : 'Cancel processing'}</Button>
        </div>
      ) : (
        <div className="min-w-0 space-y-3">
          {engineError && <p role="alert" className="text-sm text-af-danger">{engineError}</p>}
          {!engine && !engineError && (
            <p role="status" className="text-sm text-af-text-3">Loading diarization settings…</p>
          )}
          {needsTranscriptionStep && stage === 'prompt' && (
            <div className="min-w-0 space-y-2.5 rounded-xl border border-af-border bg-af-panel-2/50 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-af-text">Transcription model</span>
                <span className="truncate text-[11px] text-af-text-3">
                  Speakers always run locally
                </span>
              </div>
              <div role="radiogroup" aria-label="Transcription source" className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  role="radio"
                  aria-checked={source === 'local'}
                  disabled={Boolean(downloadState)}
                  className={sourceTabClass(source === 'local')}
                  onClick={switchToLocal}
                >
                  <HardDrive className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">Local on this Mac</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={source === 'remote'}
                  disabled={Boolean(downloadState)}
                  className={sourceTabClass(source === 'remote')}
                  onClick={() => {
                    setSource('remote');
                    setError(null);
                    setDownloadError(null);
                  }}
                >
                  <Globe className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">Remote server</span>
                </button>
              </div>

              {source === 'local' ? (
                <div className="min-w-0 space-y-2">
                  <Select
                    value={selectedLocalKey}
                    onValueChange={(value) => {
                      userChangedModelRef.current = true;
                      setSelectedLocalKey(value);
                      setError(null);
                      setDownloadError(null);
                    }}
                    disabled={modelsLoading || Boolean(downloadState) || localModels.length === 0}
                  >
                    <SelectTrigger
                      aria-label="Local transcription model"
                      className="h-9 w-full min-w-0 overflow-hidden [&>span]:block [&>span]:min-w-0 [&>span]:truncate"
                      title={selectedLocalLabel}
                    >
                      <SelectValue
                        placeholder={
                          modelsLoading
                            ? 'Loading local models…'
                            : localModels.length === 0
                              ? 'No local models listed'
                              : 'Select a local model'
                        }
                      />
                    </SelectTrigger>
                    <SelectContent className="max-w-[var(--radix-select-trigger-width)]">
                      {localModels.map((model) => {
                        const key = localModelKey(model.provider, model.name);
                        return (
                          <SelectItem
                            key={key}
                            value={key}
                            className="whitespace-normal break-words"
                          >
                            {formatLocalModelOption(model)}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>

                  {selectedLocalModel && (
                    <div className="flex min-w-0 items-center justify-between gap-2 text-[11px]">
                      <span
                        className={cn(
                          'inline-flex min-w-0 items-center gap-1',
                          selectedLocalModel.available ? 'text-af-success' : 'text-af-warning',
                        )}
                      >
                        {selectedLocalModel.available
                          ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          : <AlertCircle className="h-3.5 w-3.5 shrink-0" />}
                        <span className="truncate">
                          {selectedLocalModel.available ? 'Downloaded' : 'Not downloaded'}
                          {formatModelSizeMb(selectedLocalModel.size_mb)
                            ? ` · ${formatModelSizeMb(selectedLocalModel.size_mb)}`
                            : ''}
                        </span>
                      </span>
                      <span className="shrink-0 text-af-text-3">No network calls</span>
                    </div>
                  )}

                  {!modelsLoading && !selectedLocalModel && (
                    <p role="alert" className="text-xs text-af-warning">
                      No local transcription model is available yet. Open Settings to install Parakeet or Whisper, or pick Remote server.
                    </p>
                  )}

                  {!modelsLoading && selectedLocalModel && !selectedLocalModel.available && !downloadState && (
                    <div role="alert" className="space-y-2 rounded-lg border border-af-warning/35 bg-af-warning/10 p-2.5">
                      <p className="break-words text-xs text-af-text">
                        <strong>{selectedLocalModel.name}</strong> is not downloaded yet
                        {formatModelSizeMb(selectedLocalModel.size_mb)
                          ? ` (${formatModelSizeMb(selectedLocalModel.size_mb)})`
                          : ''}. Download it to run fully offline. It will not fall back to remote.
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        className="h-8 w-full text-xs"
                        onClick={() => { void downloadLocalModel(selectedLocalModel); }}
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span className="truncate">
                          Download {selectedLocalModel.name}
                          {formatModelSizeMb(selectedLocalModel.size_mb)
                            ? ` (${formatModelSizeMb(selectedLocalModel.size_mb)})`
                            : ''}
                        </span>
                      </Button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="min-w-0 space-y-2">
                  <div className="min-w-0 rounded-lg border border-af-border bg-af-panel px-2.5 py-2">
                    <div
                      className="truncate text-xs font-medium text-af-text"
                      title={remoteConfig?.model || 'No remote model configured'}
                    >
                      {remoteConfig?.model || 'No remote model configured'}
                    </div>
                    <div
                      className="truncate text-[11px] text-af-text-3"
                      title={remoteConfig?.baseUrl || ''}
                    >
                      {remoteConfig?.baseUrl || 'Configure a server in Settings'}
                    </div>
                  </div>
                  {remoteStatus === 'checking' && (
                    <p role="status" className="flex items-center gap-1.5 text-[11px] text-af-text-3">
                      <Spinner size={12} /> Checking server availability…
                    </p>
                  )}
                  {remoteStatus === 'reachable' && (
                    <p role="status" className="flex items-center gap-1.5 text-[11px] text-af-success">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> Server reachable
                    </p>
                  )}
                  {remoteStatus === 'unreachable' && (
                    <div role="alert" className="space-y-2 rounded-lg border border-af-danger/35 bg-af-danger/10 p-2.5">
                      <p className="break-words text-xs text-af-danger">
                        {(() => {
                          const msg = (remoteError || 'Remote transcription server is unreachable.').trim();
                          return /[.!?]$/.test(msg) ? msg : `${msg}.`;
                        })()} Existing meeting data is unchanged.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          className="h-8 text-xs"
                          onClick={switchToLocal}
                        >
                          Use local instead
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 text-xs"
                          onClick={() => { void checkRemoteReachability(remoteConfig); }}
                        >
                          Check again
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="flex min-w-0 items-center justify-between gap-2 border-t border-af-border pt-2 text-[11px] text-af-text-3">
                <span className="inline-flex min-w-0 items-center gap-1">
                  <Cpu className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    Speaker model: {isNemotron ? 'Nemotron-3' : 'Pyannote'}
                  </span>
                </span>
                <span className={cn('shrink-0', diarizationMissing ? 'text-af-warning' : 'text-af-success')}>
                  {!engine ? 'Loading…' : diarizationMissing ? 'Not downloaded' : 'Local · ready'}
                </span>
              </div>

              {diarizationMissing && !downloadState && (
                <div role="alert" className="space-y-2 rounded-lg border border-af-warning/35 bg-af-warning/10 p-2.5">
                  <p className="break-words text-xs text-af-text">
                    {isNemotron ? 'Nemotron-3' : 'Pyannote'} speaker model is not downloaded yet
                    {diarizationDownloadSizeLabel ? ` (${diarizationDownloadSizeLabel})` : ''}.
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 w-full text-xs"
                    onClick={() => { void downloadDiarizationModel(); }}
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download {isNemotron ? 'Nemotron-3' : 'Pyannote'}
                    {diarizationDownloadSizeLabel ? ` (${diarizationDownloadSizeLabel})` : ''}
                  </Button>
                </div>
              )}

              {downloadState && (
                <div role="status" className="space-y-1.5 rounded-lg border border-af-accent/35 bg-af-accent/10 p-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs text-af-accent">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Spinner size={12} />
                      <span className="truncate">{downloadState.message}</span>
                    </span>
                    <span className="shrink-0 tabular-nums">{Math.round(downloadState.progress)}%</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-af-accent/20">
                    <div
                      className="h-full rounded-full bg-af-accent transition-[width] duration-150"
                      style={{ width: `${Math.max(4, Math.min(100, downloadState.progress))}%` }}
                    />
                  </div>
                </div>
              )}

              {downloadError && (
                <p role="alert" className="break-words text-xs text-af-danger">{downloadError}</p>
              )}
            </div>
          )}

          {engine && !isNemotron && (
            <>
              <div className="grid grid-cols-4 gap-2">
                {[1, 2, 3, 4, 5, 6, 7, 8].map((count) => (
                  <button
                    key={count}
                    type="button"
                    className={choiceClass(!autoDetectSpeakers && speakerCount === String(count))}
                    onClick={() => {
                      setSpeakerCount(String(count));
                      setAutoDetectSpeakers(false);
                      setError(null);
                    }}
                  >
                    {count}
                  </button>
                ))}
                <button
                  type="button"
                  className={`col-span-4 ${choiceClass(autoDetectSpeakers)}`}
                  onClick={() => {
                    setAutoDetectSpeakers(true);
                    setError(null);
                  }}
                >
                  Auto-detect
                </button>
              </div>
              <input
                type="number"
                min={1}
                max={20}
                value={autoDetectSpeakers ? '' : speakerCount}
                placeholder={autoDetectSpeakers ? 'Speakers will be detected automatically' : undefined}
                onFocus={() => setAutoDetectSpeakers(false)}
                onChange={(event) => {
                  setSpeakerCount(event.target.value);
                  setAutoDetectSpeakers(false);
                }}
                className={cn(fieldClass, 'h-9')}
                aria-label="Total number of speakers"
              />
            </>
          )}
          {error && (
            <div role="alert" className="space-y-2">
              <p className="break-words text-sm text-af-danger">{error}</p>
              {showRemoteFailureRecovery && (
                <p className="text-xs text-af-text-3">
                  Your existing transcript and speaker labels are unchanged.
                </p>
              )}
            </div>
          )}
          {isNemotron && (
            <div className="space-y-2">
              {showRemoteFailureRecovery && (
                <Button className="w-full" onClick={switchToLocal}>
                  Use local instead
                </Button>
              )}
              <Button
                className="w-full"
                variant={showRemoteFailureRecovery ? 'outline' : 'default'}
                disabled={startDisabled}
                onClick={() => { void start(); }}
              >
                {stage === 'error' ? 'Retry auto-detect' : 'Auto-detect & continue'}
              </Button>
            </div>
          )}
          <div className={cn('flex flex-wrap items-center gap-2', isNemotron ? 'justify-center' : 'justify-end')}>
            <Button variant="ghost" disabled={Boolean(downloadState)} onClick={() => { void continueWithLiveTranscript(); }}>
              Keep live transcript
            </Button>
            {!isNemotron && showRemoteFailureRecovery && (
              <Button variant="secondary" onClick={switchToLocal}>
                Use local instead
              </Button>
            )}
            {!isNemotron && <Button disabled={startDisabled} onClick={() => { void start(); }}>
              {stage === 'error' ? 'Retry' : 'Continue'}
            </Button>}
          </div>
        </div>
      )}
    </PostCallHandoffCard>
  );
}
