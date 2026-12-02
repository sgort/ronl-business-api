/**
 * Route tests for /v1/task (jwt + tenant): list, history, get, variables,
 * form-schema, claim, complete. operatonService, axios, and auditLog are mocked.
 */

import type { Request, Response, NextFunction } from 'express';

jest.mock('@auth/jwt.middleware', () => ({
  jwtMiddleware: (req: Request, res: Response, next: NextFunction) => {
    // An authenticated request that carries no user: the shape each handler's own
    // `if (!req.user)` guard is written for, which jwtMiddleware itself never produces.
    if (req.headers['x-test-no-user']) return next();
    if (!req.headers['x-test-auth'])
      return res.status(401).type('application/problem+json').json({
        type: 'about:blank',
        status: 401,
        title: 'Missing token',
        detail: 'Missing token',
        instance: req.originalUrl,
        code: 'MISSING_TOKEN',
      });
    req.user = {
      userId: 'u-1',
      tenantId: 'flevoland',
      roles: ['manager'],
      ...(req.headers['x-test-email'] ? { email: req.headers['x-test-email'] } : {}),
      ...(req.headers['x-test-name'] ? { displayName: req.headers['x-test-name'] } : {}),
    } as Request['user'];
    next();
  },
}));
jest.mock('@middleware/tenant.middleware', () => ({
  tenantMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
}));
jest.mock('@services/operaton.service', () => ({
  operatonService: {
    getUserTasks: jest.fn(),
    getCompletedTasks: jest.fn(),
    getTask: jest.fn(),
    getProcessVariables: jest.fn(),
    getAccessVariables: jest.fn(),
    getDeployedTaskForm: jest.fn(),
    getTaskCandidates: jest.fn(),
    claimTask: jest.fn(),
    completeTask: jest.fn(),
  },
}));
jest.mock('@middleware/audit.middleware', () => ({ auditLog: jest.fn() }));
jest.mock('@services/edocs.service', () => ({ edocsService: { serviceAccount: true } }));
jest.mock('@services/rip-documents/rip-documents.service', () => ({
  // No documents declared, unless a test says otherwise.
  checkTaskCompletion: jest.fn().mockResolvedValue({ missing: [], variables: {} }),
}));
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    isAxiosError: (e: unknown) => !!(e && (e as { isAxiosError?: boolean }).isAxiosError),
  },
}));
jest.mock('@utils/logger', () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import express from 'express';
import request from 'supertest';
import { versionMiddleware } from '@middleware/version.middleware';
import { expectToMatchOperation } from '../openapi/testing/conformance';
import taskRouter from './task.routes';
import { operatonService } from '@services/operaton.service';
import { auditLog } from '@middleware/audit.middleware';
import { checkTaskCompletion } from '@services/rip-documents/rip-documents.service';

const svc = operatonService as unknown as Record<string, jest.Mock>;
const mockAuditLog = auditLog as jest.Mock;

const app = express();
// versionMiddleware is app-wide in index.ts, not in the router, so a test
// app mounting the router alone answers without API-Version -- which
// expectToMatchOperation checks on every 2xx (ADR API-57). Mounting it here
// keeps the test app answering what the real one does (#269).
app.use(express.json());
app.use(versionMiddleware);
app.use('/v1/task', taskRouter);
const auth = (r: request.Test) => r.set('x-test-auth', '1');

// Operaton's own shapes, not the minimum an assertion happened to look at.
// These tests passed `{ id: 't1' }` for a Task until #269 -- satisfying every
// expectation in the file while matching nothing the frontend receives. The
// Task schema names five required fields; the conformance check enforces them.
const task = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  name: 'Beoordelen aanvraag',
  created: '2026-09-28T12:00:00.000Z',
  processInstanceId: 'pi-1',
  taskDefinitionKey: 'Task_Review',
  ...over,
});

const historicTask = (over: Record<string, unknown> = {}) => ({
  id: 'h1',
  processInstanceId: 'pi-1',
  taskDefinitionKey: 'Task_Review',
  startTime: '2026-09-28T11:00:00.000Z',
  ...over,
});

/** A form-js schema, which is what a deployed form is. */
const form = { id: 'task-form', type: 'default', components: [] };

/** Operaton-format process variables owned by the caller's tenant. */
const ownedVars = { municipality: { value: 'flevoland', type: 'String' } };

