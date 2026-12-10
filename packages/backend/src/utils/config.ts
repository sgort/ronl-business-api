import dotenv from 'dotenv';
import path from 'path';
import { parseEnvArray, parseEnvInt, parseEnvBool } from './env';
import { applyExtraCaCerts } from './tls-bootstrap';

// Load environment-specific .env file
const envFile = `.env.${process.env.NODE_ENV || 'development'}`;
dotenv.config({ path: path.resolve(process.cwd(), envFile) });

// Fallback to .env if environment-specific file doesn't exist
dotenv.config();

// Node reads NODE_EXTRA_CA_CERTS only at startup, so a value from .env above is
// otherwise ignored. Apply it now, before any TLS connection is made.
applyExtraCaCerts();

/**
 * Deployment tier this instance represents — the answer to "which environment
 * am I looking at?".
 *
 * Deliberately separate from NODE_ENV. NODE_ENV is a runtime-mode contract that
 * Node, Express and several libraries branch on, and this codebase branches on
 * it too: error-message disclosure (index.ts), console log format (logger.ts),
 * whether the MCP servers are spawned from dist/ or via tsx from src/, the
 * external-task long-poll window, and the required-settings check below. ACC
 * therefore runs with NODE_ENV=production so it behaves exactly like production
 * — which is the point of an acceptance environment — and cannot use NODE_ENV
 * to say which tier it is.
 *
 * DEPLOYMENT_ENV carries the tier label instead, set per Azure App Service:
 *   az webapp config appsettings set -g rg-ronl-acc  -n ronl-business-api-acc  --settings DEPLOYMENT_ENV=acceptance
 *   az webapp config appsettings set -g rg-ronl-prod -n ronl-business-api-prod --settings DEPLOYMENT_ENV=production
 * Falls back to NODE_ENV when unset, so local development stays zero-config and
 * nothing changes for an environment that has not set it yet.
 */
const DEPLOYMENT_ENV_ALIASES: Record<string, string> = {
  dev: 'development',
  development: 'development',
  acc: 'acceptance',
  acceptance: 'acceptance',
  staging: 'acceptance',
  prod: 'production',
  production: 'production',
  test: 'test',
};

function resolveDeploymentEnv(): string {
  const raw = (process.env.DEPLOYMENT_ENV || process.env.NODE_ENV || 'development')
    .toLowerCase()
    .trim();
  // An unrecognised label is passed through rather than swallowed, so a typo in
  // App Settings shows up in /v1/health instead of silently reading as 'development'.
  return DEPLOYMENT_ENV_ALIASES[raw] ?? raw;
}

