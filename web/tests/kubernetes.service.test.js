const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.MFA_ENCRYPTION_KEY =
  process.env.MFA_ENCRYPTION_KEY ||
  Buffer.alloc(32, 7).toString('base64');

const kubernetes = require('../src/services/kubernetes.service');

const SESSION_ID = '3f2b7c1e-8a4d-4e6f-9b0a-1c2d3e4f5a6b';
const NAMESPACE = `ws-${SESSION_ID}`;

/**
 * Faux serveur d'API Kubernetes : enregistre les requetes recues et
 * repond avec les statuts programmes (201 par defaut).
 */
async function startFakeApi(responder = () => null) {
  const calls = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const call = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body: raw ? JSON.parse(raw) : null,
      };
      calls.push(call);

      const answer = responder(call) || {
        status: req.method === 'POST' ? 201 : 200,
        body: {},
      };

      res.writeHead(answer.status, {
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify(answer.body || {}));
    });
  });

  await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', resolve)
  );

  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    calls,
    apiUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function clientFor(api, overrides = {}) {
  return kubernetes.createClient({
    apiUrl: api.apiUrl,
    token: 'test-token',
    ollamaUrl: 'http://192.168.1.50:11434',
    ollamaCidr: '192.168.1.50/32',
    ollamaPort: 11434,
    prydenaNamespace: 'prydena',
    clusterDomain: 'cluster.local',
    ...overrides,
  });
}

const workspaceSpec = {
  secrets: {
    WEBUI_SECRET_KEY: 'secret-key',
    WEBUI_ADMIN_NAME: 'Admin',
    WEBUI_ADMIN_EMAIL: 'admin@prydena.local',
    WEBUI_ADMIN_PASSWORD: 'motdepasse-long',
  },
  defaultModel: 'qwen2.5:0.5b',
  webuiUrl: '',
};

test('namespaceForSession accepte un UUID et refuse le reste', () => {
  assert.equal(
    kubernetes.namespaceForSession(SESSION_ID.toUpperCase()),
    NAMESPACE
  );

  for (const invalid of [
    '',
    null,
    '../kube-system',
    'default',
    `${SESSION_ID}/../x`,
  ]) {
    assert.throws(() => kubernetes.namespaceForSession(invalid));
  }

  assert.equal(
    kubernetes.sessionIdFromNamespace(NAMESPACE),
    SESSION_ID
  );
  assert.equal(
    kubernetes.sessionIdFromNamespace('kube-system'),
    null
  );
});

test('createWorkspace cree namespace puis ressources, avec le jeton', async () => {
  const api = await startFakeApi();

  try {
    const result = await clientFor(api).createWorkspace(
      SESSION_ID,
      workspaceSpec
    );

    assert.equal(result.namespace, NAMESPACE);
    assert.equal(
      result.serviceUrl,
      `http://openwebui.${NAMESPACE}.svc.cluster.local:8080`
    );

    assert.deepEqual(
      api.calls.map((call) => `${call.method} ${call.url}`),
      [
        'POST /api/v1/namespaces',
        `POST /api/v1/namespaces/${NAMESPACE}/resourcequotas`,
        `POST /api/v1/namespaces/${NAMESPACE}/secrets`,
        `POST /apis/networking.k8s.io/v1/namespaces/${NAMESPACE}/networkpolicies`,
        `POST /api/v1/namespaces/${NAMESPACE}/services`,
        `POST /apis/apps/v1/namespaces/${NAMESPACE}/deployments`,
      ]
    );

    for (const call of api.calls) {
      assert.equal(call.authorization, 'Bearer test-token');
    }
  } finally {
    await api.close();
  }
});

test('createWorkspace tolere 409 (ressource deja creee)', async () => {
  const api = await startFakeApi((call) =>
    call.url === '/api/v1/namespaces'
      ? { status: 409, body: { message: 'exists' } }
      : null
  );

  try {
    await clientFor(api).createWorkspace(SESSION_ID, workspaceSpec);
    assert.equal(api.calls.length, 6);
  } finally {
    await api.close();
  }
});

test('createWorkspace echoue clairement sur un refus de l API', async () => {
  const api = await startFakeApi((call) =>
    call.url.endsWith('/resourcequotas')
      ? { status: 403, body: { message: 'forbidden' } }
      : null
  );

  try {
    await assert.rejects(
      clientFor(api).createWorkspace(SESSION_ID, workspaceSpec),
      (error) =>
        error.statusCode === 403 && /forbidden/.test(error.message)
    );
  } finally {
    await api.close();
  }
});

test('createWorkspace exige un CIDR Ollama', async () => {
  const api = await startFakeApi();

  try {
    await assert.rejects(
      clientFor(api, { ollamaCidr: '' }).createWorkspace(
        SESSION_ID,
        workspaceSpec
      ),
      /PRYDENA_OLLAMA_CIDR/
    );
    assert.equal(api.calls.length, 0);
  } finally {
    await api.close();
  }
});

