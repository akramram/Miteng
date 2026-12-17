/**
 * Labs voice profiles: a contact's voice, learned from the call audio of a
 * meeting they spoke in. Later meetings name a matching speaker after them
 * when speakers are identified. Rust keeps each voice under its contact's
 * current name and forgets it when the contact is deleted.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface VoiceProfile {
  person_id: string;
  name: string;
  /** Clear turns the voice was learned from. */
  samples: number;
  /** Meetings those turns came from. */
  meetings: number;
}

/** "14 clear turns in 3 meetings" */
export function describeVoiceSource(profile: Pick<VoiceProfile, 'samples' | 'meetings'>): string {
  const meetings = Math.max(1, profile.meetings);
  return `${profile.samples} clear turn${profile.samples === 1 ? '' : 's'} in ${meetings} meeting${meetings === 1 ? '' : 's'}`;
}

export const VOICE_PROFILES_CHANGED_EVENT = 'meetily-voice-profiles-changed';

function announce() {
  window.dispatchEvent(new Event(VOICE_PROFILES_CHANGED_EVENT));
}

export function listVoiceProfiles(): Promise<VoiceProfile[]> {
  return invoke<VoiceProfile[]>('list_voice_profiles');
}

/**
 * Without a meeting, (re)learns the voice from all the contact's recent
 * meetings, including ones recorded since it was first learned. With one,
 * adds that meeting's audio to the voice.
 */
export async function learnContactVoice(personId: string, meetingId?: string): Promise<VoiceProfile> {
  const profile = await invoke<VoiceProfile>('enroll_person_voice', { personId, meetingId: meetingId ?? null });
  announce();
  return profile;
}

/** Adds one named speaker's lines in a saved meeting to their voice. */
export async function learnSpeakerVoice(meetingId: string, speaker: string): Promise<VoiceProfile> {
  const profile = await invoke<VoiceProfile>('enroll_voice_profile', { meetingId, speaker });
  announce();
  return profile;
}

export interface BatchVoiceFailure {
  person_id: string;
  name: string;
  reason: string;
}

export interface BatchVoiceResult {
  learned: VoiceProfile[];
  skipped: BatchVoiceFailure[];
  unavailable?: string | null;
}

export interface BatchVoiceProgress {
  current: number;
  total: number;
  person_id: string;
  name: string;
  status: 'learning' | 'learned' | 'skipped';
  reason?: string;
}

/**
 * Learns voices for a batch of contacts, reusing the loaded ONNX models
 * across all meetings and contacts.
 */
export async function learnContactVoices(
  personIds: string[],
  onProgress?: (progress: BatchVoiceProgress) => void,
): Promise<BatchVoiceResult> {
  if (personIds.length === 0) {
    return { learned: [], skipped: [], unavailable: null };
  }
  let unlisten: UnlistenFn | null = null;
  if (onProgress) {
    try {
      unlisten = await listen<BatchVoiceProgress>('voice-profiles-batch-progress', (event) => {
        onProgress(event.payload);
      });
    } catch {
      // Browser preview or non-Tauri test environments may not support event listeners.
    }
  }
  try {
    const result = await invoke<BatchVoiceResult>('enroll_people_voices', { personIds });
    if (result.learned.length > 0) {
      announce();
    }
    return result;
  } finally {
    unlisten?.();
  }
}

export async function forgetVoice(personId: string): Promise<void> {
  await invoke('delete_voice_profile', { personId });
  announce();
}

export function describeVoiceError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
