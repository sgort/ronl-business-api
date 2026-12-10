import axios, { AxiosInstance } from 'axios';
import { config } from '@utils/config';
import { createLogger } from '@utils/logger';
import { recordOperatonCall } from '@utils/request-timing';
import { AmbiguousDeploymentError, getErrorMessage } from '@utils/errors';
import {
  OperatonVariable,
  ProcessStartRequest,
  ProcessInstance,
  Task,
  ActivityHistoryItem,
  ProcessLineage,
} from '@ronl/shared';
import type { PhaseSwimlaneModel } from '@ronl/shared';
import type { DocumentTemplate } from '@services/document/documentTemplate.types';
import type { EdocsAuthor } from '@services/edocs.service';
import { edocsAuthorFrom } from '@services/edocs-author';
import { parseSwimlane } from '../rip-swimlane/bpmn-swimlane';
import { decodeXmlEntities } from '../rip-swimlane/linked-docs';
import { engineSegment } from '@utils/engine-segment';
import { hasStartForm, parseStarterGroups } from '@utils/starter-groups';
import { fromJsonVariableText } from '@utils/operaton-variables';

const logger = createLogger('operaton-service');

/** The ronl: task attributes readTaskRonlAttribute may be asked for. */
type RonlTaskAttribute = 'ronl:signatureRef' | 'ronl:documentRef';

/** A latest process definition, with what a caseworker's start list decides on. */
export interface StartCandidate {
  key: string;
  name: string;
  tenantId: string | null;
  starterGroups: string[] | null;
  hasStartForm: boolean;
}

export interface TaskCompleteRequest {
  variables?: Record<string, OperatonVariable>;
}

/** A GedelegeerdBesluitProcess instance as the Besluitvorming overview lists it. */
export interface BesluitListItem {
  id: string;
  businessKey: string | null;
  startTime: string;
  endTime: string | null;
  onderwerp: string | null;
  besluitType: string | null;
  financieleGevolgen: number | null;
  /** How it ended; null while running, or for a decline not yet decided. */
  uitkomst: string | null;
  /** The open task's name while running; null once finished. */
  huidigeStap: string | null;
  kenmerk: string | null;
  zaaknummer: string | null;
  motivering: string | null;
  voorgesteldBesluit: string | null;
  escalatieReden: string | null;
}

/**
 * The outcome of a besluit, from its variables. An escalated besluit ends
 * with the bevoegde bestuursautoriteit's decision, which wins over the
 * declined signature that may have led there; a signed one is "ondertekend".
 */
export function besluitUitkomst(values: Record<string, unknown>): string | null {
  if (values.besluitUitkomst === 'genomen') return 'geëscaleerd — genomen';
  if (values.besluitUitkomst === 'afgewezen') return 'geëscaleerd — afgewezen';
  if (values.approvalStatus === 'approved') return 'ondertekend';
  return null;
}

/**
 * Service for interacting with Operaton BPMN Engine
 */
export class OperatonService {
  private client: AxiosInstance;

  /**
   * EVERYTHING DERIVED FROM A DEPLOYED BPMN IS CACHED BY DEFINITION ID.
   *
   * A process-definition key is not a version. Operaton answers
   * `/process-definition/key/{key}` with whatever is newest, so a redeploy
   * changes what that key means while the key itself stays put -- and a cache
   * keyed by `${tenantId}::${processKey}` cannot see the change.
   *
   * That is not hypothetical. On 28 September 2026 the ACC backend restarted
   * at 11:30:20, R2.2 was redeployed at 11:33:02 with a second document on
   * "Opstellen concept VO", and the swimlane kept rendering the first one
   * only. The engine was right, the code was right, the cache was two minutes
   * older than the deployment and there was no path that could ever refresh
   * it. Localhost never showed it because the dev server restarts on every
   * file change, which is the one thing that did clear these maps.
   *
   * A definition id, by contrast, IS the version: Operaton mints a new one on
   * every deployment, so a redeploy misses the cache by construction and
   * nothing has to remember to invalidate anything. The cost is one small
   * lookup per request (`getCurrentDefinitionId`) to learn which id a key
   * currently means -- a few hundred bytes of JSON, against an up-to-100 KB
   * BPMN document and a 74-shape parse that it still saves.
   */

  /**
   * `${tenantId}::${processKey}` → the definition id that key resolved to last
   * time. Not a value cache: it is read only to notice that the id CHANGED, so
   * the entries the previous deployment left in the maps below can be dropped
   * instead of accumulating one dead generation per redeploy.
   */
  private currentDefinitionIds = new Map<string, string>();

  /**
   * processDefinitionId → BPMN XML. The XML for a given definition id is
   * immutable in Operaton, so this never needs invalidating. Without it, every
   * opened task refetches the whole document from the engine.
   */
  private bpmnXmlCache = new Map<string, string>();

  /**
   * processDefinitionId → boardOwner, the deploy-time tag LDE writes into the
   * BPMN. `null` (deployed, but carrying no tag) is cached too; a lookup that
   * FAILED is not, so an engine blip cannot pin "untagged" for the lifetime of
   * the process.
   */
  private boardOwnerCache = new Map<string, string | null>();

  /**
   * `${processDefinitionId}::${phaseCode}` → parsed swimlane model. The model
   * is exactly as immutable as the XML it came from, so this saves re-running
   * parseSwimlane's shape/edge parsing, back-edge walk and layering (up to 74
   * shapes and 68 edges) on every diagram view.
   *
   * phaseCode is in the key although RIP_PHASE_KEYS maps code to key one for
   * one today, because the model carries the code it was parsed with: were a
   * second code ever to share a process key, a key without it would serve the
   * wrong phase's model rather than fail.
   *
   * Also holds the caseworker process models, whose phaseCode IS their
   * process key (GET /v1/process/definition/key/:key/swimlane).
   */
  private phaseSwimlaneCache = new Map<string, PhaseSwimlaneModel>();

  constructor(baseUrl?: string, username?: string, password?: string) {
    const resolvedBaseUrl = baseUrl ?? config.operaton.baseUrl;
    const resolvedUsername = username ?? config.operaton.username;
    const resolvedPassword = password ?? config.operaton.password;

    this.client = axios.create({
      baseURL: resolvedBaseUrl,
      timeout: config.operaton.timeout,
      headers: {
        'Content-Type': 'application/json',
      },
      ...(resolvedUsername &&
        resolvedPassword && {
          auth: {
            username: resolvedUsername,
            password: resolvedPassword,
          },
        }),
    });

    // Each call is timed: the request-timing middleware sums them per incoming
    // request, and a slow one is logged on its own (SLOW_LOG_MS).
    const slowMs = config.logging?.slowMs ?? 500;
    const timed = (cfg: unknown, status: number | undefined): void => {
      const c = cfg as { method?: string; url?: string; operatonStartedAt?: number } | undefined;
      if (typeof c?.operatonStartedAt !== 'number') return;
      const endedAt = Date.now();
      recordOperatonCall(c.operatonStartedAt, endedAt);
      const ms = endedAt - c.operatonStartedAt;
      if (ms >= slowMs) {
        logger.info('Slow Operaton call', {
          method: c.method?.toUpperCase(),
          url: c.url,
          status,
          ms,
        });
      }
    };

    // Request interceptor for logging
    this.client.interceptors.request.use((config) => {
      (config as { operatonStartedAt?: number }).operatonStartedAt = Date.now();
      logger.debug('Operaton request', {
        method: config.method,
        url: config.url,
        data: config.data,
      });
      return config;
    });

    // Response interceptor for logging
    this.client.interceptors.response.use(
      (response) => {
        timed(response.config, response.status);
        logger.debug('Operaton response', {
          status: response.status,
          data: response.data,
        });
        return response;
      },
      (error) => {
        timed(error?.config, error?.response?.status);
        logger.error('Operaton error', {
          message: error.message,
          response: error.response?.data,
        });
        throw error;
      }
    );
  }

  /**
   * List active process instances. Optional params are passed through directly
   * to the Operaton /process-instance query string (e.g. businessKey, processDefinitionKey).
   * No tenant filter is applied — intended for M2M callers.
   */
  async listProcessInstances(params?: Record<string, unknown>): Promise<unknown[]> {
    const response = await this.client.get('/process-instance', { params });
    return response.data;
  }

  /**
   * Query process instance history. The body is passed through directly to
   * Operaton POST /history/process-instance — callers control all filters
   * (variables, processDefinitionKey, finished, sorting, etc.).
   * No tenant filter is applied — intended for M2M callers.
   */
  async queryProcessHistory(body: Record<string, unknown>): Promise<unknown[]> {
    const response = await this.client.post('/history/process-instance', body);
    return response.data;
  }

  /**
   * Fetch decision definition metadata by key from Operaton.
   * Returns the raw Operaton response object.
   */
  async getDecisionDefinition(key: string): Promise<unknown> {
    // Encoded: this client runs as an operaton-admin account (#415), so a "../"
    // in a caller's key must not reach another engine endpoint.
    const response = await this.client.get(`/decision-definition/key/${engineSegment(key)}`);
    return response.data;
  }

