/**
 * Unit tests for OperatonService — core process / task / decision / health
 * methods (part A). A mocked axios client stands in for the Operaton REST API;
 * we assert the request (verb + URL + body/params), the mapped response, tenant
 * injection, and error handling.
 *
 * The archive/list + BPMN/form methods (part B) are covered lower in this file.
 */

const mockClient = {
  get: jest.fn(),
  post: jest.fn(),
  delete: jest.fn(),
  interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
};

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    create: jest.fn(() => mockClient),
    isAxiosError: (e: unknown) => !!(e && (e as { isAxiosError?: boolean }).isAxiosError),
  },
}));
jest.mock('@utils/config', () => ({
  config: {
    operaton: {
      baseUrl: 'http://operaton',
      timeout: 1000,
      username: undefined,
      password: undefined,
    },
  },
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('@utils/logger', () => ({ createLogger: () => mockLogger }));
const mockRecordOperatonCall = jest.fn();
jest.mock('@utils/request-timing', () => ({
  recordOperatonCall: (...args: unknown[]) => mockRecordOperatonCall(...args),
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import { OperatonService, besluitUitkomst } from './operaton.service';
import { AmbiguousDeploymentError } from '@utils/errors';
import type { OperatonVariable, ProcessStartRequest } from '@ronl/shared';

let svc: OperatonService;
beforeEach(() => {
  jest.clearAllMocks();
  svc = new OperatonService();
});

describe('timing of each Operaton call', () => {
  type Cfg = { method?: string; url?: string; operatonStartedAt?: number };
  const interceptors = () => {
    const req = mockClient.interceptors.request.use.mock.calls.at(-1)![0] as (c: Cfg) => Cfg;
    const [ok, fail] = mockClient.interceptors.response.use.mock.calls.at(-1)! as [
      (r: { status: number; config: Cfg }) => unknown,
      (e: unknown) => unknown,
    ];
    return { req, ok, fail };
  };
  afterEach(() => jest.restoreAllMocks());

  it('reports each call to the request timing, and logs a slow one', () => {
    const { req, ok } = interceptors();
    jest.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1750);
    const cfg = req({ method: 'get', url: '/history/process-instance/count' });
    ok({ status: 200, config: cfg });

    expect(mockRecordOperatonCall).toHaveBeenCalledWith(1000, 1750);
    expect(mockLogger.info).toHaveBeenCalledWith('Slow Operaton call', {
      method: 'GET',
      url: '/history/process-instance/count',
      status: 200,
      ms: 750,
    });
  });

  it('does not log a fast call', () => {
    const { req, ok } = interceptors();
    jest.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1040);
    ok({ status: 200, config: req({ method: 'get', url: '/version' }) });
    expect(mockRecordOperatonCall).toHaveBeenCalledWith(1000, 1040);
    expect(mockLogger.info).not.toHaveBeenCalledWith('Slow Operaton call', expect.anything());
  });

  it('times a failed call too, with its status or none', () => {
    const { req, fail } = interceptors();
    jest.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(900);
    const cfg = req({ method: 'post', url: '/process-instance' });
    // The interceptor rethrows synchronously; axios turns that into the rejection.
    expect(() => fail({ message: 'boom', config: cfg, response: { status: 500 } })).toThrow();
    expect(mockRecordOperatonCall).toHaveBeenCalledWith(0, 900);
    expect(mockLogger.info).toHaveBeenCalledWith(
      'Slow Operaton call',
      expect.objectContaining({ method: 'POST', status: 500, ms: 900 })
    );
    // An error raised before the request was sent carries no start time: nothing to time.
    mockRecordOperatonCall.mockClear();
    expect(() => fail({ message: 'no config' })).toThrow();
    expect(mockRecordOperatonCall).not.toHaveBeenCalled();
  });
});

describe('caller values cannot walk to another engine endpoint (#415)', () => {
  // The client runs as an operaton-admin account; Express has already decoded
  // route parameters, so "%2F" and "%3F" arrive as "/" and "?".
  const EVIL = 'x/../../process-instance?';
  const enginePaths = () =>
    [mockClient.get, mockClient.post, mockClient.delete].flatMap((m) =>
      m.mock.calls.map((c) => String(c[0]))
    );

  const expectContained = () => {
    const paths = enginePaths();
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      expect(p).not.toContain('/../');
      expect(p).not.toContain('?');
    }
  };

  it('completeTask', async () => {
    mockClient.post.mockResolvedValue({ data: {} });
    await svc.completeTask(EVIL, { variables: {} } as never).catch(() => undefined);
    expectContained();
  });

  it('getProcessVariables', async () => {
    mockClient.get.mockResolvedValue({ data: {} });
    await svc.getProcessVariables(EVIL).catch(() => undefined);
    expectContained();
  });

  it('evaluateDecision', async () => {
    mockClient.post.mockResolvedValue({ data: [] });
    await svc.evaluateDecision(EVIL, {}, 'flevoland').catch(() => undefined);
    expectContained();
  });
});

describe('passthrough queries', () => {
  it('listProcessInstances GETs /process-instance with params', async () => {
    mockClient.get.mockResolvedValue({ data: [{ id: 'p1' }] });
    await expect(svc.listProcessInstances({ businessKey: 'b' })).resolves.toEqual([{ id: 'p1' }]);
    expect(mockClient.get).toHaveBeenCalledWith('/process-instance', {
      params: { businessKey: 'b' },
    });
  });

  it('queryProcessHistory POSTs the body to /history/process-instance', async () => {
    mockClient.post.mockResolvedValue({ data: [{ id: 'h' }] });
    await expect(svc.queryProcessHistory({ finished: true })).resolves.toEqual([{ id: 'h' }]);
    expect(mockClient.post).toHaveBeenCalledWith('/history/process-instance', { finished: true });
  });

  it('getDecisionDefinition GETs by key', async () => {
    mockClient.get.mockResolvedValue({ data: { id: 'd' } });
    await svc.getDecisionDefinition('MyDec');
    expect(mockClient.get).toHaveBeenCalledWith('/decision-definition/key/MyDec');
  });

  it('getDecisionDefinition encodes the key, so it cannot walk to another engine path', async () => {
    // #415: the client runs as an operaton-admin service account, so an
    // unencoded "../" in a caller's key would reach any engine endpoint.
    mockClient.get.mockResolvedValue({ data: {} });
    await svc.getDecisionDefinition('x/../../process-instance');
    expect(mockClient.get).toHaveBeenCalledWith(
      '/decision-definition/key/x%2F..%2F..%2Fprocess-instance'
    );
  });

  it('getProcessInstance GETs and returns data; rethrows on error', async () => {
    mockClient.get.mockResolvedValueOnce({ data: { id: 'pi' } });
    await expect(svc.getProcessInstance('pi')).resolves.toEqual({ id: 'pi' });
    expect(mockClient.get).toHaveBeenCalledWith('/process-instance/pi');

    mockClient.get.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.getProcessInstance('pi')).rejects.toThrow('boom');
  });

  it('getProcessVariables GETs the variables sub-resource', async () => {
    mockClient.get.mockResolvedValue({ data: { x: { value: 1, type: 'Integer' } } });
    await svc.getProcessVariables('pi');
    expect(mockClient.get).toHaveBeenCalledWith('/process-instance/pi/variables');
    // No Json variable, so no second read.
    expect(mockClient.get).toHaveBeenCalledTimes(1);
  });

  it('getProcessVariables returns a Json variable as its data, not the engine node', async () => {
    // A deserialising read hands back Spin's internal node for a Json variable
    // (dataFormatName, nodeType, ...) instead of the data. A form then saw no
    // rows in a dynamic list, and submitting it overwrote the cases.
    const rows = [{ kenmerk: 'Geval 1', persoonWoontInBES: true }];
    mockClient.get
      .mockResolvedValueOnce({
        data: {
          gevallen: {
            type: 'Json',
            value: { dataFormatName: 'application/json', nodeType: 'ARRAY', value: false },
          },
          aantal: { type: 'Long', value: 1 },
        },
      })
      .mockResolvedValueOnce({
        data: {
          gevallen: { type: 'Json', value: JSON.stringify(rows) },
          aantal: { type: 'Long', value: 1 },
        },
      });

    const vars = await svc.getProcessVariables('pi');

    expect(vars.gevallen).toEqual({ type: 'Json', value: rows });
    expect(vars.aantal).toEqual({ type: 'Long', value: 1 });
    expect(mockClient.get).toHaveBeenLastCalledWith('/process-instance/pi/variables', {
      params: { deserializeValues: false },
    });
  });

  it('getProcessVariables keeps a null Json variable null', async () => {
    mockClient.get
      .mockResolvedValueOnce({ data: { gevallen: { type: 'Json', value: null } } })
      .mockResolvedValueOnce({ data: { gevallen: { type: 'Json', value: null } } });
    const vars = await svc.getProcessVariables('pi');
    expect(vars.gevallen).toEqual({ type: 'Json', value: null });
  });

  // A deserialising read can write an object variable back (ENGINE-03005 on
  // ACC, when a claim's tenant check and the task pane read one instance at
  // once). The access check needs two strings and must never write.
  it('getLatestProcessDeployments asks for the latest version per tenant of the given keys', async () => {
    mockClient.get.mockResolvedValue({
      data: [
        { id: 'a:1', key: 'AwbShellProcess', tenantId: 'flevoland', version: 11 },
        { id: 'b:1', key: 'AwbZorgtoeslagProcess', tenantId: null, version: 2 },
      ],
    });

    await expect(
      svc.getLatestProcessDeployments(['AwbShellProcess', 'AwbZorgtoeslagProcess'])
    ).resolves.toEqual([
      { key: 'AwbShellProcess', tenantId: 'flevoland' },
      { key: 'AwbZorgtoeslagProcess', tenantId: null },
    ]);
    expect(mockClient.get).toHaveBeenCalledWith('/process-definition', {
      params: { keysIn: 'AwbShellProcess,AwbZorgtoeslagProcess', latestVersion: true },
    });
  });

  it('getLatestProcessDeployments rethrows, so the caller can answer 503', async () => {
    mockClient.get.mockRejectedValueOnce(new Error('down'));
    await expect(svc.getLatestProcessDeployments(['AwbShellProcess'])).rejects.toThrow('down');
  });

  it('getAccessVariables reads municipality and applicantId without deserialising', async () => {
    mockClient.get.mockResolvedValue({
      data: {
        municipality: { value: 'heusden', type: 'String' },
        applicantId: { value: 'u-1', type: 'String' },
        svbResult: { value: 'rO0ABXNy...', type: 'Object' },
      },
    });

    await expect(svc.getAccessVariables('pi')).resolves.toEqual({
      municipality: 'heusden',
      applicantId: 'u-1',
    });
    expect(mockClient.get).toHaveBeenCalledWith('/process-instance/pi/variables', {
      params: { deserializeValues: false },
    });
  });

  it('getAccessVariables leaves out what the instance does not have', async () => {
    mockClient.get.mockResolvedValue({ data: {} });

    await expect(svc.getAccessVariables('pi')).resolves.toEqual({
      municipality: undefined,
      applicantId: undefined,
    });
  });

  it('getTask GETs /task/:id', async () => {
    mockClient.get.mockResolvedValue({ data: { id: 't1' } });
    await expect(svc.getTask('t1')).resolves.toEqual({ id: 't1' });
    expect(mockClient.get).toHaveBeenCalledWith('/task/t1');
  });
});

describe('resolveDeployedTenant', () => {
  it('returns the tenantId of the deployed definition', async () => {
    mockClient.get.mockResolvedValue({ data: [{ tenantId: 'toeslagen' }] });
    await expect(svc.resolveDeployedTenant('AwbZorgtoeslagProcess')).resolves.toBe('toeslagen');
    expect(mockClient.get).toHaveBeenCalledWith('/process-definition', {
      params: { key: 'AwbZorgtoeslagProcess', latestVersion: true },
    });
  });

  it('prefers a tenant-scoped row over a coexisting untenanted legacy row for the same key', async () => {
    mockClient.get.mockResolvedValue({
      data: [{ tenantId: null }, { tenantId: 'flevoland' }],
    });
    await expect(svc.resolveDeployedTenant('AwbShellProcess')).resolves.toBe('flevoland');
  });

  it('returns null when the key is not deployed at all', async () => {
    mockClient.get.mockResolvedValue({ data: [] });
    await expect(svc.resolveDeployedTenant('NotDeployed')).resolves.toBeNull();
  });

  it('returns null on lookup failure rather than throwing', async () => {
    mockClient.get.mockRejectedValue(new Error('network down'));
    await expect(svc.resolveDeployedTenant('AwbShellProcess')).resolves.toBeNull();
  });

  // #228: with the key deployed under several organisations, the answer must
  // not depend on the order Operaton lists them in.
  it("prefers the caller's own deployment, whichever row it is", async () => {
    mockClient.get.mockResolvedValue({
      data: [{ tenantId: 'flevoland' }, { tenantId: 'utrecht' }],
    });
    await expect(svc.resolveDeployedTenant('AwbShellProcess', 'utrecht')).resolves.toBe('utrecht');
    mockClient.get.mockResolvedValue({
      data: [{ tenantId: 'utrecht' }, { tenantId: 'flevoland' }],
    });
    await expect(svc.resolveDeployedTenant('AwbShellProcess', 'flevoland')).resolves.toBe(
      'flevoland'
    );
  });

  it('takes the single other tenant when the caller has no deployment of its own', async () => {
    mockClient.get.mockResolvedValue({ data: [{ tenantId: null }, { tenantId: 'toeslagen' }] });
    await expect(svc.resolveDeployedTenant('AwbZorgtoeslagProcess', 'unive')).resolves.toBe(
      'toeslagen'
    );
  });

  it('refuses to guess between several other tenants', async () => {
    mockClient.get.mockResolvedValue({
      data: [{ tenantId: 'flevoland' }, { tenantId: 'utrecht' }],
    });
    const attempt = svc.resolveDeployedTenant('AwbShellProcess', 'denhaag');
    await expect(attempt).rejects.toBeInstanceOf(AmbiguousDeploymentError);
    await expect(attempt).rejects.toMatchObject({
      processKey: 'AwbShellProcess',
      tenants: ['flevoland', 'utrecht'],
    });
  });

  it('refuses to guess between several tenants when there is no caller tenant', async () => {
    mockClient.get.mockResolvedValue({
      data: [{ tenantId: 'flevoland' }, { tenantId: 'utrecht' }],
    });
    await expect(svc.resolveDeployedTenant('AwbShellProcess')).rejects.toBeInstanceOf(
      AmbiguousDeploymentError
    );
  });

  it('returns null for a key deployed only untenanted', async () => {
    mockClient.get.mockResolvedValue({ data: [{ tenantId: null }] });
    await expect(svc.resolveDeployedTenant('Legacy', 'utrecht')).resolves.toBeNull();
  });
});

describe('startProcess', () => {
  const req = () => ({ businessKey: 'bk', variables: {} }) as unknown as ProcessStartRequest;

  it('injects municipality from tenantId when absent and posts to the tenant-scoped start endpoint', async () => {
    mockClient.post.mockResolvedValue({ data: { id: 'pi-1' } });
    const request = req();

    const res = await svc.startProcess('MyProc', request, 'flevoland');

    expect(res).toEqual({ id: 'pi-1' });
    expect(mockClient.post).toHaveBeenCalledTimes(1);
    expect(mockClient.post).toHaveBeenCalledWith(
      '/process-definition/key/MyProc/tenant-id/flevoland/start',
      request
    );
    expect(request.variables.municipality).toEqual({ value: 'flevoland', type: 'String' });
  });

  it('falls back to the untenanted start endpoint when no tenant-scoped definition exists', async () => {
    mockClient.post
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: { data: { message: 'No matching process definition with key: MyProc' } },
      })
      .mockResolvedValueOnce({ data: { id: 'pi-3' } });

    const res = await svc.startProcess('MyProc', req(), 'flevoland');

    expect(res).toEqual({ id: 'pi-3' });
    expect(mockClient.post).toHaveBeenCalledTimes(2);
    expect(mockClient.post).toHaveBeenNthCalledWith(
      1,
      '/process-definition/key/MyProc/tenant-id/flevoland/start',
      expect.anything()
    );
    expect(mockClient.post).toHaveBeenNthCalledWith(
      2,
      '/process-definition/key/MyProc/start',
      expect.anything()
    );
  });

  it('keeps an explicitly provided municipality variable', async () => {
    mockClient.post.mockResolvedValue({ data: { id: 'pi-2' } });
    const request = {
      variables: { municipality: { value: 'utrecht', type: 'String' } },
    } as unknown as ProcessStartRequest;

    await svc.startProcess('P', request, 'flevoland');

    expect(request.variables.municipality).toEqual({ value: 'utrecht', type: 'String' });
  });

  it('rethrows on failure', async () => {
    mockClient.post.mockRejectedValue(new Error('start failed'));
    await expect(svc.startProcess('P', req(), 't')).rejects.toThrow('start failed');
  });

  it('translates a missing-deployment 404 into a friendly Dutch message', async () => {
    mockClient.post.mockRejectedValue({
      isAxiosError: true,
      response: {
        data: {
          type: 'RestException',
          message: 'No matching process definition with key: RipR21Process and no tenant-id',
        },
      },
    });
    await expect(svc.startProcess('RipR21Process', req(), 'flevoland')).rejects.toThrow(
      /RipR21Process' is niet gevonden op deze Operaton-omgeving/
    );
  });

  it("scopes the start call to the process's actual deployed tenant, not the citizen's own", async () => {
    mockClient.get.mockResolvedValue({ data: [{ tenantId: 'toeslagen' }] });
    mockClient.post.mockResolvedValue({ data: { id: 'pi1' } });

    await svc.startProcess('AwbZorgtoeslagProcess', req(), 'unive');

    expect(mockClient.post).toHaveBeenCalledWith(
      '/process-definition/key/AwbZorgtoeslagProcess/tenant-id/toeslagen/start',
      expect.anything()
    );
  });

  it("falls back to the citizen's own tenant when the deployed tenant cannot be resolved", async () => {
    mockClient.get.mockRejectedValue(new Error('lookup failed'));
    mockClient.post.mockResolvedValue({ data: { id: 'pi1' } });

    await svc.startProcess('SomeProcess', req(), 'flevoland');

    expect(mockClient.post).toHaveBeenCalledWith(
      '/process-definition/key/SomeProcess/tenant-id/flevoland/start',
      expect.anything()
    );
  });

  it('uses a pre-resolved deployed tenant without looking it up again', async () => {
    mockClient.post.mockResolvedValue({ data: { id: 'pi-4' } });

    await svc.startProcess('AwbShellProcess', req(), 'unive', 'flevoland');

    expect(mockClient.get).not.toHaveBeenCalled();
    expect(mockClient.post).toHaveBeenCalledWith(
      '/process-definition/key/AwbShellProcess/tenant-id/flevoland/start',
      expect.anything()
    );
  });

  it('treats a pre-resolved null as untenanted and scopes to the caller tenant', async () => {
    mockClient.post.mockResolvedValue({ data: { id: 'pi-5' } });
    const request = req();

    await svc.startProcess('P', request, 'utrecht', null);

    expect(mockClient.get).not.toHaveBeenCalled();
    expect(mockClient.post).toHaveBeenCalledWith(
      '/process-definition/key/P/tenant-id/utrecht/start',
      expect.anything()
    );
    expect(request.variables.municipality).toEqual({ value: 'utrecht', type: 'String' });
  });

  it('labels an unlabelled start with the deployed tenant, not the caller tenant (M2M)', async () => {
    mockClient.get.mockResolvedValue({ data: [{ tenantId: 'flevoland' }] });
    mockClient.post.mockResolvedValue({ data: { id: 'pi-6' } });
    const request = req();

    await svc.startProcess('AwbShellProcess', request, 'm2m');

    expect(request.variables.municipality).toEqual({ value: 'flevoland', type: 'String' });
  });

  it("resolves the caller's own deployment among several when it looks the tenant up (#228)", async () => {
    mockClient.get.mockResolvedValue({
      data: [{ tenantId: 'flevoland' }, { tenantId: 'utrecht' }],
    });
    mockClient.post.mockResolvedValue({ data: { id: 'pi-7' } });

    await svc.startProcess('AwbShellProcess', req(), 'utrecht');

    expect(mockClient.post).toHaveBeenCalledWith(
      '/process-definition/key/AwbShellProcess/tenant-id/utrecht/start',
      expect.anything()
    );
  });

  it('starts nothing when the deployment is ambiguous (#228)', async () => {
    mockClient.get.mockResolvedValue({
      data: [{ tenantId: 'flevoland' }, { tenantId: 'utrecht' }],
    });

    await expect(svc.startProcess('AwbShellProcess', req(), 'm2m')).rejects.toBeInstanceOf(
      AmbiguousDeploymentError
    );
    expect(mockClient.post).not.toHaveBeenCalled();
  });
});

