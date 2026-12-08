// Demo add-on objects for the E2E run (and the website screenshots): minimal CRDs with the real cert-manager, Argo Rollouts,
// Gateway API and KEDA groups, objects with controller-style status, and a Prometheus stand-in that serves Istio metrics.
// Everything lives in the k8sc-addons namespace or in CRDs labelled k8sc-test=e2e, and is removed by unseed().
// Needs kubectl on PATH; without it, seeding is skipped and the views show their empty states.
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';

const NS = 'k8sc-addons';
const CRDS = [
  ['cert-manager.io', 'v1', 'Certificate', 'certificates', 'Namespaced'],
  ['cert-manager.io', 'v1', 'Issuer', 'issuers', 'Namespaced'],
  ['cert-manager.io', 'v1', 'ClusterIssuer', 'clusterissuers', 'Cluster'],
  ['argoproj.io', 'v1alpha1', 'Rollout', 'rollouts', 'Namespaced'],
  ['gateway.networking.k8s.io', 'v1', 'GatewayClass', 'gatewayclasses', 'Cluster'],
  ['gateway.networking.k8s.io', 'v1', 'Gateway', 'gateways', 'Namespaced'],
  ['gateway.networking.k8s.io', 'v1', 'HTTPRoute', 'httproutes', 'Namespaced'],
  ['keda.sh', 'v1alpha1', 'ScaledObject', 'scaledobjects', 'Namespaced'],
  ['keda.sh', 'v1alpha1', 'TriggerAuthentication', 'triggerauthentications', 'Namespaced'],
];

const crdDoc = ([group, version, kind, plural, scope]) => ({
  apiVersion: 'apiextensions.k8s.io/v1',
  kind: 'CustomResourceDefinition',
  metadata: {
    name: `${plural}.${group}`,
    labels: { 'k8sc-test': 'e2e' },
    annotations: group.endsWith('.k8s.io') ? { 'api-approved.kubernetes.io': 'https://github.com/kubernetes-sigs/gateway-api/pull/2466', 'gateway.networking.k8s.io/bundle-version': 'v1.2.1', 'gateway.networking.k8s.io/channel': 'standard' } : {},
  },
  spec: {
    group,
    scope,
    names: { kind, plural, singular: kind.toLowerCase(), listKind: `${kind}List` },
    versions: [{ name: version, served: true, storage: true, subresources: { status: {} }, schema: { openAPIV3Schema: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true } } }],
  },
});

const vec = (rows) => JSON.stringify({ status: 'success', data: { resultType: 'vector', result: rows.map(([s, d, v]) => ({ metric: { __name__: 'istio_requests_total', source_workload: s, source_workload_namespace: NS, destination_workload: d, destination_workload_namespace: NS }, value: [1764000000, String(v)] })) } });
// Request rates, 5xx rates and p95 latency (ms) per edge: cart → payments is failing, catalog → inventory is degraded.
const EDGES = [
  ['storefront', 'catalog', 42.5, 0, 38],
  ['storefront', 'cart', 18.2, 0, 52],
  ['cart', 'payments', 6.4, 0.58, 410],
  ['catalog', 'inventory', 21.7, 0.3, 95],
  ['payments', 'ledger', 3.1, 0, 21],
];
const empty = JSON.stringify({ status: 'success', data: { resultType: 'matrix', result: [] } });
// busybox httpd serves files only, so /api/v1/query is proxied to a CGI script that answers by query type.
const cgi = `#!/bin/sh
echo "Content-Type: application/json"
echo
case "$QUERY_STRING" in
  *response_code*) cat <<'J'
${vec(EDGES.filter((e) => e[3] > 0).map(([s, d, , err]) => [s, d, err]))}
J
  ;;
  *histogram_quantile*) cat <<'J'
${vec(EDGES.map(([s, d, , , p95]) => [s, d, p95]))}
J
  ;;
  *) cat <<'J'
${vec(EDGES.map(([s, d, rps]) => [s, d, rps]))}
J
  ;;
esac
`;

