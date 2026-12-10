import axios, { AxiosInstance } from 'axios';
import FormData from 'form-data';
import { config } from '@utils/config';
import { createLogger } from '@utils/logger';
import { getErrorMessage } from '@utils/errors';
import { ReauthRequiredError, UserTokenUnavailableError } from '@auth/entra-token.service';

const logger = createLogger('edocs-service');

// ─── Types ────────────────────────────────────────────────────────────────────

export interface EdocsWorkspaceResult {
  workspaceId: string;
  workspaceName: string;
  /** true when a new workspace was created; false when an existing one was found */
  created: boolean;
}

export interface EdocsDocumentResult {
  documentId: string;
  documentNumber: string;
  workspaceId: string | null;
}

export interface EdocsDocumentMetadata {
  docName: string;
  /**
   * eDOCS UV_AFD_NAAM ("Behandelgroep" in InfoCenter) — a mandatory profile
   * field on this DM server; document creation is rejected without it.
   */
  department: string;
  appId?: string;
  formName?: string;
  extra?: Record<string, string>;
  /** The employee a service write is done for — recorded as "namens …", never as AUTHOR_ID. */
  author?: EdocsAuthor;
}

/** One item of a workspace's or folder's content (see listContents). */
export interface EdocsContainerItem {
  id: string;
  name: string;
  documentNumber: string;
  isFolder: boolean;
  /** VS.VERSION_LABEL: the current version, without a versions call. */
  version: string | null;
  modified: string | null;
  author: string | null;
}

/** The employee who caused a background write (spec §6). */
export interface EdocsAuthor {
  email: string;
  name?: string;
}

/** eDOCS' title (DOCNAME) limit, kept below so a long name never makes eDOCS reject the upload. */
const MAX_DOCNAME_LENGTH = 254;

/**
 * The title with "namens <naam> (<e-mail>)" appended. The service account may only
 * record itself as AUTHOR_ID (probe and Flevoland IT, 6 October 2026), and the title
 * ("Onderwerp") is the one free-text field InfoCenter shows on the D_INTERN_NIEUW
 * form, so the employee goes there. The only place that knows how attribution is
 * written: a later move to another field, or to AUTHOR_ID (spec §6), changes this
 * function and nothing else.
 */
export function attributedDocName(docName: string, author?: EdocsAuthor): string {
  const email = author?.email.trim();
  if (!email) return docName;
  const name = author?.name?.trim();
  const suffix = ` — namens ${name ? `${name} (${email})` : email}`;
  const room = Math.max(0, MAX_DOCNAME_LENGTH - suffix.length);
  return (docName.slice(0, room) + suffix).slice(0, MAX_DOCNAME_LENGTH);
}

export interface EdocsDocumentVersion {
  /** VERSION_ID — the real identifier `downloadDocumentVersion()` needs. */
  id: string;
  /** VERSION — the human-facing label ("1", "2", ...), not usable for download. */
  version: string;
  /** LASTEDITDATE of this version, when the server sends it. */
  modified?: string;
}

export interface EdocsDownloadResult {
  contentBase64: string;
}

export interface EdocsUserPrincipal {
  kind: 'user';
  /** Keycloak `sub` — the session key. */
  sub: string;
  /** For recording `email → eDOCS USER_ID` (PR 3 attribution). */
  email?: string;
  /** The person's Entra ID token for X-DM-AUTH. `forceRefresh` after eDOCS rejected a session. */
  getIdToken: (opts?: { forceRefresh?: boolean }) => Promise<string>;
}
export type EdocsPrincipal = { kind: 'service' } | EdocsUserPrincipal;

/** eDOCS refused a person's Entra token (not an expired session). */
export class EdocsAccessDeniedError extends Error {
  readonly code = 'EDOCS_ACCESS_DENIED';
  constructor(message: string) {
    super(message);
    this.name = 'EdocsAccessDeniedError';
  }
}

/**
 * eDOCS found no workspace for the project and refused to create one. The DM
 * server answers every POST /workspaces with a 500 (confirmed on the test
 * library, 24 Nov 2026), so this is the usual outcome for a project without a
 * projectmap. A failing search is not this error: it stays the request's own.
 */
export class EdocsWorkspaceCreateError extends Error {
  readonly code = 'EDOCS_WORKSPACE_CREATE_REFUSED';
  constructor(
    readonly projectNumber: string,
    readonly status: number | undefined,
    message: string
  ) {
    super(message);
    this.name = 'EdocsWorkspaceCreateError';
  }
}

interface EdocsSession {
  /** "X-DM-DST=…; X-DM-CSRF-TOKEN=…" */
  cookies: string;
  /** eDOCS USER_ID, for a person's session. */
  edocsUserId?: string;
}

const SERVICE_KEY = 'service';

/**
 * Sessions per principal key ('service' | 'user:<sub>'). People's sessions are
 * bounded, least recently used evicted first; the service session never counts
 * against the bound, so a busy day cannot push the archiving session out (#326).
 * An evicted session is not closed at eDOCS; it lapses after SESSION_DURATION.
 */