beforeEach(() => {
  jest.clearAllMocks();
  // Default: the caller ('manager') is in the task's candidate group.
  svc.getTaskCandidates.mockResolvedValue({ groups: ['manager'], users: [] });
  // Default: the task's process instance belongs to the caller's tenant.
  svc.getProcessVariables.mockResolvedValue(ownedVars);
  // The access check's own read (see the describe at the end of this file),
  // following whatever a test sets for the instance's variables.
  svc.getAccessVariables.mockImplementation(async (id: string) => {
    const vars = (await svc.getProcessVariables(id)) ?? {};
    return { municipality: vars.municipality?.value, applicantId: vars.applicantId?.value };
  });
});

describe('GET /v1/task', () => {
  it('401 without a token', async () => {
    const res = await request(app).get('/v1/task');
    expect(res.status).toBe(401);
    expectToMatchOperation(res, 'get', '/task');
  });

  it('lists tasks filtered by user roles + tenant and audits', async () => {
    svc.getUserTasks.mockResolvedValue([task()]);
    const res = await auth(request(app).get('/v1/task'));
    expect(res.status).toBe(200);
    expectToMatchOperation(res, 'get', '/task');
    expect(res.body.data).toEqual([task()]);
    expect(svc.getUserTasks).toHaveBeenCalledWith('u-1', 'flevoland', ['manager']);
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      'task.list',
      'success',
      expect.any(Object)
    );
  });

  it('500 on failure', async () => {
    svc.getUserTasks.mockRejectedValue(new Error('boom'));
    const res = await auth(request(app).get('/v1/task'));
    expect(res.status).toBe(500);
    expectToMatchOperation(res, 'get', '/task');
    expect(res.body.code).toBe('TASK_LIST_FAILED');
  });
});

describe('GET /v1/task/history', () => {
  it('returns completed tasks for the tenant', async () => {
    svc.getCompletedTasks.mockResolvedValue([historicTask()]);
    const res = await auth(request(app).get('/v1/task/history'));
    expect(res.status).toBe(200);
    expectToMatchOperation(res, 'get', '/task/history');
    expect(svc.getCompletedTasks).toHaveBeenCalledWith('flevoland');
  });

  it('500 on failure', async () => {
    svc.getCompletedTasks.mockRejectedValue(new Error('boom'));
    const res = await auth(request(app).get('/v1/task/history'));
    expect(res.status).toBe(500);
    expectToMatchOperation(res, 'get', '/task/history');
    expect(res.body.code).toBe('TASK_HISTORY_FAILED');
  });
});

describe('GET /v1/task/:id', () => {
  it('returns a task in the caller tenant', async () => {
    svc.getTask.mockResolvedValue(task());
    const res = await auth(request(app).get('/v1/task/t1'));
    expect(res.status).toBe(200);
    expectToMatchOperation(res, 'get', '/task/{id}');
    expect(res.body.data).toMatchObject({ id: 't1' });
  });

  it('403 TENANT_MISMATCH when the instance variable names another tenant', async () => {
    svc.getTask.mockResolvedValue(task({ tenantId: 'flevoland' }));
    svc.getProcessVariables.mockResolvedValue({
      municipality: { value: 'utrecht', type: 'String' },
    });
    const res = await auth(request(app).get('/v1/task/t1'));
    expect(res.status).toBe(403);
    expectToMatchOperation(res, 'get', '/task/{id}');
    expect(res.body.code).toBe('TENANT_MISMATCH');
  });

  it('opens a task whose Operaton tenant disagrees but whose variable is the caller tenant', async () => {
    svc.getTask.mockResolvedValue(task({ tenantId: 'utrecht' }));
    const res = await auth(request(app).get('/v1/task/t1'));
    expect(res.status).toBe(200);
    expectToMatchOperation(res, 'get', '/task/{id}');
    expect(svc.getProcessVariables).toHaveBeenCalledWith('pi-1');
  });

  it('403 TENANT_MISMATCH when the instance carries no municipality', async () => {
    svc.getTask.mockResolvedValue(task({ tenantId: 'flevoland' }));
    svc.getProcessVariables.mockResolvedValue({});
    const res = await auth(request(app).get('/v1/task/t1'));
    expect(res.status).toBe(403);
    expectToMatchOperation(res, 'get', '/task/{id}');
    expect(res.body.code).toBe('TENANT_MISMATCH');
  });

  it('404 when the task is not found', async () => {
    svc.getTask.mockRejectedValue(new Error('nope'));
    const res = await auth(request(app).get('/v1/task/t1'));
    expect(res.status).toBe(404);
    expectToMatchOperation(res, 'get', '/task/{id}');
    expect(res.body.code).toBe('TASK_NOT_FOUND');
  });
});

