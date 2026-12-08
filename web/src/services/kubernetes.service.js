const fs = require('fs');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const config = require('../config/env');

const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by';
const MANAGED_BY_VALUE = 'prydena';
const SESSION_LABEL = 'prydena.io/session-id';
const NAMESPACE_PREFIX = 'ws-';
const OPENWEBUI_PORT = 8080;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Nom du namespace Kubernetes d'une session : ws-<uuid>.
 * Seul un UUID est accepte, ce qui evite toute injection dans un chemin d'API.
 */
function namespaceForSession(sessionId) {
  const normalized = String(sessionId || '').trim().toLowerCase();

  if (!UUID_PATTERN.test(normalized)) {
    throw new Error('Identifiant de session invalide pour Kubernetes.');
  }

  return `${NAMESPACE_PREFIX}${normalized}`;
}

function sessionIdFromNamespace(namespace) {
  if (
    typeof namespace !== 'string' ||
    !namespace.startsWith(NAMESPACE_PREFIX)
  ) {
    return null;
  }

  const candidate = namespace.slice(NAMESPACE_PREFIX.length);
  return UUID_PATTERN.test(candidate) ? candidate : null;
}

function commonLabels(sessionId) {
  return {
    [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
    'app.kubernetes.io/name': 'openwebui',
    [SESSION_LABEL]: sessionId,
  };
}

/* ------------------------------------------------------------------ */
/* Construction des manifestes                                         */
/* ------------------------------------------------------------------ */

function buildNamespace(sessionId, extraLabels = {}) {
  return {
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: {
      name: namespaceForSession(sessionId),
      labels: {
        ...commonLabels(sessionId),
        'pod-security.kubernetes.io/enforce': 'baseline',
        ...extraLabels,
      },
    },
  };
}

function buildSecret(sessionId, values) {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: 'openwebui-env',
      namespace: namespaceForSession(sessionId),
      labels: commonLabels(sessionId),
    },
    type: 'Opaque',
    stringData: values,
  };
}

function buildResourceQuota(sessionId, limits) {
  return {
    apiVersion: 'v1',
    kind: 'ResourceQuota',
    metadata: {
      name: 'workspace-quota',
      namespace: namespaceForSession(sessionId),
      labels: commonLabels(sessionId),
    },
    spec: {
      hard: {
        pods: '2',
        services: '2',
        'requests.cpu': limits.cpuLimit,
        'requests.memory': limits.memoryLimit,
        'limits.cpu': limits.cpuLimit,
        'limits.memory': limits.memoryLimit,
        'persistentvolumeclaims': '0',
        'services.loadbalancers': '0',
        'services.nodeports': '0',
      },
    },
  };
}

/**
 * Entree : uniquement le namespace de Prydena, sur le port OpenWebUI.
 * Sortie : DNS du cluster et Ollama (IP + port), rien d'autre.
 */
function buildNetworkPolicy(sessionId, options) {
  const egress = [
    {
      to: [
        {
          namespaceSelector: {
            matchLabels: {
              'kubernetes.io/metadata.name': 'kube-system',
            },
          },
        },
      ],
      ports: [
        { protocol: 'UDP', port: 53 },
        { protocol: 'TCP', port: 53 },
      ],
    },
  ];

  if (options.ollamaCidr) {
    egress.push({
      to: [{ ipBlock: { cidr: options.ollamaCidr } }],
      ports: [{ protocol: 'TCP', port: options.ollamaPort }],
    });
  }

  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: 'workspace-isolation',
      namespace: namespaceForSession(sessionId),
      labels: commonLabels(sessionId),
    },
    spec: {
      podSelector: {},
      policyTypes: ['Ingress', 'Egress'],
      ingress: [
        {
          from: [
            {
              namespaceSelector: {
                matchLabels: {
                  'kubernetes.io/metadata.name': options.prydenaNamespace,
                },
              },
            },
          ],
          ports: [{ protocol: 'TCP', port: OPENWEBUI_PORT }],
        },
      ],
      egress,
    },
  };
}