describe('getRipPhaseLists', () => {
  // Keys the catalogue does not carry, on purpose: nothing may fall back to a
  // hardcoded RipR21Process.
  const KEYS = ['RipSomeOtherPhaseProcess', 'RipYetAnotherPhaseProcess'];
  const NAMES = ['projectNumber', 'projectName', 'edocsWorkspaceId', 'leadRole'];

  it('asks Operaton once for every phase, then once for the four variables the rows show', async () => {
    mockClient.post
      .mockResolvedValueOnce({
        data: [
          { id: 'i1', businessKey: 'bk1', startTime: 't1', processDefinitionKey: KEYS[0] },
          { id: 'i2', businessKey: null, startTime: 't2', processDefinitionKey: KEYS[1] },
        ],
      })
      .mockResolvedValueOnce({
        data: [
          { processInstanceId: 'i1', name: 'projectNumber', value: '23201' },
          { processInstanceId: 'i1', name: 'projectName', value: 'Vogelweg' },
          { processInstanceId: 'i1', name: 'edocsWorkspaceId', value: '3349682' },
          { processInstanceId: 'i1', name: 'leadRole', value: 'rip-projectleider' },
        ],
      });

    const rows = await svc.getRipPhaseLists(KEYS, 'flevoland', 'active');

    expect(mockClient.post).toHaveBeenCalledTimes(2);
    expect(mockClient.post).toHaveBeenNthCalledWith(1, '/history/process-instance', {
      processDefinitionKeyIn: KEYS,
      unfinished: true,
      variables: [{ name: 'municipality', operator: 'eq', value: 'flevoland' }],
      sorting: [{ sortBy: 'startTime', sortOrder: 'desc' }],
    });
    expect(mockClient.post).toHaveBeenNthCalledWith(2, '/history/variable-instance', {
      processInstanceIdIn: ['i1', 'i2'],
      variableNameIn: NAMES,
    });
    expect(rows).toEqual([
      {
        id: 'i1',
        businessKey: 'bk1',
        startTime: 't1',
        processDefinitionKey: KEYS[0],
        projectNumber: '23201',
        projectName: 'Vogelweg',
        edocsWorkspaceId: '3349682',
        leadRole: 'rip-projectleider',
      },
      {
        id: 'i2',
        businessKey: null,
        startTime: 't2',
        processDefinitionKey: KEYS[1],
        projectNumber: '',
        projectName: '',
        edocsWorkspaceId: '—',
        leadRole: '',
      },
    ]);
  });

  it('lists finished instances newest first, with their endTime', async () => {
    mockClient.post
      .mockResolvedValueOnce({
        data: [
          {
            id: 'c1',
            businessKey: 'bk',
            startTime: 's',
            endTime: 'e',
            processDefinitionKey: KEYS[0],
          },
        ],
      })
      .mockResolvedValueOnce({
        data: [{ processInstanceId: 'c1', name: 'projectNumber', value: null }],
      });

    const rows = await svc.getRipPhaseLists(KEYS, 'flevoland', 'completed');

    expect(mockClient.post).toHaveBeenNthCalledWith(
      1,
      '/history/process-instance',
      expect.objectContaining({
        processDefinitionKeyIn: KEYS,
        finished: true,
        sorting: [{ sortBy: 'endTime', sortOrder: 'desc' }],
      })
    );
    expect(rows[0]).toMatchObject({ id: 'c1', endTime: 'e', projectNumber: '' });
  });

  it('asks for no variables when no instance matched, and asks nothing for no keys', async () => {
    mockClient.post.mockResolvedValueOnce({ data: [] });
    expect(await svc.getRipPhaseLists(KEYS, 'flevoland', 'active')).toEqual([]);
    expect(mockClient.post).toHaveBeenCalledTimes(1);

    mockClient.post.mockClear();
    expect(await svc.getRipPhaseLists([], 'flevoland', 'active')).toEqual([]);
    expect(mockClient.post).not.toHaveBeenCalled();
  });
});

describe('getRipPhaseActiveList / getRipPhaseCompletedList', () => {
  const KEY = 'RipSomeOtherPhaseProcess';
  const instance = {
    id: 'i1',
    businessKey: 'bk',
    startTime: 's',
    endTime: 'e',
    processDefinitionKey: KEY,
  };

  it('getRipPhaseActiveList asks for the one key it is given, and leaves the key off its rows', async () => {
    mockClient.post.mockResolvedValueOnce({ data: [instance] }).mockResolvedValueOnce({ data: [] });
    const rows = await svc.getRipPhaseActiveList(KEY, 'flevoland');
    expect(mockClient.post).toHaveBeenNthCalledWith(
      1,
      '/history/process-instance',
      expect.objectContaining({ processDefinitionKeyIn: [KEY], unfinished: true })
    );
    expect(rows[0]).not.toHaveProperty('processDefinitionKey');
    expect(rows[0]).not.toHaveProperty('endTime');
  });

  it('getRipPhaseCompletedList asks for the one key it is given', async () => {
    mockClient.post.mockResolvedValueOnce({ data: [instance] }).mockResolvedValueOnce({ data: [] });
    const rows = await svc.getRipPhaseCompletedList(KEY, 'flevoland');
    expect(mockClient.post).toHaveBeenNthCalledWith(
      1,
      '/history/process-instance',
      expect.objectContaining({ processDefinitionKeyIn: [KEY], finished: true })
    );
    expect(rows[0]).toMatchObject({ id: 'i1', endTime: 'e' });
    expect(rows[0]).not.toHaveProperty('processDefinitionKey');
  });
});

describe('getDeployedProcessKeys', () => {
  it('queries with keysIn + latestVersion and returns only the deployed subset, in input order', async () => {
    mockClient.get.mockResolvedValue({
      data: [{ key: 'RipR21Process' }, { key: 'SomeOtherProcess' }],
    });

    const result = await svc.getDeployedProcessKeys(['RipR21Process', 'NotDeployedYet']);

    expect(result).toEqual(['RipR21Process']);
    expect(mockClient.get).toHaveBeenCalledWith('/process-definition', {
      params: { keysIn: 'RipR21Process,NotDeployedYet', latestVersion: true },
    });
  });

  it('returns an empty array when none of the requested keys are deployed', async () => {
    mockClient.get.mockResolvedValue({ data: [] });

    const result = await svc.getDeployedProcessKeys(['NotDeployedYet']);

    expect(result).toEqual([]);
  });

  it('rethrows on failure', async () => {
    mockClient.get.mockRejectedValue(new Error('boom'));

    await expect(svc.getDeployedProcessKeys(['RipR21Process'])).rejects.toThrow('boom');
  });

  it('adds tenantIdIn to the query when a tenantId is given', async () => {
    mockClient.get.mockResolvedValue({ data: [{ key: 'RipR21Process' }] });

    await svc.getDeployedProcessKeys(['RipR21Process'], 'flevoland');

    expect(mockClient.get).toHaveBeenCalledWith('/process-definition', {
      params: { keysIn: 'RipR21Process', latestVersion: true, tenantIdIn: 'flevoland' },
    });
  });
});

describe('getPhaseInstanceCounts', () => {
  it('queries active + completed counts per key and maps the result', async () => {
    mockClient.get.mockImplementation(
      (url: string, _config: { params: Record<string, unknown> }) => {
        if (url === '/process-instance/count') {
          return Promise.resolve({ data: { count: 3 } });
        }
        if (url === '/history/process-instance/count') {
          return Promise.resolve({ data: { count: 7 } });
        }
        throw new Error(`unexpected url ${url}`);
      }
    );

    const result = await svc.getPhaseInstanceCounts(['RipR21Process']);

    expect(result).toEqual({ RipR21Process: { wip: 3, gereed: 7 } });
    expect(mockClient.get).toHaveBeenCalledWith('/process-instance/count', {
      params: { processDefinitionKey: 'RipR21Process' },
    });
    expect(mockClient.get).toHaveBeenCalledWith('/history/process-instance/count', {
      params: { processDefinitionKey: 'RipR21Process', finished: true },
    });
  });

  it('queries multiple keys in parallel', async () => {
    mockClient.get.mockImplementation(
      (_url: string, config: { params: { processDefinitionKey: string } }) =>
        Promise.resolve({ data: { count: config.params.processDefinitionKey === 'A' ? 1 : 2 } })
    );

    const result = await svc.getPhaseInstanceCounts(['A', 'B']);

    expect(result).toEqual({
      A: { wip: 1, gereed: 1 },
      B: { wip: 2, gereed: 2 },
    });
  });

  it('rethrows on failure', async () => {
    mockClient.get.mockRejectedValue(new Error('boom'));

    await expect(svc.getPhaseInstanceCounts(['RipR21Process'])).rejects.toThrow('boom');
  });

  it('adds tenantIdIn to both count queries when a tenantId is given', async () => {
    mockClient.get.mockResolvedValue({ data: { count: 1 } });

    await svc.getPhaseInstanceCounts(['RipR21Process'], 'flevoland');

    expect(mockClient.get).toHaveBeenCalledWith('/process-instance/count', {
      params: { processDefinitionKey: 'RipR21Process', tenantIdIn: 'flevoland' },
    });
    expect(mockClient.get).toHaveBeenCalledWith('/history/process-instance/count', {
      params: { processDefinitionKey: 'RipR21Process', finished: true, tenantIdIn: 'flevoland' },
    });
  });
});

describe('getActivityHistory', () => {
  it('queries oldest-first and maps the activity items', async () => {
    mockClient.get.mockResolvedValue({
      data: [
        {
          id: 'a1',
          activityId: 'act',
          activityName: 'Step',
          activityType: 'serviceTask',
          assignee: null,
          startTime: 't0',
          endTime: 't1',
          durationInMillis: 5,
          canceled: false,
        },
      ],
    });

    const res = await svc.getActivityHistory('pi');

    expect(res[0]).toMatchObject({ id: 'a1', activityType: 'serviceTask', durationInMillis: 5 });
    expect(mockClient.get).toHaveBeenCalledWith('/history/activity-instance', {
      // occurrence = startTime plus the engine's sequence counter: steps that
      // start in the same millisecond (a gateway and the task after it) keep
      // their causal order, which startTime alone leaves to the database.
      params: { processInstanceId: 'pi', sortBy: 'occurrence', sortOrder: 'asc', maxResults: 500 },
    });
  });

  it('carries the process of each entry and the child instance a call activity started', async () => {
    mockClient.get.mockResolvedValue({
      data: [
        {
          id: 'a2',
          activityId: 'Task_Phase45_Process',
          activityName: 'Fase 4+5',
          activityType: 'callActivity',
          assignee: null,
          startTime: 't0',
          endTime: null,
          durationInMillis: null,
          canceled: false,
          processDefinitionKey: 'AwbShellProcess',
          processDefinitionId: 'AwbShellProcess:4:abc',
          calledProcessInstanceId: 'child-1',
        },
      ],
    });

    const [entry] = await svc.getActivityHistory('pi');

    expect(entry).toMatchObject({
      processDefinitionKey: 'AwbShellProcess',
      processDefinitionId: 'AwbShellProcess:4:abc',
      calledProcessInstanceId: 'child-1',
    });
  });

  it('reports the three optional fields as null, not undefined, when Operaton omits them', async () => {
    mockClient.get.mockResolvedValue({
      data: [
        {
          id: 'a3',
          activityId: 'S',
          activityName: null,
          activityType: 'startEvent',
          assignee: null,
          startTime: 't0',
          endTime: 't0',
          durationInMillis: 0,
          canceled: false,
        },
      ],
    });

    const [entry] = await svc.getActivityHistory('pi');

    expect(entry.processDefinitionKey).toBeNull();
    expect(entry.processDefinitionId).toBeNull();
    expect(entry.calledProcessInstanceId).toBeNull();
  });
});