interface Config {
  nodeEnv: string;
  /**
   * Deployment tier. Display and reporting only — do not branch on this to
   * change behaviour, or ACC stops behaving like production, which is the
   * point of an acceptance environment.
   *
   * One deliberate exception: VALIDSIGN_LIVE_TIERS gates real ValidSign
   * package creation on this value. The ValidSign licence is
   * production-only with no sandbox tenant and its API key is account-wide,
   * so a tier that has not been explicitly allowlisted must not be able to
   * fire real signatures. The gate is an allowlist, not a hardcoded ACC
   * exclusion: add 'acceptance' to VALIDSIGN_LIVE_TIERS and ACC signs for
   * real like production does.
   */
  deploymentEnv: string;
  port: number;
  host: string;
  corsOrigin: string[];
  corsPreviewSlugs: string[];
  keycloak: {
    url: string;
    realm: string;
    clientId: string;
  };
  jwt: {
    issuer: string;
    audience: string;
    cacheTtl: number;
  };
  operaton: {
    baseUrl: string;
    m2mBaseUrl: string;
    timeout: number;
    username?: string;
    password?: string;
    m2mUsername?: string;
    m2mPassword?: string;
    m2mAllowedClients: string[];
  };
  database: {
    url: string;
    poolMin: number;
    poolMax: number;
  };
  redis: {
    url: string;
    ttl: number;
  };
  rateLimit: {
    windowMs: number;
    maxRequests: number;
    perTenant: boolean;
  };
  logging: {
    level: string;
    format: string;
    fileEnabled: boolean;
    filePath: string;
    fileMaxSize: string;
    fileMaxFiles: number;
    /** A request or Operaton call that takes at least this long is logged (SLOW_LOG_MS). */
    slowMs: number;
  };
  audit: {
    enabled: boolean;
    includeIp: boolean;
    retentionDays: number;
  };
  security: {
    helmetEnabled: boolean;
    secureCookies: boolean;
    trustProxy: boolean;
  };
  features: {
    metrics: boolean;
    healthChecks: boolean;
  };
  tenant: {
    defaultMaxProcessInstances: number;
    enableIsolation: boolean;
  };
  edocs: {
    baseUrl: string;
    library: string;
    userId: string;
    password: string;
    stubMode: boolean;
    department: string;
    /** People without an Entra token may fall back to the service account. Never on production. */
    allowServiceFallback: boolean;
    /** Machine clients (token `azp`) allowed on /v1/edocs. */
    allowedClients: string[];
    /**
     * Uploads of linked (B / B+) RIP documents. Uploading INTO a workspace is
     * still broken on the DM server, so by default an upload goes to eDOCS
     * standalone and is then linked; flip this once workspace uploads work.
     */
    workspaceUploadEnabled: boolean;
    /** eDOCS profile form for those uploads; empty = the service's default. */
    linkedUploadForm: string;
    /** Largest file accepted for those uploads, in bytes (before base64). */
    linkedUploadMaxBytes: number;
  };
  /** Provincie Flevoland's Entra ID, for refreshing a person's brokered ID token. */
  entra: {
    tenantId: string;
    clientId: string;
    clientSecret: string;
    /** Keycloak identity-provider alias that brokers this tenant. */
    idpAlias: string;
  };
  edocsMcp: {
    enabled: boolean;
    clientId: string;
    clientSecret: string;
  };
  doccle: {
    apiBaseUrl: string;
    username: string;
    password: string;
    stubMode: boolean;
  };
  mcp: {
    enabled: boolean;
    skipHealthCheck: boolean;
  };
  triplydb: {
    enabled: boolean;
    endpoint: string;
    token: string;
  };
  anthropic: {
    apiKey: string;
  };
  openai: {
    apiKey: string;
  };
  llmStub: {
    enabled: boolean;
  };
  gitlab: {
    token: string;
    baseUrl: string;
    projectPath: string;
    ucLabel: string;
  };
  cprmv: {
    enabled: boolean;
    url: string;
  };
  lde: {
    enabled: boolean;
    databaseUrl: string;
    apiUrl: string;
  };
  altcha: {
    hmacKey: string;
  };
  public: {
    /** boardOwner values (plus untagged bundles) exposed on the public
     * site's process library and the caseworker dashboard's public-facing
     * views. Defaults to just 'caseworker'; widen it (e.g. to also include
     * 'infra-board') to publish bundles from additional boards. A bundle's
     * status label plays no part in this — see #111. */
    processBoards: string[];
  };
  pa: {
    tkApiBase: string;
    euApiBase: string;
    euSourceEnabled: boolean;
    mediaSourceEnabled: boolean;
    mediaAggregatorBase: string;
    mediaAggregatorApiKey: string;
    cacheTtlTk: number;
    cacheTtlAgenda: number;
    cacheTtlStatic: number;
    seedDemoData: boolean;
  };
  validsign: {
    baseUrl: string;
    apiKey: string;
    senderEmail: string;
    stubMode: boolean;
    callbackSecret: string;
    liveTiers: string[];
    pollIntervalMs: number;
  };
}

const withTrailingSlash = (url: string): string => (url.endsWith('/') ? url : `${url}/`);