function buildService(sessionId) {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: 'openwebui',
      namespace: namespaceForSession(sessionId),
      labels: commonLabels(sessionId),
    },
    spec: {
      type: 'ClusterIP',
      selector: { 'app.kubernetes.io/name': 'openwebui' },
      ports: [
        {
          name: 'http',
          port: OPENWEBUI_PORT,
          targetPort: OPENWEBUI_PORT,
          protocol: 'TCP',
        },
      ],
    },
  };
}

function buildDeployment(sessionId, options) {
  const env = [
    { name: 'ENABLE_SIGNUP', value: 'false' },
    { name: 'ENABLE_PERSISTENT_CONFIG', value: 'false' },
    { name: 'ENABLE_WEBSOCKET_SUPPORT', value: 'true' },
    { name: 'OLLAMA_BASE_URL', value: options.ollamaUrl },
    { name: 'OLLAMA_BASE_URLS', value: options.ollamaUrl },
    { name: 'ENABLE_OPENAI_API', value: 'false' },
    { name: 'WEBUI_URL', value: options.webuiUrl || '' },
    { name: 'SCARF_NO_ANALYTICS', value: 'true' },
    { name: 'DO_NOT_TRACK', value: 'true' },
    { name: 'ANONYMIZED_TELEMETRY', value: 'false' },
  ];

  if (options.defaultModel) {
    env.push({ name: 'DEFAULT_MODELS', value: options.defaultModel });
  }

  for (const [name, value] of Object.entries(options.extraEnv || {})) {
    env.push({ name, value: String(value) });
  }

  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: 'openwebui',
      namespace: namespaceForSession(sessionId),
      labels: commonLabels(sessionId),
    },
    spec: {
      replicas: 1,
      strategy: { type: 'Recreate' },
      selector: {
        matchLabels: { 'app.kubernetes.io/name': 'openwebui' },
      },
      template: {
        metadata: { labels: commonLabels(sessionId) },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: {
            seccompProfile: { type: 'RuntimeDefault' },
          },
          containers: [
            {
              name: 'openwebui',
              image: options.image,
              imagePullPolicy: 'IfNotPresent',
              ports: [
                {
                  name: 'http',
                  containerPort: OPENWEBUI_PORT,
                  protocol: 'TCP',
                },
              ],
              env,
              envFrom: [{ secretRef: { name: 'openwebui-env' } }],
              resources: {
                requests: {
                  cpu: options.cpuRequest,
                  memory: options.memoryRequest,
                },
                limits: {
                  cpu: options.cpuLimit,
                  memory: options.memoryLimit,
                },
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ['ALL'] },
              },
              readinessProbe: {
                httpGet: { path: '/health', port: OPENWEBUI_PORT },
                periodSeconds: 5,
                timeoutSeconds: 3,
                failureThreshold: 3,
              },
              startupProbe: {
                httpGet: { path: '/health', port: OPENWEBUI_PORT },
                periodSeconds: 5,
                timeoutSeconds: 3,
                failureThreshold: 120,
              },
              volumeMounts: [
                { name: 'data', mountPath: '/app/backend/data' },
              ],
            },
          ],
          volumes: [
            {
              name: 'data',
              emptyDir: { sizeLimit: options.dataSizeLimit },
            },
          ],
        },
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/* Client de l'API Kubernetes                                          */
/* ------------------------------------------------------------------ */