describe('getProcessLineage', () => {
  it('reads the historic instance: its process and the instance that called it', async () => {
    mockClient.get.mockResolvedValue({
      data: {
        id: 'child-1',
        processDefinitionKey: 'TreeFellingPermitSubProcess',
        processDefinitionId: 'TreeFellingPermitSubProcess:2:def',
        superProcessInstanceId: 'parent-1',
      },
    });

    await expect(svc.getProcessLineage('child-1')).resolves.toEqual({
      processInstanceId: 'child-1',
      processDefinitionKey: 'TreeFellingPermitSubProcess',
      processDefinitionId: 'TreeFellingPermitSubProcess:2:def',
      superProcessInstanceId: 'parent-1',
    });
    expect(mockClient.get).toHaveBeenCalledWith('/history/process-instance/child-1');
  });

  it('reports a top-level instance with a null super', async () => {
    mockClient.get.mockResolvedValue({
      data: {
        id: 'parent-1',
        processDefinitionKey: 'AwbShellProcess',
        processDefinitionId: 'AwbShellProcess:9:abc',
      },
    });

    expect((await svc.getProcessLineage('parent-1')).superProcessInstanceId).toBeNull();
  });

  it('rethrows an upstream failure', async () => {
    mockClient.get.mockRejectedValue(new Error('down'));
    await expect(svc.getProcessLineage('x')).rejects.toThrow('down');
  });
});

describe('deleteProcessInstance', () => {
  it('uses the default cancellation reason', async () => {
    mockClient.delete.mockResolvedValue({});
    await svc.deleteProcessInstance('pi');
    expect(mockClient.delete).toHaveBeenCalledWith('/process-instance/pi', {
      params: { skipCustomListeners: false, skipIoMappings: false },
      data: { reason: 'Cancelled by user' },
    });
  });

  it('passes a custom reason through', async () => {
    mockClient.delete.mockResolvedValue({});
    await svc.deleteProcessInstance('pi', 'obsolete');
    expect(mockClient.delete).toHaveBeenLastCalledWith(
      '/process-instance/pi',
      expect.objectContaining({ data: { reason: 'obsolete' } })
    );
  });
});

describe('getProcessHistory', () => {
  it('applies the municipality filter for caseworkers', async () => {
    mockClient.post.mockResolvedValue({ data: [] });
    await svc.getProcessHistory('app-1', 'flevoland', undefined, true);
    expect(mockClient.post).toHaveBeenCalledWith('/history/process-instance', {
      variables: [
        { name: 'applicantId', operator: 'eq', value: 'app-1' },
        { name: 'municipality', operator: 'eq', value: 'flevoland' },
      ],
      rootProcessInstances: true,
      sorting: [{ sortBy: 'startTime', sortOrder: 'desc' }],
    });
  });

  // A called sub-process inherits applicantId (camunda:in variables="all"), so
  // without this a Thuisbatterij or Heusdenpas application listed twice: once
  // as itself and once as its decision sub-process.
  it('lists only root instances, not the sub-processes an application calls', async () => {
    mockClient.post.mockResolvedValue({ data: [] });
    await svc.getProcessHistory('app-1', 'flevoland');
    expect(mockClient.post.mock.calls[0][1].rootProcessInstances).toBe(true);
  });

  it('filters only by applicantId for citizens', async () => {
    mockClient.post.mockResolvedValue({ data: [] });
    await svc.getProcessHistory('app-1', 'flevoland');
    expect(mockClient.post.mock.calls[0][1].variables).toEqual([
      { name: 'applicantId', operator: 'eq', value: 'app-1' },
    ]);
  });
});

describe('getHistoricVariables', () => {
  it('flattens [{name,value}] into a plain object', async () => {
    mockClient.get.mockResolvedValue({
      data: [
        { name: 'a', value: 1 },
        { name: 'b', value: 'x' },
      ],
    });
    await expect(svc.getHistoricVariables('pi')).resolves.toEqual({ a: 1, b: 'x' });
    expect(mockClient.get).toHaveBeenCalledWith('/history/variable-instance', {
      params: { processInstanceId: 'pi', deserializeValues: true },
    });
  });
});

describe('getHistoricTaskVariables', () => {
  // Operaton has NO single-resource path form for a historic task --
  // /history/task/{id} 404s unconditionally, verified directly against a
  // running engine. The only real lookup is the QUERY endpoint, which
  // returns an ARRAY. This is the regression test for that: asserting the
  // actual URL/params the mock received is what catches a route back to the
  // wrong (path-parameter) shape.
  it('queries /history/task with taskId as a query param, resolves processInstanceId, and flattens historic variables', async () => {
    mockClient.get
      .mockResolvedValueOnce({ data: [{ id: 't1', processInstanceId: 'pi-9' }] }) // /history/task?taskId=t1
      .mockResolvedValueOnce({ data: [{ name: 'validsignStatus', value: 'completed' }] }); // /history/variable-instance

    await expect(svc.getHistoricTaskVariables('t1')).resolves.toEqual({
      validsignStatus: 'completed',
    });
    expect(mockClient.get).toHaveBeenNthCalledWith(1, '/history/task', {
      params: { taskId: 't1' },
    });
    expect(mockClient.get).toHaveBeenNthCalledWith(2, '/history/variable-instance', {
      params: { processInstanceId: 'pi-9', deserializeValues: true },
    });
  });

  it('returns null on an EMPTY result array -- the task id is genuinely unknown to history too', async () => {
    mockClient.get.mockResolvedValueOnce({ data: [] });
    await expect(svc.getHistoricTaskVariables('unknown-task')).resolves.toBeNull();
    expect(mockClient.get).toHaveBeenCalledTimes(1);
  });

  it('rethrows a transport failure rather than returning null -- unreachable must never look like "no such task"', async () => {
    mockClient.get.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(svc.getHistoricTaskVariables('t1')).rejects.toThrow('ECONNREFUSED');
  });

  it('rethrows a 404 from the query endpoint itself (not the same as an empty result array)', async () => {
    mockClient.get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404 } });
    await expect(svc.getHistoricTaskVariables('t1')).rejects.toMatchObject({
      response: { status: 404 },
    });
  });

  it('rethrows a non-404 axios error (e.g. a 500) rather than returning null', async () => {
    mockClient.get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } });
    await expect(svc.getHistoricTaskVariables('t1')).rejects.toMatchObject({
      response: { status: 500 },
    });
  });
});

describe('getTaskVariables', () => {
  it('resolves the task, fetches its process variables, and flattens .value', async () => {
    mockClient.get
      .mockResolvedValueOnce({ data: { id: 't1', processInstanceId: 'pi-9' } }) // getTask
      .mockResolvedValueOnce({
        data: { amount: { value: 42, type: 'Integer' }, name: { value: 'Bob', type: 'String' } },
      }); // getProcessVariables

    await expect(svc.getTaskVariables('t1')).resolves.toEqual({ amount: 42, name: 'Bob' });
    expect(mockClient.get).toHaveBeenNthCalledWith(1, '/task/t1');
    expect(mockClient.get).toHaveBeenNthCalledWith(2, '/process-instance/pi-9/variables');
  });

  it('can read them without deserialising, for callers that need only strings', async () => {
    mockClient.get
      .mockResolvedValueOnce({ data: { id: 't1', processInstanceId: 'pi-9' } })
      .mockResolvedValueOnce({ data: { municipality: { value: 'heusden', type: 'String' } } });

    await expect(svc.getTaskVariables('t1', { deserializeValues: false })).resolves.toEqual({
      municipality: 'heusden',
    });
    expect(mockClient.get).toHaveBeenNthCalledWith(2, '/process-instance/pi-9/variables', {
      params: { deserializeValues: false },
    });
  });
});

describe('getTaskCandidates', () => {
  it('reads the candidate groups and users, and leaves the assignee and owner out', async () => {
    mockClient.get.mockResolvedValue({
      data: [
        { userId: null, groupId: 'rip-ao', type: 'candidate' },
        { userId: null, groupId: 'rip-projectleider', type: 'candidate' },
        { userId: 'u-7', groupId: null, type: 'candidate' },
        { userId: 'u-8', groupId: null, type: 'assignee' },
        { userId: 'u-9', groupId: null, type: 'owner' },
      ],
    });
    await expect(svc.getTaskCandidates('t1')).resolves.toEqual({
      groups: ['rip-ao', 'rip-projectleider'],
      users: ['u-7'],
    });
    expect(mockClient.get).toHaveBeenCalledWith('/task/t1/identity-links');
  });

  it('answers empty lists for a task that names nobody', async () => {
    mockClient.get.mockResolvedValue({ data: [] });
    await expect(svc.getTaskCandidates('t1')).resolves.toEqual({ groups: [], users: [] });
  });

  it('fails rather than answering empty when the engine cannot say', async () => {
    mockClient.get.mockRejectedValue(new Error('engine down'));
    await expect(svc.getTaskCandidates('t1')).rejects.toThrow('engine down');
  });
});

describe('completeTask / claimTask', () => {
  it('completeTask posts the request to /complete', async () => {
    mockClient.post.mockResolvedValue({});
    const request = { variables: { ok: { value: true, type: 'Boolean' } as OperatonVariable } };
    await svc.completeTask('t1', request);
    expect(mockClient.post).toHaveBeenCalledWith('/task/t1/complete', request);
  });

  it('claimTask posts the userId to /claim', async () => {
    mockClient.post.mockResolvedValue({});
    await svc.claimTask('t1', 'user-9');
    expect(mockClient.post).toHaveBeenCalledWith('/task/t1/claim', { userId: 'user-9' });
  });
});

describe('evaluateDecision', () => {
  it('injects municipality and returns the decision result', async () => {
    mockClient.post.mockResolvedValue({ data: [{ approved: true }] });
    const res = await svc.evaluateDecision('Dec', {}, 'flevoland');

    expect(res).toEqual([{ approved: true }]);
    expect(mockClient.post).toHaveBeenCalledWith(
      '/decision-definition/key/Dec/evaluate',
      expect.objectContaining({
        variables: expect.objectContaining({
          municipality: { value: 'flevoland', type: 'String' },
        }),
      })
    );
  });

  it('translates the null-hit-policy engine error', async () => {
    mockClient.post.mockRejectedValue({
      isAxiosError: true,
      response: { data: { message: "Exception while evaluating decision with key 'null'" } },
    });
    await expect(svc.evaluateDecision('Dec', {}, 't')).rejects.toThrow(/meerdere regels/);
  });

  it('translates a decision-definition RestException', async () => {
    mockClient.post.mockRejectedValue({
      isAxiosError: true,
      response: { data: { message: 'bad decision-definition', type: 'RestException' } },
    });
    await expect(svc.evaluateDecision('Dec', {}, 't')).rejects.toThrow(/regelengine/);
  });

  it('surfaces any other engine message verbatim', async () => {
    mockClient.post.mockRejectedValue({
      isAxiosError: true,
      response: { data: { message: 'Some engine error' } },
    });
    await expect(svc.evaluateDecision('Dec', {}, 't')).rejects.toThrow('Some engine error');
  });

  it('rethrows a non-Operaton error unchanged', async () => {
    mockClient.post.mockRejectedValue(new Error('network'));
    await expect(svc.evaluateDecision('Dec', {}, 't')).rejects.toThrow('network');
  });
});

describe('healthCheck', () => {
  it('returns up with a latency when /version responds', async () => {
    mockClient.get.mockResolvedValue({});
    const res = await svc.healthCheck();
    expect(res.status).toBe('up');
    expect(typeof res.latency).toBe('number');
    expect(mockClient.get).toHaveBeenCalledWith('/version');
  });

  it('returns down with the error message on failure', async () => {
    mockClient.get.mockRejectedValue(new Error('unreachable'));
    await expect(svc.healthCheck()).resolves.toMatchObject({
      status: 'down',
      error: 'unreachable',
    });
  });
});

// ── Part B: archive/list + BPMN/form methods ────────────────────────────────

