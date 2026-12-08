import type { Request, Response } from 'express';
import type { AuthenticatedUser, Task } from '@ronl/shared';
import { mayWorkTask } from './may-work-task';
import { auditLog } from '@middleware/audit.middleware';
import { operatonService } from '@services/operaton.service';
import { sendProblem } from '@utils/problem';

/**
 * Who may work a task: the people its process names for it. The tenant check
 * (tenant-access.ts) decides which organisation; this decides who within it.
 *
 * Operaton does not decide this for us. The backend calls the engine as one
 * service user, so the engine accepts a claim or a completion from anybody the
 * backend lets through.
 */

export { mayWorkTask, type TaskCandidates } from './may-work-task';

/**
 * Refuse with 403 NOT_CANDIDATE, audited as a failure of `action`, when the
 * caller may not work the task. Returns whether it refused. Call it after the
 * tenant check, so that nothing about another organisation's task shows in the
 * answer. Throws when the candidates cannot be read: the caller's catch then
 * answers an error, and nothing is done.
 */
export async function refuseNonCandidate(
  req: Request,
  res: Response,
  user: Pick<AuthenticatedUser, 'userId' | 'roles'>,
  task: Task,
  action: string
): Promise<boolean> {
  const candidates = await operatonService.getTaskCandidates(task.id);
  if (mayWorkTask(user, task, candidates)) return false;
  auditLog(req, action, 'failure', { taskId: task.id, reason: 'NOT_CANDIDATE' });
  sendProblem(res, req, {
    status: 403,
    code: 'NOT_CANDIDATE',
    detail: 'U mag deze taak niet uitvoeren.',
  });
  return true;
}
