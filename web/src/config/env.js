const path = require('path');

require('dotenv').config({
  path: path.join(__dirname, '..', '..', '..', '.env'),
  quiet: true,
});

function parseBoundedInteger(
  value,
  name,
  minimum,
  maximum,
  fallback
) {
  const parsed =
    value === undefined || value === ''
      ? fallback
      : Number(value);

  if (
    !Number.isInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  ) {
    throw new Error(
      `${name} doit être un entier entre ${minimum} et ${maximum}.`
    );
  }

  return parsed;
}

function readEnv(primaryName, legacyName, fallback = '') {
  const primaryValue = process.env[primaryName];

  if (
    primaryValue !== undefined &&
    primaryValue !== ''
  ) {
    return primaryValue.trim();
  }

  if (legacyName) {
    const legacyValue = process.env[legacyName];

    if (
      legacyValue !== undefined &&
      legacyValue !== ''
    ) {
      return legacyValue.trim();
    }
  }

  return fallback;
}

function normalizeBaseUrl(value) {
  return value.trim().replace(/\/+$/, '');
}

function loadMfaEncryptionKey() {
  const raw = process.env.MFA_ENCRYPTION_KEY;

  if (!raw) {
    throw new Error(
      'MFA_ENCRYPTION_KEY est obligatoire et doit être un base64 de 32 octets.'
    );
  }

  let key;

  try {
    key = Buffer.from(raw, 'base64');
  } catch (_) {
    throw new Error(
      'MFA_ENCRYPTION_KEY doit être un base64 valide.'
    );
  }

  if (
    !/^[A-Za-z0-9+/]*={0,2}$/.test(raw) ||
    key.length !== 32
  ) {
    throw new Error(
      'MFA_ENCRYPTION_KEY doit être un base64 produisant exactement 32 octets.'
    );
  }

  return key;
}

const port = parseBoundedInteger(
  process.env.PORT,
  'PORT',
  1,
  65535,
  3001
);

const proxyPort = parseBoundedInteger(
  process.env.SESSION_PROXY_PORT,
  'SESSION_PROXY_PORT',
  1,
  65535,
  port + 1
);

// Dossier des donnees locales de l'application (fichier d'etat).
const dataDirectory = path.resolve(
  process.env.PRYDENA_DATA_DIR ||
    path.join(__dirname, '..', '..', 'data')
);

function deriveOllamaCidr(ollamaUrl, explicitCidr) {
  if (explicitCidr) {
    return explicitCidr;
  }

  try {
    const hostname = new URL(ollamaUrl).hostname;

    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
      return `${hostname}/32`;
    }
  } catch (_) {
    // URL invalide : validee plus tard au deploiement.
  }

  return '';
}

function deriveOllamaPort(ollamaUrl) {
  try {
    const url = new URL(ollamaUrl);
    return Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  } catch (_) {
    return 11434;
  }
}

const ollamaUrl = normalizeBaseUrl(
  readEnv(
    'PRYDENA_OLLAMA_URL',
    null,
    ''
  )
);

const adminToken = readEnv(
  'PRYDENA_ADMIN_TOKEN',
);

