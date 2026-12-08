const path = require('path');
const { spawnSync } = require('child_process');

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

function resolveTerraformBinary() {
  const configuredBinary = (
    process.env.TERRAFORM_BIN || ''
  ).trim();

  if (configuredBinary) {
    return configuredBinary;
  }

  const candidates = [
    'terraform',
    'terraform.exe',
  ];

  for (const candidate of candidates) {
    try {
      const result = spawnSync(
        candidate,
        ['version'],
        {
          shell: false,
          stdio: 'ignore',
        }
      );

      if (result.status === 0) {
        return candidate;
      }
    } catch (_) {
      // Le candidat suivant sera testé.
    }
  }

  return null;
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

const terraformDirectory = path.resolve(
  __dirname,
  '..',
  '..',
  'terraform'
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

  terraform: {
    binary: resolveTerraformBinary(),
    directory: terraformDirectory,
  },

  stateFile: path.join(
    terraformDirectory,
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

  openstack: {
    authType: (
      process.env.OS_AUTH_TYPE ||
      'v3applicationcredential'
    ).trim(),

    authUrl: (
      process.env.OS_AUTH_URL ||
      'https://api.pub1.infomaniak.cloud/identity/v3'
    ).trim(),

    applicationCredentialId: (
      process.env.OS_APPLICATION_CREDENTIAL_ID ||
      ''
    ).trim(),

    applicationCredentialSecret: (
      process.env.OS_APPLICATION_CREDENTIAL_SECRET ||
      ''
    ).trim(),

    identityApiVersion: (
      process.env.OS_IDENTITY_API_VERSION ||
      '3'
    ).trim(),

    interface: (
      process.env.OS_INTERFACE ||
      'public'
    ).trim(),

    region: (
      process.env.OS_REGION_NAME ||
      'dc4-a'
    ).trim(),
  },

  workerPki: {
    opensslBinary: (
      process.env.PRYDENA_OPENSSL_BIN ||
      'openssl'
    ).trim(),

    serverCaKeyPath: (
      process.env.PRYDENA_WORKER_SERVER_CA_KEY ||
      ''
    ).trim(),

    serverCaCertPath: (
      process.env.PRYDENA_WORKER_SERVER_CA_CERT ||
      ''
    ).trim(),

    clientCaCertPath: (
      process.env.PRYDENA_BACKEND_CLIENT_CA_CERT ||
      ''
    ).trim(),

    backendClientCertPath: (
      process.env.PRYDENA_BACKEND_CLIENT_CERT ||
      ''
    ).trim(),

    backendClientKeyPath: (
      process.env.PRYDENA_BACKEND_CLIENT_KEY ||
      ''
    ).trim(),
  },
  workspace: {
    // Profil GPU golden Prydena.
    instanceType: (
      process.env.PRYDENA_GPU_FLAVOR ||
      'nvl4-a16-ram32-disk80-perf2'
    ).trim(),

    // Choix logique envoyé à Terraform.
    aiChoice: (
      process.env.PRYDENA_AI_CHOICE ||
      'qwen-mini'
    ).trim(),

    // Modèle Ollama CPU réel.
    ollamaModel: (
      process.env.PRYDENA_OLLAMA_MODEL ||
      'qwen2.5:0.5b'
    ).trim(),

    imageName: (
      process.env.PRYDENA_IMAGE_NAME ||
      'prydena-gpu-golden-final-2026-09-15'
    ).trim(),

    networkName: (
      process.env.PRYDENA_NETWORK_NAME ||
      'ext-net1'
    ).trim(),

    rootVolumeSizeGb: parseBoundedInteger(
      process.env.PRYDENA_ROOT_VOLUME_GB,
      'PRYDENA_ROOT_VOLUME_GB',
      30,
      500,
      80
    ),

    allowedCidr: (
      process.env.TF_VAR_allowed_cidr ||
      ''
    ).trim(),

    sshKeypairName: (
      process.env.PRYDENA_SSH_KEYPAIR_NAME ||
      ''
    ).trim(),

    sshAdminCidr: (
      process.env.PRYDENA_SSH_ADMIN_CIDR ||
      ''
    ).trim(),

    owuiEmail: readEnv(
      'PRYDENA_OWUI_EMAIL',
      'admin@prydena.local'
    ),
  },
};

module.exports = config;