export class EdocsSessionStore {
  private readonly sessions = new Map<string, EdocsSession>();
  /** In-flight connects per key: concurrent first requests share one session (#326). */
  readonly connecting = new Map<string, Promise<void>>();
  /** A person's last failed status probe, so polling does not reconnect each time (#326). */
  readonly probeFailures = new Map<string, { at: number; error: string }>();
  constructor(private readonly maxEntries = 500) {}
  rememberProbeFailure(key: string, failure: { at: number; error: string }): void {
    this.probeFailures.delete(key);
    this.probeFailures.set(key, failure);
    if (this.probeFailures.size > this.maxEntries) {
      const oldest = this.probeFailures.keys().next().value;
      if (oldest !== undefined) this.probeFailures.delete(oldest);
    }
  }
  get(key: string): EdocsSession | undefined {
    const session = this.sessions.get(key);
    if (session) {
      this.sessions.delete(key);
      this.sessions.set(key, session);
    }
    return session;
  }
  set(key: string, session: EdocsSession): void {
    this.sessions.delete(key);
    this.sessions.set(key, session);
    const people = this.sessions.size - (this.sessions.has(SERVICE_KEY) ? 1 : 0);
    if (people > this.maxEntries) {
      for (const candidate of this.sessions.keys()) {
        if (candidate !== SERVICE_KEY) {
          this.sessions.delete(candidate);
          break;
        }
      }
    }
  }
  delete(key: string): void {
    this.sessions.delete(key);
  }
}

// email (lower case) → eDOCS USER_ID, learned from every person's connect. Bounded.
const edocsUserIds = new Map<string, string>();
const MAX_KNOWN_USERS = 2000;

function rememberEdocsUser(email: string, userId: string): void {
  const key = email.toLowerCase();
  edocsUserIds.delete(key);
  edocsUserIds.set(key, userId);
  if (edocsUserIds.size > MAX_KNOWN_USERS) {
    const oldest = edocsUserIds.keys().next().value;
    if (oldest !== undefined) edocsUserIds.delete(oldest);
  }
}

/** The eDOCS USER_ID last seen for this e-mail address, if any person connected with it. */
export function lookupEdocsUserId(email: string): string | undefined {
  return edocsUserIds.get(email.toLowerCase());
}

/**
 * A cookie's value from a "A=1; B=2" string. Everything after the FIRST "=":
 * a base64-like value can end in "=" padding (#326).
 */
function cookieValue(cookies: string, name: string): string | undefined {
  const pair = cookies.split('; ').find((c) => c.startsWith(`${name}=`));
  return pair?.slice(name.length + 1);
}

/** The HTTP status of an axios-style error, if it carries a response. */
function httpStatus(err: unknown): number | undefined {
  return (err as { response?: { status?: number } })?.response?.status;
}

/**
 * InfoCenter's connect body carries the client's time zone. The backend runs in
 * UTC on Azure, so the offset is computed for Europe/Amsterdam, not taken from the
 * process: -120 in summer, -60 in winter (the sign of Date#getTimezoneOffset).
 */
function amsterdamTimeZone(at = new Date()): {
  tzOffset: number;
  timezone: string;
  tzDST: boolean;
} {
  const local = new Date(at.toLocaleString('en-US', { timeZone: 'Europe/Amsterdam' }));
  const utc = new Date(at.toLocaleString('en-US', { timeZone: 'UTC' }));
  const tzOffset = Math.round((utc.getTime() - local.getTime()) / 60_000);
  return { tzOffset, timezone: 'Europe/Amsterdam', tzDST: tzOffset === -120 };
}

// ─── Service ──────────────────────────────────────────────────────────────────

/**
 * EdocsService — wrapper around the OpenText eDOCS REST API.
 *
 * Authentication — one session per principal:
 *   service → POST /connect {userid, password} (EDOCS_USER_ID, a service account)
 *   person  → POST /connect with their Entra ID token in X-DM-AUTH (no password)
 *   Each yields X-DM-DST (+ X-DM-CSRF-TOKEN), kept in a shared, bounded store keyed
 *   'service' or 'user:<sub>'. A 401/403 reconnects once — for a person with a
 *   forced-fresh ID token — and retries.
 *
 * Stub mode:
 *   When EDOCS_STUB_MODE=true (default) all methods return realistic fake
 *   responses. The stub is transparent — callers cannot distinguish stub from live.
 */
export class EdocsService {
  private client: AxiosInstance;
  private readonly principal: EdocsPrincipal;
  private readonly store: EdocsSessionStore;
  private readonly stubMode: boolean;

  // Cache the last login probe so /health polling cannot hammer the login
  // endpoint (and risk locking the account) when credentials are wrong.
  private authProbe: { at: number; authenticated: boolean; error?: string } | null = null;
  private readonly authProbeTtlMs = 30_000;

