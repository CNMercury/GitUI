import { gitApi } from '../api';
import type { TaskSnapshot } from '../types';

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll a task until it reaches a terminal state (running -> succeeded/failed/cancelled). */
export async function pollTask(
  taskId: string,
  initial: TaskSnapshot | null,
  onUpdate?: (task: TaskSnapshot) => void,
  intervalMs = 300,
): Promise<TaskSnapshot> {
  let task = initial ?? (await gitApi.task(taskId)).task;
  onUpdate?.(task);
  while (task.status === 'running') {
    await delay(intervalMs);
    task = (await gitApi.task(taskId)).task;
    onUpdate?.(task);
  }
  return task;
}

export function taskFailureMessage(task: TaskSnapshot): string {
  if (task.status === 'cancelled') return '操作已取消，未留下锁或半成品。';
  return task.error?.message || '操作失败，请稍后重试。';
}