describe('GET /v1/task/:id/variables', () => {
  it('flattens process variables to plain values', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.getProcessVariables.mockResolvedValue({
      amount: { value: 42, type: 'Integer' },
      municipality: { value: 'flevoland', type: 'String' },
    });
    const res = await auth(request(app).get('/v1/task/t1/variables'));
    expect(res.status).toBe(200);
    expectToMatchOperation(res, 'get', '/task/{id}/variables');
    expect(res.body.data).toEqual({ amount: 42, municipality: 'flevoland' });
    expect(svc.getProcessVariables).toHaveBeenCalledWith('pi-1');
  });

  it('never returns the eDOCS author', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.getProcessVariables.mockResolvedValue({
      municipality: { value: 'flevoland', type: 'String' },
      edocsAuthor: { value: 'a@flevoland.nl', type: 'String' },
      edocsAuthorName: { value: 'An Example', type: 'String' },
    });
    const res = await auth(request(app).get('/v1/task/t1/variables'));
    expect(res.body.data).toEqual({ municipality: 'flevoland' });
  });

  it('checks access with the non-deserialising read, then reads the variables once to return them', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.getAccessVariables.mockResolvedValue({ municipality: 'flevoland', applicantId: undefined });
    await auth(request(app).get('/v1/task/t1/variables'));
    expect(svc.getAccessVariables).toHaveBeenCalledTimes(1);
    expect(svc.getProcessVariables).toHaveBeenCalledTimes(1);
  });

  it('does not read every variable for a task of another tenant', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.getAccessVariables.mockResolvedValue({ municipality: 'utrecht', applicantId: undefined });
    const res = await auth(request(app).get('/v1/task/t1/variables'));
    expect(res.status).toBe(403);
    expect(svc.getProcessVariables).not.toHaveBeenCalled();
  });

  it('403 TENANT_MISMATCH when the instance variable names another tenant', async () => {
    svc.getTask.mockResolvedValue(task({ tenantId: 'flevoland' }));
    svc.getProcessVariables.mockResolvedValue({
      municipality: { value: 'utrecht', type: 'String' },
    });
    const res = await auth(request(app).get('/v1/task/t1/variables'));
    expect(res.status).toBe(403);
    expectToMatchOperation(res, 'get', '/task/{id}/variables');
    expect(res.body.code).toBe('TENANT_MISMATCH');
  });

  it('500 when variables cannot be retrieved', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.getProcessVariables.mockRejectedValue(new Error('boom'));
    const res = await auth(request(app).get('/v1/task/t1/variables'));
    expect(res.status).toBe(500);
    expectToMatchOperation(res, 'get', '/task/{id}/variables');
    expect(res.body.code).toBe('TASK_VARIABLES_FAILED');
  });
});

describe('GET /v1/task/:id/form-schema', () => {
  beforeEach(() => svc.getTask.mockResolvedValue(task()));

  it('403 TENANT_MISMATCH when the instance variable names another tenant', async () => {
    svc.getTask.mockResolvedValue(task({ tenantId: 'flevoland' }));
    svc.getProcessVariables.mockResolvedValue({
      municipality: { value: 'utrecht', type: 'String' },
    });
    const res = await auth(request(app).get('/v1/task/t1/form-schema'));
    expect(res.status).toBe(403);
    expectToMatchOperation(res, 'get', '/task/{id}/form-schema');
    expect(res.body.code).toBe('TENANT_MISMATCH');
  });

  it('parses and returns a Camunda (JSON) form', async () => {
    svc.getDeployedTaskForm.mockResolvedValue({
      data: JSON.stringify(form),
      contentType: 'application/json',
    });
    const res = await auth(request(app).get('/v1/task/t1/form-schema'));
    expect(res.status).toBe(200);
    expectToMatchOperation(res, 'get', '/task/{id}/form-schema');
    expect(res.body.data).toEqual(form);
  });

  it('415 for an embedded HTML form', async () => {
    svc.getDeployedTaskForm.mockResolvedValue({ data: '<form/>', contentType: 'text/html' });
    const res = await auth(request(app).get('/v1/task/t1/form-schema'));
    expect(res.status).toBe(415);
    expectToMatchOperation(res, 'get', '/task/{id}/form-schema');
    expect(res.body.code).toBe('UNSUPPORTED_FORM_TYPE');
  });

  it('404 when the upstream returns a 404/400', async () => {
    svc.getDeployedTaskForm.mockRejectedValue({ isAxiosError: true, response: { status: 404 } });
    const res = await auth(request(app).get('/v1/task/t1/form-schema'));
    expect(res.status).toBe(404);
    expectToMatchOperation(res, 'get', '/task/{id}/form-schema');
    expect(res.body.code).toBe('FORM_NOT_FOUND');
  });

  it('500 for other failures', async () => {
    svc.getDeployedTaskForm.mockRejectedValue(new Error('boom'));
    const res = await auth(request(app).get('/v1/task/t1/form-schema'));
    expect(res.status).toBe(500);
    expectToMatchOperation(res, 'get', '/task/{id}/form-schema');
    expect(res.body.code).toBe('FORM_FETCH_FAILED');
  });
});