function createClient(settings = {}) {
  const kube = { ...config.kubernetes, ...settings };

  function readToken() {
    if (kube.token) {
      return kube.token;
    }

    return fs.readFileSync(kube.tokenPath, 'utf8').trim();
  }

  function resolveApiUrl() {
    if (kube.apiUrl) {
      return kube.apiUrl.replace(/\/+$/, '');
    }

    const host = process.env.KUBERNETES_SERVICE_HOST;
    const port = process.env.KUBERNETES_SERVICE_PORT || '443';

    if (!host) {
      throw new Error(
        'API Kubernetes introuvable : Prydena doit tourner dans le cluster ' +
          '(ou definir PRYDENA_KUBE_API_URL et PRYDENA_KUBE_TOKEN).'
      );
    }

    const hostname = host.includes(':') ? `[${host}]` : host;
    return `https://${hostname}:${port}`;
  }

  function request(method, apiPath, body, options = {}) {
    return new Promise((resolve, reject) => {
      let target;
      let token;

      try {
        target = new URL(`${resolveApiUrl()}${apiPath}`);
        token = readToken();
      } catch (error) {
        reject(error);
        return;
      }

      const payload =
        body === undefined ? null : Buffer.from(JSON.stringify(body));

      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      };

      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      }

      const isHttps = target.protocol === 'https:';
      const requestOptions = { method, headers };

      if (isHttps) {
        if (kube.caPath && fs.existsSync(kube.caPath)) {
          requestOptions.ca = fs.readFileSync(kube.caPath);
        }
        requestOptions.minVersion = 'TLSv1.2';
      }

      const req = (isHttps ? https : http).request(
        target,
        requestOptions,
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed = null;

            if (text) {
              try {
                parsed = JSON.parse(text);
              } catch (_) {
                parsed = { raw: text };
              }
            }

            const status = res.statusCode || 0;
            const accepted = options.okStatuses || [200, 201, 202];

            if (accepted.includes(status)) {
              resolve({ status, body: parsed });
              return;
            }

            const detail =
              parsed?.message || parsed?.raw || `HTTP ${status}`;
            const error = new Error(
              `API Kubernetes ${method} ${apiPath} : ${String(detail).slice(0, 300)}`
            );
            error.statusCode = status;
            reject(error);
          });
        }
      );

      req.setTimeout(options.timeoutMs || kube.requestTimeoutMs, () => {
        req.destroy(new Error('timeout API Kubernetes'));
      });
      req.on('error', reject);

      if (payload) {
        req.write(payload);
      }

      req.end();
    });
  }

  async function createNamespaced(apiPath, manifest) {
    // 409 : la ressource existe deja (retry apres erreur reseau), on continue.
    await request('POST', apiPath, manifest, {
      okStatuses: [200, 201, 202, 409],
    });
  }

  /**
   * Cree le namespace d'une session et toutes ses ressources.
   * Aucune ressource n'est creee hors de ce namespace.
   */
  async function createWorkspace(sessionId, spec) {
    const namespace = namespaceForSession(sessionId);

    const settingsForWorkspace = {
      image: spec.image || kube.openWebUiImage,
      ollamaUrl: spec.ollamaUrl || kube.ollamaUrl,
      ollamaCidr: spec.ollamaCidr || kube.ollamaCidr,
      ollamaPort: spec.ollamaPort || kube.ollamaPort,
      prydenaNamespace: kube.prydenaNamespace,
      cpuRequest: kube.cpuRequest,
      cpuLimit: kube.cpuLimit,
      memoryRequest: kube.memoryRequest,
      memoryLimit: kube.memoryLimit,
      dataSizeLimit: kube.dataSizeLimit,
      defaultModel: spec.defaultModel,
      webuiUrl: spec.webuiUrl,
      extraEnv: spec.extraEnv,
    };

    if (!settingsForWorkspace.ollamaUrl) {
      throw new Error('PRYDENA_OLLAMA_URL est obligatoire.');
    }

    if (!settingsForWorkspace.ollamaCidr) {
      throw new Error(
        'Impossible de deduire le CIDR d Ollama : ' +
          'definir PRYDENA_OLLAMA_CIDR (ex. 192.168.1.50/32).'
      );
    }

    await createNamespaced('/api/v1/namespaces', buildNamespace(sessionId));

    const base = `/api/v1/namespaces/${namespace}`;

    await createNamespaced(
      `${base}/resourcequotas`,
      buildResourceQuota(sessionId, settingsForWorkspace)
    );
    await createNamespaced(
      `${base}/secrets`,
      buildSecret(sessionId, spec.secrets)
    );
    await createNamespaced(
      `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`,
      buildNetworkPolicy(sessionId, settingsForWorkspace)
    );
    await createNamespaced(
      `${base}/services`,
      buildService(sessionId)
    );
    await createNamespaced(
      `/apis/apps/v1/namespaces/${namespace}/deployments`,
      buildDeployment(sessionId, settingsForWorkspace)
    );

    return {
      namespace,
      serviceUrl: serviceUrlForSession(sessionId),
    };
  }

  /**
   * Detruit un workspace en supprimant son namespace.
   * Idempotent : un namespace deja absent n'est pas une erreur.
   */
  async function destroyWorkspace(sessionId) {
    const namespace = namespaceForSession(sessionId);

    const response = await request(
      'DELETE',
      `/api/v1/namespaces/${namespace}`,
      undefined,
      { okStatuses: [200, 202, 404] }
    );

    return { namespace, alreadyAbsent: response.status === 404 };
  }

  async function getNamespace(sessionId) {
    const response = await request(
      'GET',
      `/api/v1/namespaces/${namespaceForSession(sessionId)}`,
      undefined,
      { okStatuses: [200, 404] }
    );

    return response.status === 404 ? null : response.body;
  }

  /**
   * Un workspace est pret quand son Deployment a un pod pret.
   */
  async function isDeploymentReady(sessionId) {
    const namespace = namespaceForSession(sessionId);

    const response = await request(
      'GET',
      `/apis/apps/v1/namespaces/${namespace}/deployments/openwebui`,
      undefined,
      { okStatuses: [200, 404] }
    );

    if (response.status === 404) {
      return false;
    }

    const status = response.body?.status || {};
    return Number(status.readyReplicas || 0) >= 1;
  }

  /**
   * Retourne les identifiants de session ayant un namespace gere par Prydena.
   */
  async function listManagedSessionIds() {
    const selector = encodeURIComponent(
      `${MANAGED_BY_LABEL}=${MANAGED_BY_VALUE}`
    );

    const response = await request(
      'GET',
      `/api/v1/namespaces?labelSelector=${selector}`
    );

    return (response.body?.items || [])
      .map((item) => sessionIdFromNamespace(item?.metadata?.name))
      .filter(Boolean);
  }

  function serviceUrlForSession(sessionId) {
    return (
      `http://openwebui.${namespaceForSession(sessionId)}` +
      `.svc.${kube.clusterDomain}:${OPENWEBUI_PORT}`
    );
  }

  return {
    createWorkspace,
    destroyWorkspace,
    getNamespace,
    isDeploymentReady,
    listManagedSessionIds,
    serviceUrlForSession,
    request,
  };
}

