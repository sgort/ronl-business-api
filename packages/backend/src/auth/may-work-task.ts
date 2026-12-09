import type { AuthenticatedUser, Task } from '@ronl/shared';

/**
 * The candidate rule on its own, with no imports that reach the database:
 * rip-documents.service uses it for who may link a task's documents (#498).
 * task-access.ts re-exports it.
 */

/** The people and groups (Keycloak realm roles, here) a task names as candidates. */
export interface TaskCandidates {
  groups: string[];
  users: string[];
}

/**
 * True for a member of a candidate group, a person named as candidate, and the
 * person the task is assigned to. A claimed task stays open to the rest of its
 * group: there is no way to release a claim, so binding it to one person would
 * strand the case when they are away.
 *
 * A task that names nobody is refused. The task list does not show it either.
 */
export function mayWorkTask(
  user: Pick<AuthenticatedUser, 'userId' | 'roles'>,
  task: Pick<Task, 'assignee'>,
  candidates: TaskCandidates
): boolean {
  const roles = user.roles ?? [];
  return (
    task.assignee === user.userId ||
    candidates.users.includes(user.userId) ||
    candidates.groups.some((group) => roles.includes(group))
  );
}