describe('POST /v1/task/:id/claim', () => {
  it('403 TENANT_MISMATCH when the instance variable names another tenant', async () => {
    svc.getTask.mockResolvedValue(task({ tenantId: 'flevoland' }));
    svc.getProcessVariables.mockResolvedValue({
      municipality: { value: 'utrecht', type: 'String' },
    });
    const res = await auth(request(app).post('/v1/task/t1/claim'));
    expect(res.status).toBe(403);
    expectToMatchOperation(res, 'post', '/task/{id}/claim');
    expect(res.body.code).toBe('TENANT_MISMATCH');
    expect(svc.claimTask).not.toHaveBeenCalled();
  });

  it('claims the task for the caller and audits', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.claimTask.mockResolvedValue(undefined);
    const res = await auth(request(app).post('/v1/task/t1/claim'));
    expect(res.status).toBe(200);
    expectToMatchOperation(res, 'post', '/task/{id}/claim');
    expect(res.body.data).toEqual({ taskId: 't1', assignee: 'u-1' });
    expect(svc.claimTask).toHaveBeenCalledWith('t1', 'u-1');
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      'task.claim',
      'success',
      expect.any(Object)
    );
  });

  it('500 on failure', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.claimTask.mockRejectedValue(new Error('boom'));
    const res = await auth(request(app).post('/v1/task/t1/claim'));
    expect(res.status).toBe(500);
    expectToMatchOperation(res, 'post', '/task/{id}/claim');
    expect(res.body.code).toBe('TASK_CLAIM_FAILED');
  });
});

