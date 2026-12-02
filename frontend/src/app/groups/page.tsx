'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { GroupsList } from '@/components/groups/GroupsList';
import { GroupDetailView } from '@/components/groups/GroupDetailView';
import { UngroupedView } from '@/components/groups/UngroupedView';

function GroupsPageInner() {
  const params = useSearchParams();
  const groupId = params.get('id');
  if (params.get('ungrouped')) return <UngroupedView />;
  return groupId ? <GroupDetailView key={groupId} groupId={groupId} /> : <GroupsList />;
}

export default function GroupsPage() {
  return (
    <Suspense fallback={<div className="h-full bg-af-panel" />}>
      <GroupsPageInner />
    </Suspense>
  );
}