const objects = () => {
  const soon = new Date(Date.now() + 5 * 86400_000).toISOString();
  const later = new Date(Date.now() + 70 * 86400_000).toISOString();
  const items = [
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: NS } },
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'mesh-metrics', namespace: NS }, data: { q: cgi, query_range: empty, 'httpd.conf': 'P:/api/v1/query:http://127.0.0.1:9091/cgi-bin/q\n' } },
    {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'prometheus', namespace: NS },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: 'prometheus' } },
        template: {
          metadata: { labels: { app: 'prometheus' } },
          spec: {
            terminationGracePeriodSeconds: 1,
            containers: [
              {
                name: 'httpd',
                image: 'busybox:1.36',
                command: ['sh', '-c', 'httpd -p 127.0.0.1:9091 -h /www && exec httpd -f -p 9090 -h /www -c /www/httpd.conf'],
                ports: [{ containerPort: 9090, name: 'web' }],
                volumeMounts: [{ name: 'www', mountPath: '/www' }],
              },
            ],
            volumes: [{ name: 'www', configMap: { name: 'mesh-metrics', defaultMode: 0o755, items: [{ key: 'q', path: 'cgi-bin/q' }, { key: 'query_range', path: 'api/v1/query_range' }, { key: 'httpd.conf', path: 'httpd.conf' }] } }],
          },
        },
      },
    },
    { apiVersion: 'v1', kind: 'Service', metadata: { name: 'prometheus', namespace: NS, labels: { 'app.kubernetes.io/name': 'prometheus' } }, spec: { selector: { app: 'prometheus' }, ports: [{ name: 'web', port: 9090, targetPort: 'web' }] } },
    ...['storefront', 'storefront-canary', 'catalog'].map((n) => ({ apiVersion: 'v1', kind: 'Service', metadata: { name: n, namespace: NS }, spec: { selector: { app: n }, ports: [{ port: 80 }] } })),
    { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'order-worker', namespace: NS }, spec: { replicas: 0, selector: { matchLabels: { app: 'order-worker' } }, template: { metadata: { labels: { app: 'order-worker' } }, spec: { containers: [{ name: 'app', image: 'busybox:1.36', command: ['sleep', '3600'] }] } } } },
    { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'rabbitmq-conn', namespace: NS }, stringData: { host: 'amqp://demo' } },
    { apiVersion: 'cert-manager.io/v1', kind: 'ClusterIssuer', metadata: { name: 'letsencrypt' }, spec: { acme: { server: 'https://acme-v02.api.letsencrypt.org/directory', solvers: [{ http01: { ingress: {} } }] } } },
    { apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: { name: 'storefront-tls', namespace: NS }, spec: { secretName: 'storefront-tls', dnsNames: ['shop.example.test', 'www.example.test'], issuerRef: { name: 'letsencrypt', kind: 'ClusterIssuer' } } },
    { apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: { name: 'api-tls', namespace: NS }, spec: { secretName: 'api-tls', dnsNames: ['api.example.test'], issuerRef: { name: 'letsencrypt', kind: 'ClusterIssuer' } } },
    { apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: { name: 'admin-tls', namespace: NS }, spec: { secretName: 'admin-tls', dnsNames: ['admin.example.test'], issuerRef: { name: 'internal-ca', kind: 'Issuer' } } },
    { apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout', metadata: { name: 'storefront', namespace: NS }, spec: { replicas: 4, template: { spec: { containers: [{ name: 'web', image: 'registry.example.test/storefront:2.4.0' }] } }, strategy: { canary: { canaryService: 'storefront-canary', stableService: 'storefront', steps: [{ setWeight: 20 }, { pause: {} }, { setWeight: 50 }, { pause: { duration: '10m' } }, { setWeight: 80 }] } } } },
    { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'GatewayClass', metadata: { name: 'demo-gateway' }, spec: { controllerName: 'example.test/gateway-controller' } },
    { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'Gateway', metadata: { name: 'public', namespace: NS }, spec: { gatewayClassName: 'demo-gateway', listeners: [{ name: 'https', protocol: 'HTTPS', port: 443, hostname: '*.example.test' }, { name: 'http', protocol: 'HTTP', port: 80 }] } },
    { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'HTTPRoute', metadata: { name: 'storefront', namespace: NS }, spec: { parentRefs: [{ name: 'public', sectionName: 'https' }], hostnames: ['shop.example.test'], rules: [{ backendRefs: [{ name: 'storefront', port: 80, weight: 80 }, { name: 'storefront-canary', port: 80, weight: 20 }] }] } },
    { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'HTTPRoute', metadata: { name: 'catalog-api', namespace: NS }, spec: { parentRefs: [{ name: 'public', sectionName: 'https' }], hostnames: ['api.example.test'], rules: [{ backendRefs: [{ name: 'catalog', port: 80 }, { name: 'search', port: 80 }] }] } },
    { apiVersion: 'keda.sh/v1alpha1', kind: 'ScaledObject', metadata: { name: 'order-worker', namespace: NS }, spec: { scaleTargetRef: { name: 'order-worker' }, minReplicaCount: 0, maxReplicaCount: 30, triggers: [{ type: 'rabbitmq', metadata: { queueName: 'orders' }, authenticationRef: { name: 'rabbitmq' } }] } },
    { apiVersion: 'keda.sh/v1alpha1', kind: 'TriggerAuthentication', metadata: { name: 'rabbitmq', namespace: NS }, spec: { secretTargetRef: [{ parameter: 'host', name: 'rabbitmq-conn', key: 'host' }] } },
  ];
  return { items, soon, later };
};