export const config: Config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  deploymentEnv: resolveDeploymentEnv(),
  port: parseEnvInt(process.env.PORT, 3002),
  host: process.env.HOST || '0.0.0.0',
  corsOrigin: parseEnvArray(process.env.CORS_ORIGIN, [
    'http://localhost:3000',
    'http://localhost:5173',
    'http://localhost:5175', // public-site dev server
    'http://localhost:3002',
  ]),
  // Static Web Apps slugs whose NUMBERED PREVIEWS may call this backend (#37).
  // Empty everywhere by default, and ignored outright in production — see
  // utils/cors-origin.ts. These are the stable per-app slugs Azure derives
  // preview hostnames from, not hostnames themselves:
  //   ashy-pebble-0d80dbe03  (frontend)
  //   red-river-0ce4c9803    (pa-demo)
  //   calm-water-068f8b303   (public site)
  corsPreviewSlugs: parseEnvArray(process.env.CORS_PREVIEW_SLUGS, []),
  keycloak: {
    url: process.env.KEYCLOAK_URL || 'http://localhost:8080',
    realm: process.env.KEYCLOAK_REALM || 'ronl',
    // No clientSecret: ronl-business-api is a public client (#96). The realm
    // export gives it publicClient: true, no secret and no service account, so
    // there is none to configure -- and nothing here ever read one.
    clientId: process.env.KEYCLOAK_CLIENT_ID || 'ronl-business-api',
  },

  jwt: {
    issuer: process.env.JWT_ISSUER || 'http://localhost:8080/realms/ronl',
    audience: process.env.JWT_AUDIENCE || 'ronl-business-api',
    cacheTtl: parseEnvInt(process.env.TOKEN_CACHE_TTL, 300),
  },

  operaton: {
    baseUrl: process.env.OPERATON_BASE_URL || 'https://operaton.open-regels.nl/engine-rest',
    // Unset (the intent on every tier, #262): /v1/m2m uses the main engine.
    // Set only to point M2M at a different engine on purpose.
    m2mBaseUrl: process.env.OPERATON_M2M_BASE_URL || '',
    timeout: parseEnvInt(process.env.OPERATON_TIMEOUT, 30000),
    username: process.env.OPERATON_USERNAME,
    password: process.env.OPERATON_PASSWORD,
    m2mUsername: process.env.OPERATON_M2M_USERNAME,
    m2mPassword: process.env.OPERATON_M2M_PASSWORD,
    // Keycloak client ids (the token's `azp`) that may call /v1/m2m. Every
    // person signs in through ronl-business-api, which is deliberately absent:
    // the M2M surface is for system actors only (#237).
    m2mAllowedClients: parseEnvArray(process.env.M2M_ALLOWED_CLIENTS, ['operaton-mcp-client']),
  },

  database: {
    url:
      process.env.DATABASE_URL ||
      'postgresql://audit_user:audit_password@localhost:5432/audit_logs',
    poolMin: parseEnvInt(process.env.DATABASE_POOL_MIN, 2),
    poolMax: parseEnvInt(process.env.DATABASE_POOL_MAX, 10),
  },

  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
    ttl: parseEnvInt(process.env.REDIS_TTL, 3600),
  },

  rateLimit: {
    windowMs: parseEnvInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
    // 100/min was below what the PA cockpit costs to use: one short authoring
    // journey measured 21 requests to /v1/pa/*, so a minute of ordinary
    // clicking exhausted the budget and every fetch came back 429. The surface
    // renders that as "Kon dossiers niet laden", which reads as a backend fault
    // rather than a throttle, and it cost an afternoon of misdiagnosis once.
    //
    // This is the default that ships: tiers configured purely through App
    // Settings inherit it, so it has to be a number a real user cannot reach by
    // working normally. Note the budget is per key from keyGenerator below,
    // which is IP-based — see TRUST_PROXY, without which every user behind the
    // same proxy shares one bucket.
    maxRequests: parseEnvInt(process.env.RATE_LIMIT_MAX_REQUESTS, 1000),
    perTenant: parseEnvBool(process.env.RATE_LIMIT_PER_TENANT, true),
  },

  logging: {
    level: process.env.LOG_LEVEL || 'info',
    format: process.env.LOG_FORMAT || 'json',
    fileEnabled: parseEnvBool(process.env.LOG_FILE_ENABLED, true),
    filePath: process.env.LOG_FILE_PATH || './logs',
    fileMaxSize: process.env.LOG_FILE_MAX_SIZE || '10m',
    fileMaxFiles: parseEnvInt(process.env.LOG_FILE_MAX_FILES, 7),
    slowMs: parseEnvInt(process.env.SLOW_LOG_MS, 500),
  },

  audit: {
    enabled: parseEnvBool(process.env.AUDIT_LOG_ENABLED, true),
    includeIp: parseEnvBool(process.env.AUDIT_LOG_INCLUDE_IP, true),
    retentionDays: parseEnvInt(process.env.AUDIT_LOG_RETENTION_DAYS, 2555), // 7 years
  },

  security: {
    helmetEnabled: parseEnvBool(process.env.HELMET_ENABLED, true),
    secureCookies: parseEnvBool(process.env.SECURE_COOKIES, false),
    trustProxy: parseEnvBool(process.env.TRUST_PROXY, false),
  },

  features: {
    metrics: parseEnvBool(process.env.ENABLE_METRICS, true),
    healthChecks: parseEnvBool(process.env.ENABLE_HEALTH_CHECKS, true),
  },

  tenant: {
    defaultMaxProcessInstances: parseEnvInt(process.env.DEFAULT_MAX_PROCESS_INSTANCES, 1000),
    enableIsolation: parseEnvBool(process.env.ENABLE_TENANT_ISOLATION, true),
  },

  edocs: {
    baseUrl: process.env.EDOCS_BASE_URL ?? '',
    library: process.env.EDOCS_LIBRARY ?? 'DOCUVITT',
    userId: process.env.EDOCS_USER_ID ?? '',
    password: process.env.EDOCS_PASSWORD ?? '',
    stubMode: parseEnvBool(process.env.EDOCS_STUB_MODE, true),
    // UV_AFD_NAAM profile field on the DM server -- a property of the eDOCS
    // environment, not of the project/instance doing the archiving (see
    // EDOCS_DEPARTMENT in .env.example for why this must not come from a
    // process variable). 'IVR' is the value proven to work against the live
    // test server, so a developer with no extra configuration still gets a
    // working archive. Not required: an empty value degrades to an upload
    // failure per document, not a startup failure.
    department: process.env.EDOCS_DEPARTMENT ?? 'IVR',
    allowServiceFallback: parseEnvBool(process.env.EDOCS_ALLOW_SERVICE_FALLBACK, false),
    // operaton-mcp-client is the smoke-test and M2M client every live script and
    // ACC run authenticates as; leaving it out would break them on merge.
    allowedClients: parseEnvArray(process.env.EDOCS_ALLOWED_CLIENTS, [
      'edocs-mcp-client',
      'copilot-studio-edocs',
      'operaton-mcp-client',
    ]),
    workspaceUploadEnabled: parseEnvBool(process.env.EDOCS_WORKSPACE_UPLOAD_ENABLED, false),
    // Which eDOCS document type the secretariaat and archive expect for these
    // uploads is still open (handoff PROPOSAL.md, "Still open").
    linkedUploadForm: process.env.EDOCS_LINKED_UPLOAD_FORM ?? '',
    linkedUploadMaxBytes:
      (Number(process.env.EDOCS_LINKED_UPLOAD_MAX_MB) > 0
        ? Number(process.env.EDOCS_LINKED_UPLOAD_MAX_MB)
        : 20) *
      1024 *
      1024,
  },

  entra: {
    tenantId: process.env.ENTRA_TENANT_ID ?? '',
    clientId: process.env.ENTRA_CLIENT_ID ?? '',
    clientSecret: process.env.ENTRA_CLIENT_SECRET ?? '',
    idpAlias: process.env.ENTRA_IDP_ALIAS ?? 'entra-flevoland',
  },

  edocsMcp: {
    enabled: parseEnvBool(process.env.EDOCS_MCP_ENABLED, false),
    clientId: process.env.EDOCS_MCP_CLIENT_ID ?? 'edocs-mcp-client',
    clientSecret: process.env.EDOCS_MCP_CLIENT_SECRET ?? '',
  },

  doccle: {
    // DOCCLE_API_ACC is the name already configured for the staging (acceptance)
    // environment; DOCCLE_BASE_URL is the generic name used once other environments
    // (e.g. production) are configured.
    apiBaseUrl: process.env.DOCCLE_BASE_URL ?? process.env.DOCCLE_API_ACC ?? '',
    username: process.env.DOCCLE_USERNAME ?? '',
    password: process.env.DOCCLE_PASSWORD ?? '',
    stubMode: parseEnvBool(process.env.DOCCLE_STUB_MODE, true),
  },

  mcp: {
    enabled: parseEnvBool(process.env.MCP_ENABLED, false),
    skipHealthCheck: parseEnvBool(process.env.MCP_SKIP_HEALTH_CHECK, false),
  },

  triplydb: {
    enabled: parseEnvBool(process.env.TRIPLYDB_MCP_ENABLED, false),
    endpoint: process.env.TRIPLYDB_ENDPOINT ?? '',
    token: process.env.TRIPLYDB_TOKEN ?? '',
  },

  cprmv: {
    enabled: parseEnvBool(process.env.CPRMV_MCP_ENABLED, false),
    // Since CPRMV 0.4.3 the MCP server answers on /mcp/ only: /mcp redirects to
    // plain http, which the MCP client refuses to follow (#489). A setting
    // without the slash, as PROD's CPRMV_URL is, gets it here.
    url: withTrailingSlash(process.env.CPRMV_URL ?? 'https://acc.cprmv.open-regels.nl/mcp/'),
  },

  lde: {
    enabled: parseEnvBool(process.env.LDE_MCP_ENABLED, false),
    databaseUrl: process.env.LDE_DATABASE_URL ?? '',
    apiUrl: process.env.LDE_API_URL || 'https://acc.backend.linkeddata.open-regels.nl/v1',
  },

  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY ?? '',
  },

  openai: {
    apiKey: process.env.OPENAI_API_KEY ?? '',
  },

  // A deterministic model for the E2E suite: it chats through the real MCP
  // registry and calls nothing external. Off by default; refused in production.
  llmStub: {
    enabled: parseEnvBool(process.env.LLM_STUB_ENABLED, false),
  },

  gitlab: {
    token: process.env.GITLAB_TOKEN || '',
    baseUrl: process.env.GITLAB_BASE_URL || 'https://git.open-regels.nl',
    projectPath: process.env.GITLAB_PROJECT_PATH || 'showcases%2Fiou-architectuur',
    ucLabel: process.env.GITLAB_UC_LABEL || 'uc::submitted',
  },

  altcha: {
    hmacKey: process.env.ALTCHA_HMAC_KEY || '',
  },

  public: {
    processBoards: parseEnvArray(process.env.PUBLIC_PROCESS_BOARDS, ['caseworker']),
  },

  pa: {
    tkApiBase: process.env.TK_API_BASE || 'https://gegevensmagazijn.tweedekamer.nl/OData/v5',
    euApiBase: process.env.EU_API_BASE || 'https://data.europarl.europa.eu/api/v2',
    euSourceEnabled: parseEnvBool(process.env.EU_SOURCE_ENABLED, true),
    mediaSourceEnabled: parseEnvBool(process.env.MEDIA_SOURCE_ENABLED, false),
    mediaAggregatorBase: process.env.MEDIA_AGGREGATOR_BASE || '',
    mediaAggregatorApiKey: process.env.MEDIA_AGGREGATOR_API_KEY || '',
    cacheTtlTk: parseEnvInt(process.env.CACHE_TTL_TK, 900),
    cacheTtlAgenda: parseEnvInt(process.env.CACHE_TTL_AGENDA, 1800),
    cacheTtlStatic: parseEnvInt(process.env.CACHE_TTL_STATIC, 3600),
    // Off by default: a live database holds only dossiers someone actually
    // authored. Turn on to populate a fresh demo/ACC environment with the
    // SEED_DOSSIERS examples. See pa-dossiers.db.ts.
    seedDemoData: parseEnvBool(process.env.PA_SEED_DEMO_DATA, false),
  },

  validsign: {
    baseUrl: process.env.VALIDSIGN_BASE_URL || 'https://my.validsign.eu/api',
    apiKey: process.env.VALIDSIGN_API_KEY ?? '',
    senderEmail: process.env.VALIDSIGN_SENDER_EMAIL ?? '',
    stubMode: parseEnvBool(process.env.VALIDSIGN_STUB_MODE, true),
    callbackSecret: process.env.VALIDSIGN_CALLBACK_SECRET ?? '',
    // Empty by default: no tier may create real packages until one is named.
    liveTiers: parseEnvArray(process.env.VALIDSIGN_LIVE_TIERS, []),
    pollIntervalMs: parseEnvInt(process.env.VALIDSIGN_POLL_INTERVAL_MS, 15000),
  },
};

