/**
 * A task's form with its "Documenten bij deze taak" block above it. Used by
 * the Infra-board task panel and the caseworker inbox, so both refuse to
 * complete a task while a linked document, figure or kredietcheck answer is
 * missing, and both send the same variables.
 *
 * The form appears once the documents are read. A form-js form has its own
 * submit button, so a form shown earlier could be submitted before it is known
 * what the task asks; that submit was refused, and the notice was gone as soon
 * as the documents arrived (#508).
 */
import { useCallback, useState } from 'react';
import type { Task } from '@ronl/shared';
import TaskFormViewer from '../CaseworkerDashboard/TaskFormViewer';
import type { MissingItem } from '../../services/rip-documents.types';
import TaskDocuments, { type TaskDocumentsState } from './TaskDocuments';

interface Props {
  task: Pick<Task, 'id' | 'processInstanceId' | 'taskDefinitionKey'>;
  variables: Record<string, unknown> | null;
  onCompleted: () => void;
  onError: () => void;
  /**
   * Read the task's Infra-board documents. Off for a task of a process that
   * has none (the caseworker inbox passes isRipTask): the form then shows at
   * once, with no read to wait for or to fail (#498).
   */
  documents?: boolean;
}

const EMPTY: TaskDocumentsState = { loading: true, blockedText: null, variables: {} };
const NONE: TaskDocumentsState = { loading: false, blockedText: null, variables: {} };

export default function TaskCompletion({
  task,
  variables,
  onCompleted,
  onError,
  documents = true,
}: Props) {
  const [docState, setDocState] = useState<TaskDocumentsState>(documents ? EMPTY : NONE);
  const [formData, setFormData] = useState<Record<string, unknown>>({});
  const [serverMissing, setServerMissing] = useState<MissingItem[] | null>(null);

  const onState = useCallback((s: TaskDocumentsState) => {
    setDocState(s);
    setServerMissing(null);
  }, []);

  return (
    <>
      {documents && (
        <TaskDocuments
          key={task.id}
          task={task}
          formData={formData}
          serverMissing={serverMissing}
          onState={onState}
        />
      )}
      {!docState.loading && (
        <TaskFormViewer
          taskId={task.id}
          variables={variables}
          extraVariables={docState.variables}
          blockedText={docState.blockedText}
          onFormData={setFormData}
          onMissing={setServerMissing}
          onCompleted={onCompleted}
          onError={onError}
        />
      )}
    </>
  );
}