describe('POST /v1/task/:id/complete', () => {
  it('403 TENANT_MISMATCH when the instance variable names another tenant', async () => {
    svc.getTask.mockResolvedValue(task({ tenantId: 'flevoland' }));
    svc.getProcessVariables.mockResolvedValue({
      municipality: { value: 'utrecht', type: 'String' },
    });
    const res = await auth(request(app).post('/v1/task/t1/complete')).send({ variables: {} });
    expect(res.status).toBe(403);
    expectToMatchOperation(res, 'post', '/task/{id}/complete');
    expect(res.body.code).toBe('TENANT_MISMATCH');
    expect(svc.completeTask).not.toHaveBeenCalled();
  });

  it.each(['municipality', 'originTenantId', 'applicantId'])(
    '400 RESERVED_VARIABLE when the body variables include %s',
    async (key) => {
      svc.getTask.mockResolvedValue(task());

      const res = await auth(request(app).post('/v1/task/t1/complete')).send({
        variables: { [key]: 'x', decision: 'granted' },
      });

      expect(res.status).toBe(400);
      expectToMatchOperation(res, 'post', '/task/{id}/complete');
      expect(res.body.code).toBe('RESERVED_VARIABLE');
      expect(res.body.detail).toBe(`Variables set at process start cannot be changed: ${key}`);
      expect(svc.completeTask).not.toHaveBeenCalled();
    }
  );

  it.each(['edocsAuthor', 'edocsAuthorName'])(
    '400 RESERVED_VARIABLE when the body variables include %s',
    async (key) => {
      svc.getTask.mockResolvedValue(task());
      const res = await auth(request(app).post('/v1/task/t1/complete')).send({
        variables: { [key]: 'x' },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('RESERVED_VARIABLE');
      expect(svc.completeTask).not.toHaveBeenCalled();
    }
  );

  it('stamps the member of staff who completed it as edocsAuthor', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.completeTask.mockResolvedValue(undefined);
    const res = await auth(request(app).post('/v1/task/t1/complete'))
      .set('x-test-email', 'a@flevoland.nl')
      .set('x-test-name', 'An Example')
      .send({ variables: { decision: 'granted' } });
    expect(res.status).toBe(200);
    expect(svc.completeTask).toHaveBeenCalledWith('t1', {
      variables: {
        decision: { value: 'granted', type: 'String' },
        edocsAuthor: { value: 'a@flevoland.nl', type: 'String' },
        edocsAuthorName: { value: 'An Example', type: 'String' },
      },
    });
  });

  it('sends a dynamic list to Operaton as a JSON string', async () => {
    // A form-js dynamic list submits an array of row objects. Operaton accepts a
    // Json variable only as a string; an array value was refused with a 400 and
    // the caseworker saw "Opslaan mislukt".
    svc.getTask.mockResolvedValue(task());
    svc.completeTask.mockResolvedValue(undefined);
    const gevallen = [
      { kenmerk: 'Geval 1', persoonWoontInBES: true },
      { kenmerk: 'Geval 2', persoonWoontInBES: false },
    ];
    const res = await auth(request(app).post('/v1/task/t1/complete')).send({
      variables: { gevallen },
    });
    expect(res.status).toBe(200);
    expect(svc.completeTask.mock.calls[0][1].variables.gevallen).toEqual({
      value: JSON.stringify(gevallen),
      type: 'Json',
    });
  });

  it('keeps the previous author when the token names nobody', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.completeTask.mockResolvedValue(undefined);
    await auth(request(app).post('/v1/task/t1/complete')).send({ variables: { decision: 'x' } });
    expect(svc.completeTask.mock.calls[0][1].variables).not.toHaveProperty('edocsAuthor');
  });

  it('400 RESERVED_VARIABLE lists two offending keys in body order', async () => {
    svc.getTask.mockResolvedValue(task());

    const res = await auth(request(app).post('/v1/task/t1/complete')).send({
      variables: { applicantId: 'u', decision: 'granted', municipality: 'utrecht' },
    });

    expect(res.status).toBe(400);
    expectToMatchOperation(res, 'post', '/task/{id}/complete');
    expect(res.body.code).toBe('RESERVED_VARIABLE');
    expect(res.body.detail).toBe(
      'Variables set at process start cannot be changed: applicantId, municipality'
    );
    expect(res.body.reserved).toEqual(['applicantId', 'municipality']);
    expect(svc.completeTask).not.toHaveBeenCalled();
  });

  it('403 TENANT_MISMATCH wins over a reserved key on a foreign-tenant task', async () => {
    svc.getTask.mockResolvedValue(task({ tenantId: 'flevoland' }));
    svc.getProcessVariables.mockResolvedValue({
      municipality: { value: 'utrecht', type: 'String' },
    });

    const res = await auth(request(app).post('/v1/task/t1/complete')).send({
      variables: { municipality: 'flevoland' },
    });

    expect(res.status).toBe(403);
    expectToMatchOperation(res, 'post', '/task/{id}/complete');
    expect(res.body.code).toBe('TENANT_MISMATCH');
    expect(svc.completeTask).not.toHaveBeenCalled();
  });

  it('infers variable types, completes the task, and audits', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.completeTask.mockResolvedValue(undefined);

    const res = await auth(request(app).post('/v1/task/t1/complete')).send({
      variables: { amount: 5, name: 'x', done: true },
    });

    expect(res.status).toBe(200);
    expectToMatchOperation(res, 'post', '/task/{id}/complete');
    expect(res.body.data).toEqual({ taskId: 't1', status: 'completed' });
    expect(svc.completeTask).toHaveBeenCalledWith('t1', {
      variables: {
        amount: { value: 5, type: 'Integer' },
        name: { value: 'x', type: 'String' },
        done: { value: true, type: 'Boolean' },
      },
    });
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      'task.complete',
      'success',
      expect.any(Object)
    );
  });

  it('500 on failure', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.completeTask.mockRejectedValue(new Error('boom'));
    const res = await auth(request(app).post('/v1/task/t1/complete')).send({ variables: {} });
    expect(res.status).toBe(500);
    expectToMatchOperation(res, 'post', '/task/{id}/complete');
    expect(res.body.code).toBe('TASK_COMPLETE_FAILED');
  });
});