/** Route GET calls by URL (exact string or regex) for the multi-call methods. */
function routeGet(routes: Array<[string | RegExp, unknown]>) {
  mockClient.get.mockImplementation((url: string) => {
    for (const [pattern, value] of routes) {
      const hit = typeof pattern === 'string' ? url === pattern : pattern.test(url);
      if (hit) return Promise.resolve(value);
    }
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

describe('getHrOnboardingProfile', () => {
  it('returns flattened historic variables of the most recent completed instance', async () => {
    mockClient.post.mockResolvedValue({ data: [{ id: 'i1' }] });
    mockClient.get.mockResolvedValue({ data: [{ name: 'firstName', value: 'Bob' }] });

    await expect(svc.getHrOnboardingProfile('e1', 'flevoland')).resolves.toEqual({
      firstName: 'Bob',
    });
    expect(mockClient.post).toHaveBeenCalledWith(
      '/history/process-instance',
      expect.objectContaining({ processDefinitionKey: 'HrOnboardingProcess', finished: true })
    );
  });

  it('returns null when no completed instance exists', async () => {
    mockClient.post.mockResolvedValue({ data: [] });
    await expect(svc.getHrOnboardingProfile('e1', 't')).resolves.toBeNull();
  });
});

describe('getHrOnboardingCompletedList', () => {
  it('joins display variables and falls back to em-dash for missing ones', async () => {
    mockClient.post.mockResolvedValue({ data: [{ id: 'i1', startTime: 's', endTime: 'e' }] });
    mockClient.get.mockResolvedValue({
      data: [
        { processInstanceId: 'i1', name: 'employeeId', value: 'E1' },
        { processInstanceId: 'i1', name: 'firstName', value: 'Bob' },
        { processInstanceId: 'i1', name: 'ignored', value: 'x' },
      ],
    });

    const res = await svc.getHrOnboardingCompletedList('flevoland');
    expect(res[0]).toEqual({
      id: 'i1',
      startTime: 's',
      endTime: 'e',
      employeeId: 'E1',
      firstName: 'Bob',
      lastName: '—',
    });
  });

  it('returns [] when there are no instances', async () => {
    mockClient.post.mockResolvedValue({ data: [] });
    await expect(svc.getHrOnboardingCompletedList('t')).resolves.toEqual([]);
  });
});

describe('getVariableHints', () => {
  it('dedupes by name, defaults a missing type to String, and sorts', async () => {
    mockClient.get.mockResolvedValue({
      data: [
        { name: 'b', type: 'String' },
        { name: 'a', type: 'Integer' },
        { name: 'a', type: 'Integer' },
        { name: 'c' },
      ],
    });
    await expect(svc.getVariableHints('Key')).resolves.toEqual([
      { name: 'a', type: 'Integer' },
      { name: 'b', type: 'String' },
      { name: 'c', type: 'String' },
    ]);
  });
});

describe('getUserTasks', () => {
  it('builds tenant + candidateGroup params and derives the key from a versioned defId', async () => {
    routeGet([['/task', { data: [{ id: 't1', processDefinitionId: 'RipR21Process:3:abc' }] }]]);

    const res = await svc.getUserTasks('u', 'flevoland', ['role-a', 'role-b']);

    expect(res[0]).toMatchObject({ id: 't1', processDefinitionKey: 'RipR21Process' });
    expect(mockClient.get).toHaveBeenCalledWith('/task', {
      params: {
        processVariables: 'municipality_eq_flevoland',
        candidateGroups: 'role-a,role-b',
        includeAssignedTasks: 'true',
      },
    });
  });

  it('looks up the definition key when the id is not versioned', async () => {
    routeGet([
      ['/task', { data: [{ id: 't1', processDefinitionId: 'plainId' }] }],
      ['/process-definition/plainId', { data: { key: 'ResolvedKey' } }],
    ]);
    const res = await svc.getUserTasks();
    expect(res[0].processDefinitionKey).toBe('ResolvedKey');
  });

  it('returns [] when there are no tasks', async () => {
    routeGet([['/task', { data: [] }]]);
    await expect(svc.getUserTasks()).resolves.toEqual([]);
  });
});

describe('getBoardOwner', () => {
  const tagged = (owner: string) => ({
    data: { bpmn20Xml: `<camunda:property name="boardOwner" value="${owner}" />` },
  });
  /** How many of the GETs so far asked for a BPMN document. */
  const xmlFetches = () =>
    mockClient.get.mock.calls.filter(([url]: [string]) => String(url).endsWith('/xml')).length;

  it('resolves the key to a definition id, then parses and caches the tag under it', async () => {
    routeGet([
      ['/process-definition/key/K1', { data: { id: 'K1:1:aaa' } }],
      ['/process-definition/K1:1:aaa/xml', tagged('rvo')],
    ]);
    await expect(svc.getBoardOwner('K1')).resolves.toBe('rvo');
    await expect(svc.getBoardOwner('K1')).resolves.toBe('rvo');
    // The definition lookup runs every time -- that is what makes a redeploy
    // visible -- but the BPMN behind it is fetched and scanned only once.
    expect(xmlFetches()).toBe(1);
  });

  it('matches the property with reversed attribute order', async () => {
    routeGet([
      ['/process-definition/key/K9', { data: { id: 'K9:1:aaa' } }],
      [
        '/process-definition/K9:1:aaa/xml',
        { data: { bpmn20Xml: '<camunda:property value="waterschap" name="boardOwner"/>' } },
      ],
    ]);
    await expect(svc.getBoardOwner('K9')).resolves.toBe('waterschap');
  });

  it('returns null for untagged BPMN, and caches that null', async () => {
    routeGet([
      ['/process-definition/key/K2', { data: { id: 'K2:1:aaa' } }],
      ['/process-definition/K2:1:aaa/xml', { data: { bpmn20Xml: '<process/>' } }],
    ]);
    await expect(svc.getBoardOwner('K2')).resolves.toBeNull();
    await expect(svc.getBoardOwner('K2')).resolves.toBeNull();
    expect(xmlFetches()).toBe(1);
  });

  // Changed deliberately. The old code cached this null under the process key,
  // so one bad response left the process untagged until the next restart --
  // the same shape of defect as the stale swimlane, on the archive's board
  // split. A failure now caches nothing.
  it('returns null on lookup failure without caching it, so a retry recovers', async () => {
    mockClient.get.mockRejectedValue(new Error('xml down'));
    await expect(svc.getBoardOwner('K3')).resolves.toBeNull();

    routeGet([
      ['/process-definition/key/K3', { data: { id: 'K3:1:aaa' } }],
      ['/process-definition/K3:1:aaa/xml', tagged('rvo')],
    ]);
    await expect(svc.getBoardOwner('K3')).resolves.toBe('rvo');
  });

  it('returns null for an empty key without hitting the API', async () => {
    await expect(svc.getBoardOwner('')).resolves.toBeNull();
    expect(mockClient.get).not.toHaveBeenCalled();
  });

  it('tries the tenant-scoped definition lookup first when a tenantId is given', async () => {
    routeGet([
      ['/process-definition/key/K10/tenant-id/flevoland', { data: { id: 'K10:1:aaa' } }],
      ['/process-definition/K10:1:aaa/xml', tagged('rvo')],
    ]);
    await expect(svc.getBoardOwner('K10', 'flevoland')).resolves.toBe('rvo');
    expect(mockClient.get).toHaveBeenNthCalledWith(
      1,
      '/process-definition/key/K10/tenant-id/flevoland'
    );
  });

  it('falls back to the untenanted definition lookup when the tenant-scoped one finds nothing', async () => {
    mockClient.get
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          data: {
            message: 'No matching process definition with key: K11 and tenant-id: flevoland',
          },
        },
      })
      .mockResolvedValueOnce({ data: { id: 'K11:1:aaa' } })
      .mockResolvedValueOnce(tagged('waterschap'));
    await expect(svc.getBoardOwner('K11', 'flevoland')).resolves.toBe('waterschap');
    expect(mockClient.get).toHaveBeenNthCalledWith(
      1,
      '/process-definition/key/K11/tenant-id/flevoland'
    );
    expect(mockClient.get).toHaveBeenNthCalledWith(2, '/process-definition/key/K11');
    expect(mockClient.get).toHaveBeenNthCalledWith(3, '/process-definition/K11:1:aaa/xml');
  });

  it('keeps tenant-scoped and untenanted deployments of one key apart', async () => {
    routeGet([
      ['/process-definition/key/K12', { data: { id: 'K12:1:untenanted' } }],
      ['/process-definition/key/K12/tenant-id/flevoland', { data: { id: 'K12:1:flevoland' } }],
      ['/process-definition/K12:1:untenanted/xml', tagged('rvo')],
      ['/process-definition/K12:1:flevoland/xml', tagged('waterschap')],
    ]);
    await expect(svc.getBoardOwner('K12')).resolves.toBe('rvo');
    await expect(svc.getBoardOwner('K12', 'flevoland')).resolves.toBe('waterschap');
    expect(xmlFetches()).toBe(2);
  });

  it('picks up a redeploy that retags the board, without a restart', async () => {
    routeGet([
      ['/process-definition/key/K13', { data: { id: 'K13:1:aaa' } }],
      ['/process-definition/K13:1:aaa/xml', tagged('rvo')],
    ]);
    await expect(svc.getBoardOwner('K13')).resolves.toBe('rvo');

    routeGet([
      ['/process-definition/key/K13', { data: { id: 'K13:2:bbb' } }],
      ['/process-definition/K13:2:bbb/xml', tagged('waterschap')],
    ]);
    await expect(svc.getBoardOwner('K13')).resolves.toBe('waterschap');
  });
});

describe('getPhaseBpmnXml', () => {
  it('resolves the key to a definition id and fetches the XML by that id, once', async () => {
    routeGet([
      ['/process-definition/key/RipR22Process', { data: { id: 'RipR22Process:1:aaa' } }],
      ['/process-definition/RipR22Process:1:aaa/xml', { data: { bpmn20Xml: '<definitions/>' } }],
    ]);
    await expect(svc.getPhaseBpmnXml('RipR22Process')).resolves.toBe('<definitions/>');
    expect(mockClient.get).toHaveBeenNthCalledWith(1, '/process-definition/key/RipR22Process');
    expect(mockClient.get).toHaveBeenNthCalledWith(
      2,
      '/process-definition/RipR22Process:1:aaa/xml'
    );

    await svc.getPhaseBpmnXml('RipR22Process');
    // Three calls, not four: the second definition lookup happened, the second
    // document transfer did not.
    expect(mockClient.get).toHaveBeenCalledTimes(3);
  });

  it('tries the tenant-scoped definition lookup first when a tenantId is given', async () => {
    routeGet([
      [
        '/process-definition/key/RipR22Process/tenant-id/flevoland',
        { data: { id: 'RipR22Process:1:fl' } },
      ],
      [
        '/process-definition/RipR22Process:1:fl/xml',
        { data: { bpmn20Xml: '<definitions tenant="1"/>' } },
      ],
    ]);
    await expect(svc.getPhaseBpmnXml('RipR22Process', 'flevoland')).resolves.toBe(
      '<definitions tenant="1"/>'
    );
  });

  it('falls back to the untenanted definition lookup when the tenant-scoped one finds nothing', async () => {
    mockClient.get
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          data: {
            message:
              'No matching process definition with key: RipR22Process and tenant-id: utrecht',
          },
        },
      })
      .mockResolvedValueOnce({ data: { id: 'RipR22Process:1:aaa' } })
      .mockResolvedValueOnce({ data: { bpmn20Xml: '<definitions/>' } });
    await expect(svc.getPhaseBpmnXml('RipR22Process', 'utrecht')).resolves.toBe('<definitions/>');
    expect(mockClient.get).toHaveBeenNthCalledWith(
      1,
      '/process-definition/key/RipR22Process/tenant-id/utrecht'
    );
    expect(mockClient.get).toHaveBeenNthCalledWith(2, '/process-definition/key/RipR22Process');
  });

  it('keeps tenant-scoped and untenanted deployments of one key apart', async () => {
    routeGet([
      ['/process-definition/key/RipR22Process', { data: { id: 'RipR22Process:1:un' } }],
      [
        '/process-definition/key/RipR22Process/tenant-id/flevoland',
        { data: { id: 'RipR22Process:1:fl' } },
      ],
      ['/process-definition/RipR22Process:1:un/xml', { data: { bpmn20Xml: '<untenanted/>' } }],
      ['/process-definition/RipR22Process:1:fl/xml', { data: { bpmn20Xml: '<flevoland/>' } }],
    ]);
    await expect(svc.getPhaseBpmnXml('RipR22Process')).resolves.toBe('<untenanted/>');
    await expect(svc.getPhaseBpmnXml('RipR22Process', 'flevoland')).resolves.toBe('<flevoland/>');
  });

  it('rethrows on lookup failure rather than caching or swallowing it', async () => {
    mockClient.get.mockRejectedValue(new Error('xml down'));
    await expect(svc.getPhaseBpmnXml('RipR22Process')).rejects.toThrow('xml down');
    // Nothing was cached for the failed call, so a retry hits the client again.
    routeGet([
      ['/process-definition/key/RipR22Process', { data: { id: 'RipR22Process:1:aaa' } }],
      ['/process-definition/RipR22Process:1:aaa/xml', { data: { bpmn20Xml: '<definitions/>' } }],
    ]);
    await expect(svc.getPhaseBpmnXml('RipR22Process')).resolves.toBe('<definitions/>');
  });
});

describe('getPhaseSwimlaneModel', () => {
  const r22Xml = readFileSync(
    join(__dirname, '../rip-swimlane/__fixtures__/RipR22Process.bpmn'),
    'utf-8'
  );

  /**
   * The same phase as it stood BEFORE the Ontwerptoelichting became a linked
   * document: both documents generated on "Opstellen concept VO", none
   * linked. Derived from the fixture rather than kept as a second file, so it
   * cannot drift from it -- and asserted below, because a silent no-op
   * replace would make the redeploy test prove nothing.
   */
  const r22XmlBefore = r22Xml.replace(
    'ronl:documentRef="rip-objectenboom" ronl:linkedDocumentRef="rip-ontwerptoelichting:3226401"',
    'ronl:documentRef="rip-ontwerptoelichting,rip-objectenboom"'
  );

  const routeDefinition = (id: string, xml: string) =>
    routeGet([
      ['/process-definition/key/RipR22Process/tenant-id/flevoland', { data: { id } }],
      ['/process-definition/key/RipR22Process', { data: { id } }],
      [`/process-definition/${id}/xml`, { data: { bpmn20Xml: xml } }],
    ]);

  it('the fixture still carries the linked-document attribute the before-state is derived from', () => {
    expect(r22XmlBefore).not.toBe(r22Xml);
  });

  it('parses the phase XML into a swimlane model', async () => {
    routeDefinition('RipR22Process:2:bbb', r22Xml);
    const model = await svc.getPhaseSwimlaneModel('RipR22Process', 'R2.2', 'flevoland');
    // Fixture-verified (bpmn-swimlane.test.ts): same counts pinned in
    // rip.routes.test.ts for the route that calls this method.
    expect(model.phaseCode).toBe('R2.2');
    expect(model.lanes.map((l) => l.label)).toEqual([
      'Projectleider',
      'Ontwerper',
      'RIP-team, Aandrager, Adviseur',
      'Omgevingsmanager',
    ]);
    expect(model.nodes).toHaveLength(17);
    expect(model.edges).toHaveLength(21);
  });

  it('returns the cached model on a repeat call, re-fetching and re-parsing nothing', async () => {
    routeDefinition('RipR22Process:2:bbb', r22Xml);
    const first = await svc.getPhaseSwimlaneModel('RipR22Process', 'R2.2', 'flevoland');
    const second = await svc.getPhaseSwimlaneModel('RipR22Process', 'R2.2', 'flevoland');
    // Identity, not equality: a re-parse would produce an equal object, so
    // only the same reference proves the cache was read.
    expect(second).toBe(first);
    expect(
      mockClient.get.mock.calls.filter(([url]: [string]) => String(url).endsWith('/xml'))
    ).toHaveLength(1);
  });

  /**
   * The ACC defect of 28 September 2026, in one test. The model was cached
   * under `${tenantId}::${processKey}`, which a redeploy does not change, so
   * the second document on "Opstellen concept VO" never appeared however
   * often the page was reloaded -- only a restart cleared it. Replayed here
   * with the change this model has since had: a generated document becoming
   * a linked one.
   */
  it('picks up a redeploy under the same key, without a restart', async () => {
    routeDefinition('RipR22Process:1:aaa', r22XmlBefore);
    const before = await svc.getPhaseSwimlaneModel('RipR22Process', 'R2.2', 'flevoland');
    const taskBefore = before.nodes.find((n) => n.label.includes('Opstellen concept VO'));
    expect(taskBefore?.docs).toEqual(['Ontwerptoelichting', 'Objectenboom']);
    expect(taskBefore?.linkedDocs).toBeUndefined();

    routeDefinition('RipR22Process:2:bbb', r22Xml);
    const after = await svc.getPhaseSwimlaneModel('RipR22Process', 'R2.2', 'flevoland');
    const taskAfter = after.nodes.find((n) => n.label.includes('Opstellen concept VO'));
    expect(taskAfter?.docs).toEqual(['Objectenboom']);
    expect(taskAfter?.linkedDocs).toEqual(['Ontwerptoelichting']);
  });

  it('keeps tenant-scoped and untenanted deployments of one key apart', async () => {
    routeGet([
      [
        '/process-definition/key/RipR22Process/tenant-id/flevoland',
        { data: { id: 'RipR22Process:1:fl' } },
      ],
      ['/process-definition/key/RipR22Process', { data: { id: 'RipR22Process:1:un' } }],
      ['/process-definition/RipR22Process:1:fl/xml', { data: { bpmn20Xml: r22Xml } }],
      ['/process-definition/RipR22Process:1:un/xml', { data: { bpmn20Xml: r22XmlBefore } }],
    ]);
    const untenanted = await svc.getPhaseSwimlaneModel('RipR22Process', 'R2.2');
    const scoped = await svc.getPhaseSwimlaneModel('RipR22Process', 'R2.2', 'flevoland');
    expect(untenanted).not.toBe(scoped);
    expect(
      mockClient.get.mock.calls.filter(([url]: [string]) => String(url).endsWith('/xml'))
    ).toHaveLength(2);
  });

  it('rethrows on lookup failure rather than caching or swallowing it', async () => {
    mockClient.get.mockRejectedValue(new Error('xml down'));
    await expect(svc.getPhaseSwimlaneModel('RipR22Process', 'R2.2')).rejects.toThrow('xml down');
    // Nothing was cached for the failed call, so a retry re-fetches and re-parses.
    routeDefinition('RipR22Process:2:bbb', r22Xml);
    await expect(svc.getPhaseSwimlaneModel('RipR22Process', 'R2.2')).resolves.toMatchObject({
      phaseCode: 'R2.2',
    });
  });

  /**
   * The caseworker procesweergave reuses this exact path, keyed on the
   * process key itself (GET /v1/process/definition/key/:key/swimlane), so the
   * tenant-scoped lookup and the definition-id cache are the Infra-board's.
   */
  it('serves a caseworker process under its own key, with the new kinds and phases', async () => {
    const awb = readFileSync(
      join(__dirname, '../rip-swimlane/__fixtures__/awb/AwbShellProcess.bpmn'),
      'utf-8'
    );
    routeGet([
      [
        '/process-definition/key/AwbShellProcess/tenant-id/flevoland',
        { data: { id: 'AwbShellProcess:4:abc' } },
      ],
      ['/process-definition/AwbShellProcess:4:abc/xml', { data: { bpmn20Xml: awb } }],
    ]);
    const model = await svc.getPhaseSwimlaneModel(
      'AwbShellProcess',
      'AwbShellProcess',
      'flevoland'
    );
    expect(model.phaseCode).toBe('AwbShellProcess');
    expect(model.processKey).toBe('AwbShellProcess');
    expect(model.nodes.find((n) => n.id === 'Task_Phase45_Process')).toMatchObject({
      kind: 'call',
      calls: 'TreeFellingPermitSubProcess',
      phase: '4+5',
    });
  });
});

