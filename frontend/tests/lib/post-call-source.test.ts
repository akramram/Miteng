import { beforeEach, describe, expect, test } from 'bun:test';
import {
  buildLocalModelList,
  formatLocalModelOption,
  formatModelBytesMb,
  formatModelSizeMb,
  isRemoteUnreachableError,
  loadPostCallLocalModelPreference,
  loadPostCallSourcePreference,
  pickDefaultLocalModel,
  POST_CALL_LOCAL_MODEL_STORAGE_KEY,
  POST_CALL_SOURCE_STORAGE_KEY,
  resolvePostCallExecutionSource,
  savePostCallLocalModelPreference,
  savePostCallSourcePreference,
} from '../../src/lib/post-call-source';

const store = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  },
});

beforeEach(() => {
  store.clear();
});

describe('post-call source preference', () => {
  test('defaults to local on first use and on invalid values', () => {
    expect(loadPostCallSourcePreference()).toBe('local');
    expect(resolvePostCallExecutionSource()).toBe('local');
    store.set(POST_CALL_SOURCE_STORAGE_KEY, 'unknown');
    expect(loadPostCallSourcePreference()).toBe('local');
  });

  test('saves and restores explicit local/remote selection', () => {
    savePostCallSourcePreference('remote');
    expect(loadPostCallSourcePreference()).toBe('remote');
    expect(resolvePostCallExecutionSource()).toBe('remote');
    expect(resolvePostCallExecutionSource('local')).toBe('local');

    savePostCallSourcePreference('local');
    expect(store.get(POST_CALL_SOURCE_STORAGE_KEY)).toBe('local');
    expect(loadPostCallSourcePreference()).toBe('local');
  });

  test('stores valid local model keys only', () => {
    savePostCallLocalModelPreference('invalid');
    expect(loadPostCallLocalModelPreference()).toBeNull();
    savePostCallLocalModelPreference('whisper:large-v3-turbo-q5_0');
    expect(store.get(POST_CALL_LOCAL_MODEL_STORAGE_KEY)).toBe('whisper:large-v3-turbo-q5_0');
    expect(loadPostCallLocalModelPreference()).toBe('whisper:large-v3-turbo-q5_0');
  });
});

describe('local model selection and formatting', () => {
  const parakeetModels = [
    { name: 'parakeet-tdt-0.6b-v3-int8', size_mb: 670, status: 'Available' as const },
  ];
  const whisperModels = [
    { name: 'large-v3-turbo-q5_0', size_mb: 547.4, status: 'Missing' as const },
    { name: 'base', size_mb: 142, status: 'Available' as const },
  ];

  test('builds combined list with download status and sizes', () => {
    const models = buildLocalModelList(parakeetModels, whisperModels);
    expect(models).toHaveLength(3);
    expect(models[0]).toMatchObject({ provider: 'parakeet', name: 'parakeet-tdt-0.6b-v3-int8', available: true, size_mb: 670 });
    expect(models[1]).toMatchObject({ provider: 'whisper', name: 'large-v3-turbo-q5_0', available: false, size_mb: 547.4 });
  });

  test('prefers saved dialog choice, then downloaded large-v3-turbo, then configured local, then downloaded Whisper over Parakeet', () => {
    const withTurbo = buildLocalModelList(parakeetModels, [
      { name: 'large-v3-turbo-q5_0', size_mb: 547.4, status: 'Available' as const },
      { name: 'large-v3-turbo', size_mb: 1549, status: 'Available' as const },
      { name: 'base', size_mb: 142, status: 'Available' as const },
    ]);
    // Saved dialog choice wins even when large-v3-turbo is downloaded.
    expect(pickDefaultLocalModel(withTurbo, 'parakeet:parakeet-tdt-0.6b-v3-int8')?.name).toBe('parakeet-tdt-0.6b-v3-int8');
    expect(pickDefaultLocalModel(withTurbo, 'whisper:large-v3-turbo-q5_0')?.name).toBe('large-v3-turbo-q5_0');
    // Downloaded large-v3-turbo wins over live and post-call model settings.
    expect(
      pickDefaultLocalModel(
        withTurbo,
        null,
        { provider: 'parakeet', model: 'parakeet-tdt-0.6b-v3-int8' },
        { provider: 'localWhisper', model: 'base' },
      )?.name,
    ).toBe('large-v3-turbo');

    // Missing large-v3-turbo falls back to configured order, then downloaded Whisper over Parakeet.
    const withoutTurboDownloaded = buildLocalModelList(parakeetModels, [
      { name: 'large-v3-turbo', size_mb: 1549, status: 'Missing' as const },
      { name: 'large-v3-turbo-q5_0', size_mb: 547.4, status: 'Available' as const },
      { name: 'base', size_mb: 142, status: 'Available' as const },
    ]);
    expect(pickDefaultLocalModel(withoutTurboDownloaded, null, { provider: 'localWhisper', model: 'base' })?.name).toBe('base');
    expect(
      pickDefaultLocalModel(
        withoutTurboDownloaded,
        null,
        { provider: 'remote', model: 'Systran/faster-whisper-large-v3' },
      )?.name,
    ).toBe('large-v3-turbo-q5_0');

    // With any downloaded Whisper model and remote post-call config, Whisper wins over Parakeet.
    const models = buildLocalModelList(parakeetModels, whisperModels);
    expect(pickDefaultLocalModel(models, 'whisper:large-v3-turbo-q5_0')?.name).toBe('large-v3-turbo-q5_0');
    expect(pickDefaultLocalModel(models, null, { provider: 'remote', model: 'Systran/faster-whisper-large-v3' })?.name)
      .toBe('base');

    // Without any downloaded Whisper model, Parakeet is still picked.
    const parakeetOnlyAvailable = buildLocalModelList(parakeetModels, [
      { name: 'large-v3-turbo', size_mb: 1549, status: 'Missing' as const },
    ]);
    expect(
      pickDefaultLocalModel(parakeetOnlyAvailable, null, { provider: 'remote', model: 'Systran/faster-whisper-large-v3' })?.name,
    ).toBe('parakeet-tdt-0.6b-v3-int8');
  });

  test('falls back to first listed missing model when nothing is downloaded', () => {
    const models = buildLocalModelList(
      [{ name: 'parakeet-tdt-0.6b-v3-int8', size_mb: 670, status: 'Missing' }],
      [],
    );
    expect(pickDefaultLocalModel(models, null)?.available).toBe(false);
    expect(formatLocalModelOption(models[0])).toBe('Parakeet: parakeet-tdt-0.6b-v3-int8 (Not downloaded, 670 MB)');
  });

  test('formats sizes and detects remote unreachable errors', () => {
    expect(formatModelSizeMb(670.4)).toBe('670 MB');
    expect(formatModelSizeMb(0)).toBeNull();
    expect(formatModelBytesMb(382 * 1024 * 1024)).toBe('382.0 MB');
    expect(isRemoteUnreachableError('Remote transcription server http://192.0.2.10:8000 is unreachable: error sending request')).toBe(true);
    expect(isRemoteUnreachableError('Request timed out')).toBe(true);
    expect(isRemoteUnreachableError('SQLite constraint failed')).toBe(false);
  });
});