describe('handler guards for an authenticated request without a user', () => {
  // jwtMiddleware always attaches req.user or rejects, so these guards are
  // defensive; they still have to answer 401 rather than crash on req.user.x.
  const noUser = (r: request.Test) => r.set('x-test-no-user', '1');

  it.each([
    ['get', '/v1/task'],
    ['get', '/v1/task/history'],
    ['get', '/v1/task/t-1'],
    ['get', '/v1/task/t-1/variables'],
    ['get', '/v1/task/t-1/form-schema'],
    ['post', '/v1/task/t-1/claim'],
    ['post', '/v1/task/t-1/complete'],
  ] as const)('%s %s -> 401 UNAUTHORIZED', async (method, path) => {
    const res = await noUser(request(app)[method](path));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });
});

describe('inferType, via the variables submitted on task completion', () => {
  it('tags each JSON value with the Operaton type Operaton expects', async () => {
    svc.getTask.mockResolvedValue({ id: 't-1', tenantId: 'flevoland' });
    svc.completeTask.mockResolvedValue(undefined);

    await auth(
      request(app)
        .post('/v1/task/t-1/complete')
        .send({
          variables: {
            akkoord: true,
            aantal: 3,
            bedrag: 12.5,
            toelichting: 'ok',
            bijlage: { naam: 'a.pdf' },
            reden: null,
          },
        })
    );

    expect(svc.completeTask).toHaveBeenCalledWith('t-1', {
      variables: {
        akkoord: { value: true, type: 'Boolean' },
        aantal: { value: 3, type: 'Integer' },
        bedrag: { value: 12.5, type: 'Double' },
        toelichting: { value: 'ok', type: 'String' },
        bijlage: { value: '{"naam":"a.pdf"}', type: 'Json' },
        reden: { value: null, type: 'Null' },
      },
    });
  });
});

describe('non-Error rejections', () => {
  // Operaton failures surface as bare strings often enough that the
  // 'Unknown error' fallback in each catch is a real path, not a formality.
  it.each([
    ['getUserTasks', 'get', '/v1/task', 500],
    ['getCompletedTasks', 'get', '/v1/task/history', 500],
    ['getTask', 'get', '/v1/task/t-1', 404],
    ['getProcessVariables', 'get', '/v1/task/t-1/variables', 500],
    ['getDeployedTaskForm', 'get', '/v1/task/t-1/form-schema', 500],
    ['claimTask', 'post', '/v1/task/t-1/claim', 500],
    ['completeTask', 'post', '/v1/task/t-1/complete', 500],
  ] as const)('%s rejecting with a string still answers %s', async (fn, method, path, status) => {
    svc.getTask.mockResolvedValue({ id: 't-1', tenantId: 'flevoland' });
    svc.getProcessVariables.mockResolvedValue(ownedVars);
    svc[fn].mockRejectedValue('socket hang up');
    const res = await auth(request(app)[method](path));
    expect(res.status).toBe(status);
    expect(res.body.status).toBe(status);
  });
});

describe('GET /:id/form-schema error mapping', () => {
  it('maps an Operaton 400 to 404, the same as a 404', async () => {
    // Operaton answers 400 — not 404 — when a task exists but has no deployed
    // form, which for the caller means the same thing: there is no form.
    svc.getTask.mockResolvedValue({ id: 't-1', tenantId: 'flevoland' });
    svc.getDeployedTaskForm.mockRejectedValue({
      isAxiosError: true,
      response: { status: 400 },
    });
    const res = await auth(request(app).get('/v1/task/t-1/form-schema'));
    expect(res.status).toBe(404);
    expectToMatchOperation(res, 'get', '/task/{id}/form-schema');
  });
});

