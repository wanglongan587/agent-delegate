/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment:
        'Production modules must form a strict DAG (SCC = 1). Break cycles by extracting pure types/policies into domain/ or inverting dependencies via ports/.',
      from: {
        pathNot: '\\.(test|spec)\\.[cm]?[jt]sx?$|test-fixture|test-harness|^packages/test-kit/',
      },
      to: {
        circular: true,
        pathNot: '\\.(test|spec)\\.[cm]?[jt]sx?$|test-fixture|test-harness|^packages/test-kit/',
      },
    },
    {
      name: 'no-prod-to-test-or-testkit',
      severity: 'error',
      comment:
        'Production code must never import *.test.*, *test-fixture*, *test-harness*, or packages/test-kit.',
      from: {
        path: '^packages/[^/]+/src/',
        pathNot: '\\.(test|spec)\\.[cm]?[jt]sx?$|test-fixture|test-harness|^packages/test-kit/',
      },
      to: {
        path: '\\.(test|spec)\\.[cm]?[jt]sx?$|test-fixture|test-harness|^packages/test-kit/|^tests/',
      },
    },
    {
      name: 'contracts-no-upper-packages',
      severity: 'error',
      comment:
        'Isomorphic contract package (packages/contracts) must not depend on daemon, web, desktop, test-kit, drivers, or workspace-git.',
      from: {
        path: '^packages/contracts/src/',
        pathNot: '\\.(test|spec)\\.[cm]?[jt]sx?$',
      },
      to: {
        path: '^packages/(daemon|web|desktop|test-kit|drivers|workspace-git)/',
      },
    },
    {
      name: 'contracts-no-node-builtins',
      severity: 'error',
      comment:
        'Isomorphic contract package (packages/contracts) must not depend on Node.js built-in modules.',
      from: {
        path: '^packages/contracts/src/',
        pathNot: '\\.(test|spec)\\.[cm]?[jt]sx?$',
      },
      to: {
        dependencyTypes: ['core'],
      },
    },
    {
      name: 'no-cross-package-deep-import',
      severity: 'error',
      comment:
        'Cross-package imports must go through package public exports (@agent-delegate/<pkg>), never relative paths across packages/*/src/.',
      from: {
        path: '^packages/([^/]+)/src/',
      },
      to: {
        path: '^packages/([^/]+)/src/',
        pathNot: '^packages/$1/src/',
      },
    },
    {
      name: 'daemon-domain-pure-zero-io',
      severity: 'error',
      comment:
        'daemon/src/domain/ must remain 100% pure (zero Node I/O, zero ports/application/adapters/transport/composition/cli imports).',
      from: {
        path: '^packages/daemon/src/domain/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        path: '^packages/daemon/src/(ports|application|adapters|transport|composition|cli|config|security)/',
      },
    },
    {
      name: 'daemon-domain-no-node-io',
      severity: 'error',
      comment:
        'daemon/src/domain/ must never import Node I/O built-ins (fs, fs/promises, child_process, http, https, net, sqlite, tls, dgram).',
      from: {
        path: '^packages/daemon/src/domain/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        dependencyTypes: ['core'],
        path: '^(?:node:)?(?:fs|fs/promises|child_process|http|https|net|sqlite|tls|dgram)(?:/|$)',
      },
    },
    {
      name: 'daemon-ports-direction',
      severity: 'error',
      comment:
        'daemon/src/ports/ may only depend on domain/ and @agent-delegate/contracts (never application, adapters, transport, composition, or cli).',
      from: {
        path: '^packages/daemon/src/ports/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        path: '^packages/daemon/src/(application|adapters|transport|composition|cli)/',
      },
    },
    {
      name: 'daemon-ports-no-node-io',
      severity: 'error',
      comment:
        'daemon/src/ports/ must stay free of Node I/O and HTTP transport built-ins (fs, fs/promises, child_process, http, https, net, sqlite, tls, dgram).',
      from: {
        path: '^packages/daemon/src/ports/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        dependencyTypes: ['core'],
        path: '^(?:node:)?(?:fs|fs/promises|child_process|http|https|net|sqlite|tls|dgram)(?:/|$)',
      },
    },
    {
      name: 'daemon-application-direction',
      severity: 'error',
      comment:
        'daemon/src/application/ may only depend on domain/, ports/, and contracts (never adapters, transport, composition, or cli).',
      from: {
        path: '^packages/daemon/src/application/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        path: '^packages/daemon/src/(adapters|transport|composition|cli)/',
      },
    },
    {
      name: 'daemon-application-no-node-io',
      severity: 'error',
      comment:
        'daemon/src/application/ must never import Node I/O built-ins (fs, fs/promises, child_process, http, https, net, sqlite, tls, dgram). Inject ports/local-fs, ports/host-probe, or ports/worktree instead.',
      from: {
        path: '^packages/daemon/src/application/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        dependencyTypes: ['core'],
        path: '^(?:node:)?(?:fs|fs/promises|child_process|http|https|net|sqlite|tls|dgram)(?:/|$)',
      },
    },
    {
      name: 'daemon-application-no-process-config',
      severity: 'error',
      comment:
        'daemon/src/application/ must never import subprocess-spawning config helpers (probe-runner, process-tree-stopper, win32-spawn). Inject ports/host-probe instead.',
      from: {
        path: '^packages/daemon/src/application/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        path: '^packages/daemon/src/config/(?:probe-runner|process-tree-stopper|win32-spawn)(?:\\.|$)',
      },
    },
    {
      name: 'daemon-adapters-no-lateral-or-upward',
      severity: 'error',
      comment:
        'daemon/src/adapters/<adapter>/ must not depend on sibling adapters, application, transport, composition, or cli.',
      from: {
        path: '^packages/daemon/src/adapters/([^/]+)/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        path: '^packages/daemon/src/(application|transport|composition|cli|adapters/(?!$1/))',
      },
    },
    {
      name: 'daemon-transport-direction',
      severity: 'error',
      comment:
        'daemon/src/transport/ may depend on application/, ports/, domain/, and contracts, never directly on adapters/, composition/, or cli/.',
      from: {
        path: '^packages/daemon/src/transport/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        path: '^packages/daemon/src/(adapters|composition|cli)/',
      },
    },
    {
      name: 'daemon-composition-no-cli',
      severity: 'error',
      comment:
        'daemon/src/composition/ must never reverse-import daemon/src/cli/. Move shared client utilities into config/ or ports/.',
      from: {
        path: '^packages/daemon/src/composition/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        path: '^packages/daemon/src/cli/',
      },
    },
    {
      name: 'daemon-cli-direction',
      severity: 'error',
      comment:
        'daemon/src/cli/ must stay a thin contract client (only daemon serve invokes composition/); never import adapters/, transport/, or application/ directly.',
      from: {
        path: '^packages/daemon/src/cli/',
        pathNot: '\\.(test|spec)\\.ts$',
      },
      to: {
        path: '^packages/daemon/src/(adapters|transport|application)/',
      },
    },
    {
      name: 'daemon-no-reverse-into-server-or-transport',
      severity: 'error',
      comment:
        'Business, driver, doctor, routing, group, and planner modules must never reverse-import HTTP/WS transport (server/ or transport/). Move shared utilities to domain/ or services to application/.',
      from: {
        path: '^packages/daemon/src/(domain|ports|application|adapters|config)/',
        pathNot: '\\.(test|spec)\\.ts$|test-fixture|test-harness',
      },
      to: {
        path: '^packages/daemon/src/transport/',
        pathNot: '\\.(test|spec)\\.ts$|test-fixture|test-harness',
      },
    },
    {
      name: 'web-shared-no-upward-import',
      severity: 'error',
      comment: 'packages/web/src/client/shared/ must never import from features/ or app/.',
      from: {
        path: '^packages/web/src/client/shared/',
        pathNot: '\\.(test|spec)\\.[jt]sx?$',
      },
      to: {
        path: '^packages/web/src/client/(features|app)/',
      },
    },
    {
      name: 'web-features-no-app-import',
      severity: 'error',
      comment: 'packages/web/src/client/features/ must never import upward from client/app/.',
      from: {
        path: '^packages/web/src/client/features/',
        pathNot: '\\.(test|spec)\\.[jt]sx?$',
      },
      to: {
        path: '^packages/web/src/client/app/',
      },
    },
    {
      name: 'web-no-reverse-into-components',
      severity: 'error',
      comment:
        'Lower-level web stores, hooks, and lib utilities must never reverse-import UI components.',
      from: {
        path: '^packages/web/src/client/(lib|stores|hooks|shared)/',
        pathNot: '\\.(test|spec)\\.[jt]sx?$',
      },
      to: {
        path: '^packages/web/src/client/(components|features|app)/',
        pathNot: '\\.(test|spec)\\.[jt]sx?$',
      },
    },
  ],
  options: {
    doNotFollow: {
      path: 'node_modules|dist|dist-test|target|staging',
    },
    exclude: {
      path: '(^|/)(node_modules|dist|dist-test|target|staging)(/|$)|\\.d\\.ts$',
    },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'types', 'default'],
      extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.json'],
      extensionAlias: {
        '.js': ['.ts', '.tsx', '.mts', '.mjs', '.js'],
        '.jsx': ['.tsx', '.jsx'],
        '.mjs': ['.mts', '.mjs'],
      },
    },
  },
};
