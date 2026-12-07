'use client';

/** Meetings filed in no group and the action items still open from them. */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, FolderInput, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Panel, Skeleton } from '@/components/ui/surface';
import { ActionItemsList } from '@/components/actions/ActionItemsList';
import { GroupMeetingList, GroupPicker } from '@/components/groups/GroupBits';
import { moveMeetingsToGroup } from '@/lib/meeting-actions';
import {
  listActionItems,
  listUngroupedMeetings,
  onWorkspaceChange,
  type ActionItem,
  type GroupMeetingRow,
} from '@/lib/workspace-api';

export function UngroupedView() {
  const [query, setQuery] = useState('');
  const [meetings, setMeetings] = useState<GroupMeetingRow[] | null>(null);
  const [openItems, setOpenItems] = useState<ActionItem[] | null>(null);
  const [reloads, setReloads] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // Only meetings still listed count; a search or a move can hide picked ones.
  const picked = meetings?.filter((meeting) => selected.has(meeting.meetingId)) ?? [];

  const toggle = (meetingId: string, on: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(meetingId);
      else next.delete(meetingId);
      return next;
    });

  const moveTo = async (groupId: string | null, name?: string) => {
    if (!groupId) return;
    if (await moveMeetingsToGroup(picked.map((meeting) => meeting.meetingId), groupId, name)) setSelected(new Set());
  };

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      listUngroupedMeetings(query)
        .then((rows) => current && setMeetings(rows))
        .catch((error) => {
          console.error('Could not load meetings without a group', error);
          if (current) setMeetings([]);
        });
    }, query ? 300 : 0);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [query, reloads]);

  const loadItems = useCallback(async () => {
    try {
      setOpenItems(await listActionItems({ ungrouped: true, openOnly: true, limit: 100 }));
    } catch {
      setOpenItems([]);
    }
  }, []);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  useEffect(
    () =>
      onWorkspaceChange(['groups', 'meetings', 'actions'], (change) => {
        if (change.kind === 'actions' && change.source === 'list') return;
        setReloads((count) => count + 1);
        void loadItems();
      }),
    [loadItems],
  );

  return (
    <div className="h-full overflow-y-auto bg-af-panel">
      <div className="mx-auto w-full max-w-3xl px-8 pb-24 pt-8 animate-af-rise">
        <Link href="/groups" className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-af-text-3 transition-colors hover:bg-af-hover hover:text-af-text">
          <ArrowLeft className="h-3.5 w-3.5" />
          Groups
        </Link>

        <header className="mt-3">
          <h1 className="text-2xl font-semibold tracking-tight text-af-text">No group</h1>
          <p className="mt-1 text-sm text-af-text-3">Meetings not filed in any group. File one from its page, the sidebar or All meetings.</p>
        </header>

        <div className="mt-5 flex flex-col gap-4">
          <Panel
            title="Still open"
            action={openItems && openItems.length > 0 ? <span className="text-xs tabular-nums text-af-text-4">{openItems.length}</span> : undefined}
          >
            {openItems === null ? (
              <Skeleton className="h-16" />
            ) : openItems.length === 0 ? (
              <p className="py-2 text-[13px] leading-relaxed text-af-text-3">Nothing open from meetings without a group.</p>
            ) : (
              <ActionItemsList items={openItems} onItemsChange={setOpenItems} bulk className="-mx-2" />
            )}
          </Panel>

          <Panel title="Meetings">
            <div className="relative mb-2">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-af-text-4" />
              <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search words said or people" className="h-8 pl-9 text-xs" />
            </div>
            {meetings === null ? (
              <Skeleton className="h-24" />
            ) : meetings.length === 0 ? (
              <p className="py-3 text-[13px] text-af-text-3">{query.trim() ? 'No meetings match.' : 'Every meeting is in a group.'}</p>
            ) : (
              <>
                <div className="mb-1 flex h-9 items-center gap-2.5 px-1">
                  <Checkbox
                    checked={picked.length === 0 ? false : picked.length === meetings.length ? true : 'indeterminate'}
                    onCheckedChange={(checked) => setSelected(new Set(checked === true ? meetings.map((meeting) => meeting.meetingId) : []))}
                    aria-label="Select all meetings"
                  />
                  <span className="flex-1 text-xs text-af-text-3">{picked.length ? `${picked.length} selected` : 'Select all'}</span>
                  {picked.length > 0 && (
                    <GroupPicker
                      value={null}
                      onChange={(groupId, name) => void moveTo(groupId, name)}
                      align="end"
                      trigger={
                        <Button size="xs" variant="ghost">
                          <FolderInput />
                          Move to group
                        </Button>
                      }
                    />
                  )}
                </div>
                <GroupMeetingList meetings={meetings} selected={selected} onToggle={toggle} />
              </>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