const statuses = (soon, later) => [
  ['clusterissuer', 'letsencrypt', null, { conditions: [{ type: 'Ready', status: 'True', reason: 'ACMEAccountRegistered', message: 'The ACME account was registered' }] }],
  ['certificate', 'storefront-tls', NS, { conditions: [{ type: 'Ready', status: 'True', reason: 'Ready', message: 'Certificate is up to date and has not expired' }], notAfter: later, renewalTime: new Date(Date.parse(later) - 30 * 86400_000).toISOString(), revision: 3 }],
  ['certificate', 'api-tls', NS, { conditions: [{ type: 'Ready', status: 'True', reason: 'Ready' }], notAfter: soon }],
  ['rollout', 'storefront', NS, { phase: 'Paused', message: 'CanaryPauseStep', currentStepIndex: 1, pauseConditions: [{ reason: 'CanaryPauseStep', startTime: new Date().toISOString() }], replicas: 5, updatedReplicas: 1, readyReplicas: 5, availableReplicas: 5, stableRS: '7d9f8c6b5', currentPodHash: '5c8d7f9a1' }],
  ['gatewayclass', 'demo-gateway', null, { conditions: [{ type: 'Accepted', status: 'True', reason: 'Accepted' }] }],
  ['gateway', 'public', NS, { addresses: [{ type: 'IPAddress', value: '203.0.113.10' }], conditions: [{ type: 'Accepted', status: 'True' }, { type: 'Programmed', status: 'True' }], listeners: [{ name: 'https', attachedRoutes: 2, conditions: [{ type: 'Programmed', status: 'True' }] }, { name: 'http', attachedRoutes: 0, conditions: [{ type: 'Programmed', status: 'True' }] }] }],
  ['httproute', 'storefront', NS, { parents: [{ parentRef: { name: 'public', sectionName: 'https' }, controllerName: 'example.test/gateway-controller', conditions: [{ type: 'Accepted', status: 'True' }, { type: 'ResolvedRefs', status: 'True' }] }] }],
  ['httproute', 'catalog-api', NS, { parents: [{ parentRef: { name: 'public', sectionName: 'https' }, controllerName: 'example.test/gateway-controller', conditions: [{ type: 'Accepted', status: 'True' }, { type: 'ResolvedRefs', status: 'False', reason: 'BackendNotFound', message: 'Service search not found' }] }] }],
  ['scaledobject', 'order-worker', NS, { conditions: [{ type: 'Ready', status: 'True', reason: 'ScaledObjectReady' }, { type: 'Active', status: 'True', reason: 'ScalerActive' }], hpaName: 'keda-hpa-order-worker' }],
];

