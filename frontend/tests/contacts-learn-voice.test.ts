import { afterEach, describe, expect, mock, test } from 'bun:test';

type ProgressHandler = (event: { payload: unknown }) => void;

const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
let nextResult: unknown = { learned: [], skipped: [], unavailable: null };
let progressHandler: ProgressHandler | null = null;
let unlistenCount = 0;

mock.module('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    invokeCalls.push({ cmd, args });
    if (progressHandler) {
      progressHandler({
        payload: { current: 1, total: 2, person_id: 'p1', name: 'Alice', status: 'learning' },
      });
    }
    return nextResult;
  },
}));

mock.module('@tauri-apps/api/event', () => ({
  listen: async (_event: string, handler: ProgressHandler) => {
    progressHandler = handler;
    return () => {
      unlistenCount += 1;
      progressHandler = null;
    };
  },
}));

const events: string[] = [];
if (typeof globalThis.window === 'undefined') {
  (globalThis as unknown as { window: { dispatchEvent: (e: Event) => boolean } }).window = {
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  };
}

const { learnContactVoices, VOICE_PROFILES_CHANGED_EVENT } = await import('../src/lib/voice-profiles');

afterEach(() => {
  invokeCalls.length = 0;
  events.length = 0;
  unlistenCount = 0;
  progressHandler = null;
  nextResult = { learned: [], skipped: [], unavailable: null };
});

describe('learnContactVoices', () => {
  test('short-circuits when no personIds are provided', async () => {
    const result = await learnContactVoices([]);
    expect(result).toEqual({ learned: [], skipped: [], unavailable: null });
    expect(invokeCalls).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  test('streams progress, announces when voices are learned, and unlistens', async () => {
    nextResult = {
      learned: [{ person_id: 'p1', name: 'Alice', samples: 6, meetings: 2 }],
      skipped: [{ person_id: 'p2', name: 'Bob', reason: 'No clear audio' }],
      unavailable: null,
    };
    const seen: unknown[] = [];
    const result = await learnContactVoices(['p1', 'p2'], (p) => seen.push(p));

    expect(invokeCalls).toEqual([{ cmd: 'enroll_people_voices', args: { personIds: ['p1', 'p2'] } }]);
    expect(seen).toEqual([{ current: 1, total: 2, person_id: 'p1', name: 'Alice', status: 'learning' }]);
    expect(result.learned).toHaveLength(1);
    expect(result.skipped).toHaveLength(1);
    expect(unlistenCount).toBe(1);
    expect(events).toContain(VOICE_PROFILES_CHANGED_EVENT);
  });

  test('does not announce when all contacts were skipped', async () => {
    nextResult = {
      learned: [],
      skipped: [{ person_id: 'p2', name: 'Bob', reason: 'No meetings' }],
      unavailable: null,
    };
    await learnContactVoices(['p2']);
    expect(events).toHaveLength(0);
  });
});