test('NetworkPolicy : entree = namespace Prydena, sortie = DNS + Ollama', () => {
  const policy = kubernetes.buildNetworkPolicy(SESSION_ID, {
    prydenaNamespace: 'prydena',
    ollamaCidr: '192.168.1.50/32',
    ollamaPort: 11434,
  });

  assert.deepEqual(policy.spec.policyTypes, ['Ingress', 'Egress']);
  assert.deepEqual(policy.spec.podSelector, {});

  assert.equal(policy.spec.ingress.length, 1);
  assert.deepEqual(
    policy.spec.ingress[0].from[0].namespaceSelector.matchLabels,
    { 'kubernetes.io/metadata.name': 'prydena' }
  );

  assert.equal(policy.spec.egress.length, 2);
  assert.deepEqual(policy.spec.egress[1], {
    to: [{ ipBlock: { cidr: '192.168.1.50/32' } }],
    ports: [{ protocol: 'TCP', port: 11434 }],
  });
});

test('Deployment OpenWebUI durci et secrets hors du manifeste', () => {
  const deployment = kubernetes.buildDeployment(SESSION_ID, {
    image: 'ghcr.io/open-webui/open-webui:v0.8.12',
    ollamaUrl: 'http://192.168.1.50:11434',
    cpuRequest: '250m',
    cpuLimit: '2',
    memoryRequest: '768Mi',
    memoryLimit: '3Gi',
    dataSizeLimit: '2Gi',
    defaultModel: 'qwen2.5:0.5b',
  });

  const pod = deployment.spec.template.spec;
  const container = pod.containers[0];

  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(container.securityContext.allowPrivilegeEscalation, false);
  assert.deepEqual(container.securityContext.capabilities.drop, ['ALL']);
  assert.deepEqual(container.envFrom, [
    { secretRef: { name: 'openwebui-env' } },
  ]);
  assert.ok(container.resources.limits.memory);

  const serialized = JSON.stringify(deployment);
  assert.ok(!serialized.includes('WEBUI_ADMIN_PASSWORD'));
  assert.ok(!serialized.includes('WEBUI_SECRET_KEY'));
});

test('destroyWorkspace supprime le namespace, 404 = deja absent', async () => {
  const api = await startFakeApi((call) =>
    call.method === 'DELETE'
      ? { status: 404, body: { message: 'not found' } }
      : null
  );

  try {
    const result = await clientFor(api).destroyWorkspace(SESSION_ID);

    assert.deepEqual(result, {
      namespace: NAMESPACE,
      alreadyAbsent: true,
    });
    assert.deepEqual(
      api.calls.map((call) => `${call.method} ${call.url}`),
      [`DELETE /api/v1/namespaces/${NAMESPACE}`]
    );
  } finally {
    await api.close();
  }

  const okApi = await startFakeApi((call) =>
    call.method === 'DELETE' ? { status: 200, body: {} } : null
  );

  try {
    const result = await clientFor(okApi).destroyWorkspace(SESSION_ID);
    assert.equal(result.alreadyAbsent, false);
  } finally {
    await okApi.close();
  }
});

test('destroyWorkspace remonte les vraies erreurs', async () => {
  const api = await startFakeApi(() => ({
    status: 500,
    body: { message: 'boom' },
  }));

  try {
    await assert.rejects(
      clientFor(api).destroyWorkspace(SESSION_ID),
      /boom/
    );
  } finally {
    await api.close();
  }
});

test('isDeploymentReady lit readyReplicas', async () => {
  let status = { readyReplicas: 0 };
  let httpStatus = 200;

  const api = await startFakeApi(() => ({
    status: httpStatus,
    body: { status },
  }));

  try {
    const client = clientFor(api);

    assert.equal(await client.isDeploymentReady(SESSION_ID), false);

    status = { readyReplicas: 1 };
    assert.equal(await client.isDeploymentReady(SESSION_ID), true);

    httpStatus = 404;
    assert.equal(await client.isDeploymentReady(SESSION_ID), false);

    assert.equal(
      api.calls[0].url,
      `/apis/apps/v1/namespaces/${NAMESPACE}/deployments/openwebui`
    );
  } finally {
    await api.close();
  }
});

test('listManagedSessionIds ignore les namespaces non Prydena', async () => {
  const api = await startFakeApi(() => ({
    status: 200,
    body: {
      items: [
        { metadata: { name: NAMESPACE } },
        { metadata: { name: 'kube-system' } },
        { metadata: { name: 'ws-pas-un-uuid' } },
      ],
    },
  }));

  try {
    const ids = await clientFor(api).listManagedSessionIds();

    assert.deepEqual(ids, [SESSION_ID]);
    assert.match(
      api.calls[0].url,
      /labelSelector=app\.kubernetes\.io%2Fmanaged-by%3Dprydena/
    );
  } finally {
    await api.close();
  }
});

test('checkOllama verifie la disponibilite et le modele', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'qwen2.5:0.5b' }] }));
  });

  await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', resolve)
  );

  const url = `http://127.0.0.1:${server.address().port}`;

  try {
    await kubernetes.checkOllama(url);
    await kubernetes.checkOllama(url, 'qwen2.5:0.5b');
    await assert.rejects(
      kubernetes.checkOllama(url, 'llama3.2:1b'),
      /absent/
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  await assert.rejects(kubernetes.checkOllama(url, null, 500));
});