describe('claim and complete are for the people the task names', () => {
  const routes = [
    ['claim', () => svc.claimTask],
    ['complete', () => svc.completeTask],
  ] as const;

  it.each(routes)('403 NOT_CANDIDATE on %s for a colleague with another role', async (op, fn) => {
    svc.getTask.mockResolvedValue(task());
    svc.getTaskCandidates.mockResolvedValue({ groups: ['rip-projectleider'], users: [] });
    const res = await auth(request(app).post(`/v1/task/t1/${op}`)).send({ variables: {} });
    expect(res.status).toBe(403);
    expectToMatchOperation(res, 'post', `/task/{id}/${op}`);
    expect(res.body.code).toBe('NOT_CANDIDATE');
    expect(fn()).not.toHaveBeenCalled();
    expect(mockAuditLog).toHaveBeenCalledWith(expect.anything(), `task.${op}`, 'failure', {
      taskId: 't1',
      reason: 'NOT_CANDIDATE',
    });
  });

  it.each(routes)('403 NOT_CANDIDATE on %s for a task that names nobody', async (op, fn) => {
    svc.getTask.mockResolvedValue(task());
    svc.getTaskCandidates.mockResolvedValue({ groups: [], users: [] });
    const res = await auth(request(app).post(`/v1/task/t1/${op}`)).send({ variables: {} });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NOT_CANDIDATE');
    expect(fn()).not.toHaveBeenCalled();
  });

  it.each(routes)(
    '500 on %s, and nothing done, when the candidates cannot be read',
    async (op, fn) => {
      svc.getTask.mockResolvedValue(task());
      svc.getTaskCandidates.mockRejectedValue(new Error('engine down'));
      const res = await auth(request(app).post(`/v1/task/t1/${op}`)).send({ variables: {} });
      expect(res.status).toBe(500);
      expect(fn()).not.toHaveBeenCalled();
    }
  );

  it.each(routes)('checks the organisation before the role on %s', async (op) => {
    svc.getTask.mockResolvedValue(task());
    svc.getProcessVariables.mockResolvedValue({
      municipality: { value: 'utrecht', type: 'String' },
    });
    const res = await auth(request(app).post(`/v1/task/t1/${op}`)).send({ variables: {} });
    expect(res.body.code).toBe('TENANT_MISMATCH');
    expect(svc.getTaskCandidates).not.toHaveBeenCalled();
  });

  it('lets a colleague of the same group complete a task someone else claimed', async () => {
    svc.getTask.mockResolvedValue(task({ assignee: 'u-2' }));
    svc.completeTask.mockResolvedValue(undefined);
    const res = await auth(request(app).post('/v1/task/t1/complete')).send({ variables: {} });
    expect(res.status).toBe(200);
  });

  it('checks the role before it looks at the documents of the task', async () => {
    svc.getTask.mockResolvedValue(task());
    svc.getTaskCandidates.mockResolvedValue({ groups: ['rip-projectleider'], users: [] });
    await auth(request(app).post('/v1/task/t1/complete')).send({ variables: {} });
    expect(checkTaskCompletion).not.toHaveBeenCalled();
  });
});

describe('POST /:id/complete without a variables key', () => {
  it('completes the task with no variables rather than rejecting the body', async () => {
    svc.getTask.mockResolvedValue({ id: 't-1', tenantId: 'flevoland' });
    svc.completeTask.mockResolvedValue(undefined);
    const res = await auth(request(app).post('/v1/task/t-1/complete').send({}));
    expect(res.status).toBe(200);
    expectToMatchOperation(res, 'post', '/task/{id}/complete');
    expect(svc.completeTask).toHaveBeenCalledWith('t-1', { variables: {} });
  });
});