  /**
   * Given a list of process-definition keys, return the subset that is
   * actually deployed on this environment's Operaton instance. One query
   * regardless of how many keys are asked about.
   */
  async getDeployedProcessKeys(keys: string[], tenantId?: string): Promise<string[]> {
    try {
      const response = await this.client.get('/process-definition', {
        params: {
          keysIn: keys.join(','),
          latestVersion: true,
          ...(tenantId ? { tenantIdIn: tenantId } : {}),
        },
      });
      const found = new Set((response.data as Array<{ key: string }>).map((d) => d.key));
      return keys.filter((k) => found.has(k));
    } catch (error) {
      logger.error('Failed to query deployed process keys', {
        keys,
        tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * The latest version of each given process key, per tenant (latestVersion
   * returns one row per tenant), as key and tenant. For the citizen-service
   * check (#344). Throws on failure: the caller answers 503 rather than guess.
   */
  async getLatestProcessDeployments(
    keys: string[]
  ): Promise<Array<{ key: string; tenantId: string | null }>> {
    try {
      const response = await this.client.get('/process-definition', {
        params: { keysIn: keys.join(','), latestVersion: true },
      });
      return (response.data as Array<{ key: string; tenantId?: string | null }>).map((d) => ({
        key: d.key,
        tenantId: d.tenantId ?? null,
      }));
    } catch (error) {
      logger.error('Failed to query latest process deployments', {
        keys,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * For each given process-definition key, the count of active (WIP) and
   * completed (Gereed) instances on this environment's Operaton instance.
   * Count-only queries — no instance payloads.
   */
  async getPhaseInstanceCounts(
    keys: string[],
    tenantId?: string
  ): Promise<Record<string, { wip: number; gereed: number }>> {
    const entries = await Promise.all(
      keys.map(async (key) => {
        const [wipRes, gereedRes] = await Promise.all([
          this.client.get('/process-instance/count', {
            params: { processDefinitionKey: key, ...(tenantId ? { tenantIdIn: tenantId } : {}) },
          }),
          this.client.get('/history/process-instance/count', {
            params: {
              processDefinitionKey: key,
              finished: true,
              ...(tenantId ? { tenantIdIn: tenantId } : {}),
            },
          }),
        ]);
        return [key, { wip: wipRes.data.count, gereed: gereedRes.data.count }] as const;
      })
    );
    return Object.fromEntries(entries);
  }

  /**
   * Discover the Operaton-native tenant-id a process-definition key is
   * actually deployed under, via the untenanted list endpoint — unlike the
   * /process-definition/key/{key}/... shorthand, this resolves regardless of
   * tenant-id and returns each matching definition's own tenantId. Used to
   * correctly scope processes that are deployed under a fixed tenant
   * different from the calling citizen's own (e.g. AwbZorgtoeslagProcess,
   * always handled under toeslagen regardless of which tenant's citizen is
   * calling) instead of assuming the citizen's tenant is the process's
   * tenant. A tenant-scoped deployment wins over a legacy untenanted one.
   *
   * Among tenant-scoped deployments (#228): the caller's own tenant if it
   * deploys the key; otherwise the single tenant that does. Several other
   * tenants and none of them the caller's throws AmbiguousDeploymentError --
   * the start rule sends a citizen's case to this tenant, so it must never
   * depend on the order Operaton lists the rows in.
   *
   * Returns null if the key isn't deployed, is deployed untenanted, or the
   * lookup itself fails — callers should fall back to their own best guess.
   * Public so the start route can decide the tenant rule
   * (tenant-access.resolveStartTenant) before starting.
   */
  async resolveDeployedTenant(processKey: string, callerTenant?: string): Promise<string | null> {
    let tenants: string[];
    try {
      const response = await this.client.get('/process-definition', {
        params: { key: processKey, latestVersion: true },
      });
      const defs = response.data as Array<{ tenantId: string | null }>;
      tenants = [...new Set(defs.map((d) => d.tenantId).filter((t): t is string => t !== null))];
    } catch (error) {
      logger.warn('Failed to resolve deployed tenant; falling back to caller-provided tenant', {
        processKey,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return null;
    }
    if (callerTenant !== undefined && tenants.includes(callerTenant)) return callerTenant;
    if (tenants.length === 1) return tenants[0];
    if (tenants.length > 1) throw new AmbiguousDeploymentError(processKey, tenants);
    return null;
  }

  /**
   * Start a process instance
   */
  async startProcess(
    processKey: string,
    request: ProcessStartRequest,
    tenantId: string,
    deployedTenant?: string | null
  ): Promise<ProcessInstance> {
    try {
      logger.info('Starting process', {
        processKey,
        tenantId,
        businessKey: request.businessKey,
      });

      // Try the tenant-scoped start first, scoped to the process's own
      // *actual* deployed tenant (not necessarily the caller's own tenant --
      // e.g. AwbZorgtoeslagProcess is always handled under toeslagen).
      // Deployments made via LDE's mandatory-organization deploy flow carry
      // Operaton's own native tenant-id and are invisible to the untenanted
      // /start shorthand below — Operaton only resolves
      // /process-definition/key/{key}/start against definitions deployed
      // with *no* tenant-id. Not every process is tenant-scoped yet, so
      // fall back to the untenanted lookup when the scoped one reports no
      // matching definition. The user start route resolves the deployed
      // tenant itself (to apply the tenant rule) and passes it in.
      const resolvedTenant =
        deployedTenant !== undefined
          ? deployedTenant
          : await this.resolveDeployedTenant(processKey, tenantId);
      const scopeTenant = resolvedTenant ?? tenantId;

      // Label an unlabelled start with the tenant it runs under, so the
      // municipality variable -- the only tenant label access checks read --
      // agrees with the tenantId Operaton gives its tasks. The user route
      // always labels first; this decides the M2M start.
      if (!request.variables.municipality) {
        request.variables.municipality = {
          value: scopeTenant,
          type: 'String',
        };
      }

      let response;
      try {
        response = await this.client.post(
          `/process-definition/key/${engineSegment(processKey)}/tenant-id/${engineSegment(scopeTenant)}/start`,
          request
        );
      } catch (scopedError) {
        const scopedBody = axios.isAxiosError(scopedError) ? scopedError.response?.data : null;
        const scopedMessage: string = scopedBody?.message ?? '';
        if (!scopedMessage.includes('No matching process definition with key')) {
          throw scopedError;
        }
        response = await this.client.post(
          `/process-definition/key/${engineSegment(processKey)}/start`,
          request
        );
      }

      logger.info('Process started successfully', {
        processKey,
        processInstanceId: response.data.id,
        tenantId,
      });

      return response.data;
    } catch (error) {
      const operatonBody = axios.isAxiosError(error) ? error.response?.data : null;
      const operatonMessage: string = operatonBody?.message ?? '';

      logger.error('Failed to start process', {
        processKey,
        tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      // Detect a missing deployment and throw a descriptive message instead
      // of leaking Operaton's raw engine wording.
      if (operatonMessage.includes('No matching process definition with key')) {
        throw new Error(
          `Proces '${processKey}' is niet gevonden op deze Operaton-omgeving. Controleer of de BPMN-bundel voor dit proces is gedeployed en probeer het opnieuw.`
        );
      }

      throw error;
    }
  }

  /**
   * Get process instance details
   */
  async getProcessInstance(processInstanceId: string): Promise<ProcessInstance> {
    try {
      const response = await this.client.get(
        `/process-instance/${engineSegment(processInstanceId)}`
      );
      return response.data;
    } catch (error) {
      logger.error('Failed to get process instance', {
        processInstanceId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Get process variables
   */
  async getProcessVariables(
    processInstanceId: string,
    options: { deserializeValues?: boolean } = {}
  ): Promise<Record<string, OperatonVariable>> {
    try {
      // deserializeValues: false for a caller that needs only primitive values:
      // a deserialising read can write an object variable back (see
      // getAccessVariables).
      const response =
        options.deserializeValues === false
          ? await this.client.get(
              `/process-instance/${engineSegment(processInstanceId)}/variables`,
              {
                params: { deserializeValues: false },
              }
            )
          : await this.client.get(
              `/process-instance/${engineSegment(processInstanceId)}/variables`
            );
      const variables: Record<string, OperatonVariable> = response.data;
      if (options.deserializeValues === false) return variables;

      // A deserialising read returns Spin's internal node for a Json variable
      // ({dataFormatName, nodeType, ...}) rather than its data, so a form shown
      // a dynamic list saw no rows and submitted an empty one back over the real
      // cases. Re-read those variables as JSON text and parse that instead.
      const jsonNames = Object.keys(variables).filter((name) => variables[name]?.type === 'Json');
      if (jsonNames.length === 0) return variables;

      const raw: Record<string, OperatonVariable> = (
        await this.client.get(`/process-instance/${engineSegment(processInstanceId)}/variables`, {
          params: { deserializeValues: false },
        })
      ).data;
      for (const name of jsonNames) {
        const text = raw[name]?.value;
        variables[name] = {
          ...variables[name],
          value: this.jsonVariableValue(text, name, processInstanceId),
        };
      }
      return variables;
    } catch (error) {
      logger.error('Failed to get process variables', {
        processInstanceId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * The two variables an access check reads, municipality and applicantId,
   * without deserialising any object variable. A deserialising read is not
   * read-only: Operaton writes an object variable back when it re-serialises
   * differently, and two such reads of one instance at once collide
   * (ENGINE-03005, optimistic locking). On ACC that failed a claim whose tenant
   * check ran alongside the task pane's own read of the same sub-process,
   * which keeps decision results (svbResult and the like) as Java-serialised
   * maps. This read never writes.
   */
  async getAccessVariables(
    processInstanceId: string
  ): Promise<{ municipality: unknown; applicantId: unknown }> {
    try {
      const response = await this.client.get(
        `/process-instance/${engineSegment(processInstanceId)}/variables`,
        {
          params: { deserializeValues: false },
        }
      );
      const variables = response.data as Record<string, OperatonVariable>;
      return {
        municipality: variables.municipality?.value,
        applicantId: variables.applicantId?.value,
      };
    } catch (error) {
      logger.error('Failed to get access variables', {
        processInstanceId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Get the activity history (executed steps) of a process instance, oldest
   * first. Surfaces the automated steps (service/external tasks, decisions,
   * gateways, events) that never appear in the task inbox, so callers can show
   * "what the engine did" between user tasks. Works for running and completed
   * instances (subject to historyTimeToLive).
   */
  async getActivityHistory(processInstanceId: string): Promise<ActivityHistoryItem[]> {
    try {
      const response = await this.client.get('/history/activity-instance', {
        params: {
          processInstanceId,
          // occurrence = startTime plus the engine's sequence counter. Steps
          // that start in the same millisecond (a gateway, then the task after
          // it) keep their causal order; on startTime alone the database picks.
          sortBy: 'occurrence',
          sortOrder: 'asc',
          maxResults: 500,
        },
      });

      const items = response.data as Array<{
        id: string;
        activityId: string;
        activityName: string | null;
        activityType: string;
        assignee: string | null;
        startTime: string;
        endTime: string | null;
        durationInMillis: number | null;
        canceled: boolean;
        processDefinitionKey?: string | null;
        processDefinitionId?: string | null;
        calledProcessInstanceId?: string | null;
      }>;

      return items.map((a) => ({
        id: a.id,
        activityId: a.activityId,
        activityName: a.activityName,
        activityType: a.activityType,
        assignee: a.assignee,
        startTime: a.startTime,
        endTime: a.endTime,
        durationInMillis: a.durationInMillis,
        canceled: a.canceled,
        processDefinitionKey: a.processDefinitionKey ?? null,
        processDefinitionId: a.processDefinitionId ?? null,
        calledProcessInstanceId: a.calledProcessInstanceId ?? null,
      }));
    } catch (error) {
      logger.error('Failed to get activity history', {
        processInstanceId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * The instance's place in a call chain, from the HISTORIC process instance:
   * unlike runtime /process-instance/{id}, it carries superProcessInstanceId
   * and still answers once the instance has ended.
   */
  async getProcessLineage(processInstanceId: string): Promise<ProcessLineage> {
    const res = await this.client.get(
      `/history/process-instance/${engineSegment(processInstanceId)}`
    );
    const h = res.data as {
      id: string;
      processDefinitionKey: string;
      processDefinitionId: string;
      superProcessInstanceId?: string | null;
    };
    return {
      processInstanceId: h.id,
      processDefinitionKey: h.processDefinitionKey,
      processDefinitionId: h.processDefinitionId,
      superProcessInstanceId: h.superProcessInstanceId ?? null,
    };
  }

  /**
   * Delete (cancel) a process instance
   */
  async deleteProcessInstance(processInstanceId: string, reason?: string): Promise<void> {
    try {
      await this.client.delete(`/process-instance/${engineSegment(processInstanceId)}`, {
        params: { skipCustomListeners: false, skipIoMappings: false },
        data: { reason: reason || 'Cancelled by user' },
      });

      logger.info('Process instance deleted', {
        processInstanceId,
        reason,
      });
    } catch (error) {
      logger.error('Failed to delete process instance', {
        processInstanceId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Get historical process instances for a citizen by applicantId,
   * scoped to the caseworker's/citizen's municipality (tenant isolation).
   */
  async getProcessHistory(
    applicantId: string,
    tenantId: string,
    orgType?: string,
    isCaseworker?: boolean
  ): Promise<unknown[]> {
    try {
      const filters: { name: string; operator: string; value: string }[] = [
        { name: 'applicantId', operator: 'eq', value: applicantId },
      ];
      // Caseworkers see all processes for their municipality — apply the municipality
      // filter to scope their queue. Citizens query only their own history via
      // applicantId, which already provides full isolation regardless of which
      // processing authority handled the process (e.g. toeslagen for zorgtoeslag).
      if (isCaseworker) {
        filters.push({ name: 'municipality', operator: 'eq', value: tenantId });
      }
      const response = await this.client.post('/history/process-instance', {
        variables: filters,
        // Applications only: a called sub-process inherits applicantId and
        // municipality (camunda:in variables="all") and would otherwise list
        // as a second application.
        rootProcessInstances: true,
        sorting: [{ sortBy: 'startTime', sortOrder: 'desc' }],
      });

      logger.info('Process history retrieved', {
        applicantId,
        tenantId,
        count: response.data.length,
      });

      return response.data;
    } catch (error) {
      logger.error('Failed to get process history', {
        applicantId,
        tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * A Json variable's value from its JSON text. Text that is not valid JSON is
   * kept as it is and logged, so one bad value does not fail the whole read.
   */
  private jsonVariableValue(text: unknown, name: string, processInstanceId?: string): unknown {
    return fromJsonVariableText(text, (error) =>
      logger.warn('Json variable is not valid JSON; kept as text', {
        name,
        processInstanceId,
        error: getErrorMessage(error),
      })
    );
  }

  /**
   * Read historic variable instances, deserialised, with Json values as data.
   *
   * A deserialised Json variable comes back as Spin's internal node
   * ({dataFormatName, nodeType, ...}) rather than its data, so a form reading an
   * ended instance's dynamic list saw no rows (#453). Other types need the
   * deserialising read: a Java-serialised Object variable (a decision result
   * such as svbResult) would otherwise arrive as base64 text. So, as in
   * getProcessVariables: read deserialised, and only when that holds a Json
   * variable, read again as text and parse those values, matched by row id.
   * Every history read of values goes through here. Returns the response's
   * `{ data }` shape.
   */
  private async getHistoryVariables(
    params: Record<string, unknown>
  ): Promise<{ data: Array<Record<string, unknown>> }> {
    const response = await this.client.get('/history/variable-instance', {
      params: { ...params, deserializeValues: true },
    });
    const rows = response.data as Array<Record<string, unknown>>;
    if (!rows.some((v) => v.type === 'Json')) return { data: rows };

    const raw = (
      await this.client.get('/history/variable-instance', {
        params: { ...params, deserializeValues: false },
      })
    ).data as Array<Record<string, unknown>>;
    const textById = new Map(raw.map((v) => [v.id, v.value]));
    return {
      data: rows.map((v) =>
        v.type === 'Json'
          ? {
              ...v,
              value: this.jsonVariableValue(
                textById.get(v.id),
                String(v.name),
                v.processInstanceId as string | undefined
              ),
            }
          : v
      ),
    };
  }

  /**
   * Fetch final historic variable values for a completed process instance.
   */
  async getHistoricVariables(processInstanceId: string): Promise<Record<string, unknown>> {
    try {
      const response = await this.getHistoryVariables({ processInstanceId });

      // Flatten [{name, value}] → {name: value}
      const flat: Record<string, unknown> = {};
      for (const v of response.data as { name: string; value: unknown }[]) {
        flat[v.name] = v.value;
      }
      return flat;
    } catch (error) {
      logger.error('Failed to get historic variables', {
        processInstanceId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Resolve a task's process variables from HISTORY rather than the runtime
   * task API -- for exactly the situation getDecisionDocument's own comment
   * already describes: Operaton's active /task/{id} 404s the moment a task
   * completes, because completing it is what removes it from the runtime.
   *
   * Unlike /history/process-instance (which DOES have a single-resource
   * /{id} form -- see getDecisionDocument's histRes call above), Operaton has
   * NO path-parameter form for a single historic task: /history/task/{id}
   * 404s unconditionally, regardless of whether the task exists. The only
   * real lookup is the QUERY endpoint, GET /history/task?taskId=..., which
   * returns an ARRAY (verified directly against a running engine: the path
   * form 404s, the query form returns exactly one match). This looks the
   * task up that way to recover its processInstanceId, then reads that
   * instance's final historic variables.
   *
   * Returns null ONLY when the query genuinely returns zero results -- that
   * is "no such task", not "Operaton is unreachable". Any other failure
   * (network error, timeout, 5xx) is logged and rethrown, so a transport
   * failure can never be mistaken for "there is no such task" by a caller
   * that only checks for null.
   */
  async getHistoricTaskVariables(taskId: string): Promise<Record<string, unknown> | null> {
    let processInstanceId: string;
    try {
      const response = await this.client.get('/history/task', { params: { taskId } });
      const tasks: Array<{ processInstanceId: string }> = response.data;
      if (tasks.length === 0) {
        return null;
      }
      processInstanceId = tasks[0].processInstanceId;
    } catch (error) {
      logger.error('Failed to get historic task', {
        taskId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
    return this.getHistoricVariables(processInstanceId);
  }

  /**
   * Find the most recent completed HrOnboardingProcess for a given employeeId.
   * Returns flattened historic variables, or null if no completed instance found.
   */
  async getHrOnboardingProfile(
    employeeId: string,
    tenantId: string
  ): Promise<Record<string, unknown> | null> {
    try {
      const response = await this.client.post('/history/process-instance', {
        processDefinitionKey: 'HrOnboardingProcess',
        finished: true,
        variables: [
          { name: 'employeeId', operator: 'eq', value: employeeId },
          { name: 'municipality', operator: 'eq', value: tenantId },
        ],
        sorting: [{ sortBy: 'endTime', sortOrder: 'desc' }],
      });

      const instances = response.data as { id: string }[];
      if (!instances.length) return null;

      return this.getHistoricVariables(instances[0].id);
    } catch (error) {
      logger.error('Failed to get HR onboarding profile', {
        employeeId,
        tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * List all completed HrOnboardingProcess instances for a municipality,
   * enriched with key display variables (employeeId, firstName, lastName).
   */
  async getHrOnboardingCompletedList(tenantId: string): Promise<
    Array<{
      id: string;
      startTime: string;
      endTime: string;
      employeeId: string;
      firstName: string;
      lastName: string;
    }>
  > {
    // 1. Fetch completed instances filtered by municipality variable
    const instancesRes = await this.client.post('/history/process-instance', {
      processDefinitionKey: 'HrOnboardingProcess',
      finished: true,
      variables: [{ name: 'municipality', operator: 'eq', value: tenantId }],
      sorting: [{ sortBy: 'endTime', sortOrder: 'desc' }],
    });

    const instances: Array<{ id: string; startTime: string; endTime: string }> = instancesRes.data;
    if (instances.length === 0) return [];

    // 2. Bulk-fetch all variables for all instance IDs in one request
    const ids = instances.map((i) => i.id).join(',');
    const varsRes = await this.getHistoryVariables({ processInstanceIdIn: ids });

    // 3. Index variables by processInstanceId, keep only display fields
    const varMap: Record<string, Record<string, string>> = {};
    for (const v of varsRes.data as { processInstanceId: string; name: string; value: unknown }[]) {
      if (!['employeeId', 'firstName', 'lastName'].includes(v.name)) continue;
      if (!varMap[v.processInstanceId]) varMap[v.processInstanceId] = {};
      varMap[v.processInstanceId][v.name] = String(v.value ?? '');
    }

    return instances.map((i) => ({
      id: i.id,
      startTime: i.startTime,
      endTime: i.endTime,
      employeeId: varMap[i.id]?.employeeId ?? '—',
      firstName: varMap[i.id]?.firstName ?? '—',
      lastName: varMap[i.id]?.lastName ?? '—',
    }));
  }

  /**
   * The id of the definition a process key means RIGHT NOW, with the same
   * tenant-scoped-then-untenanted fallback the rest of the by-key lookups use.
   *
   * Deliberately uncached: this single call is what makes a redeploy visible,
   * and caching it would put the staleness back one level up. The response is
   * the definition's metadata only -- no BPMN -- so it is small.
   *
   * When the id has changed since the last call for this key, whatever the
   * previous deployment left behind is dropped here. Those entries can never
   * be read again (nothing else knows the old id), so this is housekeeping
   * rather than correctness -- it stops a long-lived process accumulating one
   * dead XML document per redeploy.
   */
  private async getCurrentDefinitionId(processKey: string, tenantId?: string): Promise<string> {
    const res = await this.getByKeyWithTenantFallback<{ id: string }>(processKey, tenantId, '');
    const definitionId = res.data.id;

    const keyed = `${tenantId ?? ''}::${processKey}`;
    const previous = this.currentDefinitionIds.get(keyed);
    if (previous && previous !== definitionId) {
      this.bpmnXmlCache.delete(previous);
      this.boardOwnerCache.delete(previous);
      for (const cacheKey of this.phaseSwimlaneCache.keys()) {
        if (cacheKey.startsWith(`${previous}::`)) this.phaseSwimlaneCache.delete(cacheKey);
      }
      logger.info('Process definition redeployed; dropped the previous version from cache', {
        processKey,
        tenantId,
        previousDefinitionId: previous,
        definitionId,
      });
    }
    this.currentDefinitionIds.set(keyed, definitionId);

    return definitionId;
  }

  /**
   * Fetch BPMN XML for a process definition, caching by processDefinitionId.
   * Operaton's BPMN XML is immutable for a given definition id, so the cache
   * never needs invalidating.
   */
  private async getCachedBpmnXml(processDefinitionId: string): Promise<string> {
    const cached = this.bpmnXmlCache.get(processDefinitionId);
    if (cached) return cached;
    const res = await this.client.get(
      `/process-definition/${engineSegment(processDefinitionId)}/xml`
    );
    const xml: string = res.data.bpmn20Xml;
    this.bpmnXmlCache.set(processDefinitionId, xml);
    return xml;
  }

  /**
   * Reads a ronl:* attribute from ONE user task rather than from the first
   * match anywhere in the document. Scoping matters: a process can tag several
   * tasks, and which one carries the attribute is the whole point.
   */
  private readTaskRonlAttribute(
    bpmnXml: string,
    taskDefinitionKey: string,
    attribute: RonlTaskAttribute
  ): string | null {
    const escaped = taskDefinitionKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // `taskDefinitionKey` is regex-escaped on the line above.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const element = new RegExp(`<bpmn:userTask\\b[^>]*\\bid="${escaped}"[^>]*>`).exec(bpmnXml);
    if (!element) return null;
    // `attribute` is not escaped. Its type admits only the RonlTaskAttribute
    // literals -- ronl: plus letters, no metacharacter among them. Escape it
    // here if that type is ever widened to take input.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const attr = new RegExp(`\\b${attribute}="([^"]+)"`).exec(element[0]);
    // Decoded so a value reads the same here as through the swimlane parser
    // (a checklist item like "V&amp;G-plan" is "V&G-plan" to both).
    return attr ? decodeXmlEntities(attr[1]) : null;
  }

  /**
   * Resolves ronl:signatureRef on a single user task to its deployed
   * DocumentTemplate. Returns null when the task is not signature-bearing,
   * which is the common case for every ordinary task in the app.
   */
  async getTaskSignatureSpec(
    processInstanceId: string,
    taskDefinitionKey: string
  ): Promise<{ templateId: string; template: DocumentTemplate } | null> {
    const histRes = await this.client.get(
      `/history/process-instance/${engineSegment(processInstanceId)}`
    );
    const processDefinitionId: string = histRes.data.processDefinitionId;

    const bpmnXml = await this.getCachedBpmnXml(processDefinitionId);
    const templateId = this.readTaskRonlAttribute(bpmnXml, taskDefinitionKey, 'ronl:signatureRef');
    if (!templateId) return null;

    const template = await this.fetchDeployedTemplate(
      processInstanceId,
      taskDefinitionKey,
      templateId
    );
    return { templateId, template };
  }

  /**
   * Fetch a named template's deployed `.document` resource for a process
   * instance. Used by the document-render path once the template id is
   * already known (e.g. rip-pdp's `documentTemplateId` process variable),
   * unlike getTaskSignatureSpec which first has to resolve the template id
   * from the tagged task's ronl:signatureRef attribute.
   */
  async getDeployedTemplate(
    processInstanceId: string,
    templateId: string
  ): Promise<DocumentTemplate> {
    return this.fetchDeployedTemplate(processInstanceId, undefined, templateId);
  }

  /**
   * Shared deployment-resource lookup behind getTaskSignatureSpec and
   * getDeployedTemplate: process instance -> process definition -> deployment
   * -> named `.document` resource -> parsed template. taskDefinitionKey is
   * only used for the not-found log line and is undefined when called from
   * getDeployedTemplate, which has no task in play.
   */
  private async fetchDeployedTemplate(
    processInstanceId: string,
    taskDefinitionKey: string | undefined,
    templateId: string
  ): Promise<DocumentTemplate> {
    const histRes = await this.client.get(
      `/history/process-instance/${engineSegment(processInstanceId)}`
    );
    const processDefinitionId: string = histRes.data.processDefinitionId;

    const procDefRes = await this.client.get(
      `/process-definition/${engineSegment(processDefinitionId)}`
    );
    const deploymentId: string = procDefRes.data.deploymentId;

    const resourcesRes = await this.client.get(
      `/deployment/${engineSegment(deploymentId)}/resources`
    );
    const resources: Array<{ id: string; name: string; deploymentId: string }> = resourcesRes.data;
    const resource = resources.find((r) => r.name === `${templateId}.document`);
    if (!resource) {
      logger.error('named template has no deployment resource', {
        processInstanceId,
        taskDefinitionKey,
        templateId,
      });
      throw new Error('SIGNATURE_TEMPLATE_NOT_FOUND');
    }

    const dataRes = await this.client.get(
      `/deployment/${engineSegment(deploymentId)}/resources/${engineSegment(resource.id)}/data`,
      {
        responseType: 'text',
      }
    );
    return JSON.parse(dataRes.data) as DocumentTemplate;
  }

  /**
   * Find the running process instance tracking a given ValidSign package, along
   * with its process variables and its single open user task. Used by the
   * ValidSign webhook and poller to locate what to complete once a signature
   * finishes; both look the instance up fresh on every call, since neither can
   * assume the other hasn't already acted on it.
   *
   * Returns null when no running instance carries that validsignPackageId, or
   * when it has no open task left to complete (the process has already moved
   * on).
   */
  async findInstanceByValidsignPackage(packageId: string): Promise<{
    processInstanceId: string;
    taskId: string;
    status: string;
    /** The process business key: the case reference archive names carry. */
    businessKey?: string;
    /** The signed template's id and name, recorded when the package was created. */
    templateId?: string;
    templateName?: string;
    edocsWorkspaceId?: string;
    department?: string;
    documentId?: string;
    /** The employee who last acted through RBA, for "namens …" (spec §6). */
    author?: EdocsAuthor;
  } | null> {
    try {
      const instancesRes = await this.client.get('/process-instance', {
        params: { variables: `validsignPackageId_eq_${packageId}` },
      });
      const instances: Array<{ id: string; businessKey?: string | null }> = instancesRes.data;
      if (instances.length === 0) return null;

      const processInstanceId = instances[0].id;
      const [variables, tasksRes] = await Promise.all([
        this.getProcessVariables(processInstanceId),
        this.client.get('/task', { params: { processInstanceId } }),
      ]);
      const tasks: Array<{ id: string }> = tasksRes.data;
      const value = (name: string): unknown => variables[name]?.value;
      // The task that created the package, when it was recorded. Completing
      // "whichever task is open" would let a late signature complete the
      // next step after the signing task was finished another way (its
      // fallback form). A package from before validsignTaskId existed keeps
      // the old behaviour: the instance's open task.
      const owner = value('validsignTaskId');
      const task = typeof owner === 'string' ? tasks.find((t) => t.id === owner) : tasks[0];
      if (!task) return null;

      return {
        processInstanceId,
        taskId: task.id,
        status: String(value('validsignStatus') ?? ''),
        businessKey: instances[0].businessKey ?? undefined,
        templateId: value('validsignTemplateId') as string | undefined,
        templateName: value('validsignTemplateName') as string | undefined,
        edocsWorkspaceId: value('edocsWorkspaceId') as string | undefined,
        department: value('department') as string | undefined,
        documentId: value('validsignDocumentId') as string | undefined,
        author: edocsAuthorFrom(variables),
      };
    } catch (error) {
      logger.error('Failed to find process instance by ValidSign package', {
        packageId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * List every running instance whose validsignStatus variable is 'sent' —
   * a package handed to ValidSign but not yet resolved. Used by the poller
   * (validsignPoller.service.ts) to sweep for signatures whose completion
   * webhook never arrived: it drives `completeSignature` for each package id
   * this returns, which is itself a no-op if nothing has actually changed.
   */
  async findInstancesAwaitingSignature(): Promise<
    Array<{ processInstanceId: string; validsignPackageId: string }>
  > {
    try {
      const instancesRes = await this.client.get('/process-instance', {
        params: { variables: 'validsignStatus_eq_sent' },
      });
      const instances: Array<{ id: string }> = instancesRes.data;
      if (instances.length === 0) return [];

      // allSettled, not all: one instance with a corrupt/unreadable variable
      // set (or referencing something since deleted) must not take down the
      // whole sweep. Promise.all would reject on that single row and discard
      // every other instance's result, and because this poller is the only
      // completion path in local development, that one poisoned instance
      // would silently stop every signature -- for every project -- from
      // ever completing again, with nothing but a generic "sweep failed"
      // line to show for it. Log the offending instance by id and move on.
      const settled = await Promise.allSettled(
        instances.map(async (instance) => {
          const variables = await this.getProcessVariables(instance.id);
          const packageId = variables.validsignPackageId?.value;
          return packageId
            ? { processInstanceId: instance.id, validsignPackageId: String(packageId) }
            : null;
        })
      );

      const results: Array<{ processInstanceId: string; validsignPackageId: string }> = [];
      settled.forEach((outcome, index) => {
        if (outcome.status === 'fulfilled') {
          if (outcome.value) results.push(outcome.value);
          return;
        }
        logger.warn('Skipping one instance while sweeping for awaited signatures', {
          processInstanceId: instances[index].id,
          error: getErrorMessage(outcome.reason),
        });
      });

      return results;
    } catch (error) {
      logger.error('Failed to find process instances awaiting signature', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Set (merge) process variables on a running instance.
   */
  async setProcessVariables(
    processInstanceId: string,
    variables: Record<string, OperatonVariable>
  ): Promise<void> {
    try {
      await this.client.post(`/process-instance/${engineSegment(processInstanceId)}/variables`, {
        modifications: variables,
      });
    } catch (error) {
      logger.error('Failed to set process variables', {
        processInstanceId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Fetch the DocumentTemplate of a process instance's decision. Works for
   * completed instances via the history API.
   *
   * The caller has no task key, so the template comes from the path the
   * instance took (documentRefOnPathTaken): the most recently completed user
   * task carrying ronl:documentRef or ronl:signatureRef. When none of its
   * completed tasks carries one -- an instance still before that point, or a
   * process whose document sits elsewhere -- it falls back to the first
   * ronl:documentRef in the BPMN, the behaviour every single-document process
   * already relied on.
   *
   * Throws Error('DOCUMENT_NOT_FOUND') when there is no reference at all or the
   * deployment resource is absent.
   */
  /**
   * The document belonging to the path an instance actually took: the
   * ronl:documentRef (or, failing that, ronl:signatureRef) of its most recently
   * completed user task that has one. Null when none of its completed user
   * tasks carries either.
   *
   * A process can produce a different document on different paths: the
   * besluitvorming example signs one besluit through ValidSign on the ordinary
   * path and has the competent authority take another after escalation
   * (sgort/linked-data-explorer#246). The first reference in the BPMN would
   * hand every instance the same one.
   *
   * documentRef can hold a comma-separated list (sgort/linked-data-explorer#231);
   * the first entry is the task's main document.
   */
  private async documentRefOnPathTaken(
    processInstanceId: string,
    bpmnXml: string
  ): Promise<string | null> {
    const response = await this.client.get('/history/activity-instance', {
      params: {
        processInstanceId,
        activityType: 'userTask',
        finished: true,
        sortBy: 'endTime',
        sortOrder: 'desc',
        maxResults: 500,
      },
    });
    const completed = (response.data ?? []) as Array<{ activityId: string; canceled?: boolean }>;
    for (const activity of completed) {
      if (activity.canceled) continue;
      const ref =
        this.readTaskRonlAttribute(bpmnXml, activity.activityId, 'ronl:documentRef') ??
        this.readTaskRonlAttribute(bpmnXml, activity.activityId, 'ronl:signatureRef');
      const first = this.firstDocumentRef(ref);
      if (first) return first;
    }
    return null;
  }

  /**
   * The main document of a ronl:documentRef value: its first entry, since
   * documentRef can hold a comma-separated list (sgort/linked-data-explorer#231).
   * Both the path-taken lookup and the BPMN fallback go through here (#371).
   */
  private firstDocumentRef(ref: string | null | undefined): string | undefined {
    return ref
      ?.split(',')
      .map((id) => id.trim())
      .find(Boolean);
  }

  async getDecisionDocument(processInstanceId: string): Promise<Record<string, unknown>> {
    // 1. Resolve processDefinitionId via history API (active /process-instance/{id} returns 404 for COMPLETED)
    const histRes = await this.client.get(
      `/history/process-instance/${engineSegment(processInstanceId)}`
    );
    const processDefinitionId: string = histRes.data.processDefinitionId;

    // 2. Fetch BPMN XML for that definition
    const xmlRes = await this.client.get(
      `/process-definition/${engineSegment(processDefinitionId)}/xml`
    );
    const bpmnXml: string = xmlRes.data.bpmn20Xml;

    // 3. The document of the path the instance took: the most recently completed
    //    user task that carries one. Only when no completed task does, the first
    //    ronl:documentRef anywhere in the BPMN, as before.
    const documentRef =
      (await this.documentRefOnPathTaken(processInstanceId, bpmnXml)) ??
      this.firstDocumentRef(bpmnXml.match(/ronl:documentRef="([^"]+)"/)?.[1]);
    if (!documentRef) {
      throw new Error('DOCUMENT_NOT_FOUND');
    }

    // 4. Get deploymentId from the process definition record
    const procDefRes = await this.client.get(
      `/process-definition/${engineSegment(processDefinitionId)}`
    );
    const deploymentId: string = procDefRes.data.deploymentId;

    // 5. List resources in that deployment, find the .document file
    const resourcesRes = await this.client.get(
      `/deployment/${engineSegment(deploymentId)}/resources`
    );
    const resources: Array<{ id: string; name: string; deploymentId: string }> = resourcesRes.data;
    const docResource = resources.find((r) => r.name === `${documentRef}.document`);
    if (!docResource) {
      throw new Error('DOCUMENT_NOT_FOUND');
    }

    // 6. Fetch the raw JSON of the DocumentTemplate resource
    const dataRes = await this.client.get(
      `/deployment/${engineSegment(deploymentId)}/resources/${engineSegment(docResource.id)}/data`,
      { responseType: 'text' }
    );
    return JSON.parse(dataRes.data) as Record<string, unknown>;
  }

  /**
   * Fetch deduplicated variable names and types from Operaton history
   * for a given process definition key.
   * Used by the Document Composer BindingPanel for variable discovery.
   */
  async getVariableHints(processKey: string): Promise<Array<{ name: string; type: string }>> {
    try {
      // Names and types only: no value is read, so nothing is deserialised.
      const response = await this.client.get('/history/variable-instance', {
        params: {
          processDefinitionKey: processKey,
          firstResult: 0,
          maxResults: 500,
          deserializeValues: false,
        },
      });

      const seen = new Map<string, string>();
      for (const v of response.data as { name: string; type: string }[]) {
        seen.set(v.name, v.type ?? 'String');
      }

      return Array.from(seen.entries())
        .map(([name, type]) => ({ name, type }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      logger.error('Failed to get variable hints', {
        processKey,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Get tasks for a user, filtered by tenant (via process variable) and, if
   * provided, by candidate groups. When candidateGroups is a non-empty array,
   * Operaton returns only tasks assigned to at least one of those groups.
   * Passing an empty array returns no tasks — callers should omit the argument
   * (or pass undefined) if they want no group filter applied.
   */
  async getUserTasks(
    userId?: string,
    tenantId?: string,
    candidateGroups?: string[]
  ): Promise<Task[]> {
    try {
      const params: Record<string, string> = {};
      if (tenantId) {
        params['processVariables'] = `municipality_eq_${tenantId}`;
      }
      if (candidateGroups && candidateGroups.length > 0) {
        // Operaton's candidateGroups parameter does an OR match across the list
        params['candidateGroups'] = candidateGroups.join(',');
        // By default a candidateGroups query only returns *unassigned* tasks, so a
        // task vanishes from the list the moment a caseworker claims it. Opt in to
        // assigned tasks too, so claimed work stays visible (and shows up under the
        // "Mijn claim" filter for the assignee).
        params['includeAssignedTasks'] = 'true';
      }

      const response = await this.client.get('/task', { params });

      const tasks: Task[] = response.data;
      if (tasks.length === 0) return tasks;

      const uniqueDefIds = [...new Set(tasks.map((t) => t.processDefinitionId))];
      const defKeyMap: Record<string, string> = {};
      await Promise.all(
        uniqueDefIds.map(async (defId) => {
          if (defId.includes(':')) {
            defKeyMap[defId] = defId.split(':')[0];
            return;
          }
          try {
            const defRes = await this.client.get(`/process-definition/${engineSegment(defId)}`);
            defKeyMap[defId] = defRes.data.key ?? defId;
          } catch {
            defKeyMap[defId] = defId;
          }
        })
      );

      return tasks.map((t) => ({
        ...t,
        processDefinitionKey: defKeyMap[t.processDefinitionId] ?? t.processDefinitionId,
      }));
    } catch (error) {
      logger.error('Failed to get user tasks', {
        userId,
        tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Get completed (historic) tasks for a tenant, most recent first.
   * Joins the historic task list with historic process instances to surface
   * each task's process businessKey (used as the dossier identifier in the UI).
   */
  async getCompletedTasks(tenantId: string): Promise<
    Array<{
      id: string;
      name: string;
      assignee: string | null;
      taskDefinitionKey: string;
      processDefinitionKey: string | null;
      processInstanceId: string;
      businessKey: string | null;
      startTime: string;
      endTime: string;
      duration: number;
      boardOwner: string | null;
    }>
  > {
    try {
      // 1. Historic tasks for this tenant.
      const taskResponse = await this.client.get('/history/task', {
        params: {
          finished: true,
          processVariables: `municipality_eq_${tenantId}`,
          sortBy: 'endTime',
          sortOrder: 'desc',
          maxResults: 200,
        },
      });
      const tasks = taskResponse.data as Array<{
        id: string;
        name: string;
        assignee: string | null;
        taskDefinitionKey: string;
        processDefinitionKey: string | null;
        processInstanceId: string;
        startTime: string;
        endTime: string;
        duration: number;
      }>;

      if (tasks.length === 0) {
        return [];
      }

      // 2. Look up businessKey per process instance. Distinct ids only — multiple
      //    completed tasks frequently share one process instance.
      const distinctIds = Array.from(new Set(tasks.map((t) => t.processInstanceId)));
      const instancesRes = await this.client.post('/history/process-instance', {
        processInstanceIds: distinctIds,
      });
      const businessKeyById = new Map<string, string | null>();
      for (const inst of instancesRes.data as Array<{
        id: string;
        businessKey: string | null;
      }>) {
        businessKeyById.set(inst.id, inst.businessKey ?? null);
      }

      // 3. Resolve the owning board per distinct process-definition key (cached),
      //    so the archive can be split by board without a hardcoded allowlist.
      const distinctKeys = Array.from(
        new Set(tasks.map((t) => t.processDefinitionKey).filter((k): k is string => !!k))
      );
      const boardOwnerByKey = new Map<string, string | null>();
      await Promise.all(
        distinctKeys.map(async (key) => {
          boardOwnerByKey.set(key, await this.getBoardOwner(key, tenantId));
        })
      );

      // 4. Merge businessKey + boardOwner into each task.
      return tasks.map((t) => ({
        ...t,
        businessKey: businessKeyById.get(t.processInstanceId) ?? null,
        boardOwner: t.processDefinitionKey
          ? (boardOwnerByKey.get(t.processDefinitionKey) ?? null)
          : null,
      }));
    } catch (error) {
      logger.error('Failed to get completed tasks', {
        tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Try a tenant-scoped Operaton lookup by process-definition key, falling
   * back to the untenanted shorthand when Operaton reports no matching
   * definition — the same pattern startProcess already uses. `suffix` is the
   * URL path segment following `/process-definition/key/{key}` (and, when
   * tenant-scoped, `/tenant-id/{tenantId}`), e.g. '/xml' or
   * '/deployed-start-form'.
   */
  private async getByKeyWithTenantFallback<T>(
    processKey: string,
    tenantId: string | undefined,
    suffix: string,
    options?: { responseType?: 'text' }
  ): Promise<{ data: T; headers: Record<string, string> }> {
    if (tenantId) {
      try {
        const url = `/process-definition/key/${encodeURIComponent(processKey)}/tenant-id/${encodeURIComponent(tenantId)}${suffix}`;
        const result = options
          ? await this.client.get<T>(url, options)
          : await this.client.get<T>(url);
        return result as { data: T; headers: Record<string, string> };
      } catch (scopedError) {
        const scopedBody = axios.isAxiosError(scopedError) ? scopedError.response?.data : null;
        // `responseType: 'text'` switches axios's JSON parsing off for the
        // *error* body too, so callers that ask for text (the deployed start
        // form) get Operaton's 404 as an unparsed string with no `.message`.
        // Match the raw body in that case, or the fallback never fires and
        // every untenanted process 404s for any caller carrying a tenant.
        const scopedMessage: string =
          typeof scopedBody === 'string' ? scopedBody : (scopedBody?.message ?? '');
        if (!scopedMessage.includes('No matching process definition with key')) {
          throw scopedError;
        }
      }
    }
    const url = `/process-definition/key/${encodeURIComponent(processKey)}${suffix}`;
    const result = options ? await this.client.get<T>(url, options) : await this.client.get<T>(url);
    return result as { data: T; headers: Record<string, string> };
  }

  /**
   * The candidate starter groups the process declares, read from the definition
   * the key resolves to for this tenant (or the untenanted one), or null when it
   * declares none. Errors propagate: a start must not go ahead on a guess.
   */
  async getStarterGroups(processKey: string, tenantId?: string): Promise<string[] | null> {
    const definitionId = await this.getCurrentDefinitionId(processKey, tenantId);
    return parseStarterGroups(await this.getCachedBpmnXml(definitionId), processKey);
  }

  /**
   * The latest definitions of a tenant and the untenanted ones, each with what a
   * caseworker's start list needs to decide on it. The tenant rule is applied by
   * the caller, which resolves each key the way the start route does.
   */
  async listStartCandidates(tenantId: string): Promise<StartCandidate[]> {
    const response = await this.client.get('/process-definition', {
      params: {
        latestVersion: true,
        tenantIdIn: tenantId,
        includeProcessDefinitionsWithoutTenantId: true,
      },
    });
    const definitions = response.data as Array<{
      id: string;
      key: string;
      name?: string | null;
      tenantId?: string | null;
    }>;
    return Promise.all(
      definitions.map(async (d) => {
        const xml = await this.getCachedBpmnXml(d.id);
        return {
          key: d.key,
          name: d.name || d.key,
          tenantId: d.tenantId ?? null,
          starterGroups: parseStarterGroups(xml, d.key),
          hasStartForm: hasStartForm(xml, d.key),
        };
      })
    );
  }

  /**
   * Resolve the owning board of a process by reading the `boardOwner` extension
   * property from its deployed BPMN (tagged at deploy time by LDE). Cached per key.
   * Returns null for untagged/legacy processes or on any lookup failure, so callers
   * can fall back to their static split without the archive ever breaking.
   */
  async getBoardOwner(processDefinitionKey: string, tenantId?: string): Promise<string | null> {
    if (!processDefinitionKey) return null;

    try {
      const definitionId = await this.getCurrentDefinitionId(processDefinitionKey, tenantId);
      const cached = this.boardOwnerCache.get(definitionId);
      if (cached !== undefined) return cached;

      const xml = await this.getCachedBpmnXml(definitionId);
      // Match the property regardless of name/value attribute order.
      const m =
        xml.match(/<camunda:property\b[^>]*\bname="boardOwner"[^>]*\bvalue="([^"]*)"/) ??
        xml.match(/<camunda:property\b[^>]*\bvalue="([^"]*)"[^>]*\bname="boardOwner"/);
      const owner = m ? m[1] : null;

      this.boardOwnerCache.set(definitionId, owner);
      return owner;
    } catch (error) {
      // Untagged on failure, as before -- callers fall back to their static
      // split rather than the archive breaking. NOT cached, though: the old
      // code stored this null under the process key and so turned one bad
      // response into a permanently untagged process.
      logger.warn('Failed to resolve boardOwner; treating as untagged', {
        processDefinitionKey,
        tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return null;
    }
  }

  /**
   * Get task details
   */
  async getTask(taskId: string): Promise<Task> {
    try {
      const response = await this.client.get(`/task/${engineSegment(taskId)}`);
      return response.data;
    } catch (error) {
      logger.error('Failed to get task', {
        taskId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * The groups and people a task names as candidates, as the engine resolved
   * them from the model. Throws when they cannot be read: an empty answer would
   * mean the task names nobody.
   */
  async getTaskCandidates(taskId: string): Promise<{ groups: string[]; users: string[] }> {
    try {
      const response = await this.client.get(`/task/${engineSegment(taskId)}/identity-links`);
      const links = (
        response.data as Array<{ userId: string | null; groupId: string | null; type: string }>
      ).filter((link) => link.type === 'candidate');
      return {
        groups: links.flatMap((link) => (link.groupId ? [link.groupId] : [])),
        users: links.flatMap((link) => (link.userId ? [link.userId] : [])),
      };
    } catch (error) {
      logger.error('Failed to get task candidates', {
        taskId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Get all process variables for a task, resolved via the task's processInstanceId.
   */
  async getTaskVariables(
    taskId: string,
    options: { deserializeValues?: boolean } = {}
  ): Promise<Record<string, unknown>> {
    const task = await this.getTask(taskId);
    const variables = await this.getProcessVariables(task.processInstanceId, options);
    const plain: Record<string, unknown> = {};
    for (const [key, variable] of Object.entries(variables)) {
      plain[key] = variable.value;
    }
    return plain;
  }

  /**
   * Complete a task
   */
  async completeTask(taskId: string, request: TaskCompleteRequest): Promise<void> {
    try {
      logger.info('Completing task', { taskId });

      await this.client.post(`/task/${engineSegment(taskId)}/complete`, request);

      logger.info('Task completed successfully', { taskId });
    } catch (error) {
      logger.error('Failed to complete task', {
        taskId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Claim a task
   */
  async claimTask(taskId: string, userId: string): Promise<void> {
    try {
      await this.client.post(`/task/${engineSegment(taskId)}/claim`, { userId });

      logger.info('Task claimed', { taskId, userId });
    } catch (error) {
      logger.error('Failed to claim task', {
        taskId,
        userId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Evaluate a DMN decision
   */
  async evaluateDecision(
    decisionKey: string,
    variables: Record<string, OperatonVariable>,
    tenantId: string
  ): Promise<unknown> {
    try {
      logger.info('Evaluating DMN', { decisionKey, tenantId });

      // Add tenant to variables
      const evaluationVariables = {
        ...variables,
        municipality: {
          value: tenantId,
          type: 'String',
        },
      };

      const response = await this.client.post(
        `/decision-definition/key/${engineSegment(decisionKey)}/evaluate`,
        {
          variables: evaluationVariables,
        }
      );

      logger.info('DMN evaluation completed', { decisionKey });

      return response.data;
    } catch (error) {
      const operatonBody = axios.isAxiosError(error) ? error.response?.data : null;
      const operatonMessage: string = operatonBody?.message ?? '';

      logger.error('Failed to evaluate DMN', {
        decisionKey,
        tenantId,
        operatonError: operatonBody,
      });

      // Detect known Operaton engine errors and throw with a descriptive message
      // instead of leaking the raw axios "Request failed with status code 500".
      if (operatonMessage.includes("Exception while evaluating decision with key 'null'")) {
        throw new Error(
          `DMN configuratiefout in beslissingstabel '${decisionKey}': meerdere regels zijn tegelijk van toepassing, maar de hit policy staat slechts één treffer toe. Neem contact op met de beheerder.`
        );
      }

      if (
        operatonMessage.includes('decision-definition') &&
        operatonBody?.type === 'RestException'
      ) {
        throw new Error(
          `De beslissingstabel '${decisionKey}' kon niet worden geëvalueerd door een configuratiefout in de regelengine. Neem contact op met de beheerder.`
        );
      }

      // For any other Operaton error, surface the engine message rather than hiding it
      if (operatonMessage) {
        throw new Error(operatonMessage);
      }

      throw error;
    }
  }

  /**
   * Health check
   */
  async healthCheck(): Promise<{ status: 'up' | 'down'; latency?: number; error?: string }> {
    try {
      const startTime = Date.now();
      await this.client.get('/version');
      const latency = Date.now() - startTime;

      return { status: 'up', latency };
    } catch (error) {
      return {
        status: 'down',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Fetch the deployed start form for a process definition by key.
   * Returns the raw form content as a string; callers must detect content type.
   * Camunda Forms (.form) will be valid JSON. Embedded HTML forms will be HTML.
   */
  async getDeployedStartForm(
    processKey: string,
    tenantId?: string
  ): Promise<{ data: string; contentType: string }> {
    try {
      const deployedTenant = await this.resolveDeployedTenant(processKey, tenantId);
      const response = await this.getByKeyWithTenantFallback<string>(
        processKey,
        deployedTenant ?? tenantId,
        '/deployed-start-form',
        { responseType: 'text' }
      );
      // String(), not a cast. Axios 1.18 widened header values to
      // string | number | boolean | string[] | AxiosHeaders, and `as string`
      // would silence the compiler while still handing a non-string to callers
      // that put this straight into a Content-Type response header.
      const contentType = String(response.headers['content-type'] ?? 'application/octet-stream');
      return { data: response.data, contentType };
    } catch (error) {
      logger.error('Failed to fetch deployed start form', {
        processKey,
        tenantId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Fetch the deployed task form for a user task by task ID.
   * Returns the raw form content as a string; callers must detect content type.
   * Camunda Forms (.form) will be valid JSON. Embedded HTML forms will be HTML.
   */
  async getDeployedTaskForm(taskId: string): Promise<{ data: string; contentType: string }> {
    try {
      const response = await this.client.get(`/task/${engineSegment(taskId)}/deployed-form`, {
        responseType: 'text',
      });
      // String(), not a cast. Axios 1.18 widened header values to
      // string | number | boolean | string[] | AxiosHeaders, and `as string`
      // would silence the compiler while still handing a non-string to callers
      // that put this straight into a Content-Type response header.
      const contentType = String(response.headers['content-type'] ?? 'application/octet-stream');
      return { data: response.data as string, contentType };
    } catch (error) {
      logger.error('Failed to fetch deployed task form', {
        taskId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * List active (unfinished) instances of one RIP phase process for a
   * municipality, enriched with projectNumber, projectName, edocsWorkspaceId.
   *
   * businessKey identifies the project's whole journey rather than one
   * instance: R2.1 mints it and every later phase started for that project
   * inherits it. It is what lets the board tell whether a project has already
   * started the next phase.
   * The caller resolves the phase code to its process-definition key via
   * RIP_PHASE_KEYS -- this method takes the key, not the code.
   */
  async getRipPhaseActiveList(
    processDefinitionKey: string,
    tenantId: string
  ): Promise<
    {
      id: string;
      businessKey: string | null;
      startTime: string;
      projectNumber: string;
      projectName: string;
      edocsWorkspaceId: string;
      leadRole: string;
    }[]
  > {
    const instancesRes = await this.client.post('/history/process-instance', {
      processDefinitionKey,
      unfinished: true,
      variables: [{ name: 'municipality', operator: 'eq', value: tenantId }],
      sorting: [{ sortBy: 'startTime', sortOrder: 'desc' }],
    });

    const instances: Array<{ id: string; businessKey: string | null; startTime: string }> =
      instancesRes.data;
    if (instances.length === 0) return [];

    const ids = instances.map((i) => i.id).join(',');
    const varsRes = await this.getHistoryVariables({ processInstanceIdIn: ids });

    const varMap: Record<string, Record<string, string>> = {};
    for (const v of varsRes.data as { processInstanceId: string; name: string; value: unknown }[]) {
      if (!['projectNumber', 'projectName', 'edocsWorkspaceId', 'leadRole'].includes(v.name))
        continue;
      if (!varMap[v.processInstanceId]) varMap[v.processInstanceId] = {};
      varMap[v.processInstanceId][v.name] = String(v.value ?? '');
    }

    return instances.map((i) => ({
      id: i.id,
      businessKey: i.businessKey ?? null,
      startTime: i.startTime,
      // Empty, not a placeholder: naming a nameless project is the UI's job,
      // and an R2.1 instance has no name until its intake form is submitted.
      projectNumber: varMap[i.id]?.projectNumber ?? '',
      projectName: varMap[i.id]?.projectName ?? '',
      edocsWorkspaceId: varMap[i.id]?.edocsWorkspaceId ?? '—',
      // Ownership signal (B): the process's declared lead role. Empty when the
      // instance predates the leadRole contract — the frontend defaults it.
      leadRole: varMap[i.id]?.leadRole ?? '',
    }));
  }

  /**
   * Fetch an instance's document templates from its own deployment bundle,
   * together with the current process variables (via history API — works for
   * active instances). Documents not present in the deployment return null.
   *
   * Instance-keyed rather than phase-keyed on purpose: the deployment is
   * resolved from the instance itself, so this works for any RIP process.
   * The three resource names below (intakeReport, psuReport, pdp) are R2.1's
   * document set, not a general RIP convention — when a later phase ships
   * documents of its own, this returns null for all three rather than
   * guessing. Generalising the set is a design question for that moment.
   */
  async getRipInstanceDocuments(processInstanceId: string): Promise<{
    variables: Record<string, unknown>;
    intakeReport: Record<string, unknown> | null;
    psuReport: Record<string, unknown> | null;
    pdp: Record<string, unknown> | null;
  }> {
    // 1. Variables (history API works for active instances)
    const varsRes = await this.getHistoryVariables({ processInstanceId });
    const variables: Record<string, unknown> = {};
    for (const v of varsRes.data as { name: string; value: unknown }[]) {
      variables[v.name] = v.value;
    }

    // 2. Resolve deployment
    const histRes = await this.client.get(
      `/history/process-instance/${engineSegment(processInstanceId)}`
    );
    const processDefinitionId: string = histRes.data.processDefinitionId;
    const procDefRes = await this.client.get(
      `/process-definition/${engineSegment(processDefinitionId)}`
    );
    const deploymentId: string = procDefRes.data.deploymentId;

    // 3. List resources
    const resourcesRes = await this.client.get(
      `/deployment/${engineSegment(deploymentId)}/resources`
    );
    const resources: Array<{ id: string; name: string }> = resourcesRes.data;

    // 4. Fetch each named .document resource, null if absent
    const fetchDoc = async (name: string): Promise<Record<string, unknown> | null> => {
      const resource = resources.find((r) => r.name === `${name}.document`);
      if (!resource) return null;
      const dataRes = await this.client.get(
        `/deployment/${engineSegment(deploymentId)}/resources/${engineSegment(resource.id)}/data`,
        { responseType: 'text' }
      );
      return JSON.parse(dataRes.data) as Record<string, unknown>;
    };

    const [intakeReport, psuReport, pdp] = await Promise.all([
      fetchDoc('rip-intake-report'),
      fetchDoc('rip-psu-report'),
      fetchDoc('rip-pdp'),
    ]);

    return { variables, intakeReport, psuReport, pdp };
  }

  /**
   * What the RIP document views need of one instance, running or finished:
   * its model, its variables (history, so a finished instance answers too)
   * and its activity history. The model is read through the per-definition
   * cache, so a redeploy is seen and a repeat costs nothing.
   */
  async getRipDocumentContext(processInstanceId: string): Promise<{
    processDefinitionId: string;
    businessKey: string | null;
    bpmnXml: string;
    variables: Record<string, unknown>;
    activities: ActivityHistoryItem[];
  }> {
    const histRes = await this.client.get(
      `/history/process-instance/${engineSegment(processInstanceId)}`
    );
    const processDefinitionId: string = histRes.data.processDefinitionId;
    const businessKey: string | null = histRes.data.businessKey ?? null;
    const [bpmnXml, varsRes, activities] = await Promise.all([
      this.getCachedBpmnXml(processDefinitionId),
      this.getHistoryVariables({ processInstanceId }),
      this.getActivityHistory(processInstanceId),
    ]);
    const variables: Record<string, unknown> = {};
    for (const v of varsRes.data as { name: string; value: unknown }[]) {
      variables[v.name] = v.value;
    }
    return { processDefinitionId, businessKey, bpmnXml, variables, activities };
  }

  /**
   * Values an earlier phase of the project recorded, for prefilling a later
   * one (the DO raming starts from the VO raming). Every phase instance of a
   * project shares its R2.1 businessKey. For each name, the value of the most
   * recently started instance that holds it; the instance asking is left out.
   */
  async getProjectVariables(
    businessKey: string,
    names: string[],
    excludeInstanceId: string
  ): Promise<Record<string, unknown>> {
    if (names.length === 0) return {};
    const instances = await this.client.get('/history/process-instance', {
      params: { processInstanceBusinessKey: businessKey, sortBy: 'startTime', sortOrder: 'desc' },
    });
    const ids = (instances.data as Array<{ id: string }>)
      .map((i) => i.id)
      .filter((id) => id !== excludeInstanceId);
    if (ids.length === 0) return {};
    const vars = await this.client.get('/history/variable-instance', {
      params: { variableNameIn: names.join(','), processInstanceIdIn: ids.join(',') },
    });
    const rank = new Map(ids.map((id, i) => [id, i]));
    const best = new Map<string, { at: number; value: unknown }>();
    for (const v of vars.data as Array<{
      name: string;
      value: unknown;
      processInstanceId: string;
    }>) {
      if (v.value === null || v.value === undefined || v.value === '') continue;
      const at = rank.get(v.processInstanceId) ?? Number.MAX_SAFE_INTEGER;
      const prev = best.get(v.name);
      if (!prev || at < prev.at) best.set(v.name, { at, value: v.value });
    }
    return Object.fromEntries([...best].map(([name, { value }]) => [name, value]));
  }

  /**
   * The project's eDOCS workspace as an earlier phase recorded it. Every phase
   * instance of a project shares the businessKey its R2.1 run minted; R2.1's
   * "Aanmaken projectmap eDOCS" step records edocsWorkspaceId there. Null when
   * no instance of the project holds one.
   */
  async getProjectWorkspaceId(businessKey: string): Promise<string | null> {
    const instances = await this.client.get('/history/process-instance', {
      params: { processInstanceBusinessKey: businessKey },
    });
    const ids = (instances.data as Array<{ id: string }>).map((i) => i.id);
    if (ids.length === 0) return null;
    const vars = await this.client.get('/history/variable-instance', {
      params: { variableName: 'edocsWorkspaceId', processInstanceIdIn: ids.join(',') },
    });
    const found = (vars.data as Array<{ value: unknown }>)
      .map((v) => (typeof v.value === 'string' ? v.value : ''))
      .find((v) => v !== '' && v !== '—');
    return found ?? null;
  }

  /** The model of a process definition, through the same cache. */
  async getProcessDefinitionXml(processDefinitionId: string): Promise<string> {
    return this.getCachedBpmnXml(processDefinitionId);
  }

  /** Open user tasks of one instance: which steps can act right now. */
  async getOpenTasksOfInstance(
    processInstanceId: string
  ): Promise<
    Array<{ id: string; taskDefinitionKey: string; name: string; assignee?: string | null }>
  > {
    const res = await this.client.get('/task', { params: { processInstanceId } });
    return (res.data as Task[]).map((t) => ({
      id: t.id,
      taskDefinitionKey: t.taskDefinitionKey,
      name: t.name,
      assignee: t.assignee ?? null,
    }));
  }

  /**
   * List completed (finished) instances of one RIP phase process for a
   * municipality. Takes the process-definition key, not the phase code.
   */
  async getRipPhaseCompletedList(
    processDefinitionKey: string,
    tenantId: string
  ): Promise<
    {
      id: string;
      businessKey: string | null;
      startTime: string;
      endTime: string;
      projectNumber: string;
      projectName: string;
      edocsWorkspaceId: string;
      leadRole: string;
    }[]
  > {
    const instancesRes = await this.client.post('/history/process-instance', {
      processDefinitionKey,
      finished: true,
      variables: [{ name: 'municipality', operator: 'eq', value: tenantId }],
      sorting: [{ sortBy: 'endTime', sortOrder: 'desc' }],
    });

    const instances: Array<{
      id: string;
      businessKey: string | null;
      startTime: string;
      endTime: string;
    }> = instancesRes.data;
    if (instances.length === 0) return [];

    const ids = instances.map((i) => i.id).join(',');
    const varsRes = await this.getHistoryVariables({ processInstanceIdIn: ids });

    const varMap: Record<string, Record<string, string>> = {};
    for (const v of varsRes.data as { processInstanceId: string; name: string; value: unknown }[]) {
      if (!['projectNumber', 'projectName', 'edocsWorkspaceId', 'leadRole'].includes(v.name))
        continue;
      if (!varMap[v.processInstanceId]) varMap[v.processInstanceId] = {};
      varMap[v.processInstanceId][v.name] = String(v.value ?? '');
    }

    return instances.map((i) => ({
      id: i.id,
      businessKey: i.businessKey ?? null,
      startTime: i.startTime,
      endTime: i.endTime,
      // Empty, not a placeholder: naming a nameless project is the UI's job,
      // and an R2.1 instance has no name until its intake form is submitted.
      projectNumber: varMap[i.id]?.projectNumber ?? '',
      projectName: varMap[i.id]?.projectName ?? '',
      edocsWorkspaceId: varMap[i.id]?.edocsWorkspaceId ?? '—',
      // As on the active list: a finished phase waiting for its successor
      // still sits on the portfolio, filtered by this role.
      leadRole: varMap[i.id]?.leadRole ?? '',
    }));
  }

  /**
   * BPMN XML for a phase's process definition, resolved BY KEY so a phase with
   * no running instance still resolves — mock portfolio rows need a diagram
   * too. The key is turned into the definition id it currently means, and the
   * XML is then fetched and cached by that id, so a redeploy is picked up on
   * the next request instead of on the next restart.
   */
  async getPhaseBpmnXml(processKey: string, tenantId?: string): Promise<string> {
    const definitionId = await this.getCurrentDefinitionId(processKey, tenantId);
    return this.getCachedBpmnXml(definitionId);
  }

  /**
   * Swimlane model for a phase, parsed from its deployed BPMN and cached by
   * definition id. Checked before the XML fetch, not after, so a repeat view
   * neither re-transfers the document nor re-parses it -- it costs only the
   * definition lookup that proves the deployment has not moved.
   *
   * Not RIP-only: the caseworker procesweergave calls this with the process
   * key as its own phaseCode, so both boards share one tenant-scoped lookup
   * and one cache.
   */
  async getPhaseSwimlaneModel(
    processKey: string,
    phaseCode: string,
    tenantId?: string
  ): Promise<PhaseSwimlaneModel> {
    const definitionId = await this.getCurrentDefinitionId(processKey, tenantId);
    const cacheKey = `${definitionId}::${phaseCode}`;
    const cached = this.phaseSwimlaneCache.get(cacheKey);
    if (cached) return cached;
    const xml = await this.getCachedBpmnXml(definitionId);
    const model = parseSwimlane(xml, phaseCode);
    this.phaseSwimlaneCache.set(cacheKey, model);
    return model;
  }

  /**
   * List active (unfinished) ManagementCapacityClaimProcess instances for a tenant,
   * enriched with jobTitle, requestType, boardDecision, advisoryGroup.
   */
  async getCapacityClaimActiveList(tenantId: string): Promise<
    {
      id: string;
      startTime: string;
      jobTitle: string;
      requestType: string;
      boardDecision: string;
      advisoryGroup: string;
    }[]
  > {
    const instancesRes = await this.client.post('/history/process-instance', {
      processDefinitionKey: 'ManagementCapacityClaimProcess',
      unfinished: true,
      variables: [{ name: 'municipality', operator: 'eq', value: tenantId }],
      sorting: [{ sortBy: 'startTime', sortOrder: 'desc' }],
    });

    const instances: Array<{ id: string; startTime: string }> = instancesRes.data;
    if (instances.length === 0) return [];

    const ids = instances.map((i) => i.id).join(',');
    const varsRes = await this.getHistoryVariables({ processInstanceIdIn: ids });

    const wanted = ['jobTitle', 'requestType', 'boardDecision', 'advisoryGroup'];
    const varMap: Record<string, Record<string, string>> = {};
    for (const v of varsRes.data as { processInstanceId: string; name: string; value: unknown }[]) {
      if (!wanted.includes(v.name)) continue;
      if (!varMap[v.processInstanceId]) varMap[v.processInstanceId] = {};
      varMap[v.processInstanceId][v.name] = String(v.value ?? '');
    }

    return instances.map((i) => ({
      id: i.id,
      startTime: i.startTime,
      jobTitle: varMap[i.id]?.jobTitle ?? '—',
      requestType: varMap[i.id]?.requestType ?? '—',
      boardDecision: varMap[i.id]?.boardDecision ?? '—',
      advisoryGroup: varMap[i.id]?.advisoryGroup ?? '—',
    }));
  }

  /**
   * List completed ManagementCapacityClaimProcess instances for a tenant,
   * enriched with jobTitle, requestType, boardDecision, advisoryGroup.
   */
  async getCapacityClaimCompletedList(tenantId: string): Promise<
    {
      id: string;
      startTime: string;
      endTime: string;
      jobTitle: string;
      requestType: string;
      boardDecision: string;
      advisoryGroup: string;
    }[]
  > {
    const instancesRes = await this.client.post('/history/process-instance', {
      processDefinitionKey: 'ManagementCapacityClaimProcess',
      finished: true,
      variables: [{ name: 'municipality', operator: 'eq', value: tenantId }],
      sorting: [{ sortBy: 'endTime', sortOrder: 'desc' }],
    });

    const instances: Array<{ id: string; startTime: string; endTime: string }> = instancesRes.data;
    if (instances.length === 0) return [];

    const ids = instances.map((i) => i.id).join(',');
    const varsRes = await this.getHistoryVariables({ processInstanceIdIn: ids });

    const wanted = ['jobTitle', 'requestType', 'boardDecision', 'advisoryGroup'];
    const varMap: Record<string, Record<string, string>> = {};
    for (const v of varsRes.data as { processInstanceId: string; name: string; value: unknown }[]) {
      if (!wanted.includes(v.name)) continue;
      if (!varMap[v.processInstanceId]) varMap[v.processInstanceId] = {};
      varMap[v.processInstanceId][v.name] = String(v.value ?? '');
    }

    return instances.map((i) => ({
      id: i.id,
      startTime: i.startTime,
      endTime: i.endTime,
      jobTitle: varMap[i.id]?.jobTitle ?? '—',
      requestType: varMap[i.id]?.requestType ?? '—',
      boardDecision: varMap[i.id]?.boardDecision ?? '—',
      advisoryGroup: varMap[i.id]?.advisoryGroup ?? '—',
    }));
  }

  /**
   * Running (`lopend`) or completed (`afgerond`) GedelegeerdBesluitProcess
   * instances for a tenant, newest first, with the fields the Besluitvorming
   * overview shows. Running ones carry the open task's name as their current
   * step. Variables come from the history API, so both states read the same.
   */
  async getBesluitList(tenantId: string, state: 'lopend' | 'afgerond'): Promise<BesluitListItem[]> {
    const finished = state === 'afgerond';
    const instancesRes = await this.client.post('/history/process-instance', {
      processDefinitionKey: 'GedelegeerdBesluitProcess',
      ...(finished ? { finished: true } : { unfinished: true }),
      variables: [{ name: 'municipality', operator: 'eq', value: tenantId }],
      sorting: [{ sortBy: finished ? 'endTime' : 'startTime', sortOrder: 'desc' }],
    });
    const instances: Array<{
      id: string;
      businessKey?: string | null;
      startTime: string;
      endTime?: string | null;
    }> = instancesRes.data;
    if (instances.length === 0) return [];

    const ids = instances.map((i) => i.id).join(',');
    const [varsRes, tasksRes] = await Promise.all([
      this.getHistoryVariables({ processInstanceIdIn: ids }),
      finished
        ? Promise.resolve({ data: [] })
        : this.client.get('/task', { params: { processInstanceIdIn: ids } }),
    ]);

    const varMap: Record<string, Record<string, unknown>> = {};
    for (const v of varsRes.data as { processInstanceId: string; name: string; value: unknown }[]) {
      (varMap[v.processInstanceId] ??= {})[v.name] = v.value;
    }
    const stepMap: Record<string, string> = {};
    for (const t of tasksRes.data as { processInstanceId: string; name: string }[]) {
      stepMap[t.processInstanceId] ??= t.name;
    }

    const text = (value: unknown): string | null =>
      value === undefined || value === null || value === '' ? null : String(value);
    return instances.map((i) => {
      const v = varMap[i.id] ?? {};
      const amount = Number(v.financieleGevolgen);
      return {
        id: i.id,
        businessKey: i.businessKey ?? null,
        startTime: i.startTime,
        endTime: i.endTime ?? null,
        onderwerp: text(v.onderwerp),
        besluitType: text(v.besluitType),
        financieleGevolgen:
          v.financieleGevolgen === undefined ||
          v.financieleGevolgen === null ||
          Number.isNaN(amount)
            ? null
            : amount,
        uitkomst: besluitUitkomst(v),
        huidigeStap: stepMap[i.id] ?? null,
        kenmerk: text(v.kenmerk),
        zaaknummer: text(v.zaaknummer),
        motivering: text(v.motivering),
        voorgesteldBesluit: text(v.voorgesteldBesluit),
        escalatieReden: text(v.escalatieReden),
      };
    });
  }

  /**
   * Fetch both document templates (board-decision-notification, capacity-claim-handover)
   * for a ManagementCapacityClaimProcess instance, together with current process variables.
   * Either template may be null if not present in the deployment bundle.
   * Variables come from the history API, so active and completed instances both work.
   */
  async getCapacityClaimDocuments(processInstanceId: string): Promise<{
    variables: Record<string, unknown>;
    boardDecisionNotification: Record<string, unknown> | null;
    capacityClaimHandover: Record<string, unknown> | null;
  }> {
    // 1. Variables
    const varsRes = await this.getHistoryVariables({ processInstanceId });
    const variables: Record<string, unknown> = {};
    for (const v of varsRes.data as { name: string; value: unknown }[]) {
      variables[v.name] = v.value;
    }

    // 2. Resolve deployment
    const histRes = await this.client.get(
      `/history/process-instance/${engineSegment(processInstanceId)}`
    );
    const processDefinitionId: string = histRes.data.processDefinitionId;
    const procDefRes = await this.client.get(
      `/process-definition/${engineSegment(processDefinitionId)}`
    );
    const deploymentId: string = procDefRes.data.deploymentId;

    // 3. List resources
    const resourcesRes = await this.client.get(
      `/deployment/${engineSegment(deploymentId)}/resources`
    );
    const resources: Array<{ id: string; name: string }> = resourcesRes.data;

    // 4. Fetch each named .document resource, null if absent
    const fetchDoc = async (name: string): Promise<Record<string, unknown> | null> => {
      const resource = resources.find((r) => r.name === `${name}.document`);
      if (!resource) return null;
      const dataRes = await this.client.get(
        `/deployment/${engineSegment(deploymentId)}/resources/${engineSegment(resource.id)}/data`,
        { responseType: 'text' }
      );
      return JSON.parse(dataRes.data) as Record<string, unknown>;
    };

    const [boardDecisionNotification, capacityClaimHandover] = await Promise.all([
      fetchDoc('board-decision-notification-nl'),
      fetchDoc('capacity-claim-handover-nl'),
    ]);

    return { variables, boardDecisionNotification, capacityClaimHandover };
  }
}

export const operatonService = new OperatonService();
export default operatonService;
