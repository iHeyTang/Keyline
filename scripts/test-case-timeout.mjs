import { registerHooks } from "node:module";

const rawTimeout = process.env.KEYLINE_TEST_CASE_TIMEOUT_MS;
const timeoutMs = Number(rawTimeout);

if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
  const WRAPPER_URL = "keyline:test-case-timeout-wrapper";
  const defaultTimeout = Math.floor(timeoutMs);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if ((specifier === "node:test" || specifier === "test") && context.parentURL !== WRAPPER_URL) {
        return { url: WRAPPER_URL, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === WRAPPER_URL) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
import rawTest, * as rawNs from "node:test";
const DEFAULT_TIMEOUT = ${defaultTimeout};

function injectTimeout(args) {
  if (args.length === 1 && typeof args[0] === "function") {
    return [undefined, { timeout: DEFAULT_TIMEOUT }, args[0]];
  }
  if (args.length === 2 && typeof args[1] === "function") {
    if (args[0] && typeof args[0] === "object") {
      return args[0].timeout === undefined
        ? [{ ...args[0], timeout: DEFAULT_TIMEOUT }, args[1]]
        : args;
    }
    return [args[0], { timeout: DEFAULT_TIMEOUT }, args[1]];
  }
  if (args.length >= 2 && args[1] && typeof args[1] === "object" && args[1].timeout === undefined) {
    return [args[0], { ...args[1], timeout: DEFAULT_TIMEOUT }, ...args.slice(2)];
  }
  return args;
}

function withDefaultTimeout(orig) {
  const wrapped = function (...args) {
    return orig.apply(this, injectTimeout(args));
  };
  Object.assign(wrapped, orig);
  if (typeof orig.only === "function") {
    wrapped.only = withDefaultTimeout(orig.only);
  }
  return wrapped;
}

export const test = withDefaultTimeout(rawTest);
export const it = test;
export const only = test.only;
export const {
  after,
  afterEach,
  assert,
  before,
  beforeEach,
  describe,
  mock,
  run,
  skip,
  snapshot,
  suite,
  todo,
} = rawNs;
export default test;
`,
        };
      }
      return nextLoad(url, context);
    },
  });
}