  /**
   * Without arguments: the service principal with its own session store — the
   * exported singleton, and what the archiving callers use. A person's client is
   * derived with forUser() and shares the singleton's store.
   */
  constructor(principal: EdocsPrincipal = { kind: 'service' }, store = new EdocsSessionStore()) {
    this.principal = principal;
    this.store = store;
    this.stubMode = config.edocs.stubMode;

    this.client = axios.create({
      baseURL: config.edocs.baseUrl,
      timeout: 15_000,
      headers: { 'Content-Type': 'application/json' },
    });

    this.client.interceptors.request.use((cfg) => {
      if (this.sessionToken) {
        // Send all cookies back as Cookie header
        cfg.headers['Cookie'] = this.sessionToken;
        // Also send X-DM-DST value alone as a header (some endpoints require this)
        const dstValue = cookieValue(this.sessionToken, 'X-DM-DST');
        if (dstValue) {
          cfg.headers['X-DM-DST'] = dstValue;
        }
        const csrfValue = cookieValue(this.sessionToken, 'X-DM-CSRF-TOKEN');
        if (csrfValue) {
          cfg.headers['X-DM-CSRF-TOKEN'] = csrfValue;
        }
      }
      return cfg;
    });

    if (this.stubMode) {
      logger.info('[EdocsService] Running in STUB MODE — no real eDOCS calls will be made');
    }
  }

  private get sessionKey(): string {
    return this.principal.kind === 'service' ? SERVICE_KEY : `user:${this.principal.sub}`;
  }

  private get sessionToken(): string | null {
    return this.store.get(this.sessionKey)?.cookies ?? null;
  }

  private set sessionToken(cookies: string | null) {
    if (cookies === null) this.store.delete(this.sessionKey);
    else this.store.set(this.sessionKey, { ...this.store.get(this.sessionKey), cookies });
  }

  private get edocsUserId(): string | undefined {
    return this.store.get(this.sessionKey)?.edocsUserId;
  }

  /**
   * AUTHOR_ID / TYPIST_ID of a write. eDOCS lets an account record only itself
   * as author (probe, 6 October 2026), so each principal names itself: the
   * service account, or the person as connect reported them (#338). A person
   * whose connect named no USER_ID leaves the fields to eDOCS rather than guess.
   */
  private authorFields(): Record<string, string> {
    const id = this.principal.kind === 'service' ? config.edocs.userId : this.edocsUserId;
    return id ? { AUTHOR_ID: id, TYPIST_ID: id } : {};
  }

  get actingAs(): 'user' | 'service' {
    return this.principal.kind;
  }

  /** A client acting as this person. Shares this instance's session store. */
  forUser(principal: Omit<EdocsUserPrincipal, 'kind'>): EdocsService {
    return new EdocsService({ kind: 'user', ...principal }, this.store);
  }

  /** A client acting as the service account. */
  forService(): EdocsService {
    return this.principal.kind === 'service'
      ? this
      : new EdocsService({ kind: 'service' }, this.store);
  }

  // ─── Authentication ──────────────────────────────────────────────────────────

  private async connect(opts: { forceRefresh?: boolean } = {}): Promise<void> {
    const principal = this.principal;
    if (this.stubMode) {
      this.sessionToken = 'stub-session-token';
      if (principal.kind === 'user') {
        this.store.set(this.sessionKey, {
          cookies: 'stub-session-token',
          edocsUserId: 'STUB-USER',
        });
      }
      return;
    }

    logger.info('Connecting to eDOCS DM Server', {
      baseUrl: config.edocs.baseUrl,
      library: config.edocs.library,
      as: principal.kind === 'user' ? 'user' : config.edocs.userId,
    });

    let response;
    try {
      if (principal.kind === 'user') {
        // Throws UserTokenUnavailableError / ReauthRequiredError untouched — no
        // `response` on those, so the catch below passes them through.
        const idToken = await principal.getIdToken(opts);
        response = await this.client.post(
          'connect',
          { data: { library: config.edocs.library, ...amsterdamTimeZone() } },
          { params: { library: config.edocs.library }, headers: { 'X-DM-AUTH': idToken } }
        );
      } else {
        response = await this.client.post('connect', {
          data: {
            userid: config.edocs.userId,
            password: config.edocs.password,
            library: config.edocs.library,
          },
        });
      }
    } catch (err) {
      this.logUpstreamError('connect', err);
      // A 4xx on a person's connect is eDOCS deciding about them (unknown user,
      // disabled account, token refused). A 5xx is eDOCS failing, not a decision.
      const status = httpStatus(err);
      if (principal.kind === 'user' && status !== undefined && status >= 400 && status < 500) {
        throw new EdocsAccessDeniedError(this.upstreamMessage(err));
      }
      throw err;
    }

    const setCookies = response.headers['set-cookie'] ?? [];
    const cookieArray = Array.isArray(setCookies) ? setCookies : [setCookies];
    const findCookie = (name: string): string | undefined => {
      const match = cookieArray.find((c) => c.startsWith(`${name}=`));
      return match?.split(';')[0]; // returns "NAME=VALUE"
    };
    const dmDst = findCookie('X-DM-DST');
    const dmCsrf = findCookie('X-DM-CSRF-TOKEN');
    if (!dmDst) {
      throw new Error('eDOCS connect() succeeded but X-DM-DST cookie was absent from response');
    }

    const cookies = [dmDst, dmCsrf].filter(Boolean).join('; ');
    if (principal.kind === 'user') {
      const sessionData = (response.data?.data ?? {}) as {
        USER_ID?: unknown;
        SESSION_DURATION?: unknown;
      };
      const edocsUserId = typeof sessionData.USER_ID === 'string' ? sessionData.USER_ID : undefined;
      this.store.set(this.sessionKey, { cookies, edocsUserId });
      if (edocsUserId && principal.email) rememberEdocsUser(principal.email, edocsUserId);
      logger.info('Connected to eDOCS as a person', {
        edocsUserId,
        sessionDuration: sessionData.SESSION_DURATION,
      });
    } else {
      this.sessionToken = cookies;
      logger.info('Connected to eDOCS — session token cached');
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.sessionToken) return;
    // Concurrent first requests for one principal share one connect, so no
    // second eDOCS session is opened and orphaned (#326).
    const key = this.sessionKey;
    let pending = this.store.connecting.get(key);
    if (!pending) {
      pending = this.connect().finally(() => this.store.connecting.delete(key));
      this.store.connecting.set(key, pending);
    }
    await pending;
  }

