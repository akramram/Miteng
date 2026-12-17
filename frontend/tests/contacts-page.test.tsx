import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, mock, test } from 'bun:test';

const people = [
  {
    id: 'p1',
    displayName: 'Alice',
    role: 'PM',
    company: 'Acme',
    email: 'alice@acme.test',
    meetingCount: 3,
    lastSeenAt: '2026-12-16T10:00:00Z',
    groups: [],
  },
  {
    id: 'p2',
    displayName: 'Bob',
    role: 'Eng',
    company: 'Acme',
    email: 'bob@acme.test',
    meetingCount: 0,
    lastSeenAt: null,
    groups: [],
  },
];

let labsVoiceProfiles = true;
const learnCalls: string[][] = [];
const toastCalls: Array<{ kind: string; title: string; description?: string }> = [];
let nextBatchResult = {
  learned: [{ person_id: 'p1', name: 'Alice', samples: 6, meetings: 2 }],
  skipped: [{ person_id: 'p2', name: 'Bob', reason: 'Bob is not named as a speaker in a saved meeting yet.' }],
  unavailable: null as string | null,
};

mock.module('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

mock.module('sonner', () => ({
  toast: {
    success: (title: string, opts?: { description?: string }) => toastCalls.push({ kind: 'success', title, description: opts?.description }),
    info: (title: string, opts?: { description?: string }) => toastCalls.push({ kind: 'info', title, description: opts?.description }),
    error: (title: string, opts?: { description?: string }) => toastCalls.push({ kind: 'error', title, description: opts?.description }),
  },
}));

mock.module('@/contexts/WorkspaceContext', () => ({
  useWorkspace: () => ({ people, peopleLoaded: true }),
}));

mock.module('@/hooks/useLabs', () => ({
  useLabs: () => ({ labs: { voiceProfiles: labsVoiceProfiles }, ready: true }),
}));

mock.module('@/hooks/useVoiceProfiles', () => ({
  useVoiceProfiles: () => [],
}));

mock.module('@/lib/voice-profiles', () => ({
  describeVoiceError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  learnContactVoices: async (personIds: string[], onProgress?: (p: unknown) => void) => {
    learnCalls.push(personIds);
    onProgress?.({ current: 1, total: personIds.length, person_id: personIds[0], name: 'Alice', status: 'learning' });
    return nextBatchResult;
  },
}));

mock.module('@/lib/workspace-api', () => ({
  announceChange: () => {},
  deletePerson: async () => {},
}));

mock.module('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    disabled,
    ...rest
  }: {
    checked?: boolean | 'indeterminate';
    onCheckedChange?: () => void;
    disabled?: boolean;
    'aria-label'?: string;
  }) => (
    <button
      type="button"
      data-checked={String(checked)}
      disabled={disabled}
      onClick={() => onCheckedChange?.()}
      aria-label={rest['aria-label']}
    />
  ),
}));

mock.module('@/components/groups/GroupBits', () => ({
  GroupChip: () => null,
}));

mock.module('@/components/people/ContactDialog', () => ({
  ContactDialog: () => null,
}));

mock.module('@/components/people/MergeContactsDialog', () => ({
  MergeContactsDialog: () => null,
}));

mock.module('@/components/ui/confirm-dialog', () => ({
  ConfirmDialog: () => null,
}));

mock.module('@/components/ui/select', () => ({
  Select: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
  DropdownMenuSeparator: () => null,
}));

const { default: ContactsPage } = await import('../src/app/contacts/page');

let root: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  learnCalls.length = 0;
  toastCalls.length = 0;
  labsVoiceProfiles = true;
});

function textOf(node: ReactTestRenderer): string {
  const parts: string[] = [];
  const walk = (n: unknown) => {
    if (typeof n === 'string' || typeof n === 'number') {
      parts.push(String(n));
    } else if (n && typeof n === 'object' && 'children' in n && Array.isArray((n as { children: unknown[] }).children)) {
      for (const child of (n as { children: unknown[] }).children) walk(child);
    }
  };
  walk(node.toJSON());
  return parts.join('');
}

describe('ContactsPage check all & learn all voice', () => {
  test('selects all shown contacts and runs batch learn voice with skip summary', async () => {
    await act(async () => {
      root = create(<ContactsPage />);
    });

    const selectAllBtn = root!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Select all contacts',
    );
    await act(async () => {
      selectAllBtn.props.onClick();
    });

    expect(textOf(root!)).toContain('2 selected');
    expect(textOf(root!)).toContain('Learn all voice');

    const learnBtn = root!.root.findAllByType('button').find((btn) =>
      btn.findAll((child) => child.children.includes('Learn all voice')).length > 0,
    );
    expect(learnBtn).toBeDefined();

    await act(async () => {
      await learnBtn!.props.onClick();
    });

    expect(learnCalls).toEqual([['p1', 'p2']]);
    expect(toastCalls).toEqual([
      {
        kind: 'success',
        title: 'Learned 1 voice',
        description: 'Skipped 1 (Bob) with no clear call audio.',
      },
    ]);
  });

  test('hides Learn all voice when Labs voiceProfiles is disabled', async () => {
    labsVoiceProfiles = false;
    await act(async () => {
      root = create(<ContactsPage />);
    });

    const selectAllBtn = root!.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Select all contacts',
    );
    await act(async () => {
      selectAllBtn.props.onClick();
    });

    expect(textOf(root!)).toContain('2 selected');
    expect(textOf(root!)).not.toContain('Learn all voice');
  });
});
