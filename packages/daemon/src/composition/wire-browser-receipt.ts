import {
  createBrowserReceiptRunner,
  resolveBrowserReceiptConfigFromEnv,
} from '../adapters/browser-receipt/browser-receipt-runner.js';
import type { StatePaths } from '../config/index.js';
import type { BrowserReceiptRunnerPort } from '../ports/verification.js';

export function createConfiguredBrowserReceiptRunner(
  statePaths: StatePaths,
  env: NodeJS.ProcessEnv = process.env,
): BrowserReceiptRunnerPort {
  const config = resolveBrowserReceiptConfigFromEnv(env);
  return createBrowserReceiptRunner({ statePaths, config });
}
