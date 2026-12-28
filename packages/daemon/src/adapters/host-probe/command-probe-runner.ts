import {
  awaitAbortedProbes,
  runProbeCommand,
  withProbeAbortSignal,
} from '../../config/probe-runner.js';
import { stopWin32ProcessTree } from '../../config/process-tree-stopper.js';
import type { CommandProbeRunnerPort, StopWin32ProcessTreePort } from '../../ports/host-probe.js';

export const defaultCommandProbeRunner: CommandProbeRunnerPort = {
  runProbeCommand,
  withProbeAbortSignal,
  awaitAbortedProbes,
};

export const defaultStopWin32ProcessTree: StopWin32ProcessTreePort = (pid, graceMs, childClosed) =>
  stopWin32ProcessTree(pid, graceMs, childClosed);
