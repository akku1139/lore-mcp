/**
 * The test surface these suites use, on Node's built-in runner.
 *
 * `describe` / `it` / `before` / `afterEach` are re-exported from `node:test`; `expect` and the
 * global-stub helpers are a thin layer over `node:assert` and `node:test`'s mock timers. The point
 * is a runner that is part of Node (no vitest dependency, no config), not a test framework of our
 * own: only the matchers the suites actually use are implemented.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it, mock } from "node:test";

export { describe, it, before, afterEach };
export const beforeAll = before;

/** Marker for "an object with at least these fields", usable inside toEqual/toContainEqual. */
class ObjectContaining {
  readonly shape: Record<string, unknown>;
  constructor(shape: Record<string, unknown>) {
    this.shape = shape;
  }
}

export function objectContaining(shape: Record<string, unknown>): ObjectContaining {
  return new ObjectContaining(shape);
}

/** Structural equality, the way a test author means it: undefined fields are "absent". */
function equal(actual: unknown, expected: unknown): boolean {
  if (expected instanceof ObjectContaining) return subset(actual, expected.shape);
  if (Array.isArray(expected)) {
    return Array.isArray(actual)
      && actual.length === expected.length
      && expected.every((item, index) => equal(actual[index], item));
  }
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime();
  if (expected instanceof RegExp) return actual instanceof RegExp && String(actual) === String(expected);
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object") return false;
    const keys = new Set([...Object.keys(actual as object), ...Object.keys(expected as object)]);
    for (const key of keys) {
      if (!equal((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key])) return false;
    }
    return true;
  }
  return Object.is(actual, expected);
}

function subset(actual: unknown, shape: Record<string, unknown>): boolean {
  if (actual === null || typeof actual !== "object") return false;
  return Object.entries(shape).every(([key, value]) => {
    const got = (actual as Record<string, unknown>)[key];
    // A nested expectation is partial too: { severities: { high: 1 } } matches an object with more
    // severities, which is what a partial match means.
    if (value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && !(value instanceof RegExp)) {
      return subset(got, value as Record<string, unknown>);
    }
    return equal(got, value);
  });
}

