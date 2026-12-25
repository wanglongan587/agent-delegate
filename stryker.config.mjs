/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  plugins: ['@stryker-mutator/tap-runner'],
  testRunner: 'tap',
  coverageAnalysis: 'perTest',
  buildCommand: 'pnpm --filter @agent-delegate/daemon test:compile',
  mutate: [
    'packages/daemon/dist-test/domain/**/*.js',
    'packages/daemon/dist-test/application/**/*.js',
    'packages/daemon/dist-test/planner/plan-readiness.js',
    '!**/*.test.js',
  ],
  tap: {
    testFiles: [
      'packages/daemon/dist-test/domain/**/*.test.js',
      'packages/daemon/dist-test/application/**/*.test.js',
      'packages/daemon/dist-test/planner/*plan-readiness*.test.js',
    ],
    nodeArgs: ['--test', '--test-isolation=none', '--test-reporter=tap'],
  },
  incremental: true,
  incrementalFile: '.cache/stryker-incremental.json',
};