// Validate required configuration
/**
 * Values that satisfy a non-empty check while meaning "nobody filled this in".
 *
 * Investigating #96 found the shape of the problem even though that issue had
 * the wrong setting: a non-empty check passes an unfilled value, so the backend
 * boots, /v1/health reports healthy, and the breakage surfaces at first use
 * rather than at startup. `.env.example` ships exactly such values.
 *
 * Matching is anchored rather than by substring: `exchange-mechanism-2026`
 * contains `change-me`, and rejecting a legitimate secret at boot would be a
 * worse failure than the one this prevents.
 */
const PLACEHOLDER_EXACT = new Set(['placeholder', 'todo', 'secret', 'xxx', 'none', 'unset']);

function isPlaceholder(value: string): boolean {
  const normalised = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

  if (normalised === '') return true;
  // change-me, changeme, CHANGE_ME, change-me-in-keycloak-console.
  if (normalised.startsWith('changeme')) return true;
  // The .env.example house style: your-client-secret-here, your-anthropic-api-key-here.
  if (normalised.startsWith('your') && normalised.endsWith('here')) return true;
  return PLACEHOLDER_EXACT.has(normalised);
}

function validateConfig() {
  const errors: string[] = [];

  // These two check process.env rather than the resolved config on purpose.
  // Both settings fall back to a local/shared default above, so the resolved
  // value is never empty and `!config.database.url` could never be true — the
  // check read like a safety net while catching nothing, and a production
  // deployment with no DATABASE_URL would silently write its audit log to
  // localhost. The defaults stay, so development still needs no .env.
  if (!process.env.DATABASE_URL && config.nodeEnv === 'production') {
    errors.push('DATABASE_URL is required in production');
  }

  if (!process.env.OPERATON_BASE_URL && config.nodeEnv === 'production') {
    errors.push('OPERATON_BASE_URL is required in production');
  }

  // #415: the engine's REST API requires a login. Without these the backend,
  // its external-task worker and the AI assistant would all fail later, in the
  // background, so a deploy without them must not start.
  if (!process.env.OPERATON_USERNAME && config.nodeEnv === 'production') {
    errors.push('OPERATON_USERNAME is required in production');
  }
  if (!process.env.OPERATON_PASSWORD && config.nodeEnv === 'production') {
    errors.push('OPERATON_PASSWORD is required in production');
  }

  if (!config.anthropic.apiKey) {
    errors.push('ANTHROPIC_API_KEY is required');
  } else if (config.nodeEnv === 'production' && isPlaceholder(config.anthropic.apiKey)) {
    errors.push('ANTHROPIC_API_KEY is still a placeholder in production');
  }

  // The stub model is a test fixture. Production users would see it in the
  // model list, so a production backend refuses to start with it on.
  if (config.llmStub.enabled && config.deploymentEnv === 'production') {
    errors.push('LLM_STUB_ENABLED must not be set in production');
  }

  // Only when live signing is switched on. Unconditional requirements here
  // would break every test: validateConfig() runs on import with no test skip.
  if (!config.validsign.stubMode) {
    if (!config.validsign.apiKey) {
      errors.push('VALIDSIGN_API_KEY is required when VALIDSIGN_STUB_MODE=false');
    }
    if (!config.validsign.callbackSecret) {
      errors.push('VALIDSIGN_CALLBACK_SECRET is required when VALIDSIGN_STUB_MODE=false');
    }
    if (!config.validsign.liveTiers.includes(config.deploymentEnv)) {
      errors.push(
        `DEPLOYMENT_ENV="${config.deploymentEnv}" is not in VALIDSIGN_LIVE_TIERS — ` +
          'refusing to start with live signing enabled on an unlisted tier'
      );
    }
  }

  // Live eDOCS needs the service account (machine callers, archiving) and the
  // Entra client (refreshing a person's brokered ID token). Stub mode needs neither,
  // so tests and local development keep starting with no eDOCS settings at all.
  if (!config.edocs.stubMode) {
    if (!config.edocs.userId) errors.push('EDOCS_USER_ID is required when EDOCS_STUB_MODE=false');
    if (!config.edocs.password)
      errors.push('EDOCS_PASSWORD is required when EDOCS_STUB_MODE=false');
    if (!config.entra.tenantId)
      errors.push('ENTRA_TENANT_ID is required when EDOCS_STUB_MODE=false');
    if (!config.entra.clientId)
      errors.push('ENTRA_CLIENT_ID is required when EDOCS_STUB_MODE=false');
    if (!config.entra.clientSecret) {
      errors.push('ENTRA_CLIENT_SECRET is required when EDOCS_STUB_MODE=false');
    }
  }

  // A person must never silently act as the service account on production.
  if (config.edocs.allowServiceFallback && config.deploymentEnv === 'production') {
    errors.push('EDOCS_ALLOW_SERVICE_FALLBACK=true is refused when DEPLOYMENT_ENV=production');
  }

  if (errors.length > 0) {
    throw new Error(`Configuration validation failed:\n${errors.join('\n')}`);
  }
}

// Run validation on import
validateConfig();

export default config;
