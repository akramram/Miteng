import type { RawModelInfo, RemoteAsrConfig } from '@/hooks/useTranscriptionModels';
import { isVisibleParakeetModel } from '@/lib/parakeet';

export type PostCallSource = 'local' | 'remote';
export type LocalTranscriptionProvider = 'parakeet' | 'whisper';

export interface LocalModelEntry {
  provider: LocalTranscriptionProvider;
  name: string;
  size_mb?: number;
  available: boolean;
  status: RawModelInfo['status'];
}

export interface PostCallTranscriptConfigLike {
  provider?: string;
  model?: string;
}

export const POST_CALL_SOURCE_STORAGE_KEY = 'af-post-call-transcription-source';
export const POST_CALL_LOCAL_MODEL_STORAGE_KEY = 'af-post-call-local-model';

const readStorage = (key: string): string | null => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
};

const writeStorage = (key: string, value: string): void => {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // Private browsing or blocked storage keeps the choice for this session only.
  }
};

/** Returns the saved post-call source, defaulting to `'local'` on first use. */
export function loadPostCallSourcePreference(): PostCallSource {
  const stored = readStorage(POST_CALL_SOURCE_STORAGE_KEY);
  return stored === 'remote' ? 'remote' : 'local';
}

export function savePostCallSourcePreference(source: PostCallSource): void {
  writeStorage(POST_CALL_SOURCE_STORAGE_KEY, source);
}

export function loadPostCallLocalModelPreference(): string | null {
  const stored = readStorage(POST_CALL_LOCAL_MODEL_STORAGE_KEY);
  return stored && stored.includes(':') ? stored : null;
}

export function savePostCallLocalModelPreference(modelKey: string): void {
  if (modelKey.includes(':')) writeStorage(POST_CALL_LOCAL_MODEL_STORAGE_KEY, modelKey);
}

/** Shared resolver for prompted and automatic runs without a dialog. */
export function resolvePostCallExecutionSource(override?: PostCallSource): PostCallSource {
  if (override === 'local' || override === 'remote') return override;
  return loadPostCallSourcePreference();
}

export function localModelKey(provider: LocalTranscriptionProvider, name: string): string {
  return `${provider}:${name}`;
}

export function buildLocalModelList(
  parakeetModels: RawModelInfo[],
  whisperModels: RawModelInfo[],
): LocalModelEntry[] {
  const parakeet: LocalModelEntry[] = parakeetModels
    .filter((model) => isVisibleParakeetModel(model.name))
    .map((model) => ({
      provider: 'parakeet',
      name: model.name,
      size_mb: model.size_mb,
      available: model.status === 'Available',
      status: model.status,
    }));
  const whisper: LocalModelEntry[] = whisperModels.map((model) => ({
    provider: 'whisper',
    name: model.name,
    size_mb: model.size_mb,
    available: model.status === 'Available',
    status: model.status,
  }));
  return [...parakeet, ...whisper];
}

function normalizeLocalProvider(provider?: string): LocalTranscriptionProvider | null {
  if (provider === 'parakeet') return 'parakeet';
  if (provider === 'whisper' || provider === 'localWhisper') return 'whisper';
  return null;
}

export const PREFERRED_LOCAL_WHISPER_MODEL = 'large-v3-turbo';

export function pickDefaultLocalModel(
  models: LocalModelEntry[],
  savedKey: string | null,
  postCallConfig?: PostCallTranscriptConfigLike,
  liveConfig?: PostCallTranscriptConfigLike,
): LocalModelEntry | undefined {
  if (models.length === 0) return undefined;
  if (savedKey) {
    const savedMatch = models.find((model) => localModelKey(model.provider, model.name) === savedKey);
    if (savedMatch) return savedMatch;
  }
  // Prefer the full Whisper large-v3-turbo model over live/post-call defaults on first use.
  const preferredTurbo = models.find(
    (model) => model.provider === 'whisper' && model.name === PREFERRED_LOCAL_WHISPER_MODEL && model.available,
  );
  if (preferredTurbo) return preferredTurbo;
  const postCallProvider = normalizeLocalProvider(postCallConfig?.provider);
  if (postCallProvider) {
    const exact = models.find((model) => model.provider === postCallProvider && model.name === postCallConfig?.model);
    if (exact) return exact;
  }
  const liveProvider = normalizeLocalProvider(liveConfig?.provider);
  if (liveProvider) {
    const exact = models.find((model) => model.provider === liveProvider && model.name === liveConfig?.model);
    if (exact) return exact;
  }
  // Prefer any downloaded Whisper model over Parakeet because Parakeet does not support Indonesian.
  return models.find((model) => model.available && model.provider === 'whisper')
    ?? models.find((model) => model.available && model.provider === 'parakeet')
    ?? models[0];
}

export function formatModelSizeMb(sizeMb?: number): string | null {
  if (typeof sizeMb !== 'number' || !Number.isFinite(sizeMb) || sizeMb <= 0) return null;
  return `${Math.round(sizeMb)} MB`;
}

export function formatModelBytesMb(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatLocalModelOption(model: LocalModelEntry): string {
  const providerLabel = model.provider === 'parakeet' ? 'Parakeet' : 'Whisper';
  const statusLabel = model.available ? 'Downloaded' : 'Not downloaded';
  const sizeLabel = formatModelSizeMb(model.size_mb);
  return sizeLabel
    ? `${providerLabel}: ${model.name} (${statusLabel}, ${sizeLabel})`
    : `${providerLabel}: ${model.name} (${statusLabel})`;
}

export function isRemoteUnreachableError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('unreachable')
    || lower.includes('timed out')
    || lower.includes('timeout')
    || lower.includes('connection refused')
    || lower.includes('econnrefused')
    || lower.includes('failed to connect')
    || lower.includes('remote transcription server');
}

export function formatRemoteEndpoint(config: Pick<RemoteAsrConfig, 'baseUrl' | 'model'> | null): string {
  if (!config) return 'No remote server configured';
  return config.baseUrl ? `${config.model} · ${config.baseUrl}` : config.model;
}