function show(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

class Assertion {
  private readonly actual: unknown;
  private readonly negated: boolean;
  private readonly note: string | undefined;

  constructor(actual: unknown, negated = false, note?: string) {
    this.actual = actual;
    this.negated = negated;
    this.note = note;
  }

  get not(): Assertion {
    return new Assertion(this.actual, !this.negated, this.note);
  }

  private check(pass: boolean, description: string): void {
    if (pass !== this.negated) return;
    const expectation = this.negated ? `not ${description}` : description;
    const note = this.note === undefined ? "" : ` (${this.note})`;
    assert.fail(`expected ${show(this.actual)} to ${expectation}${note}`);
  }

  toBe(expected: unknown): void {
    this.check(Object.is(this.actual, expected), `be ${show(expected)}`);
  }

  toEqual(expected: unknown): void {
    this.check(equal(this.actual, expected), `equal ${show(expected)}`);
  }

  toMatchObject(expected: unknown): void {
    const shape = expected instanceof ObjectContaining ? expected.shape : (expected as Record<string, unknown>);
    this.check(subset(this.actual, shape), `match ${show(expected)}`);
  }

  toContain(expected: unknown): void {
    const pass = typeof this.actual === "string"
      ? this.actual.includes(String(expected))
      : Array.isArray(this.actual) && this.actual.some((item) => Object.is(item, expected));
    this.check(pass, `contain ${show(expected)}`);
  }

  toContainEqual(expected: unknown): void {
    const pass = Array.isArray(this.actual) && this.actual.some((item) => equal(item, expected));
    this.check(pass, `contain an element equal to ${show(expected)}`);
  }

  toMatch(expected: string | RegExp): void {
    const text = String(this.actual);
    const pass = expected instanceof RegExp ? expected.test(text) : text.includes(expected);
    this.check(pass, `match ${String(expected)}`);
  }

  toHaveLength(expected: number): void {
    const length = (this.actual as { length?: unknown } | null)?.length;
    this.check(length === expected, `have length ${expected}`);
  }

  toBeNull(): void {
    this.check(this.actual === null, "be null");
  }

  toBeUndefined(): void {
    this.check(this.actual === undefined, "be undefined");
  }

  toBeDefined(): void {
    this.check(this.actual !== undefined, "be defined");
  }

  toBeTruthy(): void {
    this.check(Boolean(this.actual), "be truthy");
  }

  toBeInstanceOf(constructor: abstract new (...args: never[]) => unknown): void {
    this.check(this.actual instanceof constructor, `be an instance of ${constructor.name}`);
  }

  toHaveProperty(key: string): void {
    if (key.includes(".")) throw new Error(`toHaveProperty takes a plain key, not a path: ${key}`);
    this.check(
      this.actual !== null && typeof this.actual === "object" && key in (this.actual as object),
      `have property ${key}`
    );
  }

  toBeGreaterThan(expected: number): void {
    this.check(Number(this.actual) > expected, `be greater than ${expected}`);
  }

  toBeGreaterThanOrEqual(expected: number): void {
    this.check(Number(this.actual) >= expected, `be greater than or equal to ${expected}`);
  }

  toBeLessThan(expected: number): void {
    this.check(Number(this.actual) < expected, `be less than ${expected}`);
  }

  toBeLessThanOrEqual(expected: number): void {
    this.check(Number(this.actual) <= expected, `be less than or equal to ${expected}`);
  }

  toThrow(expected?: string | RegExp): void {
    let thrown: unknown;
    let threw = false;
    try {
      (this.actual as () => unknown)();
    } catch (error) {
      threw = true;
      thrown = error;
    }
    let pass = threw;
    if (pass && expected !== undefined) {
      const message = thrown instanceof Error ? thrown.message : String(thrown);
      pass = expected instanceof RegExp ? expected.test(message) : message.includes(expected);
    }
    this.check(pass, expected === undefined ? "throw" : `throw ${String(expected)}`);
  }

  get resolves(): Settled {
    return new Settled(Promise.resolve(this.actual), false, this.note);
  }

  get rejects(): Settled {
    return new Settled(Promise.resolve(this.actual), true, this.note);
  }
}

/** `expect(promise).resolves` / `.rejects`: settle first, then assert on the value or the error. */
class Settled {
  private readonly promise: Promise<unknown>;
  private readonly reject: boolean;
  private readonly note: string | undefined;

  constructor(promise: Promise<unknown>, reject: boolean, note?: string) {
    this.promise = promise;
    this.reject = reject;
    this.note = note;
  }

  private async value(): Promise<Assertion> {
    if (this.reject) {
      const error = await this.promise.then(
        () => assert.fail(`expected the promise to reject${this.note ? ` (${this.note})` : ""}`),
        (reason: unknown) => reason
      );
      return new Assertion(error, false, this.note);
    }
    const value = await this.promise;
    return new Assertion(value, false, this.note);
  }

  async toBe(expected: unknown): Promise<void> { (await this.value()).toBe(expected); }
  async toEqual(expected: unknown): Promise<void> { (await this.value()).toEqual(expected); }
  async toMatchObject(expected: unknown): Promise<void> { (await this.value()).toMatchObject(expected); }
  async toBeUndefined(): Promise<void> { (await this.value()).toBeUndefined(); }
  async toBeDefined(): Promise<void> { (await this.value()).toBeDefined(); }
}

export function expect(actual: unknown, note?: string): Assertion {
  return new Assertion(actual, false, note);
}
expect.objectContaining = objectContaining;

interface StubbedGlobal { name: string; previous: unknown; existed: boolean }

const stubbedGlobals: StubbedGlobal[] = [];

/** Flush the microtask and immediate queues under fake timers. */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

export const vi = {
  fn<T extends (...args: never[]) => unknown>(implementation?: T): T {
    return (implementation ?? (() => undefined)) as T;
  },
  stubGlobal(name: string, value: unknown): void {
    const scope = globalThis as Record<string, unknown>;
    stubbedGlobals.push({ name, previous: scope[name], existed: name in scope });
    scope[name] = value;
  },
  unstubAllGlobals(): void {
    const scope = globalThis as Record<string, unknown>;
    while (stubbedGlobals.length > 0) {
      const entry = stubbedGlobals.pop()!;
      if (entry.existed) scope[entry.name] = entry.previous;
      else delete scope[entry.name];
    }
  },
  useFakeTimers(): void {
    mock.timers.enable({ apis: ["setTimeout"] });
  },
  useRealTimers(): void {
    mock.timers.reset();
  },
  async advanceTimersByTimeAsync(milliseconds: number): Promise<void> {
    mock.timers.tick(milliseconds);
    await settle();
  }
};

/** Every suite restores the globals it stubbed, even when a test fails. */
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