describe('getCompletedTasks', () => {
  it('joins businessKey and boardOwner into each historic task', async () => {
    routeGet([
      [
        '/history/task',
        {
          data: [
            {
              id: 'ht1',
              name: 'Review',
              assignee: 'u',
              taskDefinitionKey: 'tdk',
              processDefinitionKey: 'K1',
              processInstanceId: 'pi1',
              startTime: 's',
              endTime: 'e',
              duration: 10,
            },
          ],
        },
      ],
      ['/process-definition/key/K1/tenant-id/flevoland', { data: { id: 'K1:1:aaa' } }],
      [
        '/process-definition/K1:1:aaa/xml',
        { data: { bpmn20Xml: '<camunda:property name="boardOwner" value="rvo"/>' } },
      ],
    ]);
    mockClient.post.mockResolvedValue({ data: [{ id: 'pi1', businessKey: 'BK-1' }] });

    const res = await svc.getCompletedTasks('flevoland');
    expect(res[0]).toMatchObject({ id: 'ht1', businessKey: 'BK-1', boardOwner: 'rvo' });
  });

  it('returns [] when there are no completed tasks', async () => {
    routeGet([['/history/task', { data: [] }]]);
    await expect(svc.getCompletedTasks('t')).resolves.toEqual([]);
  });
});

describe('deployed forms', () => {
  it('getDeployedStartForm returns the raw form and its content type', async () => {
    mockClient.get.mockResolvedValue({ data: '<form/>', headers: { 'content-type': 'text/html' } });
    await expect(svc.getDeployedStartForm('K')).resolves.toEqual({
      data: '<form/>',
      contentType: 'text/html',
    });
    expect(mockClient.get).toHaveBeenCalledWith('/process-definition/key/K/deployed-start-form', {
      responseType: 'text',
    });
  });

  it('defaults the content type when the header is absent', async () => {
    mockClient.get.mockResolvedValue({ data: '{}', headers: {} });
    await expect(svc.getDeployedStartForm('K')).resolves.toMatchObject({
      contentType: 'application/octet-stream',
    });
  });

  it('getDeployedStartForm tries the tenant-scoped lookup first when a tenantId is given', async () => {
    mockClient.get.mockResolvedValue({ data: '<form/>', headers: { 'content-type': 'text/html' } });
    await svc.getDeployedStartForm('K', 'flevoland');
    expect(mockClient.get).toHaveBeenCalledWith(
      '/process-definition/key/K/tenant-id/flevoland/deployed-start-form',
      { responseType: 'text' }
    );
  });

  it("getDeployedStartForm picks the caller's own deployment among several (#228)", async () => {
    mockClient.get
      .mockResolvedValueOnce({ data: [{ tenantId: 'flevoland' }, { tenantId: 'utrecht' }] })
      .mockResolvedValueOnce({ data: '{}', headers: { 'content-type': 'application/json' } });

    await svc.getDeployedStartForm('AwbShellProcess', 'utrecht');

    expect(mockClient.get).toHaveBeenNthCalledWith(
      2,
      '/process-definition/key/AwbShellProcess/tenant-id/utrecht/deployed-start-form',
      { responseType: 'text' }
    );
  });

  it('getDeployedStartForm rethrows an ambiguous deployment without fetching a form (#228)', async () => {
    mockClient.get.mockResolvedValueOnce({
      data: [{ tenantId: 'flevoland' }, { tenantId: 'utrecht' }],
    });

    await expect(svc.getDeployedStartForm('AwbShellProcess', 'denhaag')).rejects.toBeInstanceOf(
      AmbiguousDeploymentError
    );
    expect(mockClient.get).toHaveBeenCalledTimes(1);
  });

  it('getDeployedStartForm scopes to the resolved deployed tenant, not the passed-in citizen tenant', async () => {
    mockClient.get
      .mockResolvedValueOnce({ data: [{ tenantId: 'toeslagen' }] }) // resolveDeployedTenant
      .mockResolvedValueOnce({ data: '{}', headers: { 'content-type': 'application/json' } }); // the form itself

    await svc.getDeployedStartForm('AwbZorgtoeslagProcess', 'unive');

    expect(mockClient.get).toHaveBeenNthCalledWith(
      2,
      '/process-definition/key/AwbZorgtoeslagProcess/tenant-id/toeslagen/deployed-start-form',
      { responseType: 'text' }
    );
  });

  it('getDeployedStartForm falls back to the untenanted lookup on a no-matching-definition error', async () => {
    mockClient.get
      .mockResolvedValueOnce({ data: [] }) // resolveDeployedTenant — key not deployed, returns null
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          data: { message: 'No matching process definition with key: K and tenant-id: flevoland' },
        },
      })
      .mockResolvedValueOnce({ data: '{}', headers: { 'content-type': 'application/json' } });
    await svc.getDeployedStartForm('K', 'flevoland');
    expect(mockClient.get).toHaveBeenNthCalledWith(
      2,
      '/process-definition/key/K/tenant-id/flevoland/deployed-start-form',
      { responseType: 'text' }
    );
    expect(mockClient.get).toHaveBeenNthCalledWith(
      3,
      '/process-definition/key/K/deployed-start-form',
      {
        responseType: 'text',
      }
    );
  });

  it('getDeployedStartForm falls back when the error body is still a raw string', async () => {
    // `responseType: 'text'` switches axios's JSON parsing off for the *error*
    // body too, so Operaton's 404 arrives as an unparsed string and
    // `response.data.message` is undefined. Every other tenant-scoped lookup
    // parses its error body, which is why only the start form regressed:
    // untenanted processes (AwbShellProcess and friends) 404'd for any citizen.
    mockClient.get
      .mockResolvedValueOnce({ data: [{ tenantId: null }] }) // resolveDeployedTenant
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          status: 404,
          data: '{"type":"RestException","message":"No matching process definition with key: AwbShellProcess and tenant-id: flevoland","code":null}',
        },
      })
      .mockResolvedValueOnce({ data: '{}', headers: { 'content-type': 'application/json' } });

    await expect(svc.getDeployedStartForm('AwbShellProcess', 'flevoland')).resolves.toMatchObject({
      contentType: 'application/json',
    });

    expect(mockClient.get).toHaveBeenNthCalledWith(
      3,
      '/process-definition/key/AwbShellProcess/deployed-start-form',
      { responseType: 'text' }
    );
  });

  it('getDeployedTaskForm fetches the task deployed-form', async () => {
    mockClient.get.mockResolvedValue({
      data: '{}',
      headers: { 'content-type': 'application/json' },
    });
    await expect(svc.getDeployedTaskForm('t1')).resolves.toEqual({
      data: '{}',
      contentType: 'application/json',
    });
    expect(mockClient.get).toHaveBeenCalledWith('/task/t1/deployed-form', { responseType: 'text' });
  });
});

describe('getDecisionDocument', () => {
  const setup = (
    xml: string,
    resources: unknown,
    completedUserTasks: Array<{ activityId: string; canceled?: boolean }> = []
  ) =>
    routeGet([
      [/\/history\/process-instance\/pi1$/, { data: { processDefinitionId: 'pd1' } }],
      ['/history/activity-instance', { data: completedUserTasks }],
      ['/process-definition/pd1/xml', { data: { bpmn20Xml: xml } }],
      ['/process-definition/pd1', { data: { deploymentId: 'dep1' } }],
      ['/deployment/dep1/resources', { data: resources }],
      [/\/deployment\/dep1\/resources\/r1\/data$/, { data: '{"template":"x"}' }],
    ]);

  // The besluitvorming shape (sgort/linked-data-explorer#246): the ordinary
  // path signs one document, escalation has the authority take another.
  // Task_Intake comes first and is never completed in these cases, so the old
  // first-match lookup would pick its document every time.
  const TWO_PATHS = `<bpmn:definitions>
    <bpmn:userTask id="Task_Intake" ronl:documentRef="ontvangstbevestiging" />
    <bpmn:userTask id="Task_NeemBesluit" ronl:documentRef="besluit-bestuur" />
    <bpmn:userTask id="Task_Onderteken" ronl:signatureRef="besluit-mandaat" />
    <bpmn:userTask id="Task_Registreer" />
  </bpmn:definitions>`;
  const resources = (name: string) => [
    { id: 'r9', name: 'other.document', deploymentId: 'dep1' },
    { id: 'r1', name: `${name}.document`, deploymentId: 'dep1' },
  ];

  it('takes the document of the path the instance took: the signing task on the ordinary path', async () => {
    setup(TWO_PATHS, resources('besluit-mandaat'), [
      { activityId: 'Task_Registreer' },
      { activityId: 'Task_Onderteken' },
    ]);
    await expect(svc.getDecisionDocument('pi1')).resolves.toEqual({ template: 'x' });
    expect(mockClient.get).toHaveBeenCalledWith('/history/activity-instance', {
      params: expect.objectContaining({
        processInstanceId: 'pi1',
        activityType: 'userTask',
        finished: true,
        sortBy: 'endTime',
        sortOrder: 'desc',
      }),
    });
  });

  it('takes the authority document after escalation, even though the signing task ran first', async () => {
    setup(TWO_PATHS, resources('besluit-bestuur'), [
      { activityId: 'Task_Registreer' },
      { activityId: 'Task_NeemBesluit' },
      { activityId: 'Task_Onderteken' },
    ]);
    await expect(svc.getDecisionDocument('pi1')).resolves.toEqual({ template: 'x' });
  });

  it('skips canceled task instances', async () => {
    setup(TWO_PATHS, resources('besluit-mandaat'), [
      { activityId: 'Task_NeemBesluit', canceled: true },
      { activityId: 'Task_Onderteken' },
    ]);
    await expect(svc.getDecisionDocument('pi1')).resolves.toEqual({ template: 'x' });
  });

  it('takes the first entry of a documentRef list', async () => {
    setup(
      '<bpmn:userTask id="Task_Concept" ronl:documentRef="toelichting, objectenboom" />',
      resources('toelichting'),
      [{ activityId: 'Task_Concept' }]
    );
    await expect(svc.getDecisionDocument('pi1')).resolves.toEqual({ template: 'x' });
  });

  it('falls back to the first documentRef when no completed task carries one', async () => {
    setup(TWO_PATHS, resources('ontvangstbevestiging'), [{ activityId: 'Task_Registreer' }]);
    await expect(svc.getDecisionDocument('pi1')).resolves.toEqual({ template: 'x' });
  });

  // #371: the fallback took the attribute as it stands, so a list resolved the
  // template id "toelichting, objectenboom" where the path-taken branch takes
  // "toelichting".
  it('takes the first entry of a documentRef list in the fallback too', async () => {
    setup(
      `<bpmn:definitions>
        <bpmn:userTask id="Task_Concept" ronl:documentRef="toelichting, objectenboom" />
        <bpmn:userTask id="Task_Registreer" />
      </bpmn:definitions>`,
      resources('toelichting'),
      [{ activityId: 'Task_Registreer' }]
    );
    await expect(svc.getDecisionDocument('pi1')).resolves.toEqual({ template: 'x' });
  });

  it('resolves and parses the referenced document template', async () => {
    setup('<bpmn ronl:documentRef="doc1" />', [
      { id: 'r1', name: 'doc1.document', deploymentId: 'dep1' },
    ]);
    await expect(svc.getDecisionDocument('pi1')).resolves.toEqual({ template: 'x' });
  });

  it('throws DOCUMENT_NOT_FOUND when there is no ronl:documentRef', async () => {
    setup('<bpmn/>', []);
    await expect(svc.getDecisionDocument('pi1')).rejects.toThrow('DOCUMENT_NOT_FOUND');
  });

  it('throws DOCUMENT_NOT_FOUND when the resource is absent', async () => {
    setup('<bpmn ronl:documentRef="doc1" />', [{ id: 'r9', name: 'other.document' }]);
    await expect(svc.getDecisionDocument('pi1')).rejects.toThrow('DOCUMENT_NOT_FOUND');
  });
});

describe('getTaskSignatureSpec', () => {
  const XML = `<bpmn:definitions>
    <bpmn:userTask id="Task_A" ronl:documentRef="rip-pdp" />
    <bpmn:userTask id="Task_AccorderenProjectplan4" ronl:signatureRef="rip-pdp" />
    <bpmn:userTask id="Task_B" />
  </bpmn:definitions>`;

  const setupSignature = (xml: string, documentJson: unknown) =>
    routeGet([
      [/\/history\/process-instance\/pi-1$/, { data: { processDefinitionId: 'pd-1' } }],
      ['/process-definition/pd-1/xml', { data: { bpmn20Xml: xml } }],
      ['/process-definition/pd-1', { data: { deploymentId: 'dep-1' } }],
      ['/deployment/dep-1/resources', { data: [{ id: 'r1', name: 'rip-pdp.document' }] }],
      [/\/deployment\/dep-1\/resources\/r1\/data$/, { data: JSON.stringify(documentJson) }],
    ]);

  it('returns the template named by the tagged task', async () => {
    setupSignature(XML, { id: 'rip-pdp', zones: {}, bindings: [] });
    const spec = await svc.getTaskSignatureSpec('pi-1', 'Task_AccorderenProjectplan4');
    expect(spec).not.toBeNull();
    expect(spec!.templateId).toBe('rip-pdp');
  });

  it('returns null for an untagged task even when another task is tagged', async () => {
    setupSignature(XML, { id: 'rip-pdp', zones: {}, bindings: [] });
    expect(await svc.getTaskSignatureSpec('pi-1', 'Task_B')).toBeNull();
  });

  it('does not confuse documentRef on one task with signatureRef on another', async () => {
    setupSignature(XML, { id: 'rip-pdp', zones: {}, bindings: [] });
    expect(await svc.getTaskSignatureSpec('pi-1', 'Task_A')).toBeNull();
  });

  it('throws SIGNATURE_TEMPLATE_NOT_FOUND when the attribute names a missing resource', async () => {
    routeGet([
      [/\/history\/process-instance\/pi-1$/, { data: { processDefinitionId: 'pd-1' } }],
      ['/process-definition/pd-1/xml', { data: { bpmn20Xml: XML } }],
      ['/process-definition/pd-1', { data: { deploymentId: 'dep-1' } }],
      ['/deployment/dep-1/resources', { data: [{ id: 'r9', name: 'other.document' }] }],
    ]);
    await expect(svc.getTaskSignatureSpec('pi-1', 'Task_AccorderenProjectplan4')).rejects.toThrow(
      'SIGNATURE_TEMPLATE_NOT_FOUND'
    );
  });
});

