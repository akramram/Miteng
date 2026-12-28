import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const localStore = new Map<string, string>();
const sessionStore = new Map<string, string>();
const events = new Map<string, (event: any) => void>();
const calls: Array<[string, any]> = [];

let parakeetModels: any[] = [];
let whisperModels: any[] = [];
let postCallConfig = { provider: 'remote', model: 'Systran/faster-whisper-large-v3' };
let remoteConfig = { baseUrl: 'http://192.0.2.10:8000', model: 'Systran/faster-whisper-large-v3', apiKey: null, prompt: null };
let remoteReachable = true;
let diarizationStatus: any = {
  active_engine: 'nemotron',
  nemotron_available: true,
  pyannote_available: true,
  current_available: true,
  nemotron_download_size: 400506656,
  pyannote_download_size: 29656117,
};
let failRetranscriptionWith: string | null = null;

Object.assign(globalThis, {
  React,
  localStorage: {
    getItem: (key: string) => localStore.get(key) ?? null,
    setItem: (key: string, value: string) => { localStore.set(key, value); },
    removeItem: (key: string) => { localStore.delete(key); },
  },
  sessionStorage: {
    getItem: (key: string) => sessionStore.get(key) ?? null,
    setItem: (key: string, value: string) => { sessionStore.set(key, value); },
  },
  window: { addEventListener: () => {}, removeEventListener: () => {} },
});

mock.module('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: any) => {
    events.set(name, fn);
    return () => { events.delete(name); };
  },
}));

mock.module('@tauri-apps/api/core', () => ({
  invoke: async (name: string, args: any) => {
    calls.push([name, args]);
    if (name === 'parakeet_get_available_models') return parakeetModels;
    if (name === 'whisper_get_available_models') return whisperModels;
    if (name === 'api_get_post_call_transcript_config') return postCallConfig;
    if (name === 'api_get_remote_asr_config') return remoteConfig;
    if (name === 'remote_asr_test_connection') {
      if (!remoteReachable) {
        throw new Error('Remote transcription server http://192.0.2.10:8000 is unreachable: connection refused');
      }
      return [remoteConfig.model];
    }
    if (name === 'parakeet_download_model') {
      parakeetModels = parakeetModels.map((model) => model.name === args.modelName ? { ...model, status: 'Available' } : model);
      return null;
    }
    if (name === 'whisper_download_model') {
      whisperModels = whisperModels.map((model) => model.name === args.modelName ? { ...model, status: 'Available' } : model);
      return null;
    }
    if (name === 'download_diarization_models') {
      diarizationStatus = { ...diarizationStatus, nemotron_available: true, pyannote_available: true, current_available: true };
      return null;
    }
    if (name === 'diarization_get_status') return diarizationStatus;
    if (name === 'start_retranscription_command') {
      if (failRetranscriptionWith) {
        queueMicrotask(() => {
          events.get('retranscription-error')?.({ payload: { meeting_id: args.meetingId, error: failRetranscriptionWith } });
        });
      }
      return null;
    }
    if (name === 'diarize_meeting') return { num_speakers: 2, labeled: 4 };
    return null;
  },
}));

