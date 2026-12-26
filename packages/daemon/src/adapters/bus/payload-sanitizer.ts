type SanitizeFrame =
  | {
      readonly kind: 'visit';
      readonly value: unknown;
      readonly assign: (sanitized: unknown) => void;
    }
  | {
      readonly kind: 'exit';
      readonly source: object;
      readonly target: object;
    };

function definePlainProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

/**
 * Iteratively clones and sanitizes an event payload for `events_log` persistence and
 * `EventEnvelopeSchema` validation:
 * - Recursively strips own enumerable properties whose value is `undefined` on plain objects
 *   without mutating the caller's input (works on `Object.freeze(...)` inputs).
 * - Protects against `__proto__` prototype pollution using `Object.defineProperty`.
 * - Preserves shared non-circular DAG references in O(V + E) time and handles arbitrarily deep
 *   trees without exhausting the call stack.
 * - Throws `TypeError` for any non-JSON construct rejected by `isDefinedJsonPayload`:
 *   top-level `undefined`, `undefined` array elements, `NaN`/`±Infinity`, `BigInt`, `Symbol`,
 *   functions, cycles, sparse arrays, arrays with extra keys or subclasses, non-plain objects
 *   (`Date`, `Map`, `Set`, `RegExp`, `Error`, `Buffer`/TypedArrays, class instances), own Symbol
 *   keys, own `toJSON` (enumerable or non-enumerable), throwing getters, and revoked Proxies.
 */
export function sanitizeEventPayload(value: unknown): unknown {
  if (value === undefined) {
    throw new TypeError('Event payload must be defined (use null for an empty payload).');
  }

  let rootResult: unknown;
  const ancestors = new Set<object>();
  const sanitized = new WeakMap<object, object>();
  const stack: SanitizeFrame[] = [
    {
      kind: 'visit',
      value,
      assign: (sanitizedValue) => {
        rootResult = sanitizedValue;
      },
    },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') {
      ancestors.delete(frame.source);
      sanitized.set(frame.source, frame.target);
      continue;
    }

    const current = frame.value;
    if (current === null || typeof current === 'boolean' || typeof current === 'string') {
      frame.assign(current);
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) {
        throw new TypeError('Event payload numbers must be finite (NaN/Infinity are not allowed).');
      }
      frame.assign(current);
      continue;
    }
    if (typeof current !== 'object') {
      throw new TypeError(
        `Unsupported non-JSON value of type "${typeof current}" in event payload.`,
      );
    }

    const container: object = current;
    if (ancestors.has(container)) {
      throw new TypeError('Circular reference detected in event payload.');
    }

    const existing = sanitized.get(container);
    if (existing !== undefined) {
      frame.assign(existing);
      continue;
    }

    let proto: unknown;
    let symbols: symbol[];
    let hasOwnToJson: boolean;
    try {
      proto = Object.getPrototypeOf(container);
      symbols = Object.getOwnPropertySymbols(container);
      hasOwnToJson = Object.prototype.hasOwnProperty.call(container, 'toJSON');
    } catch (err) {
      throw new TypeError('Inaccessible or revoked object in event payload.', { cause: err });
    }

    if (symbols.length > 0) {
      throw new TypeError('Own Symbol keys are not allowed in event payload.');
    }
    if (hasOwnToJson) {
      throw new TypeError('Custom own toJSON properties are not allowed in event payload.');
    }

    if (Array.isArray(container)) {
      if (proto !== Array.prototype) {
        throw new TypeError('Array subclasses are not allowed in event payload.');
      }
      let keys: string[];
      try {
        keys = Object.keys(container);
      } catch (err) {
        throw new TypeError('Failed to inspect array keys in event payload.', { cause: err });
      }
      if (keys.length !== container.length) {
        throw new TypeError(
          'Sparse arrays and arrays with extra properties are not allowed in event payload.',
        );
      }

      const outArr = new Array<unknown>(container.length);
      frame.assign(outArr);
      ancestors.add(container);
      stack.push({ kind: 'exit', source: container, target: outArr });

      for (let i = container.length - 1; i >= 0; i -= 1) {
        let item: unknown;
        try {
          if (!Object.prototype.hasOwnProperty.call(container, i)) {
            throw new TypeError(`Sparse hole at array index ${i} in event payload.`);
          }
          item = container[i];
        } catch (err) {
          if (err instanceof TypeError) {
            throw err;
          }
          throw new TypeError(`Failed to read array index ${i} in event payload.`, { cause: err });
        }
        const idx = i;
        stack.push({
          kind: 'visit',
          value: item,
          assign: (sanitizedItem) => {
            outArr[idx] = sanitizedItem;
          },
        });
      }
      continue;
    }

    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(
        'Non-plain objects (Date, Map, Set, RegExp, Error, Buffer, class instances) are not allowed in event payload.',
      );
    }

    let entries: Array<[string, unknown]>;
    try {
      entries = Object.entries(container);
    } catch (err) {
      throw new TypeError('Failed to enumerate object properties in event payload.', {
        cause: err,
      });
    }

    const outObj: Record<string, unknown> = {};
    frame.assign(outObj);
    ancestors.add(container);
    stack.push({ kind: 'exit', source: container, target: outObj });

    // Reverse push so LIFO stack processing preserves original key insertion order.
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [key, entryValue] = entries[i]!;
      if (entryValue === undefined) {
        continue;
      }
      stack.push({
        kind: 'visit',
        value: entryValue,
        assign: (sanitizedValue) => {
          definePlainProperty(outObj, key, sanitizedValue);
        },
      });
    }
  }

  return rootResult;
}