describe('getDeployedTemplate', () => {
  const setup = (resources: unknown, documentJson: unknown) =>
    routeGet([
      [/\/history\/process-instance\/pi-1$/, { data: { processDefinitionId: 'pd-1' } }],
      ['/process-definition/pd-1', { data: { deploymentId: 'dep-1' } }],
      ['/deployment/dep-1/resources', { data: resources }],
      [/\/deployment\/dep-1\/resources\/r1\/data$/, { data: JSON.stringify(documentJson) }],
    ]);

  it('fetches and parses the named template, without touching the BPMN xml endpoint', async () => {
    setup([{ id: 'r1', name: 'rip-pdp.document' }], { id: 'rip-pdp', zones: {}, bindings: [] });
    await expect(svc.getDeployedTemplate('pi-1', 'rip-pdp')).resolves.toEqual({
      id: 'rip-pdp',
      zones: {},
      bindings: [],
    });
    expect(mockClient.get).not.toHaveBeenCalledWith('/process-definition/pd-1/xml');
  });

  it('throws SIGNATURE_TEMPLATE_NOT_FOUND when the named resource is absent', async () => {
    setup([{ id: 'r9', name: 'other.document' }], {});
    await expect(svc.getDeployedTemplate('pi-1', 'rip-pdp')).rejects.toThrow(
      'SIGNATURE_TEMPLATE_NOT_FOUND'
    );
  });
});

describe('findInstanceByValidsignPackage', () => {
  it('resolves the matching instance, its variables and its single open task', async () => {
    routeGet([
      ['/process-instance', { data: [{ id: 'pi-1', businessKey: 'flevoland-1' }] }],
      [
        /\/process-instance\/pi-1\/variables$/,
        {
          data: {
            validsignStatus: { value: 'sent', type: 'String' },
            edocsWorkspaceId: { value: 'ws-1', type: 'String' },
            department: { value: 'Infra', type: 'String' },
            validsignDocumentId: { value: 'doc-9', type: 'String' },
            validsignTemplateId: { value: 'besluit-gb-besluit', type: 'String' },
            validsignTemplateName: {
              value: 'Besluit onder gedelegeerde bevoegdheid',
              type: 'String',
            },
          },
        },
      ],
      ['/task', { data: [{ id: 'task-1' }] }],
    ]);

    await expect(svc.findInstanceByValidsignPackage('pkg-1')).resolves.toEqual({
      processInstanceId: 'pi-1',
      taskId: 'task-1',
      status: 'sent',
      businessKey: 'flevoland-1',
      templateId: 'besluit-gb-besluit',
      templateName: 'Besluit onder gedelegeerde bevoegdheid',
      edocsWorkspaceId: 'ws-1',
      department: 'Infra',
      documentId: 'doc-9',
    });
    expect(mockClient.get).toHaveBeenCalledWith('/process-instance', {
      params: { variables: 'validsignPackageId_eq_pkg-1' },
    });
    expect(mockClient.get).toHaveBeenCalledWith('/task', {
      params: { processInstanceId: 'pi-1' },
    });
  });

  it('reads the employee who acted as the author', async () => {
    routeGet([
      ['/process-instance', { data: [{ id: 'pi-1' }] }],
      [
        /\/process-instance\/pi-1\/variables$/,
        {
          data: {
            edocsAuthor: { value: 'a@flevoland.nl', type: 'String' },
            edocsAuthorName: { value: 'An Example', type: 'String' },
          },
        },
      ],
      ['/task', { data: [{ id: 'task-1' }] }],
    ]);
    const result = await svc.findInstanceByValidsignPackage('pkg-1');
    expect(result?.author).toEqual({ email: 'a@flevoland.nl', name: 'An Example' });
  });

  it('has no author when the instance names none', async () => {
    routeGet([
      ['/process-instance', { data: [{ id: 'pi-1' }] }],
      [/\/process-instance\/pi-1\/variables$/, { data: {} }],
      ['/task', { data: [{ id: 'task-1' }] }],
    ]);
    const result = await svc.findInstanceByValidsignPackage('pkg-1');
    expect(result?.author).toBeUndefined();
  });

  it('returns null when no running instance carries that package id', async () => {
    routeGet([['/process-instance', { data: [] }]]);
    expect(await svc.findInstanceByValidsignPackage('pkg-missing')).toBeNull();
  });

  it('returns null when the instance has no open task left', async () => {
    routeGet([
      ['/process-instance', { data: [{ id: 'pi-1' }] }],
      [/\/process-instance\/pi-1\/variables$/, { data: {} }],
      ['/task', { data: [] }],
    ]);
    expect(await svc.findInstanceByValidsignPackage('pkg-1')).toBeNull();
  });

  it('resolves the task that created the package, not just any open task', async () => {
    routeGet([
      ['/process-instance', { data: [{ id: 'pi-1' }] }],
      [
        /\/process-instance\/pi-1\/variables$/,
        {
          data: {
            validsignStatus: { value: 'sent', type: 'String' },
            validsignTaskId: { value: 'task-sign', type: 'String' },
          },
        },
      ],
      ['/task', { data: [{ id: 'task-other' }, { id: 'task-sign' }] }],
    ]);
    const found = await svc.findInstanceByValidsignPackage('pkg-1');
    expect(found?.taskId).toBe('task-sign');
  });

  it('returns null when the task that created the package is no longer open', async () => {
    // The signing task was completed another way (its fallback form) and the
    // case moved on: a late signature must not complete the next task.
    routeGet([
      ['/process-instance', { data: [{ id: 'pi-1' }] }],
      [
        /\/process-instance\/pi-1\/variables$/,
        {
          data: {
            validsignStatus: { value: 'sent', type: 'String' },
            validsignTaskId: { value: 'task-sign', type: 'String' },
          },
        },
      ],
      ['/task', { data: [{ id: 'task-registreer' }] }],
    ]);
    expect(await svc.findInstanceByValidsignPackage('pkg-1')).toBeNull();
  });

  it('rethrows on upstream failure', async () => {
    mockClient.get.mockRejectedValue(new Error('boom'));
    await expect(svc.findInstanceByValidsignPackage('pkg-1')).rejects.toThrow('boom');
  });
});

describe('findInstancesAwaitingSignature', () => {
  it('resolves processInstanceId + validsignPackageId for each instance awaiting a signature', async () => {
    routeGet([
      ['/process-instance', { data: [{ id: 'pi-1' }, { id: 'pi-2' }] }],
      [
        /\/process-instance\/pi-1\/variables$/,
        { data: { validsignPackageId: { value: 'pkg-1', type: 'String' } } },
      ],
      [
        /\/process-instance\/pi-2\/variables$/,
        { data: { validsignPackageId: { value: 'pkg-2', type: 'String' } } },
      ],
    ]);

    await expect(svc.findInstancesAwaitingSignature()).resolves.toEqual([
      { processInstanceId: 'pi-1', validsignPackageId: 'pkg-1' },
      { processInstanceId: 'pi-2', validsignPackageId: 'pkg-2' },
    ]);
    expect(mockClient.get).toHaveBeenCalledWith('/process-instance', {
      params: { variables: 'validsignStatus_eq_sent' },
    });
  });

  it('returns an empty array when no instance is awaiting a signature', async () => {
    routeGet([['/process-instance', { data: [] }]]);
    expect(await svc.findInstancesAwaitingSignature()).toEqual([]);
  });

  it('skips an instance whose validsignPackageId variable is missing', async () => {
    routeGet([
      ['/process-instance', { data: [{ id: 'pi-1' }] }],
      [/\/process-instance\/pi-1\/variables$/, { data: {} }],
    ]);
    expect(await svc.findInstancesAwaitingSignature()).toEqual([]);
  });

  it('excludes an instance whose variable fetch rejects but keeps the rest, logging the offender', async () => {
    mockClient.get.mockImplementation((url: string) => {
      if (url === '/process-instance') {
        return Promise.resolve({ data: [{ id: 'pi-bad' }, { id: 'pi-good' }] });
      }
      if (url === '/process-instance/pi-bad/variables') {
        return Promise.reject(new Error('variable fetch failed'));
      }
      if (url === '/process-instance/pi-good/variables') {
        return Promise.resolve({
          data: { validsignPackageId: { value: 'pkg-good', type: 'String' } },
        });
      }
      return Promise.reject(new Error(`unexpected GET ${url}`));
    });

    await expect(svc.findInstancesAwaitingSignature()).resolves.toEqual([
      { processInstanceId: 'pi-good', validsignPackageId: 'pkg-good' },
    ]);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Skipping one instance while sweeping for awaited signatures',
      expect.objectContaining({ processInstanceId: 'pi-bad', error: 'variable fetch failed' })
    );
  });

  it('rethrows on upstream failure of the top-level query, not swallowed like a single bad row', async () => {
    mockClient.get.mockRejectedValue(new Error('boom'));
    await expect(svc.findInstancesAwaitingSignature()).rejects.toThrow('boom');
  });
});

describe('setProcessVariables', () => {
  it('POSTs modifications to the process instance variables endpoint', async () => {
    mockClient.post.mockResolvedValue({ data: {} });
    const variables: Record<string, OperatonVariable> = {
      validsignStatus: { value: 'completed', type: 'String' },
    };

    await svc.setProcessVariables('pi-1', variables);

    expect(mockClient.post).toHaveBeenCalledWith('/process-instance/pi-1/variables', {
      modifications: variables,
    });
  });

  it('rethrows on upstream failure', async () => {
    mockClient.post.mockRejectedValue(new Error('boom'));
    await expect(svc.setProcessVariables('pi-1', {})).rejects.toThrow('boom');
  });
});

describe('document bundles', () => {
  it('getRipInstanceDocuments returns variables plus present templates (null for absent)', async () => {
    routeGet([
      [/\/history\/variable-instance$/, { data: [{ name: 'projectNumber', value: 'P1' }] }],
      [/\/history\/process-instance\/pi1$/, { data: { processDefinitionId: 'pd1' } }],
      ['/process-definition/pd1', { data: { deploymentId: 'dep1' } }],
      ['/deployment/dep1/resources', { data: [{ id: 'r1', name: 'rip-intake-report.document' }] }],
      [/\/deployment\/dep1\/resources\/r1\/data$/, { data: '{"t":"intake"}' }],
    ]);

    const res = await svc.getRipInstanceDocuments('pi1');
    expect(res.variables).toEqual({ projectNumber: 'P1' });
    expect(res.intakeReport).toEqual({ t: 'intake' });
    expect(res.psuReport).toBeNull();
    expect(res.pdp).toBeNull();
  });

  it('getCapacityClaimDocuments returns variables plus both templates', async () => {
    routeGet([
      [/\/history\/variable-instance$/, { data: [{ name: 'jobTitle', value: 'Manager' }] }],
      [/\/history\/process-instance\/pi1$/, { data: { processDefinitionId: 'pd1' } }],
      ['/process-definition/pd1', { data: { deploymentId: 'dep1' } }],
      [
        '/deployment/dep1/resources',
        {
          data: [
            { id: 'r1', name: 'board-decision-notification-nl.document' },
            { id: 'r2', name: 'capacity-claim-handover-nl.document' },
          ],
        },
      ],
      [/\/deployment\/dep1\/resources\/r1\/data$/, { data: '{"doc":"board"}' }],
      [/\/deployment\/dep1\/resources\/r2\/data$/, { data: '{"doc":"handover"}' }],
    ]);

    const res = await svc.getCapacityClaimDocuments('pi1');
    expect(res.variables).toEqual({ jobTitle: 'Manager' });
    expect(res.boardDecisionNotification).toEqual({ doc: 'board' });
    expect(res.capacityClaimHandover).toEqual({ doc: 'handover' });
  });
});

describe('archive list builders', () => {
  it('getRipPhaseActiveList maps project variables with fallbacks', async () => {
    mockClient.post.mockResolvedValueOnce({
      data: [{ id: 'i1', businessKey: 'flevoland-123', startTime: 's' }],
    });
    mockClient.post.mockResolvedValueOnce({
      data: [
        { processInstanceId: 'i1', name: 'projectNumber', value: 'P1' },
        { processInstanceId: 'i1', name: 'projectName', value: 'Road' },
      ],
    });

    const res = await svc.getRipPhaseActiveList('RipR21Process', 'flevoland');
    expect(res[0]).toEqual({
      id: 'i1',
      businessKey: 'flevoland-123',
      startTime: 's',
      projectNumber: 'P1',
      projectName: 'Road',
      edocsWorkspaceId: '—',
      leadRole: '',
    });
    expect(mockClient.post).toHaveBeenCalledWith(
      '/history/process-instance',
      expect.objectContaining({ processDefinitionKeyIn: ['RipR21Process'], unfinished: true })
    );
  });

  it('getRipPhaseActiveList returns empty strings, not a placeholder, for a project not yet named', async () => {
    mockClient.post.mockResolvedValueOnce({
      data: [{ id: 'i1', businessKey: 'flevoland-123', startTime: 's' }],
    });
    mockClient.post.mockResolvedValueOnce({ data: [] });

    const res = await svc.getRipPhaseActiveList('RipR21Process', 'flevoland');
    expect(res[0]).toMatchObject({ id: 'i1', projectNumber: '', projectName: '' });
  });

  it('getRipPhaseCompletedList maps completed instances', async () => {
    mockClient.post.mockResolvedValueOnce({
      data: [{ id: 'i1', businessKey: 'flevoland-123', startTime: 's', endTime: 'e' }],
    });
    mockClient.post.mockResolvedValueOnce({
      data: [{ processInstanceId: 'i1', name: 'projectNumber', value: 'P1' }],
    });

    const res = await svc.getRipPhaseCompletedList('RipR21Process', 'flevoland');
    expect(res[0]).toMatchObject({
      id: 'i1',
      businessKey: 'flevoland-123',
      endTime: 'e',
      projectNumber: 'P1',
      // Missing means empty: naming a nameless project is the UI's job, and an
      // R2.1 instance has no name until its intake form is submitted.
      projectName: '',
    });
    expect(mockClient.post).toHaveBeenCalledWith(
      '/history/process-instance',
      expect.objectContaining({ finished: true })
    );
  });

  it('getRipPhaseCompletedList carries the lead role, empty when the instance has none', async () => {
    // A finished phase whose successor has not started still shows on the
    // portfolio, and its role filter reads leadRole just as a running one does.
    mockClient.post.mockResolvedValueOnce({
      data: [
        { id: 'i1', businessKey: 'k1', startTime: 's', endTime: 'e' },
        { id: 'i2', businessKey: 'k2', startTime: 's', endTime: 'e' },
      ],
    });
    mockClient.post.mockResolvedValueOnce({
      data: [{ processInstanceId: 'i1', name: 'leadRole', value: 'ontwerper' }],
    });

    const res = await svc.getRipPhaseCompletedList('RipR21Process', 'flevoland');
    expect(res.map((r) => r.leadRole)).toEqual(['ontwerper', '']);
  });

  it('maps a missing businessKey to null on both RIP list builders', async () => {
    // Operaton omits businessKey rather than sending null when an instance
    // was started without one. The readiness filter treats null as "no key,
    // keep the candidate", so it must not arrive as undefined.
    mockClient.post.mockResolvedValueOnce({ data: [{ id: 'i1', startTime: 's', endTime: 'e' }] });
    mockClient.post.mockResolvedValueOnce({ data: [] });

    const active = await svc.getRipPhaseActiveList('RipR21Process', 'flevoland');
    expect(active[0].businessKey).toBeNull();

    mockClient.post
      .mockResolvedValueOnce({ data: [{ id: 'i1', startTime: 's', endTime: 'e' }] })
      .mockResolvedValueOnce({ data: [] });
    const completed = await svc.getRipPhaseCompletedList('RipR21Process', 'flevoland');
    expect(completed[0].businessKey).toBeNull();
  });

  it('getCapacityClaimActiveList maps capacity variables', async () => {
    mockClient.post.mockResolvedValue({ data: [{ id: 'i1', startTime: 's' }] });
    mockClient.get.mockResolvedValue({
      data: [{ processInstanceId: 'i1', name: 'jobTitle', value: 'Mgr' }],
    });

    const res = await svc.getCapacityClaimActiveList('flevoland');
    expect(res[0]).toMatchObject({ id: 'i1', jobTitle: 'Mgr', requestType: '—' });
    expect(mockClient.post).toHaveBeenCalledWith(
      '/history/process-instance',
      expect.objectContaining({
        processDefinitionKey: 'ManagementCapacityClaimProcess',
        unfinished: true,
      })
    );
  });

  it('getCapacityClaimCompletedList maps completed capacity variables', async () => {
    mockClient.post.mockResolvedValue({ data: [{ id: 'i1', startTime: 's', endTime: 'e' }] });
    mockClient.get.mockResolvedValue({
      data: [{ processInstanceId: 'i1', name: 'jobTitle', value: 'Mgr' }],
    });

    const res = await svc.getCapacityClaimCompletedList('flevoland');
    expect(res[0]).toMatchObject({ id: 'i1', endTime: 'e', jobTitle: 'Mgr', advisoryGroup: '—' });
  });

  it('list builders return [] when there are no instances', async () => {
    mockClient.post.mockResolvedValue({ data: [] });
    await expect(svc.getRipPhaseActiveList('RipR21Process', 't')).resolves.toEqual([]);
    await expect(svc.getCapacityClaimActiveList('t')).resolves.toEqual([]);
  });
});