/**
 * Verifie qu'Ollama repond et, si un modele est demande, qu'il est installe.
 */
function checkOllama(ollamaUrl, expectedModel = null, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let target;

    try {
      target = new URL('/api/tags', ollamaUrl);
    } catch (_) {
      reject(new Error('URL Ollama invalide.'));
      return;
    }

    const req = (target.protocol === 'https:' ? https : http).get(
      target,
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`Ollama HTTP ${res.statusCode}.`));
            return;
          }

          if (!expectedModel) {
            resolve();
            return;
          }

          try {
            const models = (
              JSON.parse(Buffer.concat(chunks).toString('utf8')).models || []
            ).map((model) => model.name || model.model);

            const wanted = expectedModel.includes(':')
              ? expectedModel
              : `${expectedModel}:latest`;

            if (models.includes(wanted)) {
              resolve();
            } else {
              reject(new Error(`Modele ${expectedModel} absent d'Ollama.`));
            }
          } catch (_) {
            reject(new Error('Reponse Ollama illisible.'));
          }
        });
      }
    );

    req.setTimeout(Math.max(1, timeoutMs), () => {
      req.destroy(new Error('Timeout Ollama.'));
    });
    req.on('error', reject);
  });
}

const defaultClient = createClient();

module.exports = {
  ...defaultClient,
  createClient,
  checkOllama,
  namespaceForSession,
  sessionIdFromNamespace,
  buildNamespace,
  buildSecret,
  buildResourceQuota,
  buildNetworkPolicy,
  buildService,
  buildDeployment,
};
