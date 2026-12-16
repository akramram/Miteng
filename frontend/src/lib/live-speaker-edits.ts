import { resolveSpeaker, replaceSpeakerComponent } from '@/utils/speakerUtils';
/** Meeting-scoped display edits. Keep native source labels intact and replay edits
 * over live history and crash recovery using sequence IDs (UI IDs change on reload).
 * Persist before changing the UI so a failed storage write cannot look successful.
 */
export interface OnwardRule {
  fromSequence: number;
  from: string;
  to: string;
}

type Edits = {
  aliases: Record<string, string>;
  turns: Record<string, string>;
  onward?: OnwardRule[];
};
const key = (id: string) => `meetily-speaker-edits:${id}`;

export function activeSpeakerMeeting(): string | null {
  return typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem('indexeddb_current_meeting_id');
}

function read(id: string): Edits {
  const value = localStorage.getItem(key(id));
  if (!value) return { aliases: {}, turns: {}, onward: [] };
  const parsed = JSON.parse(value) as Edits;
  if (!parsed.aliases || !parsed.turns) throw new Error('Invalid saved speaker edits');
  return {
    aliases: parsed.aliases,
    turns: parsed.turns,
    onward: Array.isArray(parsed.onward) ? parsed.onward : [],
  };
}

export function editedSpeaker(id: string | null, sequence: number, source?: string): string | undefined {
  if (!id) return source;
  const edits = read(id);
  if (Object.hasOwn(edits.turns, String(sequence))) return edits.turns[String(sequence)] || undefined;
  let current = source ? resolveSpeaker(source, edits.aliases) : source;
  if (!current) return current;
  for (const rule of edits.onward ?? []) {
    if (sequence >= rule.fromSequence) {
      current = replaceSpeakerComponent(current, rule.from, rule.to);
    }
  }
  return current;
}

export function persistSpeakerRename(id: string, from: string, to: string): Record<string, string> {
  const edits = read(id);
  // Flatten aliases once; resolving a chain can cycle when a name is restored.
  for (const [raw, name] of Object.entries(edits.aliases)) edits.aliases[raw] = replaceSpeakerComponent(name, from, to);
  for (const [turn, name] of Object.entries(edits.turns)) edits.turns[turn] = replaceSpeakerComponent(name, from, to);
  for (const rule of edits.onward ?? []) {
    rule.from = replaceSpeakerComponent(rule.from, from, to);
    rule.to = replaceSpeakerComponent(rule.to, from, to);
  }
  Object.defineProperty(edits.aliases, from, { value: to, enumerable: true, writable: true, configurable: true });
  localStorage.setItem(key(id), JSON.stringify(edits));
  return edits.aliases;
}

export function persistSpeakerFromHere(id: string, fromSequence: number, from: string, to: string) {
  const edits = read(id);
  const onward = edits.onward ?? [];
  onward.push({ fromSequence, from, to });
  edits.onward = onward;
  for (const [turn, name] of Object.entries(edits.turns)) {
    if (Number(turn) >= fromSequence && name) {
      edits.turns[turn] = replaceSpeakerComponent(name, from, to);
    }
  }
  localStorage.setItem(key(id), JSON.stringify(edits));
}

export function persistTurnSpeaker(id: string, sequence: number, speaker: string) {
  const edits = read(id);
  edits.turns[String(sequence)] = speaker;
  localStorage.setItem(key(id), JSON.stringify(edits));
}