const allowedOrigins = new Set(
  readEnv(
    'PRYDENA_ALLOWED_ORIGINS',
    `http://localhost:${port},http://127.0.0.1:${port}`
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
);

const publicBaseUrl = normalizeBaseUrl(
  readEnv(
    'PRYDENA_PUBLIC_URL',
    null,
    `http://localhost:${port}`
  )
);

const proxyBaseUrl = normalizeBaseUrl(
  readEnv(
    'PRYDENA_PROXY_URL',
    null,
    `http://localhost:${proxyPort}`
  )
);

const config = {
  environment:
    process.env.NODE_ENV || 'development',

  port,

  proxyPort,

  publicBaseUrl,

  proxyBaseUrl,

  dataDirectory,

  stateFile: path.join(
    dataDirectory,
    '.prydena-state.json'
  ),

  admin: {
    token: adminToken,
    tokenEnabled: adminToken !== '',
  },

  cors: {
    allowedOrigins,
  },

 auth: {
  cookieName: (
    process.env.AUTH_COOKIE_NAME ||
    'prydena_session'
  ).trim(),

  cookieDomain: (
    process.env.AUTH_COOKIE_DOMAIN ||
    ''
  ).trim() || null,

  sessionDurationHours: parseBoundedInteger(
    process.env.AUTH_SESSION_HOURS,
    'AUTH_SESSION_HOURS',
    1,
    168,
    8
  ),

  secureCookies:
    process.env.NODE_ENV === 'production',
},

  mfa: {
    encryptionKey: loadMfaEncryptionKey(),

    issuer: (
      process.env.MFA_ISSUER ||
      'Prydena'
    ).trim(),

    challengeTtlSeconds: parseBoundedInteger(
      process.env.MFA_CHALLENGE_TTL_SECONDS,
      'MFA_CHALLENGE_TTL_SECONDS',
      60,
      900,
      300
    ),

    maxAttempts: parseBoundedInteger(
      process.env.MFA_MAX_ATTEMPTS,
      'MFA_MAX_ATTEMPTS',
      1,
      10,
      5
    ),
  },

  database: {
    url: (
      process.env.DATABASE_URL || ''
    ).trim(),

    ssl:
      (
        process.env.DATABASE_SSL || 'false'
      ).toLowerCase() === 'true',
  },

  kubernetes: {
    // Vide : l'API est deduite de KUBERNETES_SERVICE_HOST (pod dans le cluster).
    apiUrl: readEnv('PRYDENA_KUBE_API_URL'),

    // Vide : jeton du ServiceAccount monte dans le pod.
    token: readEnv('PRYDENA_KUBE_TOKEN'),

    tokenPath: readEnv(
      'PRYDENA_KUBE_TOKEN_PATH',
      null,
      '/var/run/secrets/kubernetes.io/serviceaccount/token'
    ),

    caPath: readEnv(
      'PRYDENA_KUBE_CA_PATH',
      null,
      '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt'
    ),

    // Namespace dans lequel tourne Prydena (autorise en entree des workspaces).
    prydenaNamespace: readEnv(
      'PRYDENA_NAMESPACE',
      null,
      'prydena'
    ),

    clusterDomain: readEnv(
      'PRYDENA_CLUSTER_DOMAIN',
      null,
      'cluster.local'
    ),

    requestTimeoutMs: parseBoundedInteger(
      process.env.PRYDENA_KUBE_TIMEOUT_MS,
      'PRYDENA_KUBE_TIMEOUT_MS',
      1000,
      120000,
      15000
    ),

    openWebUiImage: readEnv(
      'PRYDENA_OPENWEBUI_IMAGE',
      null,
      'ghcr.io/open-webui/open-webui:v0.8.12'
    ),

    ollamaUrl,
    ollamaCidr: deriveOllamaCidr(
      ollamaUrl,
      readEnv('PRYDENA_OLLAMA_CIDR')
    ),
    ollamaPort: deriveOllamaPort(ollamaUrl),

    cpuRequest: readEnv('PRYDENA_WS_CPU_REQUEST', null, '250m'),
    cpuLimit: readEnv('PRYDENA_WS_CPU_LIMIT', null, '2'),
    memoryRequest: readEnv('PRYDENA_WS_MEMORY_REQUEST', null, '768Mi'),
    memoryLimit: readEnv('PRYDENA_WS_MEMORY_LIMIT', null, '3Gi'),
    dataSizeLimit: readEnv('PRYDENA_WS_DATA_LIMIT', null, '2Gi'),
  },

  workspace: {
    // Etiquette de facturation / de profil d'une session.
    instanceType: readEnv(
      'PRYDENA_WORKSPACE_FLAVOR',
      null,
      'k8s-openwebui'
    ),

    // Choix logique du modele.
    aiChoice: readEnv(
      'PRYDENA_AI_CHOICE',
      null,
      'qwen-mini'
    ),

    // Modele Ollama attendu sur le PC local.
    ollamaModel: readEnv(
      'PRYDENA_OLLAMA_MODEL',
      null,
      'qwen2.5:0.5b'
    ),

    owuiEmail: readEnv(
      'PRYDENA_OWUI_EMAIL',
      null,
      'admin@prydena.local'
    ),
  },
};

module.exports = config;