// Extra problems for the website pictures only (Issues and Upgrade Impact): an image that cannot be pulled, a Service
// without pods, a claim waiting for a storage class that does not exist, and a Helm release plus a manifest that use
// API versions removed in newer Kubernetes.
const demoProblems = () => {
  const rel = { name: 'legacy-metrics', namespace: NS, version: 3, chart: { metadata: { name: 'legacy-metrics', version: '0.9.2' } }, manifest: '---\napiVersion: policy/v1beta1\nkind: PodDisruptionBudget\nmetadata:\n  name: legacy-metrics\n---\napiVersion: autoscaling/v2beta2\nkind: HorizontalPodAutoscaler\nmetadata:\n  name: legacy-metrics\n' };
  const release = Buffer.from(gzipSync(Buffer.from(JSON.stringify(rel))).toString('base64')).toString('base64');
  return [
    { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'recommendations', namespace: NS }, spec: { replicas: 2, selector: { matchLabels: { app: 'recommendations' } }, template: { metadata: { labels: { app: 'recommendations' } }, spec: { containers: [{ name: 'app', image: 'registry.example.test/recommendations:3.1.0' }] } } } },
    { apiVersion: 'v1', kind: 'Service', metadata: { name: 'reviews', namespace: NS }, spec: { selector: { app: 'reviews' }, ports: [{ port: 80 }] } },
    { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'orders-db-data', namespace: NS }, spec: { accessModes: ['ReadWriteOnce'], storageClassName: 'fast-ssd', resources: { requests: { storage: '20Gi' } } } },
    {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'reporting', namespace: NS, annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"apiVersion":"extensions/v1beta1","kind":"Deployment","metadata":{"name":"reporting"}}' } },
      spec: { replicas: 0, selector: { matchLabels: { app: 'reporting' } }, template: { metadata: { labels: { app: 'reporting' } }, spec: { containers: [{ name: 'app', image: 'busybox:1.36', command: ['sleep', '3600'] }] } } },
    },
    { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'sh.helm.release.v1.legacy-metrics.v3', namespace: NS, labels: { owner: 'helm', name: 'legacy-metrics', status: 'deployed', version: '3' } }, type: 'helm.sh/release.v1', data: { release } },
  ];
};

function kubectl() {
  try {
    return execFileSync('sh', ['-c', 'command -v kubectl'], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

export function seedAddons(kubeconfig, { demoProblems: withProblems = false } = {}) {
  const k = kubectl();
  if (!k || !kubeconfig) return false;
  const run = (args, input) => execFileSync(k, ['--kubeconfig', kubeconfig, ...args], { input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60000 });
  run(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'List', items: CRDS.map(crdDoc) }));
  run(['wait', '--for=condition=Established', '--timeout=60s', ...CRDS.map(([g, , , p]) => `crd/${p}.${g}`)]);
  const { items, soon, later } = objects();
  const all = withProblems ? [...items, ...demoProblems()] : items;
  // Custom objects can only be created once their kinds are served: retry briefly.
  for (let i = 0; ; i++) {
    try {
      run(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'List', items: all }));
      break;
    } catch (err) {
      if (i > 10) throw err;
      execFileSync('sleep', ['1']);
    }
  }
  for (const [kind, name, ns, status] of statuses(soon, later)) run([...(ns ? ['-n', ns] : []), 'patch', kind, name, '--subresource=status', '--type=merge', '-p', JSON.stringify({ status })]);
  run(['-n', NS, 'rollout', 'status', 'deployment/prometheus', '--timeout=90s']);
  return true;
}

export function unseedAddons(kubeconfig) {
  const k = kubectl();
  if (!k || !kubeconfig) return;
  const run = (args) => {
    try {
      execFileSync(k, ['--kubeconfig', kubeconfig, ...args], { stdio: 'pipe', timeout: 120000 });
    } catch {
      // best effort
    }
  };
  run(['delete', 'crd', '-l', 'k8sc-test=e2e', '--ignore-not-found', '--wait=true']);
  run(['delete', 'namespace', NS, '--ignore-not-found', '--wait=false']);
}
