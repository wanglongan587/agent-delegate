import js from '@eslint/js';
import boundaries from 'eslint-plugin-boundaries';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dist-test/**',
      '**/coverage/**',
      '**/.cache/**',
      'packages/desktop/src-tauri/target/**',
      'packages/desktop/staging/**',
      'tooling/prototype/**',
      '.depcruise.cjs',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['packages/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts', '**/*.test.tsx', '**/*test-fixture*', '**/*test-harness*'],
    plugins: {
      boundaries,
    },
    settings: {
      'boundaries/elements': [
        { type: 'contracts', pattern: 'packages/contracts/src/**' },
        { type: 'daemon-domain', pattern: 'packages/daemon/src/domain/**' },
        { type: 'daemon-ports', pattern: 'packages/daemon/src/ports/**' },
        { type: 'daemon-application', pattern: 'packages/daemon/src/application/**' },
        { type: 'daemon-adapters', pattern: 'packages/daemon/src/adapters/**' },
        { type: 'daemon-transport', pattern: 'packages/daemon/src/transport/**' },
        { type: 'daemon-composition', pattern: 'packages/daemon/src/composition/**' },
        { type: 'daemon-cli', pattern: 'packages/daemon/src/cli/**' },
        { type: 'web-shared', pattern: 'packages/web/src/client/shared/**' },
        { type: 'web-features', pattern: 'packages/web/src/client/features/*' },
        { type: 'web-app', pattern: 'packages/web/src/client/app/**' },
      ],
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'allow',
          policies: [
            {
              from: { element: { type: 'contracts' } },
              disallow: [
                {
                  to: {
                    element: {
                      type: [
                        'daemon-domain',
                        'daemon-ports',
                        'daemon-application',
                        'daemon-adapters',
                        'daemon-transport',
                        'daemon-composition',
                        'daemon-cli',
                        'web-shared',
                        'web-features',
                        'web-app',
                      ],
                    },
                  },
                },
              ],
            },
            {
              from: { element: { type: 'daemon-domain' } },
              disallow: [
                {
                  to: {
                    element: {
                      type: [
                        'daemon-ports',
                        'daemon-application',
                        'daemon-adapters',
                        'daemon-transport',
                        'daemon-composition',
                        'daemon-cli',
                      ],
                    },
                  },
                },
              ],
            },
            {
              from: { element: { type: 'daemon-ports' } },
              disallow: [
                {
                  to: {
                    element: {
                      type: [
                        'daemon-application',
                        'daemon-adapters',
                        'daemon-transport',
                        'daemon-composition',
                        'daemon-cli',
                      ],
                    },
                  },
                },
              ],
            },
            {
              from: { element: { type: 'daemon-application' } },
              disallow: [
                {
                  to: {
                    element: {
                      type: [
                        'daemon-adapters',
                        'daemon-transport',
                        'daemon-composition',
                        'daemon-cli',
                      ],
                    },
                  },
                },
              ],
            },
            {
              from: { element: { type: 'daemon-adapters' } },
              disallow: [
                {
                  to: {
                    element: {
                      type: [
                        'daemon-application',
                        'daemon-transport',
                        'daemon-composition',
                        'daemon-cli',
                      ],
                    },
                  },
                },
              ],
            },
            {
              from: { element: { type: 'daemon-transport' } },
              disallow: [
                {
                  to: {
                    element: {
                      type: ['daemon-adapters', 'daemon-composition', 'daemon-cli'],
                    },
                  },
                },
              ],
            },
            {
              from: { element: { type: 'daemon-composition' } },
              disallow: [
                {
                  to: {
                    element: {
                      type: ['daemon-cli'],
                    },
                  },
                },
              ],
            },
            {
              from: { element: { type: 'daemon-cli' } },
              disallow: [
                {
                  to: {
                    element: {
                      type: ['daemon-adapters', 'daemon-transport', 'daemon-application'],
                    },
                  },
                },
              ],
            },
            {
              from: { element: { type: 'web-shared' } },
              disallow: [{ to: { element: { type: ['web-features', 'web-app'] } } }],
            },
            {
              from: { element: { type: 'web-features' } },
              disallow: [{ to: { element: { type: 'web-app' } } }],
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
    },
  },
  {
    files: ['**/*.{test,spec}.{ts,tsx,mjs}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.name=/^(?:readFileSync|readFile)$/] > Literal.arguments:first-child[value=/\\.(?:css|tsx|ts|rs)$/]",
          message:
            'Do not read .css/.tsx/.ts/.rs source text inside tests. Assert real behavior or move static checks into tooling/checks/.',
        },
        {
          selector:
            "CallExpression[callee.object.name=/^(?:fs|fsPromises|promises)$/][callee.property.name=/^(?:readFileSync|readFile)$/] > Literal.arguments:first-child[value=/\\.(?:css|tsx|ts|rs)$/]",
          message:
            'Do not read .css/.tsx/.ts/.rs source text inside tests. Assert real behavior or move static checks into tooling/checks/.',
        },
        {
          selector:
            "CallExpression[callee.object.property.name='promises'][callee.property.name='readFile'] > Literal.arguments:first-child[value=/\\.(?:css|tsx|ts|rs)$/]",
          message:
            'Do not read .css/.tsx/.ts/.rs source text inside tests. Assert real behavior or move static checks into tooling/checks/.',
        },
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx,mts,mjs}'],
    languageOptions: {
      globals: {
        Buffer: 'readonly',
         NodeJS: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        AbortController: 'readonly',
        AbortSignal: 'readonly',
        Blob: 'readonly',
        File: 'readonly',
        FormData: 'readonly',
        Headers: 'readonly',
        Request: 'readonly',
        Response: 'readonly',
        TextDecoder: 'readonly',
        TextEncoder: 'readonly',
        WebSocket: 'readonly',
        clearInterval: 'readonly',
        clearTimeout: 'readonly',
        console: 'readonly',
        document: 'readonly',
        fetch: 'readonly',
        globalThis: 'readonly',
        localStorage: 'readonly',
        navigator: 'readonly',
        performance: 'readonly',
        process: 'readonly',
        queueMicrotask: 'readonly',
        requestAnimationFrame: 'readonly',
        cancelAnimationFrame: 'readonly',
        sessionStorage: 'readonly',
        setImmediate: 'readonly',
        setInterval: 'readonly',
        setTimeout: 'readonly',
        structuredClone: 'readonly',
        window: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-constant-condition': ['error', { checkLoops: false }],
      'prefer-const': 'off',
      'no-useless-escape': 'off',
      'no-control-regex': 'off',
    },
  },
);