// ── Error-path branch coverage ────────────────────────────────────────────────

describe('constructor auth branch', () => {
  it('attaches basic auth when username and password are provided', () => {
    const axiosMock = jest.requireMock('axios').default;
    new OperatonService('http://x', 'user', 'pass');
    const createCall = axiosMock.create.mock.calls.at(-1)[0];
    expect(createCall.auth).toEqual({ username: 'user', password: 'pass' });
  });

  it('omits basic auth when credentials are absent', () => {
    const axiosMock = jest.requireMock('axios').default;
    new OperatonService('http://x', undefined, undefined);
    const createCall = axiosMock.create.mock.calls.at(-1)[0];
    expect(createCall.auth).toBeUndefined();
  });
});

describe('error paths — rethrow on upstream failure', () => {
  it('getActivityHistory rethrows', async () => {
    mockClient.get.mockRejectedValue(new Error('act-err'));
    await expect(svc.getActivityHistory('pi')).rejects.toThrow('act-err');
  });

  it('deleteProcessInstance rethrows', async () => {
    mockClient.delete.mockRejectedValue(new Error('del-err'));
    await expect(svc.deleteProcessInstance('pi')).rejects.toThrow('del-err');
  });

  it('getProcessHistory rethrows', async () => {
    mockClient.post.mockRejectedValue(new Error('hist-err'));
    await expect(svc.getProcessHistory('app', 'tenant')).rejects.toThrow('hist-err');
  });

  it('getHistoricVariables rethrows', async () => {
    mockClient.get.mockRejectedValue(new Error('hv-err'));
    await expect(svc.getHistoricVariables('pi')).rejects.toThrow('hv-err');
  });

  it('getHrOnboardingProfile rethrows', async () => {
    mockClient.post.mockRejectedValue(new Error('hr-err'));
    await expect(svc.getHrOnboardingProfile('e', 't')).rejects.toThrow('hr-err');
  });

  it('getVariableHints rethrows', async () => {
    mockClient.get.mockRejectedValue(new Error('vh-err'));
    await expect(svc.getVariableHints('Key')).rejects.toThrow('vh-err');
  });

  it('getDeployedStartForm rethrows', async () => {
    mockClient.get.mockRejectedValue(new Error('form-err'));
    await expect(svc.getDeployedStartForm('K')).rejects.toThrow('form-err');
  });

  it('getDeployedTaskForm rethrows', async () => {
    mockClient.get.mockRejectedValue(new Error('tform-err'));
    await expect(svc.getDeployedTaskForm('t1')).rejects.toThrow('tform-err');
  });

  it('completeTask rethrows', async () => {
    mockClient.post.mockRejectedValue(new Error('complete-err'));
    await expect(svc.completeTask('t1', {})).rejects.toThrow('complete-err');
  });

  it('claimTask rethrows', async () => {
    mockClient.post.mockRejectedValue(new Error('claim-err'));
    await expect(svc.claimTask('t1', 'u')).rejects.toThrow('claim-err');
  });
});

describe('getUserTasks — branch gaps', () => {
  it('omits processVariables when tenantId is absent', async () => {
    routeGet([['/task', { data: [] }]]);
    await svc.getUserTasks('u', undefined, undefined);
    expect(mockClient.get).toHaveBeenCalledWith('/task', { params: {} });
  });

  it('omits candidateGroups when the array is empty', async () => {
    routeGet([['/task', { data: [] }]]);
    await svc.getUserTasks('u', 'flevoland', []);
    const params = mockClient.get.mock.calls[0][1].params;
    expect(params.candidateGroups).toBeUndefined();
    expect(params.includeAssignedTasks).toBeUndefined();
  });

  it('falls back to the raw defId when the definition lookup throws', async () => {
    routeGet([
      ['/task', { data: [{ id: 't1', processDefinitionId: 'opaqueId' }] }],
      ['/process-definition/opaqueId', Promise.reject(new Error('not found'))],
    ]);
    const res = await svc.getUserTasks();
    expect(res[0].processDefinitionKey).toBe('opaqueId');
  });
});

describe('getCompletedTasks — branch gaps', () => {
  it('sets boardOwner to null for a task with no processDefinitionKey', async () => {
    routeGet([
      [
        '/history/task',
        {
          data: [
            {
              id: 'ht2',
              name: 'Anon',
              assignee: null,
              taskDefinitionKey: 'tdk',
              processDefinitionKey: null,
              processInstanceId: 'pi2',
              startTime: 's',
              endTime: 'e',
              duration: 5,
            },
          ],
        },
      ],
    ]);
    mockClient.post.mockResolvedValue({ data: [{ id: 'pi2', businessKey: 'BK-2' }] });

    const res = await svc.getCompletedTasks('t');
    expect(res[0].boardOwner).toBeNull();
  });

  it('rethrows on upstream failure', async () => {
    routeGet([['/history/task', Promise.reject(new Error('tasks-err'))]]);
    await expect(svc.getCompletedTasks('t')).rejects.toThrow('tasks-err');
  });
});

describe('failures that are not Error instances', () => {
  // Operaton is reached over HTTP; a socket-level failure can surface as a bare
  // string rather than an Error. Every catch has an 'Unknown error' fallback for
  // exactly that, and a log line that says nothing is worse than none.
  const CALLS: Array<[string, () => Promise<unknown>]> = [
    ['getDeployedProcessKeys', () => svc.getDeployedProcessKeys(['K'], 'flevoland')],
    ['getProcessInstance', () => svc.getProcessInstance('pi-1')],
    ['getProcessVariables', () => svc.getProcessVariables('pi-1')],
    ['getAccessVariables', () => svc.getAccessVariables('pi-1')],
    ['getLatestProcessDeployments', () => svc.getLatestProcessDeployments(['K'])],
    ['getActivityHistory', () => svc.getActivityHistory('pi-1')],
    ['deleteProcessInstance', () => svc.deleteProcessInstance('pi-1', 'reason')],
    ['getProcessHistory', () => svc.getProcessHistory('applicant-1', 'flevoland')],
    ['getHistoricVariables', () => svc.getHistoricVariables('pi-1')],
    ['getHrOnboardingProfile', () => svc.getHrOnboardingProfile('e-1', 'flevoland')],
    ['getVariableHints', () => svc.getVariableHints('K')],
    ['getUserTasks', () => svc.getUserTasks('u-1', 'flevoland')],
    ['getCompletedTasks', () => svc.getCompletedTasks('flevoland')],
    ['getBoardOwner', () => svc.getBoardOwner('K', 'flevoland')],
    ['getTask', () => svc.getTask('t-1')],
    ['completeTask', () => svc.completeTask('t-1', { variables: {} })],
    ['claimTask', () => svc.claimTask('t-1', 'u-1')],
    ['getDeployedStartForm', () => svc.getDeployedStartForm('K', 'flevoland')],
    ['getDeployedTaskForm', () => svc.getDeployedTaskForm('t-1')],
  ];

  it.each(CALLS)('%s logs Unknown error rather than undefined', async (_name, call) => {
    mockClient.get.mockRejectedValue('socket hang up');
    mockClient.post.mockRejectedValue('socket hang up');
    mockClient.delete.mockRejectedValue('socket hang up');

    await call().catch(() => undefined);

    // Some of these degrade with a warn and a fallback value rather than an
    // error and a rethrow; either channel proves the fallback was reached.
    const logged = [...mockLogger.error.mock.calls, ...mockLogger.warn.mock.calls];
    expect(logged).toContainEqual([
      expect.any(String),
      expect.objectContaining({ error: 'Unknown error' }),
    ]);
  });

  it('healthCheck reports itself down with Unknown error', async () => {
    mockClient.get.mockRejectedValue('socket hang up');
    await expect(svc.healthCheck()).resolves.toMatchObject({
      status: 'down',
      error: 'Unknown error',
    });
  });
});

describe('list mappers when the history variables are sparse', () => {
  // History returns every variable of every instance in one flat list, so the
  // mappers have to skip variables they do not care about, tolerate a null
  // value, and fall back for an instance that contributed no variables at all.
  // The RIP lists fall back to "" (naming a nameless project is the UI's job);
  // the capacity-claim lists still fall back to a placeholder.
  const LISTS: Array<[string, () => Promise<Array<Record<string, unknown>>>, string, string]> = [
    [
      'getRipPhaseActiveList',
      () => svc.getRipPhaseActiveList('RipR21Process', 'flevoland'),
      'projectNumber',
      '',
    ],
    [
      'getRipPhaseCompletedList',
      () => svc.getRipPhaseCompletedList('RipR21Process', 'flevoland'),
      'projectNumber',
      '',
    ],
    [
      'getCapacityClaimActiveList',
      () => svc.getCapacityClaimActiveList('flevoland'),
      'jobTitle',
      '—',
    ],
    [
      'getCapacityClaimCompletedList',
      () => svc.getCapacityClaimCompletedList('flevoland'),
      'jobTitle',
      '—',
    ],
  ];

  it.each(LISTS)(
    '%s maps a null value to "" and a variable-less instance to the default',
    async (_name, call, field, fallback) => {
      mockClient.post.mockResolvedValue({
        data: [
          { id: 'pi-1', startTime: '2026-01-01', endTime: '2026-01-02' },
          { id: 'pi-2', startTime: '2026-01-03', endTime: '2026-01-04' },
        ],
      });
      mockClient.get.mockResolvedValue({
        data: [
          // Not one of the fields any mapper collects — must be skipped outright.
          { processInstanceId: 'pi-1', name: 'municipality', value: 'flevoland' },
          { processInstanceId: 'pi-1', name: field, value: null },
        ],
      });

      const list = await call();

      expect(list[0][field]).toBe('');
      expect(list[1][field]).toBe(fallback);
    }
  );
});

describe('getBesluitList (Besluitvorming onder gedelegeerde bevoegdheid)', () => {
  const vars = (instanceId: string, values: Record<string, unknown>) =>
    Object.entries(values).map(([name, value]) => ({ processInstanceId: instanceId, name, value }));

  it('lists running besluiten for the tenant, with their current step', async () => {
    mockClient.post.mockResolvedValue({
      data: [{ id: 'pi-1', businessKey: 'flevoland-1', startTime: '2026-10-02T09:00:00.000+0200' }],
    });
    routeGet([
      [
        '/history/variable-instance',
        {
          data: vars('pi-1', {
            onderwerp: 'Opdracht schoonmaak',
            besluitType: 'standaard',
            financieleGevolgen: 12000,
          }),
        },
      ],
      ['/task', { data: [{ processInstanceId: 'pi-1', name: 'Advies en toetsing' }] }],
    ]);

    const list = await svc.getBesluitList('flevoland', 'lopend');

    expect(mockClient.post).toHaveBeenCalledWith(
      '/history/process-instance',
      expect.objectContaining({
        processDefinitionKey: 'GedelegeerdBesluitProcess',
        unfinished: true,
        variables: [{ name: 'municipality', operator: 'eq', value: 'flevoland' }],
      })
    );
    expect(list).toEqual([
      {
        id: 'pi-1',
        businessKey: 'flevoland-1',
        startTime: '2026-10-02T09:00:00.000+0200',
        endTime: null,
        onderwerp: 'Opdracht schoonmaak',
        besluitType: 'standaard',
        financieleGevolgen: 12000,
        uitkomst: null,
        huidigeStap: 'Advies en toetsing',
        kenmerk: null,
        zaaknummer: null,
        motivering: null,
        voorgesteldBesluit: null,
        escalatieReden: null,
      },
    ]);
  });

  it('lists completed besluiten newest first, with their outcome and no current step', async () => {
    mockClient.post.mockResolvedValue({
      data: [
        {
          id: 'pi-2',
          businessKey: 'flevoland-2',
          startTime: '2026-10-01T09:00:00.000+0200',
          endTime: '2026-10-02T10:00:00.000+0200',
        },
      ],
    });
    routeGet([
      [
        '/history/variable-instance',
        {
          data: vars('pi-2', {
            onderwerp: 'Huur tijdelijke huisvesting',
            approvalStatus: 'approved',
            kenmerk: 'BGB-2026-001',
            zaaknummer: 'Z-42',
          }),
        },
      ],
    ]);

    const list = await svc.getBesluitList('flevoland', 'afgerond');

    expect(mockClient.post).toHaveBeenCalledWith(
      '/history/process-instance',
      expect.objectContaining({
        processDefinitionKey: 'GedelegeerdBesluitProcess',
        finished: true,
        sorting: [{ sortBy: 'endTime', sortOrder: 'desc' }],
      })
    );
    expect(list[0]).toMatchObject({
      id: 'pi-2',
      endTime: '2026-10-02T10:00:00.000+0200',
      uitkomst: 'ondertekend',
      huidigeStap: null,
      kenmerk: 'BGB-2026-001',
      zaaknummer: 'Z-42',
    });
    // A finished instance has no open task to ask for.
    expect(mockClient.get).not.toHaveBeenCalledWith('/task', expect.anything());
  });

  it('returns an empty list without asking for variables when there are no instances', async () => {
    mockClient.post.mockResolvedValue({ data: [] });
    await expect(svc.getBesluitList('flevoland', 'afgerond')).resolves.toEqual([]);
    expect(mockClient.get).not.toHaveBeenCalled();
  });
});

describe('besluitUitkomst', () => {
  it.each([
    [{ approvalStatus: 'approved' }, 'ondertekend'],
    [{ besluitUitkomst: 'genomen' }, 'geëscaleerd — genomen'],
    [{ besluitUitkomst: 'afgewezen' }, 'geëscaleerd — afgewezen'],
    // A declined signature escalates: the authority's outcome is the outcome.
    [{ approvalStatus: 'rejected', besluitUitkomst: 'genomen' }, 'geëscaleerd — genomen'],
    [{ approvalStatus: 'rejected' }, null],
    [{}, null],
  ])('%j → %s', (values, expected) => {
    expect(besluitUitkomst(values)).toBe(expected);
  });
});

