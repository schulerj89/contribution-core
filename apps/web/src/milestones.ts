export type MilestoneStatus = 'done' | 'next' | 'planned';

export interface Milestone {
  readonly id: number;
  readonly title: string;
  readonly status: MilestoneStatus;
}

/**
 * Mirrors the table in docs/ARCHITECTURE.md §12.
 *
 * Kept in sync by hand, and worth keeping honest: this list was still claiming
 * milestone 8 was "next" long after 8, 10, 11 and 13 had shipped, which made
 * the demo the least accurate document in the repository.
 *
 * Persistence and offline sync were pulled ahead of the React and measurement
 * work after Milestone 4: the performance picture was already in focus, and the
 * editor lost everything on refresh until 5 landed. Reasoning in ARCHITECTURE §12.
 */
export const MILESTONES: readonly Milestone[] = [
  { id: 1, title: 'Architecture docs + repo structure', status: 'done' },
  { id: 2, title: 'Pure TypeScript contribution core', status: 'done' },
  { id: 3, title: 'Minimal browser editor', status: 'done' },
  { id: 4, title: 'Input→paint instrumentation', status: 'done' },
  { id: 5, title: 'IndexedDB draft persistence', status: 'done' },
  { id: 6, title: 'Offline queue + mocked sync', status: 'done' },
  { id: 7, title: 'React shell + subscriptions', status: 'done' },
  { id: 8, title: 'Performance HUD + benchmark harness', status: 'done' },
  { id: 9, title: 'Large-document stress testing', status: 'next' },
  { id: 10, title: 'Community policies + recommendations', status: 'done' },
  { id: 11, title: 'Resumable media upload', status: 'done' },
  { id: 12, title: 'Failure Lab', status: 'planned' },
  { id: 13, title: 'Architecture docs + demo polish', status: 'done' },
  { id: 14, title: 'Browser-owned text input', status: 'done' },
];
