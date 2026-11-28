import { registerHooks } from 'node:module';

globalThis.__E2E_COLLECTED_TESTS__ = [];
globalThis.__E2E_COLLECTED_HOOKS__ = [];
globalThis.__E2E_CURRENT_FILE__ = '';

const VIRTUAL_NODE_TEST_SOURCE = `
const suiteStack = [];

function normalizeArgs(nameOrOpts, optsOrFn, maybeFn) {
  let name = '';
  let options = {};
  let fn = undefined;

  if (typeof nameOrOpts === 'function') {
    fn = nameOrOpts;
    name = fn.name || '<anonymous>';
  } else if (typeof nameOrOpts === 'string') {
    name = nameOrOpts;
    if (typeof optsOrFn === 'function') {
      fn = optsOrFn;
    } else if (optsOrFn && typeof optsOrFn === 'object') {
      options = optsOrFn;
      fn = maybeFn;
    }
  } else if (nameOrOpts && typeof nameOrOpts === 'object') {
    options = nameOrOpts;
    name = options.name || '<unnamed>';
    if (typeof optsOrFn === 'function') {
      fn = optsOrFn;
    }
  }
  return { name, options, fn };
}

function recordSuite(nameOrOpts, optsOrFn, maybeFn, forcedFlags = {}) {
  const { name, options, fn } = normalizeArgs(nameOrOpts, optsOrFn, maybeFn);
  const merged = { ...options, ...forcedFlags };
  suiteStack.push({
    name,
    skip: Boolean(merged.skip),
    todo: Boolean(merged.todo),
    only: Boolean(merged.only),
  });
  try {
    if (typeof fn === 'function') {
      fn();
    }
  } finally {
    suiteStack.pop();
  }
}

function recordTest(nameOrOpts, optsOrFn, maybeFn, forcedFlags = {}) {
  const { name, options, fn } = normalizeArgs(nameOrOpts, optsOrFn, maybeFn);
  const merged = { ...options, ...forcedFlags };
  const inheritedSkip = suiteStack.some((s) => s.skip);
  const inheritedTodo = suiteStack.some((s) => s.todo);
  const inheritedOnly = suiteStack.some((s) => s.only);
  const suiteNames = suiteStack.map((s) => s.name);

  globalThis.__E2E_COLLECTED_TESTS__.push({
    file: globalThis.__E2E_CURRENT_FILE__,
    suites: suiteNames,
    name,
    fullTitle: [...suiteNames, name].join(' > '),
    skip: Boolean(merged.skip || inheritedSkip),
    todo: Boolean(merged.todo || inheritedTodo || typeof fn !== 'function'),
    only: Boolean(merged.only || inheritedOnly),
    hasFn: typeof fn === 'function',
    fnSource: typeof fn === 'function' ? Function.prototype.toString.call(fn) : '',
  });
}

export function describe(a, b, c) {
  return recordSuite(a, b, c);
}
describe.skip = (a, b, c) => recordSuite(a, b, c, { skip: true });
describe.todo = (a, b, c) => recordSuite(a, b, c, { todo: true });
describe.only = (a, b, c) => recordSuite(a, b, c, { only: true });

export const suite = describe;

export function it(a, b, c) {
  return recordTest(a, b, c);
}
it.skip = (a, b, c) => recordTest(a, b, c, { skip: true });
it.todo = (a, b, c) => recordTest(a, b, c, { todo: true });
it.only = (a, b, c) => recordTest(a, b, c, { only: true });

export const test = it;
export const skip = it.skip;
export const todo = it.todo;
export const only = it.only;

function recordHook(kind, fnOrOpts, maybeFn) {
  const fn = typeof fnOrOpts === 'function' ? fnOrOpts : maybeFn;
  globalThis.__E2E_COLLECTED_HOOKS__.push({
    file: globalThis.__E2E_CURRENT_FILE__,
    kind,
    hasFn: typeof fn === 'function',
  });
}

export const before = (a, b) => recordHook('before', a, b);
export const after = (a, b) => recordHook('after', a, b);
export const beforeEach = (a, b) => recordHook('beforeEach', a, b);
export const afterEach = (a, b) => recordHook('afterEach', a, b);
export const mock = {};
export default test;
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:test') {
      return {
        url: 'virtual:e2e-collect-node-test',
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'virtual:e2e-collect-node-test') {
      return {
        format: 'module',
        source: VIRTUAL_NODE_TEST_SOURCE,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
