export const TASK_MARKERS = {
  refs: 'via refs',
  branch: 'branch',
  declared: 'declared',
  manual: 'set manually',
  cleared: 'task cleared manually',
} as const;

export type TimerTaskSource = 'declared' | 'branch';

export function appendTaskMarker(
  provenance: string | null | undefined,
  taskId: string | null,
  source: Exclude<keyof typeof TASK_MARKERS, 'cleared'>,
): string {
  const marker = taskId === null ? TASK_MARKERS.cleared : `task #${taskId} ${TASK_MARKERS[source]}`;
  return provenance ? `${provenance}; ${marker}` : marker;
}