describe('candidate starters', () => {
  const xml = (key: string, processAttrs: string, start = '<bpmn:startEvent id="S" />') => ({
    data: {
      bpmn20Xml: `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn"><bpmn:process id="${key}" ${processAttrs}>${start}</bpmn:process></bpmn:definitions>`,
    },
  });

  describe('getStarterGroups', () => {
    it("reads the groups of the definition the tenant's key resolves to", async () => {
      routeGet([
        ['/process-definition/key/Bulk/tenant-id/bes', { data: { id: 'Bulk:2:bbb' } }],
        [
          '/process-definition/Bulk:2:bbb/xml',
          xml('Bulk', 'camunda:candidateStarterGroups="caseworker"'),
        ],
      ]);
      await expect(svc.getStarterGroups('Bulk', 'bes')).resolves.toEqual(['caseworker']);
    });

    it('is null for a process that declares none', async () => {
      routeGet([
        ['/process-definition/key/Plain', { data: { id: 'Plain:1:aaa' } }],
        ['/process-definition/Plain:1:aaa/xml', xml('Plain', '')],
      ]);
      await expect(svc.getStarterGroups('Plain')).resolves.toBeNull();
    });

    it('rejects when the definition cannot be read', async () => {
      mockClient.get.mockRejectedValue(new Error('engine down'));
      await expect(svc.getStarterGroups('Bulk', 'bes')).rejects.toThrow();
    });
  });

  describe('listStartCandidates', () => {
    it('asks for the latest definitions of the tenant and the untenanted ones', async () => {
      routeGet([['/process-definition', { data: [] }]]);
      await svc.listStartCandidates('bes');
      expect(mockClient.get).toHaveBeenCalledWith('/process-definition', {
        params: {
          latestVersion: true,
          tenantIdIn: 'bes',
          includeProcessDefinitionsWithoutTenantId: true,
        },
      });
    });

    it('maps each definition to its key, name, tenant, starter groups and start form', async () => {
      routeGet([
        [
          '/process-definition',
          {
            data: [
              { id: 'Bulk:2:bbb', key: 'Bulk', name: 'Bulkbeoordeling', tenantId: 'bes' },
              { id: 'Shared:1:sss', key: 'Shared', name: null, tenantId: null },
            ],
          },
        ],
        [
          '/process-definition/Bulk:2:bbb/xml',
          xml(
            'Bulk',
            'camunda:candidateStarterGroups="caseworker"',
            '<bpmn:startEvent id="S" camunda:formRef="bulk-input" />'
          ),
        ],
        ['/process-definition/Shared:1:sss/xml', xml('Shared', '')],
      ]);

      await expect(svc.listStartCandidates('bes')).resolves.toEqual([
        {
          key: 'Bulk',
          name: 'Bulkbeoordeling',
          tenantId: 'bes',
          starterGroups: ['caseworker'],
          hasStartForm: true,
        },
        { key: 'Shared', name: 'Shared', tenantId: null, starterGroups: null, hasStartForm: false },
      ]);
    });
  });
});

describe('Json values in history reads', () => {
  // A deserialised Json variable comes back as Spin's internal node
  // ({dataFormatName, nodeType, ...}) rather than its data. History reads stay
  // deserialised, so Java-serialised Object variables (decision results such
  // as svbResult) keep arriving as objects, and only Json variables are read
  // again as text and parsed, matched by row id (#453).
  const rows = [{ kenmerk: 'Geval 1', persoonWoontInBES: true }];
  const spinNode = { dataFormatName: 'application/json', nodeType: 'ARRAY', value: false };
  const svbMap = { recht: true, bedrag: 120 };

  /** Answers a history read by its mode: deserialised rows, or the raw text rows. */
  const historyReads = (deserialised: unknown[], raw: unknown[]) =>
    mockClient.get.mockImplementation(
      (url: string, opts?: { params?: Record<string, unknown> }) => {
        if (!String(url).startsWith('/history/variable-instance'))
          return Promise.reject(new Error(`unexpected GET ${url}`));
        return Promise.resolve({
          data: opts?.params?.deserializeValues === false ? raw : deserialised,
        });
      }
    );

  const jsonRow = (value: unknown) => ({ id: 'v1', name: 'gevallen', type: 'Json', value });
  const objectRow = (value: unknown) => ({ id: 'v2', name: 'svbResult', type: 'Object', value });
  const longRow = { id: 'v3', name: 'aantal', type: 'Long', value: 1 };

  it('returns a Json variable as its data and keeps an Object variable deserialised', async () => {
    historyReads(
      [jsonRow(spinNode), objectRow(svbMap), longRow],
      [jsonRow(JSON.stringify(rows)), objectRow('rO0ABXNyABFqYXZh'), longRow]
    );

    await expect(svc.getHistoricVariables('pi')).resolves.toEqual({
      gevallen: rows,
      svbResult: svbMap,
      aantal: 1,
    });
    expect(mockClient.get).toHaveBeenCalledWith('/history/variable-instance', {
      params: { processInstanceId: 'pi', deserializeValues: true },
    });
    expect(mockClient.get).toHaveBeenCalledWith('/history/variable-instance', {
      params: { processInstanceId: 'pi', deserializeValues: false },
    });
  });

  it('reads once, deserialised, when there is no Json variable', async () => {
    historyReads([objectRow(svbMap), longRow], []);

    await expect(svc.getHistoricVariables('pi')).resolves.toEqual({ svbResult: svbMap, aantal: 1 });
    expect(mockClient.get).toHaveBeenCalledTimes(1);
  });

  it('matches each Json text to its row by id, whatever order the second read returns', async () => {
    const other = [{ kenmerk: 'Geval 9' }];
    historyReads(
      [jsonRow(spinNode), { ...jsonRow(spinNode), id: 'v9', name: 'ander' }],
      [
        { ...jsonRow(JSON.stringify(other)), id: 'v9', name: 'ander' },
        jsonRow(JSON.stringify(rows)),
      ]
    );

    await expect(svc.getHistoricVariables('pi')).resolves.toEqual({ gevallen: rows, ander: other });
  });

  it('keeps a malformed Json value as its text and returns the rest', async () => {
    historyReads([jsonRow(spinNode), longRow], [jsonRow('{not json'), longRow]);

    await expect(svc.getHistoricVariables('pi')).resolves.toEqual({
      gevallen: '{not json',
      aantal: 1,
    });
    expect(mockLogger.warn).toHaveBeenCalled();
  });

  it('getRipInstanceDocuments returns a Json variable as its data', async () => {
    routeGet([
      [/\/history\/process-instance\/pi1$/, { data: { processDefinitionId: 'pd1' } }],
      ['/process-definition/pd1', { data: { deploymentId: 'dep1' } }],
      ['/deployment/dep1/resources', { data: [] }],
    ]);
    const routed = mockClient.get.getMockImplementation()!;
    mockClient.get.mockImplementation((url: string, opts?: { params?: Record<string, unknown> }) =>
      String(url).startsWith('/history/variable-instance')
        ? Promise.resolve({
            data: [
              jsonRow(opts?.params?.deserializeValues === false ? JSON.stringify(rows) : spinNode),
            ],
          })
        : routed(url, opts)
    );

    const res = await svc.getRipInstanceDocuments('pi1');
    expect(res.variables).toEqual({ gevallen: rows });
  });

  it('getCapacityClaimDocuments returns a Json variable as its data', async () => {
    routeGet([
      [/\/history\/process-instance\/pi1$/, { data: { processDefinitionId: 'pd1' } }],
      ['/process-definition/pd1', { data: { deploymentId: 'dep1' } }],
      ['/deployment/dep1/resources', { data: [] }],
    ]);
    const routed = mockClient.get.getMockImplementation()!;
    mockClient.get.mockImplementation((url: string, opts?: { params?: Record<string, unknown> }) =>
      String(url).startsWith('/history/variable-instance')
        ? Promise.resolve({
            data: [
              jsonRow(opts?.params?.deserializeValues === false ? JSON.stringify(rows) : spinNode),
            ],
          })
        : routed(url, opts)
    );

    const res = await svc.getCapacityClaimDocuments('pi1');
    expect(res.variables).toEqual({ gevallen: rows });
  });

  it('getVariableHints reads names and types without deserialising anything', async () => {
    mockClient.get.mockResolvedValue({ data: [{ name: 'a', type: 'Json' }] });
    await svc.getVariableHints('Key');
    expect(mockClient.get).toHaveBeenCalledWith('/history/variable-instance', {
      params: {
        processDefinitionKey: 'Key',
        firstResult: 0,
        maxResults: 500,
        deserializeValues: false,
      },
    });
  });
});

describe('getProcessVariables with a malformed Json value', () => {
  it('keeps that value as its text and returns the other variables', async () => {
    mockClient.get
      .mockResolvedValueOnce({
        data: {
          gevallen: { type: 'Json', value: { dataFormatName: 'application/json' } },
          aantal: { type: 'Long', value: 1 },
        },
      })
      .mockResolvedValueOnce({
        data: {
          gevallen: { type: 'Json', value: '{not json' },
          aantal: { type: 'Long', value: 1 },
        },
      });

    const vars = await svc.getProcessVariables('pi');
    expect(vars.gevallen).toEqual({ type: 'Json', value: '{not json' });
    expect(vars.aantal).toEqual({ type: 'Long', value: 1 });
    expect(mockLogger.warn).toHaveBeenCalled();
  });
});

// ── RIP documents (Infra-board, werkwijze A / B / B+) ──────────────────────
describe('getRipDocumentContext', () => {
  it('reads the model, variables, activity history and businessKey of one instance', async () => {
    routeGet([
      [
        '/history/process-instance/pi-1',
        { data: { processDefinitionId: 'RipR21Process:14:abc', businessKey: 'flevoland-1' } },
      ],
      ['/process-definition/RipR21Process:14:abc/xml', { data: { bpmn20Xml: '<xml/>' } }],
      [
        '/history/variable-instance',
        { data: [{ name: 'municipality', value: 'flevoland', type: 'String' }] },
      ],
      [
        '/history/activity-instance',
        { data: [{ id: 'a', activityId: 'Task_X', activityType: 'userTask', endTime: null }] },
      ],
    ]);
    const ctx = await svc.getRipDocumentContext('pi-1');
    expect(ctx).toMatchObject({
      processDefinitionId: 'RipR21Process:14:abc',
      businessKey: 'flevoland-1',
      bpmnXml: '<xml/>',
      variables: { municipality: 'flevoland' },
    });
    expect(ctx.activities.map((a) => a.activityId)).toEqual(['Task_X']);
  });

  it('reports a missing businessKey as null', async () => {
    routeGet([
      ['/history/process-instance/pi-2', { data: { processDefinitionId: 'd:1:x' } }],
      ['/process-definition/d:1:x/xml', { data: { bpmn20Xml: '<xml/>' } }],
      ['/history/variable-instance', { data: [] }],
      ['/history/activity-instance', { data: [] }],
    ]);
    await expect(svc.getRipDocumentContext('pi-2')).resolves.toMatchObject({ businessKey: null });
  });
});

describe('getProcessDefinitionXml / getOpenTasksOfInstance', () => {
  it('reads a model through the cache', async () => {
    routeGet([['/process-definition/d:1:x/xml', { data: { bpmn20Xml: '<a/>' } }]]);
    await expect(svc.getProcessDefinitionXml('d:1:x')).resolves.toBe('<a/>');
    await svc.getProcessDefinitionXml('d:1:x');
    expect(mockClient.get).toHaveBeenCalledTimes(1);
  });

  it('lists the open user tasks of one instance', async () => {
    mockClient.get.mockResolvedValue({
      data: [
        { id: 't1', taskDefinitionKey: 'Task_UitvoerenPSU', name: 'Uitvoeren PSU', assignee: null },
        { id: 't2', taskDefinitionKey: 'Task_InvullenILS', name: 'Invullen ILS', assignee: 'u-1' },
      ],
    });
    // The assignee decides, with the candidate groups, who may link (#498).
    await expect(svc.getOpenTasksOfInstance('pi-1')).resolves.toEqual([
      { id: 't1', taskDefinitionKey: 'Task_UitvoerenPSU', name: 'Uitvoeren PSU', assignee: null },
      { id: 't2', taskDefinitionKey: 'Task_InvullenILS', name: 'Invullen ILS', assignee: 'u-1' },
    ]);
    expect(mockClient.get).toHaveBeenCalledWith('/task', { params: { processInstanceId: 'pi-1' } });
  });
});

describe('getProjectWorkspaceId', () => {
  it('takes the workspace an instance of the same project recorded', async () => {
    routeGet([
      ['/history/process-instance', { data: [{ id: 'r21' }, { id: 'r22' }] }],
      [
        '/history/variable-instance',
        { data: [{ value: '' }, { value: '—' }, { value: '3349682' }] },
      ],
    ]);
    await expect(svc.getProjectWorkspaceId('flevoland-1')).resolves.toBe('3349682');
    expect(mockClient.get).toHaveBeenCalledWith('/history/process-instance', {
      params: { processInstanceBusinessKey: 'flevoland-1' },
    });
    expect(mockClient.get).toHaveBeenCalledWith('/history/variable-instance', {
      params: { variableName: 'edocsWorkspaceId', processInstanceIdIn: 'r21,r22' },
    });
  });

  it('is null when no instance of the project holds one', async () => {
    routeGet([
      ['/history/process-instance', { data: [{ id: 'r21' }] }],
      ['/history/variable-instance', { data: [{ value: '' }, { value: 42 }] }],
    ]);
    await expect(svc.getProjectWorkspaceId('flevoland-1')).resolves.toBeNull();
  });

  it('asks nothing more when the project has no instances', async () => {
    routeGet([['/history/process-instance', { data: [] }]]);
    await expect(svc.getProjectWorkspaceId('flevoland-9')).resolves.toBeNull();
    expect(mockClient.get).toHaveBeenCalledTimes(1);
  });
});

describe('getProjectVariables', () => {
  it('takes each value from the most recently started instance of the project, leaving the asker out', async () => {
    routeGet([
      [
        '/history/process-instance',
        { data: [{ id: 'r24' }, { id: 'r23-again' }, { id: 'r23' }, { id: 'r21' }] },
      ],
      [
        '/history/variable-instance',
        {
          data: [
            { name: 'raming_totaal', value: 40000, processInstanceId: 'r23' },
            { name: 'raming_totaal', value: 45000, processInstanceId: 'r23-again' },
            { name: 'beschikbaarProjectkrediet', value: 60000, processInstanceId: 'r23' },
            { name: 'raming_onvoorzien', value: '', processInstanceId: 'r23-again' },
            { name: 'raming_onvoorzien', value: 4500, processInstanceId: 'r23' },
            { name: 'raming_prijspeil', value: null, processInstanceId: 'r23' },
          ],
        },
      ],
    ]);
    await expect(
      svc.getProjectVariables(
        'flevoland-1',
        ['raming_totaal', 'raming_onvoorzien', 'raming_prijspeil', 'beschikbaarProjectkrediet'],
        'r24'
      )
    ).resolves.toEqual({
      raming_totaal: 45000,
      raming_onvoorzien: 4500,
      beschikbaarProjectkrediet: 60000,
    });
    expect(mockClient.get).toHaveBeenCalledWith('/history/process-instance', {
      params: { processInstanceBusinessKey: 'flevoland-1', sortBy: 'startTime', sortOrder: 'desc' },
    });
    expect(mockClient.get).toHaveBeenCalledWith('/history/variable-instance', {
      params: {
        variableNameIn:
          'raming_totaal,raming_onvoorzien,raming_prijspeil,beschikbaarProjectkrediet',
        processInstanceIdIn: 'r23-again,r23,r21',
      },
    });
  });

  it('asks nothing for no names, or when the asker is the only instance', async () => {
    await expect(svc.getProjectVariables('k', [], 'x')).resolves.toEqual({});
    expect(mockClient.get).not.toHaveBeenCalled();
    routeGet([['/history/process-instance', { data: [{ id: 'only' }] }]]);
    await expect(svc.getProjectVariables('k', ['a'], 'only')).resolves.toEqual({});
    expect(mockClient.get).toHaveBeenCalledTimes(1);
  });
});