// Operaton writes a deserialised object variable back when it re-serialises
// differently, so a full read is not read-only. On ACC a claim's tenant check
// collided with the task pane's read of the same sub-process (ENGINE-03005)
// and the claim failed. The access check reads only what it needs, and never
// deserialises; a full read stays only where the variables are returned.
describe('the tenant check does not read every variable', () => {
  beforeEach(() => {
    svc.getTask.mockResolvedValue(task());
    svc.getProcessVariables.mockRejectedValue(new Error('ENGINE-03005 OptimisticLockingException'));
    svc.getAccessVariables.mockResolvedValue({ municipality: 'flevoland', applicantId: 'u-9' });
  });

  it('claim', async () => {
    svc.claimTask.mockResolvedValue(undefined);
    const res = await auth(request(app).post('/v1/task/t1/claim'));
    expect(res.status).toBe(200);
    expect(svc.getAccessVariables).toHaveBeenCalledWith('pi-1');
    expect(svc.getProcessVariables).not.toHaveBeenCalled();
  });

  it('complete', async () => {
    svc.completeTask.mockResolvedValue(undefined);
    const res = await auth(request(app).post('/v1/task/t1/complete').send({ variables: {} }));
    expect(res.status).toBe(200);
    expect(svc.getProcessVariables).not.toHaveBeenCalled();
  });

  it('form-schema', async () => {
    svc.getDeployedTaskForm.mockResolvedValue({
      data: JSON.stringify(form),
      contentType: 'application/json',
    });
    const res = await auth(request(app).get('/v1/task/t1/form-schema'));
    expect(res.status).toBe(200);
    expect(svc.getProcessVariables).not.toHaveBeenCalled();
  });

  it('refuses another tenant from the access read alone', async () => {
    svc.getAccessVariables.mockResolvedValue({ municipality: 'utrecht', applicantId: undefined });
    const res = await auth(request(app).post('/v1/task/t1/claim'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('TENANT_MISMATCH');
    expect(svc.claimTask).not.toHaveBeenCalled();
  });
});

describe('POST /v1/task/:id/complete -- linked documents (Infra-board)', () => {
  const gate = checkTaskCompletion as jest.Mock;

  beforeEach(() => {
    svc.getTask.mockResolvedValue(
      task({
        processDefinitionId: 'RipR23Process:3:x',
        taskDefinitionKey: 'Task_OpstellenSskRaming',
      })
    );
    svc.getAccessVariables.mockResolvedValue({ municipality: 'flevoland' });
    svc.completeTask.mockResolvedValue(undefined);
  });

  it('refuses with 422 LINKED_DOCUMENT_MISSING and completes nothing', async () => {
    gate.mockResolvedValue({
      missing: [
        { slug: 'rip-ssk-rekenmodel', what: 'document', label: 'SSK-rekenmodel' },
        { slug: 'rip-ssk-rekenmodel', what: 'figure', label: 'SSK-rekenmodel: totaal' },
      ],
      variables: {},
    });
    const res = await auth(request(app).post('/v1/task/t1/complete')).send({ variables: {} });
    expect(res.status).toBe(422);
    expectToMatchOperation(res, 'post', '/task/{id}/complete');
    expect(res.body.code).toBe('LINKED_DOCUMENT_MISSING');
    expect(res.body.missing).toEqual([
      { slug: 'rip-ssk-rekenmodel', what: 'document', label: 'SSK-rekenmodel' },
      { slug: 'rip-ssk-rekenmodel', what: 'figure', label: 'SSK-rekenmodel: totaal' },
    ]);
    expect(res.body.detail).toContain('SSK-rekenmodel: totaal');
    expect(svc.completeTask).not.toHaveBeenCalled();
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      'task.complete',
      'failure',
      expect.objectContaining({ reason: 'LINKED_DOCUMENT_MISSING' })
    );
  });

  it('completes with the server-set variables winning over what was sent', async () => {
    gate.mockResolvedValue({
      missing: [],
      variables: {
        ssk_totaal: { value: 900, type: 'Long' },
        projectkredietDekking_voorstel: { value: 'binnen', type: 'String' },
      },
    });
    const res = await auth(request(app).post('/v1/task/t1/complete')).send({
      variables: { ssk_totaal: 900, projectkredietDekking_voorstel: 'buiten', note: 'ok' },
    });
    expect(res.status).toBe(200);
    const sent = svc.completeTask.mock.calls[0][1].variables;
    expect(sent.ssk_totaal).toEqual({ value: 900, type: 'Long' });
    expect(sent.projectkredietDekking_voorstel).toEqual({ value: 'binnen', type: 'String' });
    expect(sent.note).toEqual({ value: 'ok', type: 'String' });
  });

  it('drops link variables sent in the body and never shows them to the check', async () => {
    gate.mockResolvedValue({ missing: [], variables: {} });
    await auth(request(app).post('/v1/task/t1/complete')).send({
      variables: {
        'linkedDoc_rip-ssk-rekenmodel': '{"documentId":"1"}',
        'linkedDocNumber_rip-ssk-rekenmodel': '1',
        keep: 'x',
      },
    });
    expect(gate.mock.calls[0][1]).toEqual({ keep: 'x' });
    const sent = svc.completeTask.mock.calls[0][1].variables;
    expect(sent).not.toHaveProperty('linkedDoc_rip-ssk-rekenmodel');
    expect(sent).not.toHaveProperty('linkedDocNumber_rip-ssk-rekenmodel');
  });

  it('checks the tenant before the documents', async () => {
    svc.getAccessVariables.mockResolvedValue({ municipality: 'utrecht' });
    gate.mockClear();
    const res = await auth(request(app).post('/v1/task/t1/complete')).send({ variables: {} });
    expect(res.status).toBe(403);
    expect(gate).not.toHaveBeenCalled();
  });

  it('500 when the check itself fails, completing nothing', async () => {
    gate.mockRejectedValue(new Error('engine down'));
    const res = await auth(request(app).post('/v1/task/t1/complete')).send({ variables: {} });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('TASK_COMPLETE_FAILED');
    expect(svc.completeTask).not.toHaveBeenCalled();
  });
});
