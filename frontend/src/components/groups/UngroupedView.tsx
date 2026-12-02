'use client';

/** Meetings filed in no group and the action items still open from them. */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Search } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Panel, Skeleton } from '@/components/ui/surface';
import { ActionItemsList } from '@/components/actions/ActionItemsList';
import { GroupMeetingList } from '@/components/groups/GroupBits';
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
              <GroupMeetingList meetings={meetings} />
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
