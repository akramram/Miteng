import { beforeEach, expect, test } from 'bun:test';
import { editedSpeaker, persistSpeakerFromHere, persistSpeakerRename, persistTurnSpeaker } from '../../src/lib/live-speaker-edits';

beforeEach(() => {
  const values = new Map<string, string>();
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
    clear: () => values.clear(), key: () => null, get length() { return values.size; },
  };
});

test('raw native history and future turns recover names only for their meeting', () => {
  persistSpeakerRename('one', 'Speaker 1', 'Alice');
  persistSpeakerRename('one', 'Alice', 'Bob');
  expect(editedSpeaker('one', 0, 'Speaker 1')).toBe('Bob');
  expect(editedSpeaker('one', 10, 'Speaker 1')).toBe('Bob');
  expect(editedSpeaker('two', 0, 'Speaker 1')).toBe('Speaker 1');
  expect(editedSpeaker('one', 1, 'You')).toBe('You');
});

test('sequence overrides survive changing UI IDs, merges and clearing a label', () => {
  persistTurnSpeaker('one', 0, 'Alice');
  persistSpeakerRename('one', 'Alice', 'Bob');
  expect(editedSpeaker('one', 0, 'Speaker 2')).toBe('Bob');
  expect(editedSpeaker('one', 1, 'Speaker 2')).toBe('Speaker 2');
  persistTurnSpeaker('one', 0, '');
  expect(editedSpeaker('one', 0, 'Speaker 2')).toBeUndefined();
});

test('restoring a previous name does not create alias cycles', () => {
  persistSpeakerRename('one', 'Speaker 1', 'Alice');
  persistSpeakerRename('one', 'Alice', 'Speaker 1');
  expect(editedSpeaker('one', 0, 'Speaker 1')).toBe('Speaker 1');
});

test('failed persistence is surfaced before UI edit acknowledgement', () => {
  localStorage.setItem = () => { throw new Error('quota'); };
  expect(() => persistSpeakerRename('one', 'Speaker 1', 'Alice')).toThrow('quota');
});

test('overlap names survive live history, reload and per-turn overrides', () => {
  persistSpeakerRename('one', 'Speaker 3', 'Host');
  expect(editedSpeaker('one', 0, 'You + Speaker 3 + Speaker 6')).toBe('You + Host + Speaker 6');
  persistTurnSpeaker('one', 1, 'You + Host + Speaker 6');
  persistSpeakerRename('one', 'Speaker 6', 'Guest name');
  expect(editedSpeaker('one', 1, 'Speaker 3')).toBe('You + Host + Guest name');
  expect(editedSpeaker('two', 0, 'Speaker 3 + Speaker 6')).toBe('Speaker 3 + Speaker 6');
});

test('onward speaker split preserves earlier lines and inherits future live lines across multiple switches', () => {
  // 1. Start of recording: Speaker 1 is Mas Rona (Telkom), Speaker 2 is another participant.
  persistSpeakerRename('m1', 'Speaker 1', 'Mas Rona (Telkom)');
  expect(editedSpeaker('m1', 1, 'Speaker 1')).toBe('Mas Rona (Telkom)');
  expect(editedSpeaker('m1', 2, 'Speaker 2')).toBe('Speaker 2');
  expect(editedSpeaker('m1', 3, 'Speaker 1')).toBe('Mas Rona (Telkom)');

  // 2. Midway (seq 4): Mas Dena speaks with similar voice, so diarizer still emits Speaker 1.
  //    User selects seq 4 and switches Mas Rona -> Mas Dena from here onward.
  persistSpeakerFromHere('m1', 4, 'Mas Rona (Telkom)', 'Mas Dena (Telkom)');
  expect(editedSpeaker('m1', 1, 'Speaker 1')).toBe('Mas Rona (Telkom)');
  expect(editedSpeaker('m1', 2, 'Speaker 2')).toBe('Speaker 2');
  expect(editedSpeaker('m1', 3, 'Speaker 1')).toBe('Mas Rona (Telkom)');
  expect(editedSpeaker('m1', 4, 'Speaker 1')).toBe('Mas Dena (Telkom)');
  // Newly arriving live segments inherit Mas Dena (Telkom), while other speakers stay untouched.
  expect(editedSpeaker('m1', 5, 'Speaker 1')).toBe('Mas Dena (Telkom)');
  expect(editedSpeaker('m1', 6, 'You')).toBe('You');
  expect(editedSpeaker('m1', 7, 'Speaker 1')).toBe('Mas Dena (Telkom)');

  // 3. Later (seq 10): Mas Rona speaks again (arriving as Speaker 1 -> Mas Dena).
  //    User selects seq 10 and switches Mas Dena -> Mas Rona from here onward.
  persistSpeakerFromHere('m1', 10, 'Mas Dena (Telkom)', 'Mas Rona (Telkom)');
  // Beginning remains Mas Rona, middle remains Mas Dena, seq 10+ and future lines become Mas Rona.
  expect(editedSpeaker('m1', 1, 'Speaker 1')).toBe('Mas Rona (Telkom)');
  expect(editedSpeaker('m1', 3, 'Speaker 1')).toBe('Mas Rona (Telkom)');
  expect(editedSpeaker('m1', 4, 'Speaker 1')).toBe('Mas Dena (Telkom)');
  expect(editedSpeaker('m1', 7, 'Speaker 1')).toBe('Mas Dena (Telkom)');
  expect(editedSpeaker('m1', 9, 'Speaker 2')).toBe('Speaker 2');
  expect(editedSpeaker('m1', 10, 'Speaker 1')).toBe('Mas Rona (Telkom)');
  expect(editedSpeaker('m1', 11, 'Speaker 1')).toBe('Mas Rona (Telkom)');
  expect(editedSpeaker('m1', 15, 'Speaker 1')).toBe('Mas Rona (Telkom)');
});

test('whole-meeting rename and per-line overrides compose cleanly with onward splits', () => {
  persistSpeakerRename('m2', 'Speaker 1', 'Mas Rona');
  persistSpeakerFromHere('m2', 4, 'Mas Rona', 'Mas Dena');
  persistSpeakerFromHere('m2', 8, 'Mas Dena', 'Mas Rona');
  // Single-line override inside the middle range stays pinned unless edited again.
  persistTurnSpeaker('m2', 5, 'Guest');
  // Whole-meeting rename of Mas Rona -> Rona Wijaya updates both beginning and end, leaving middle Mas Dena & Guest intact.
  persistSpeakerRename('m2', 'Mas Rona', 'Rona Wijaya');
  expect(editedSpeaker('m2', 1, 'Speaker 1')).toBe('Rona Wijaya');
  expect(editedSpeaker('m2', 4, 'Speaker 1')).toBe('Mas Dena');
  expect(editedSpeaker('m2', 5, 'Speaker 1')).toBe('Guest');
  expect(editedSpeaker('m2', 8, 'Speaker 1')).toBe('Rona Wijaya');
  expect(editedSpeaker('m2', 12, 'Speaker 1')).toBe('Rona Wijaya');
});