  private async withAuth<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureConnected();
    try {
      return await fn();
    } catch (err: unknown) {
      const status = httpStatus(err);
      if (this.principal.kind === 'user') {
        // For a person, 403 is eDOCS refusing *them* — no rights on this workspace
        // or document — not an expired session. Only a 401 is worth a fresh ID
        // token and one retry; whatever still refuses after that is a refusal.
        if (status === 403) throw new EdocsAccessDeniedError(this.upstreamMessage(err));
        if (status === 401) {
          logger.warn('eDOCS session expired — reconnecting the person with a fresh ID token');
          this.sessionToken = null;
          await this.connect({ forceRefresh: true });
          try {
            return await fn();
          } catch (retryErr: unknown) {
            const retryStatus = httpStatus(retryErr);
            if (retryStatus === 401 || retryStatus === 403) {
              throw new EdocsAccessDeniedError(this.upstreamMessage(retryErr));
            }
            this.logUpstreamError('request', retryErr);
            throw retryErr;
          }
        }
      } else if (status === 401 || status === 403) {
        logger.warn('eDOCS session expired — re-authenticating');
        this.sessionToken = null;
        await this.connect();
        return await fn();
      }
      this.logUpstreamError('request', err);
      throw err;
    }
  }

  /**
   * Surface the upstream eDOCS response body (e.g. account-lockout, permission,
   * or validation errors) in the log. eDOCS returns `{ ERROR: { message, rapi_code } }`,
   * which axios buries on `error.response.data` — without this it would never
   * reach the log, leaving only "Request failed with status code 400".
   */
  private logUpstreamError(operation: string, err: unknown): void {
    const response = (err as { response?: { status?: number; data?: unknown } }).response;
    if (response) {
      logger.error(`eDOCS ${operation} returned an error response`, {
        status: response.status,
        upstream: response.data,
      });
    }
  }

  // ─── Workspaces ──────────────────────────────────────────────────────────────

  async listWorkspaces(): Promise<unknown[]> {
    if (this.stubMode) {
      logger.info('[stub] listWorkspaces()');
      return [{ id: 'stub-ws-1', name: 'Stub Workspace' }];
    }

    return this.withAuth(async () => {
      const response = await this.client.get('workspaces', {
        params: { library: config.edocs.library, max: 10 },
      });
      return response.data?.data?.list ?? [];
    });
  }

  /**
   * The project's workspace, by the project number its name starts with.
   * Search only: never creates one. Null when there is none (or in stub mode
   * no project has one, so linking behaves as it does without eDOCS).
   */
  async findWorkspace(
    projectNumber: string
  ): Promise<{ workspaceId: string; workspaceName: string } | null> {
    if (this.stubMode) {
      logger.info('[stub] findWorkspace()', { projectNumber });
      return {
        workspaceId: `stub-ws-${projectNumber.replace(/[^a-zA-Z0-9]/g, '-')}`,
        workspaceName: projectNumber,
      };
    }
    return this.withAuth(async () => {
      const found = await this.searchWorkspace(projectNumber);
      return found ? { workspaceId: String(found.id), workspaceName: found.DOCNAME } : null;
    });
  }

  /**
   * The workspace named after the project: its name is the project number,
   * or starts with it followed by a space or a dash ("P-1 — Name"), so P-1
   * never matches P-10. An exact name wins over a prefix. Call inside withAuth.
   *
   * Matched here rather than by the server: the DM server ignores the
   * `filter` parameter on GET /workspaces (confirmed on the test library, 24
   * Nov 2026: every filter, also one matching nothing, returned all four
   * workspaces, and the response echoed an empty filter). The search used to
   * send `DOCNAME like 'P-1%'` with max 1, which on that server returned the
   * first workspace for every project. So the list is paged through instead.
   */
  private async searchWorkspace(
    projectNumber: string
  ): Promise<{ id: string; DOCNAME: string } | null> {
    const wanted = projectNumber.trim().toLowerCase();
    if (!wanted) return null;
    const PAGE = 200;
    const MAX_PAGES = 50;
    let prefixMatch: { id: string; DOCNAME: string } | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await this.client.get('workspaces', {
        params: { library: config.edocs.library, start: page * PAGE, max: PAGE },
      });
      // List items are flat (DOCNAME/id directly on the item), not nested
      // under a `.data` property — confirmed live.
      const list: Array<{ id: string; DOCNAME: string }> = response.data?.data?.list ?? [];
      for (const item of list) {
        const name = String(item.DOCNAME ?? '')
          .trim()
          .toLowerCase();
        if (name === wanted) return { id: String(item.id), DOCNAME: item.DOCNAME };
        if (!prefixMatch && name.startsWith(wanted) && /^[\s—–-]/.test(name.slice(wanted.length))) {
          prefixMatch = { id: String(item.id), DOCNAME: item.DOCNAME };
        }
      }
      const total = Number(response.data?.data?.set?.total);
      if (list.length < PAGE || (Number.isFinite(total) && (page + 1) * PAGE >= total)) break;
    }
    return prefixMatch;
  }

  async ensureWorkspace(projectNumber: string, projectName: string): Promise<EdocsWorkspaceResult> {
    if (this.stubMode) {
      const stubId = `stub-ws-${projectNumber.replace(/[^a-zA-Z0-9]/g, '-')}`;
      logger.info('[stub] ensureWorkspace()', { projectNumber, projectName, stubId });
      return {
        workspaceId: stubId,
        workspaceName: `${projectNumber} — ${projectName}`,
        created: false,
      };
    }

    // Which step failed decides what the caller can say. The error is wrapped
    // only after withAuth: inside it, an expired session must still read as one.
    let creating = false;
    try {
      return await this.withAuth(async () => {
        creating = false;
        return this.findOrCreateWorkspace(projectNumber, projectName, () => {
          creating = true;
        });
      });
    } catch (error) {
      if (!creating) throw error;
      const status = (error as { response?: { status?: number } }).response?.status;
      throw new EdocsWorkspaceCreateError(
        projectNumber,
        status,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  private async findOrCreateWorkspace(
    projectNumber: string,
    projectName: string,
    onCreate: () => void
  ): Promise<EdocsWorkspaceResult> {
    const workspaceName = `${projectNumber} — ${projectName}`;

    const existing = await this.searchWorkspace(projectNumber);
    if (existing) {
      logger.info('Found existing eDOCS workspace', {
        projectNumber,
        workspaceId: existing.id,
      });
      return { workspaceId: existing.id, workspaceName: existing.DOCNAME, created: false };
    }

    logger.info('Creating new eDOCS workspace', { workspaceName });
    onCreate();
    const createResponse = await this.client.post(
      'workspaces',
      {
        data: {
          DOCNAME: workspaceName,
          ...this.authorFields(),
        },
      },
      { params: { library: config.edocs.library } }
    );

    // Unverified: POST /workspaces still 500s server-side (see EDOCS-GO-LIVE.md
    // Known issues), so the success shape has never been observed live. The
    // `data.list[0].id` fallback matches the confirmed flat-list pattern used
    // by both the search above and document creation; kept alongside the
    // original guesses in case the real shape differs once that 500 is fixed.
    const newWorkspaceId: string =
      createResponse.data?.data?.list?.[0]?.id ??
      createResponse.data?.data?.id ??
      createResponse.data?.id;

    logger.info('eDOCS workspace created', { workspaceName, newWorkspaceId });
    return { workspaceId: newWorkspaceId, workspaceName, created: true };
  }

  // ─── Documents ───────────────────────────────────────────────────────────────

  /**
   * Files an existing document into a workspace, as a reference: the way to
   * get a standalone upload into a projectmap while uploading INTO a
   * workspace is broken. POST /documents/{id}/references, confirmed on the
   * test library (24 Nov 2026): 200, and the document then lists in the
   * workspace's content.
   */
  async addReference(
    documentId: string,
    workspaceId: string,
    workspaceName: string
  ): Promise<void> {
    if (this.stubMode) {
      logger.info('[stub] addReference()', { documentId, workspaceId });
      return;
    }
    return this.withAuth(async () => {
      await this.client.post(
        `documents/${documentId}/references`,
        {
          data: [
            {
              id: workspaceId,
              type: 'workspaces',
              lib: config.edocs.library,
              docname: workspaceName,
            },
          ],
        },
        { params: { library: config.edocs.library } }
      );
      logger.info('Document filed into workspace', { documentId, workspaceId });
    });
  }

  /**
   * Uploads a document. `workspaceId: null` uploads standalone (no workspace
   * reference) — this is the only path confirmed working live (see
   * EDOCS-GO-LIVE.md § Known issues). Passing a `workspaceId` uses the
   * workspace-ref path, which is still broken on the DM server; kept for when
   * that's resolved rather than removed.
   */
  async uploadDocument(
    workspaceId: string | null,
    filename: string,
    contentBase64: string,
    metadata: EdocsDocumentMetadata
  ): Promise<EdocsDocumentResult> {
    if (this.stubMode) {
      const stubDocId = `stub-doc-${Date.now()}`;
      const stubDocNumber = `STUB-${Date.now()}`;
      logger.info('[stub] uploadDocument()', {
        workspaceId,
        filename,
        docName: metadata.docName,
        attributed: Boolean(metadata.author),
      });
      return { documentId: stubDocId, documentNumber: stubDocNumber, workspaceId };
    }

    return this.withAuth(async () => {
      logger.info('Uploading document to eDOCS', {
        workspaceId,
        filename,
        docName: metadata.docName,
        attributed: Boolean(metadata.author),
      });

      // Standalone (no workspace ref) uploads need an explicit form to select a
      // profile, or the DM server can't determine an object type. "D_INTERN_NIEUW"
      // is the confirmed-working default on this server; override via formName.
      const formName = metadata.formName ?? (workspaceId ? undefined : 'D_INTERN_NIEUW');

      // The DM server rejects this endpoint's JSON-with-base64-file shape (it
      // 400s expecting a "copy" source); it only accepts a true multipart body,
      // matching the OpenAPI spec's declared content-type.
      const profileData = {
        DOCNAME: attributedDocName(metadata.docName, metadata.author),
        ...this.authorFields(),
        APP_ID: metadata.appId ?? 'DEFAULT',
        UV_AFD_NAAM: metadata.department,
        _restapi: {
          ...(formName ? { form_name: formName } : {}),
          ...(workspaceId
            ? {
                ref: {
                  type: 'workspace',
                  id: parseInt(workspaceId, 10),
                  lib: config.edocs.library,
                },
              }
            : {}),
        },
        ...(metadata.extra ?? {}),
      };

      const form = new FormData();
      form.append('data', JSON.stringify(profileData), { contentType: 'application/json' });
      form.append('file', Buffer.from(contentBase64, 'base64'), {
        filename,
        contentType: 'application/octet-stream',
      });

      const response = await this.client.post('documents', form, {
        params: { library: config.edocs.library },
        headers: form.getHeaders(),
      });

      // The DM server answers per-part validation with HTTP 206 (a "success"
      // status to axios) and an error_list body instead of an HTTP error —
      // it must be checked explicitly or a rejected upload looks like success.
      const errorList: Array<{ object?: string; message?: string; code?: string }> =
        response.data?.data?.error_list ?? [];
      if (errorList.length > 0) {
        const detail = errorList
          .map((e) => e.message)
          .filter(Boolean)
          .join('; ');
        throw new Error(
          `eDOCS rejected the document upload: ${detail || 'unknown validation error'}`
        );
      }

      const created: { id?: string; DOCNUM?: string } = response.data?.data?.list?.[0] ?? {};
      const documentId: string = created.id ?? response.data?.data?.id ?? response.data?.id;
      const documentNumber: string = created.DOCNUM ?? response.data?.data?.DOCNUMBER ?? documentId;

      logger.info('Document uploaded to eDOCS', { documentId, documentNumber, workspaceId });
      return { documentId, documentNumber, workspaceId };
    });
  }

  async getWorkspaceDocuments(
    workspaceId: string
  ): Promise<Array<{ id: string; name: string; documentNumber: string }>> {
    if (this.stubMode) {
      logger.info('[stub] getWorkspaceDocuments()', { workspaceId });
      return [
        {
          id: 'stub-doc-1',
          name: 'rip-intake-report.pdf',
          documentNumber: '2993898',
        },
        {
          id: 'stub-doc-2',
          name: 'rip-psu-report.pdf',
          documentNumber: '2993899',
        },
      ];
    }

    return this.withAuth(async () => {
      // There is no `.../documents` sub-resource on this API — the OpenAPI spec
      // (and a live GET confirmed 200) shows workspace content is retrieved from
      // the workspace resource itself. It returns all content (documents and any
      // sub-items), not documents only — this API has no documents-only filter.
      const response = await this.client.get(`workspaces/${workspaceId}`, {
        params: { library: config.edocs.library },
      });

      // Flat list item shape (DOCNAME/DOCNUM directly on the item), same as the
      // workspace-search list confirmed live — not nested under `.data`.
      const list: Array<{ id: string; DOCNAME: string; DOCNUM: string }> =
        response.data?.data?.list ?? [];

      return list.map((item) => ({
        id: item.id,
        name: item.DOCNAME,
        documentNumber: item.DOCNUM,
      }));
    });
  }

  /**
   * The content of a workspace or of a folder inside one, with what a person
   * needs to pick the right item: name, number, whether it is a folder, its
   * version, the last edit date and who stored it.
   *
   * Confirmed live on the test library (23 Nov 2026): `GET /folders/{id}`
   * lists a folder's content like `GET /workspaces/{id}` lists a workspace's,
   * as flat items. A folder carries `type: "folders"` (`ITEM_TYPE: "F"`), a
   * document `type: "documents"` (`ITEM_TYPE: "D"`). AUTHOR_ID reads "GEEN"
   * on this server, so the person is the typist (TYPIST_ID), named by
   * FULL_NAME when the server fills it.
   */
  async listContents(kind: 'workspace' | 'folder', id: string): Promise<EdocsContainerItem[]> {
    if (this.stubMode) {
      logger.info('[stub] listContents()', { kind, id });
      if (kind === 'folder') {
        return [
          {
            id: 'stub-vg-1',
            name: 'V&G-plan ontwerpfase',
            documentNumber: '3600101',
            isFolder: false,
            version: '1',
            modified: null,
            author: null,
          },
          {
            id: 'stub-vg-2',
            name: 'Risico-inventarisatie V&G',
            documentNumber: '3600102',
            isFolder: false,
            version: '1',
            modified: null,
            author: null,
          },
        ];
      }
      return [
        {
          id: 'stub-doc-1',
          name: 'rip-intake-report.pdf',
          documentNumber: '2993898',
          isFolder: false,
          version: '1',
          modified: null,
          author: null,
        },
        {
          id: 'stub-doc-2',
          name: 'rip-psu-report.pdf',
          documentNumber: '2993899',
          isFolder: false,
          version: '1',
          modified: null,
          author: null,
        },
        {
          id: 'stub-folder-1',
          name: 'Aanbestedingsstukken / V&G',
          documentNumber: '3600100',
          isFolder: true,
          version: '1',
          modified: null,
          author: null,
        },
      ];
    }

    return this.withAuth(async () => {
      const response = await this.client.get(
        kind === 'workspace' ? `workspaces/${id}` : `folders/${id}`,
        {
          params: { library: config.edocs.library },
        }
      );
      const list: Array<Record<string, unknown>> = response.data?.data?.list ?? [];
      const str = (v: unknown): string | null =>
        typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : null;
      const items = list.map((item) => ({
        id: String(item.id),
        name: str(item.DOCNAME) ?? str(item.name) ?? String(item.id),
        documentNumber: str(item.DOCNUM) ?? String(item.id),
        isFolder: item.type === 'folders' || item.ITEM_TYPE === 'F',
        version: str(item['VS.VERSION_LABEL']),
        modified: str(item.LAST_EDIT_DATE),
        author: str(item.FULL_NAME) ?? str(item.TYPIST_ID),
      }));
      // A workspace can hold several references to one document (seen on the
      // test library, 24 Nov 2026: six entries for document 3349683, each its
      // own FI.SYSTEM_ID). They are one document to pick, so each id once.
      const seen = new Set<string>();
      return items.filter((i) => !seen.has(i.id) && seen.add(i.id));
    });
  }

  async getDocumentProfile(documentId: string): Promise<Record<string, unknown>> {
    if (this.stubMode) {
      logger.info('[stub] getDocumentProfile()', { documentId });
      return { DOCNAME: 'Stub document', DOCNUMBER: `STUB-${documentId}`, APP_ID: 'INFRA' };
    }

    return this.withAuth(async () => {
      const response = await this.client.get(`documents/${documentId}/profile`, {
        params: { library: config.edocs.library },
      });
      return response.data?.data ?? response.data ?? {};
    });
  }

  async getDocumentVersions(documentId: string): Promise<EdocsDocumentVersion[]> {
    if (this.stubMode) {
      logger.info('[stub] getDocumentVersions()', { documentId });
      return [{ id: `${documentId}-v1`, version: '1' }];
    }

    return this.withAuth(async () => {
      const response = await this.client.get(`documents/${documentId}/versions`, {
        params: { library: config.edocs.library },
      });
      // Flat list item shape, confirmed live — no nested `.data`, and no `id`
      // field at all. VERSION_ID is the real identifier the download endpoint
      // needs; VERSION is just the human-facing label ("1", "2", ...).
      const list: Array<{ VERSION_ID: string; VERSION: string; LASTEDITDATE?: string }> =
        response.data?.data?.list ?? [];
      return list.map((item) => ({
        id: item.VERSION_ID,
        version: item.VERSION,
        ...(item.LASTEDITDATE ? { modified: item.LASTEDITDATE } : {}),
      }));
    });
  }

  async downloadDocumentVersion(documentId: string, version: string): Promise<EdocsDownloadResult> {
    if (this.stubMode) {
      logger.info('[stub] downloadDocumentVersion()', { documentId, version });
      return {
        contentBase64: Buffer.from(`stub content for ${documentId} v${version}`).toString('base64'),
      };
    }

    return this.withAuth(async () => {
      // Confirmed live: this endpoint returns the raw file bytes directly (not
      // JSON with a base64 field, despite the sibling endpoints' convention) —
      // arraybuffer avoids axios's default JSON/string decoding, which would
      // corrupt real binary content. "0" is a confirmed-working version
      // sentinel; the versions list's VERSION/VERSION_ID both 400 here
      // ("Kan documentversie niet vinden met opgegeven versie-id").
      const response = await this.client.get(`documents/${documentId}/versions/${version}`, {
        params: { library: config.edocs.library },
        responseType: 'arraybuffer',
      });
      const contentBase64 = Buffer.from(response.data as ArrayBuffer).toString('base64');
      return { contentBase64 };
    });
  }

  async deleteDocument(documentId: string): Promise<void> {
    if (this.stubMode) {
      logger.info('[stub] deleteDocument()', { documentId });
      return;
    }

    await this.withAuth(async () => {
      await this.client.delete(`documents/${documentId}`, {
        params: { library: config.edocs.library },
      });
    });
    logger.info('Document deleted from eDOCS', { documentId });
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    if (this.stubMode) {
      logger.info('[stub] deleteWorkspace()', { workspaceId });
      return;
    }

    await this.withAuth(async () => {
      await this.client.delete(`workspaces/${workspaceId}`, {
        params: { library: config.edocs.library },
      });
    });
    logger.info('Workspace deleted from eDOCS', { workspaceId });
  }

  // ─── Health ──────────────────────────────────────────────────────────────────

  async healthCheck(): Promise<{
    status: 'up' | 'down' | 'stub';
    reachable: boolean;
    authenticated: boolean;
    latency?: number;
    error?: string;
  }> {
    if (this.stubMode) {
      return { status: 'stub', reachable: true, authenticated: true };
    }

    // 1. Reachability — an unauthenticated GET, always safe to call.
    let latency: number | undefined;
    try {
      const start = Date.now();
      await this.client.get('libraries');
      latency = Date.now() - start;
    } catch (err) {
      return {
        status: 'down',
        reachable: false,
        authenticated: false,
        error: this.upstreamMessage(err),
      };
    }

    // 2. True login — can we actually authenticate? (throttled; see probeAuth)
    const auth = await this.probeAuth();

    return {
      status: auth.authenticated ? 'up' : 'down',
      reachable: true,
      authenticated: auth.authenticated,
      latency,
      ...(auth.error ? { error: auth.error } : {}),
    };
  }

  /** Can an eDOCS session be opened as this person? For /v1/edocs/status. */
  async probeUser(): Promise<{ authenticated: boolean; edocsUserId?: string; error?: string }> {
    if (this.principal.kind !== 'user') throw new Error('probeUser() needs a person’s client');
    // A failed probe is remembered per person for authProbeTtlMs, as probeAuth()
    // does for the service, so a polling dashboard does not reconnect on every
    // load while the person cannot connect (#326).
    const failed = this.store.probeFailures.get(this.sessionKey);
    if (failed && Date.now() - failed.at < this.authProbeTtlMs) {
      return { authenticated: false, error: failed.error };
    }
    try {
      await this.ensureConnected();
      this.store.probeFailures.delete(this.sessionKey);
      return { authenticated: true, edocsUserId: this.edocsUserId };
    } catch (err) {
      const error =
        err instanceof UserTokenUnavailableError || err instanceof ReauthRequiredError
          ? err.code
          : err instanceof EdocsAccessDeniedError
            ? err.message
            : this.upstreamMessage(err);
      this.store.rememberProbeFailure(this.sessionKey, { at: Date.now(), error });
      return { authenticated: false, error };
    }
  }

  /**
   * Validates that the configured credentials can log in. Reuses a live session
   * when one exists (so it never re-logs-in during normal operation), and caches
   * a failed result for authProbeTtlMs so repeated /health polls with bad
   * credentials cannot lock the account out.
   */
  private async probeAuth(): Promise<{ authenticated: boolean; error?: string }> {
    if (this.sessionToken) return { authenticated: true };

    const now = Date.now();
    if (
      this.authProbe &&
      !this.authProbe.authenticated &&
      now - this.authProbe.at < this.authProbeTtlMs
    ) {
      return { authenticated: false, error: this.authProbe.error };
    }

    try {
      await this.connect();
      this.authProbe = { at: now, authenticated: true };
      return { authenticated: true };
    } catch (err) {
      const error = this.upstreamMessage(err);
      this.authProbe = { at: now, authenticated: false, error };
      return { authenticated: false, error };
    }
  }

  /** eDOCS returns `{ ERROR: { message, rapi_code, rapi_details } }`; prefer that over the axios message. */
  private upstreamMessage(err: unknown): string {
    const edocsError = (
      err as {
        response?: { data?: { ERROR?: { message?: string; rapi_details?: string[] } } };
      }
    ).response?.data?.ERROR;
    // `message` is sometimes an empty string while the useful text sits in
    // rapi_details (e.g. "Logon failure: unknown user name or bad password").
    const message = edocsError?.message?.trim();
    if (message) return message;
    const details = edocsError?.rapi_details?.filter(Boolean).join('; ').trim();
    if (details) return details;
    return getErrorMessage(err);
  }
}

export const edocsService = new EdocsService();
export default edocsService;
