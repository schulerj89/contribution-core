export type MilestoneStatus = 'done' | 'next' | 'planned';

export interface Milestone {
  readonly id: number;
  readonly title: string;
  readonly status: MilestoneStatus;
}

/** Mirrors the table in docs/ARCHITECTURE.md §12. */
export const MILESTONES: readonly Milestone[] = [
  { id: 1, title: 'Architecture docs + repo structure', status: 'done' },
  { id: 2, title: 'Pure TypeScript contribution core', status: 'next' },
  { id: 3, title: 'Minimal browser editor', status: 'planned' },
  { id: 4, title: 'Input→paint instrumentation', status: 'planned' },
  { id: 5, title: 'React shell + subscriptions', status: 'planned' },
  { id: 6, title: 'Performance HUD + benchmark harness', status: 'planned' },
  { id: 7, title: 'Large-document stress testing', status: 'planned' },
  { id: 8, title: 'IndexedDB draft persistence', status: 'planned' },
  { id: 9, title: 'Offline queue + mocked sync', status: 'planned' },
  { id: 10, title: 'Community policies + recommendations', status: 'planned' },
  { id: 11, title: 'Resumable media upload', status: 'planned' },
  { id: 12, title: 'Failure Lab', status: 'planned' },
  { id: 13, title: 'Architecture docs + demo polish', status: 'planned' },
];