mock.module('@/hooks/useDiarizationEngine', () => ({
  useDiarizationEngine: () => ({
    engine: diarizationStatus.active_engine,
    status: diarizationStatus,
    error: null,
    isNemotron: diarizationStatus.active_engine === 'nemotron',
    refresh: () => {},
  }),
}));
mock.module('@/contexts/ConfigContext', () => ({
  useConfig: () => ({ selectedLanguage: 'en', transcriptModelConfig: { provider: 'parakeet', model: 'parakeet-tdt-0.6b-v3-int8' } }),
}));
mock.module('@/lib/parakeet', () => ({ isVisibleParakeetModel: () => true }));
mock.module('@/lib/workspace-api', () => ({ announceChange: () => {} }));
mock.module('sonner', () => ({ toast: { success() {}, error() {}, info() {} } }));
mock.module('@/components/PostCallHandoffCard', () => ({
  PostCallHandoffCard: ({ children, title, detail, onDismiss }: any) => (
    <section data-title={title} onKeyDown={(event: any) => { if (event.key === 'Escape') onDismiss?.(); }}>
      <div>{title}</div>
      <div>{detail}</div>
      {children}
    </section>
  ),
}));
mock.module('@/components/ui/button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
mock.module('@/components/ui/spinner', () => ({ Spinner: () => <span>spinner</span> }));
mock.module('@/components/ui/select', () => ({
  Select: ({ value, onValueChange, children }: any) => (
    <select data-select="local-model" value={value} onChange={(event: any) => onValueChange?.(event.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: any) => <>{children}</>,
  SelectItem: ({ value, children }: any) => <option value={value}>{children}</option>,
}));

const { PostCallProcessingWorker } = await import('../../src/components/MeetingDetails/PostCallProcessingWorker');

let root: ReactTestRenderer;
const onRefetch = mock(async () => {});
const onComplete = mock(() => {});

const textOf = (node: any): string => {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return node.children ? node.children.map(textOf).join('') : '';
};
const findButton = (label: string) =>
  root.root.findAllByType('button').find((node) => textOf(node).includes(label));

beforeEach(() => {
  localStore.clear();
  sessionStore.clear();
  calls.length = 0;
  events.clear();
  onRefetch.mockClear();
  onComplete.mockClear();
  parakeetModels = [{ name: 'parakeet-tdt-0.6b-v3-int8', size_mb: 670, status: 'Available' }];
  whisperModels = [{ name: 'large-v3-turbo', size_mb: 1549, status: 'Available' }];
  postCallConfig = { provider: 'remote', model: 'Systran/faster-whisper-large-v3' };
  remoteConfig = { baseUrl: 'http://192.0.2.10:8000', model: 'Systran/faster-whisper-large-v3', apiKey: null, prompt: null };
  remoteReachable = true;
  failRetranscriptionWith = null;
  diarizationStatus = {
    active_engine: 'nemotron',
    nemotron_available: true,
    pyannote_available: true,
    current_available: true,
    nemotron_download_size: 400506656,
    pyannote_download_size: 29656117,
  };
});

afterEach(async () => {
  await act(async () => root?.unmount());
});

async function mountWorker() {
  await act(async () => {
    root = create(
      <PostCallProcessingWorker
        enabled
        meetingId="m-1"
        meetingFolderPath="/recordings/m-1"
        onRefetchTranscripts={onRefetch}
        onComplete={onComplete}
      />,
    );
  });
  await act(async () => { await Promise.resolve(); });
}

test('defaults to local on first use, makes no network call, and sends local model to backend', async () => {
  await mountWorker();
  expect(calls.some(([name]) => name === 'remote_asr_test_connection')).toBe(false);
  expect(findButton('Local on this Mac')?.props['aria-checked']).toBe(true);
  expect(calls.some(([name]) => name === 'start_retranscription_command')).toBe(false);

  await act(async () => findButton('Auto-detect & continue')!.props.onClick());
  const startCall = calls.find(([name]) => name === 'start_retranscription_command');
  expect(startCall?.[1]).toMatchObject({
    meetingId: 'm-1',
    provider: 'whisper',
    model: 'large-v3-turbo',
  });
  expect(calls.some(([name]) => name === 'remote_asr_test_connection')).toBe(false);
  expect(localStore.get('af-post-call-transcription-source')).toBe('local');
  expect(localStore.get('af-post-call-local-model')).toBe('whisper:large-v3-turbo');
});

test('remembers remote choice, sends remote provider when reachable, and detects unreachable remote', async () => {
  localStore.set('af-post-call-transcription-source', 'remote');
  remoteReachable = false;
  await mountWorker();

  expect(findButton('Remote server')?.props['aria-checked']).toBe(true);
  expect(calls.some(([name]) => name === 'remote_asr_test_connection')).toBe(true);
  expect(textOf(root.toJSON())).toContain('unreachable');
  expect(textOf(root.toJSON())).toContain('Existing meeting data is unchanged');
  expect(findButton('Auto-detect & continue')?.props.disabled).toBe(true);

  await act(async () => findButton('Use local instead')!.props.onClick());
  expect(findButton('Local on this Mac')?.props['aria-checked']).toBe(true);
  expect(findButton('Auto-detect & continue')?.props.disabled).toBe(false);

  await act(async () => findButton('Auto-detect & continue')!.props.onClick());
  const startCall = calls.find(([name]) => name === 'start_retranscription_command');
  expect(startCall?.[1]).toMatchObject({ provider: 'whisper', model: 'large-v3-turbo' });
});

test('remote runtime failure keeps existing meeting intact and lets user switch to local', async () => {
  localStore.set('af-post-call-transcription-source', 'remote');
  remoteReachable = true;
  failRetranscriptionWith = 'Remote transcription server http://192.0.2.10:8000 is unreachable';
  await mountWorker();

  await act(async () => findButton('Auto-detect & continue')!.props.onClick());
  await act(async () => { await Promise.resolve(); });
  expect(textOf(root.toJSON())).toContain('Your existing transcript and speaker labels are unchanged.');
  expect(calls.some(([name]) => name === 'diarize_meeting')).toBe(false);

  failRetranscriptionWith = null;
  await act(async () => findButton('Use local instead')!.props.onClick());
  expect(findButton('Local on this Mac')?.props['aria-checked']).toBe(true);
  await act(async () => findButton('Auto-detect & continue')!.props.onClick());
  const retranscriptionCalls = calls.filter(([name]) => name === 'start_retranscription_command');
  expect(retranscriptionCalls).toHaveLength(2);
  expect(retranscriptionCalls[0][1].provider).toBe('remote');
  expect(retranscriptionCalls[1][1].provider).toBe('whisper');
  expect(retranscriptionCalls[1][1].model).toBe('large-v3-turbo');
});

test('missing local model blocks start, offers inline download, and never falls back to remote', async () => {
  parakeetModels = [{ name: 'parakeet-tdt-0.6b-v3-int8', size_mb: 670, status: 'Missing' }];
  whisperModels = [{ name: 'large-v3-turbo-q5_0', size_mb: 547, status: 'Missing' }];
  await mountWorker();

  expect(textOf(root.toJSON())).toContain('not downloaded yet');
  expect(textOf(root.toJSON())).toContain('670 MB');
  expect(findButton('Auto-detect & continue')?.props.disabled).toBe(true);
  expect(calls.some(([name]) => name === 'start_retranscription_command')).toBe(false);
  expect(calls.some(([name]) => name === 'remote_asr_test_connection')).toBe(false);

  await act(async () => findButton('Download parakeet-tdt-0.6b-v3-int8')!.props.onClick());
  expect(calls.some(([name, args]) => name === 'parakeet_download_model' && args.modelName === 'parakeet-tdt-0.6b-v3-int8')).toBe(true);
  expect(findButton('Auto-detect & continue')?.props.disabled).toBe(false);
});

test('missing diarization model blocks start and offers inline download', async () => {
  diarizationStatus = { ...diarizationStatus, nemotron_available: false, current_available: false };
  await mountWorker();

  expect(textOf(root.toJSON())).toContain('Nemotron-3 speaker model is not downloaded yet');
  expect(findButton('Auto-detect & continue')?.props.disabled).toBe(true);

  await act(async () => findButton('Download Nemotron-3')!.props.onClick());
  expect(calls.some(([name, args]) => name === 'download_diarization_models' && args.engine === 'nemotron')).toBe(true);
  expect(findButton('Auto-detect & continue')?.props.disabled).toBe(false);
});

test('cancel leaves meeting unchanged and does not overwrite saved source preference', async () => {
  localStore.set('af-post-call-transcription-source', 'remote');
  remoteReachable = true;
  await mountWorker();

  await act(async () => findButton('Local on this Mac')!.props.onClick());
  await act(async () => findButton('Keep live transcript')!.props.onClick());

  expect(calls.some(([name]) => name === 'start_retranscription_command')).toBe(false);
  expect(calls.some(([name]) => name === 'diarize_meeting')).toBe(false);
  expect(localStore.get('af-post-call-transcription-source')).toBe('remote');
  expect(onComplete).toHaveBeenCalledTimes(1);
});
