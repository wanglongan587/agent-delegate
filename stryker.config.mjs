const TEST_ISOLATION_FLAG = process.allowedNodeEnvironmentFlags.has('--test-isolation')
  ? '--test-isolation=none'
  : '--experimental-test-isolation=none';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  plugins: ['@stryker-mutator/tap-runner'],
  testRunner: 'tap',
  coverageAnalysis: 'perTest',
  inPlace: true,
  // Mutating precompiled dist-test/**/*.js under tap needs no @ts-nocheck preprocessing;
  // keeping it off prevents Stryker inPlace backup/restore from stripping POSIX +x bits on bin scripts.
  disableTypeChecks: false,
  tempDirName: '.cache/stryker-tmp',
  cleanTempDir: 'always',
  ignorePatterns: ['packages/desktop/src-tauri/target/**'],
  htmlReporter: {
    fileName: '.cache/stryker-report/mutation.html',
  },
  thresholds: {
    high: 85,
    low: 75,
    break: 85,
  },
  mutate: [
    'packages/daemon/dist-test/domain/**/*.js',
    'packages/daemon/dist-test/application/**/*-{admission,policy,reducer}.js',
    'packages/daemon/dist-test/application/plans/plan-service-helpers.js',
    'packages/daemon/dist-test/application/runs/pi-session-file.js',
    'packages/daemon/dist-test/application/runs/run-cwd-and-skills.js',
    'packages/daemon/dist-test/application/workspaces/agent-availability.js',
    '!**/*.test.js',
  ],
  tap: {
    testFiles: [
      'packages/daemon/dist-test/domain/**/*.test.js',
      'packages/daemon/dist-test/application/**/*-{admission,policy,reducer}.test.js',
      'packages/daemon/dist-test/application/plans/plan-service-helpers.test.js',
      'packages/daemon/dist-test/application/runs/pi-session-file.test.js',
      'packages/daemon/dist-test/application/runs/run-cwd-and-skills.test.js',
      'packages/daemon/dist-test/application/workspaces/agent-availability.test.js',
    ],
    nodeArgs: [
      '--disable-warning=ExperimentalWarning',
      '--test',
      TEST_ISOLATION_FLAG,
      '--test-reporter=tap',
    ],
  },
  incremental: true,
  incrementalFile: '.cache/stryker-incremental.json',
};
