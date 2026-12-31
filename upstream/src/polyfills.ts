// Targeted runtime polyfills for legacy Smart TV browsers (e.g., Samsung Tizen 3.0/4.0, Chromium 47/56).
// Every guard is a no-op on modern desktop and mobile browsers.

// Capture engine generation BEFORE polyfills install so HlsPlayer can disable blob Web Workers on Chrome < 47 / Tizen 3.0.
export const IS_LEGACY_ES5_ENGINE: boolean =
  typeof Array.prototype.includes !== "function" ||
  typeof Array.from !== "function" ||
  typeof Object.assign !== "function" ||
  typeof Promise === "undefined" ||
  (typeof window !== "undefined" && typeof window.fetch !== "function");

// 0. Core ES5 runtime shims for Tizen 3.0 (which strips Object.assign, Number.*, Map, Set, Promise)
if (typeof (Object as any).assign !== "function") {
  (Object as any).assign = function (target: any) {
    if (target == null) {
      throw new TypeError("Cannot convert undefined or null to object");
    }
    const to = Object(target);
    for (let i = 1; i < arguments.length; i++) {
      const nextSource = arguments[i];
      if (nextSource != null) {
        for (const key in nextSource) {
          if (Object.prototype.hasOwnProperty.call(nextSource, key)) {
            to[key] = nextSource[key];
          }
        }
      }
    }
    return to;
  };
}

if (typeof (Number as any).isFinite !== "function") {
  (Number as any).isFinite = (v: unknown): v is number =>
    typeof v === "number" && isFinite(v);
}
if (typeof (Number as any).isNaN !== "function") {
  (Number as any).isNaN = (v: unknown): boolean =>
    typeof v === "number" && isNaN(v);
}
if (typeof (Number as any).isInteger !== "function") {
  (Number as any).isInteger = (v: unknown): v is number =>
    typeof v === "number" && isFinite(v) && Math.floor(v) === v;
}
if (typeof (Number as any).parseInt !== "function") {
  (Number as any).parseInt = parseInt;
}
if (typeof (Number as any).parseFloat !== "function") {
  (Number as any).parseFloat = parseFloat;
}
if (typeof (Number as any).MAX_SAFE_INTEGER !== "number") {
  (Number as any).MAX_SAFE_INTEGER = 9007199254740991;
}

if (typeof Array.from !== "function") {
  (Array as any).from = function (
    items: any,
    mapFn?: (v: any, k: number) => any,
    thisArg?: any
  ) {
    if (items == null) {
      throw new TypeError("Cannot convert undefined or null to object");
    }
    const result: any[] = [];
    const hasMap = typeof mapFn === "function";
    const iterSym =
      typeof Symbol !== "undefined" && Symbol.iterator
        ? Symbol.iterator
        : "@@iterator";
    const iterMethod =
      typeof items === "string"
        ? null
        : typeof items[iterSym] === "function"
        ? items[iterSym]
        : typeof items.next === "function"
        ? () => items
        : null;

    if (iterMethod) {
      const iter = iterMethod.call(items);
      let idx = 0;
      let step = iter.next();
      while (step && !step.done) {
        result.push(hasMap ? mapFn!.call(thisArg, step.value, idx) : step.value);
        idx++;
        step = iter.next();
      }
      return result;
    }

    const obj = Object(items);
    const len = obj.length >>> 0;
    for (let i = 0; i < len; i++) {
      const val = typeof items === "string" ? items.charAt(i) : obj[i];
      result.push(hasMap ? mapFn!.call(thisArg, val, i) : val);
    }
    return result;
  };
}

if (typeof Array.prototype.find !== "function") {
  (Array.prototype as any).find = function (
    predicate: (value: any, index: number, obj: any[]) => boolean,
    thisArg?: any
  ) {
    if (this == null) {
      throw new TypeError("Array.prototype.find called on null or undefined");
    }
    if (typeof predicate !== "function") {
      throw new TypeError("predicate must be a function");
    }
    const list = Object(this);
    const len = list.length >>> 0;
    for (let i = 0; i < len; i++) {
      const val = list[i];
      if (predicate.call(thisArg, val, i, list)) return val;
    }
    return undefined;
  };
}

if (typeof Array.prototype.findIndex !== "function") {
  (Array.prototype as any).findIndex = function (
    predicate: (value: any, index: number, obj: any[]) => boolean,
    thisArg?: any
  ) {
    if (this == null) {
      throw new TypeError("Array.prototype.findIndex called on null or undefined");
    }
    if (typeof predicate !== "function") {
      throw new TypeError("predicate must be a function");
    }
    const list = Object(this);
    const len = list.length >>> 0;
    for (let i = 0; i < len; i++) {
      if (predicate.call(thisArg, list[i], i, list)) return i;
    }
    return -1;
  };
}

if (typeof Array.prototype.includes !== "function") {
  (Array.prototype as any).includes = function (
    searchElement: any,
    fromIndex?: number
  ) {
    if (this == null) {
      throw new TypeError("Array.prototype.includes called on null or undefined");
    }
    const list = Object(this);
    const len = list.length >>> 0;
    if (len === 0) return false;
    const n = fromIndex ? Number(fromIndex) : 0;
    let k = n >= 0 ? Math.floor(n) : Math.max(0, len + Math.floor(n));
    if (n !== n) k = 0;
    while (k < len) {
      const cur = list[k];
      if (cur === searchElement || (cur !== cur && searchElement !== searchElement)) {
        return true;
      }
      k++;
    }
    return false;
  };
}

if (typeof String.prototype.startsWith !== "function") {
  (String.prototype as any).startsWith = function (
    search: any,
    pos?: number
  ) {
    if (this == null) {
      throw new TypeError("String.prototype.startsWith called on null or undefined");
    }
    if (search instanceof RegExp) {
      throw new TypeError("First argument to String.prototype.startsWith must not be a regular expression");
    }
    const str = String(this);
    const searchStr = String(search);
    const start = Math.min(Math.max(pos ? Number(pos) || 0 : 0, 0), str.length);
    return str.slice(start, start + searchStr.length) === searchStr;
  };
}

if (typeof String.prototype.endsWith !== "function") {
  (String.prototype as any).endsWith = function (
    search: any,
    endPosition?: number
  ) {
    if (this == null) {
      throw new TypeError("String.prototype.endsWith called on null or undefined");
    }
    if (search instanceof RegExp) {
      throw new TypeError("First argument to String.prototype.endsWith must not be a regular expression");
    }
    const str = String(this);
    const searchStr = String(search);
    const len = str.length;
    const end =
      endPosition === undefined
        ? len
        : Math.min(Math.max(Math.floor(Number(endPosition) || 0), 0), len);
    const start = end - searchStr.length;
    if (start < 0) return false;
    return str.slice(start, end) === searchStr;
  };
}

if (typeof String.prototype.includes !== "function") {
  (String.prototype as any).includes = function (
    search: any,
    position?: number
  ) {
    if (this == null) {
      throw new TypeError("String.prototype.includes called on null or undefined");
    }
    if (search instanceof RegExp) {
      throw new TypeError("First argument to String.prototype.includes must not be a regular expression");
    }
    const str = String(this);
    const start = position ? Math.max(0, Number(position) || 0) : 0;
    return str.indexOf(String(search), start) !== -1;
  };
}

// Guard hls.light's Symbol.toPrimitive lookup on Chrome 37 without enabling Symbol.iterator
if (typeof Symbol === "undefined") {
  const globalObj = (
    typeof window !== "undefined" ? window : globalThis
  ) as any;
  globalObj.Symbol = { toPrimitive: "@@toPrimitive" };
}

if (
  typeof Node !== "undefined" &&
  Node.prototype &&
  !("isConnected" in Node.prototype)
) {
  Object.defineProperty(Node.prototype, "isConnected", {
    configurable: true,
    get(this: Node): boolean {
      const doc =
        this.ownerDocument ||
        (typeof document !== "undefined" ? document : null);
      if (!doc) return false;
      if (typeof doc.contains === "function") {
        return doc.contains(this);
      }
      let cur: Node | null = this;
      while (cur) {
        if (cur === doc) return true;
        cur = cur.parentNode;
      }
      return false;
    },
  });
}

if (
  typeof NodeList !== "undefined" &&
  NodeList.prototype &&
  !(NodeList.prototype as any).forEach
) {
  (NodeList.prototype as any).forEach = Array.prototype.forEach;
}

if (typeof Promise === "undefined") {
  const globalObj = (
    typeof window !== "undefined" ? window : globalThis
  ) as any;

  const defer = (fn: () => void) => setTimeout(fn, 0);

  class PolyfillPromise<T = unknown> {
    private _state = 0; // 0: pending, 1: fulfilled, 2: rejected
    private _value: any = undefined;
    private _handlers: Array<{
      onFulfilled?: (val: any) => any;
      onRejected?: (err: any) => any;
      resolve: (val: any) => void;
      reject: (err: any) => void;
    }> = [];

    constructor(
      executor: (
        resolve: (value?: T | PromiseLike<T>) => void,
        reject: (reason?: any) => void
      ) => void
    ) {
      const resolve = (val?: any) => {
        if (this._state !== 0) return;
        if (val === this) {
          reject(new TypeError("Chaining cycle detected for promise"));
          return;
        }
        if (val && (typeof val === "object" || typeof val === "function")) {
          let called = false;
          try {
            const thenFn = val.then;
            if (typeof thenFn === "function") {
              thenFn.call(
                val,
                (y: any) => {
                  if (!called) {
                    called = true;
                    resolve(y);
                  }
                },
                (r: any) => {
                  if (!called) {
                    called = true;
                    reject(r);
                  }
                }
              );
              return;
            }
          } catch (e) {
            if (!called) reject(e);
            return;
          }
        }
        this._state = 1;
        this._value = val;
        this._flush();
      };

      const reject = (err?: any) => {
        if (this._state !== 0) return;
        this._state = 2;
        this._value = err;
        this._flush();
      };

      try {
        executor(resolve, reject);
      } catch (e) {
        reject(e);
      }
    }

    private _flush() {
      const state = this._state;
      const val = this._value;
      const list = this._handlers;
      this._handlers = [];
      defer(() => {
        for (let i = 0; i < list.length; i++) {
          const h = list[i];
          const cb = state === 1 ? h.onFulfilled : h.onRejected;
          if (typeof cb === "function") {
            try {
              h.resolve(cb(val));
            } catch (err) {
              h.reject(err);
            }
          } else if (state === 1) {
            h.resolve(val);
          } else {
            h.reject(val);
          }
        }
      });
    }

    then(onFulfilled?: any, onRejected?: any) {
      return new PolyfillPromise((resolve, reject) => {
        this._handlers.push({ onFulfilled, onRejected, resolve, reject });
        if (this._state !== 0) {
          this._flush();
        }
      });
    }

    catch(onRejected?: any) {
      return this.then(undefined, onRejected);
    }

    finally(onFinally?: (() => void) | null) {
      const handler =
        typeof onFinally === "function" ? onFinally : () => undefined;
      return this.then(
        (v: any) => PolyfillPromise.resolve(handler()).then(() => v),
        (r: any) =>
          PolyfillPromise.resolve(handler()).then(() => {
            throw r;
          })
      );
    }

    static resolve(val?: any) {
      if (val instanceof PolyfillPromise) return val;
      return new PolyfillPromise((resolve) => resolve(val));
    }

    static reject(err?: any) {
      return new PolyfillPromise((_, reject) => reject(err));
    }

    static all(iterable: Iterable<any>) {
      return new PolyfillPromise((resolve, reject) => {
        const items = Array.from(iterable || []);
        if (items.length === 0) {
          resolve([]);
          return;
        }
        const results = new Array(items.length);
        let remaining = items.length;
        for (let i = 0; i < items.length; i++) {
          ((idx: number) => {
            PolyfillPromise.resolve(items[idx]).then(
              (val: any) => {
                results[idx] = val;
                remaining--;
                if (remaining === 0) resolve(results);
              },
              reject
            );
          })(i);
        }
      });
    }

    static race(iterable: Iterable<any>) {
      return new PolyfillPromise((resolve, reject) => {
        const items = Array.from(iterable || []);
        for (let i = 0; i < items.length; i++) {
          PolyfillPromise.resolve(items[i]).then(resolve, reject);
        }
      });
    }

    static allSettled(iterable: Iterable<any>) {
      const items = Array.from(iterable || []);
      return PolyfillPromise.all(
        items.map((item) =>
          PolyfillPromise.resolve(item).then(
            (value: any) => ({ status: "fulfilled", value }),
            (reason: any) => ({ status: "rejected", reason })
          )
        )
      );
    }
  }

  globalObj.Promise = PolyfillPromise;
}

let hasCompleteMap = false;
if (typeof Map === "function") {
  try {
    const probe = new Map([["a", 1]]);
    hasCompleteMap =
      probe.get("a") === 1 && typeof probe.values === "function";
  } catch {
    hasCompleteMap = false;
  }
}
if (!hasCompleteMap) {
  const globalObj = (
    typeof window !== "undefined" ? window : globalThis
  ) as any;

  class PolyfillMap<K = any, V = any> {
    private _keys: K[] = [];
    private _vals: V[] = [];

    constructor(entries?: Iterable<[K, V]> | Array<[K, V]> | null) {
      if (entries) {
        const list = Array.isArray(entries) ? entries : Array.from(entries);
        for (let i = 0; i < list.length; i++) {
          const pair = list[i];
          if (pair) this.set(pair[0], pair[1]);
        }
      }
    }

    get size(): number {
      return this._keys.length;
    }

    private _indexOf(key: K): number {
      for (let i = 0; i < this._keys.length; i++) {
        const k = this._keys[i];
        if (k === key || (k !== k && key !== key)) return i;
      }
      return -1;
    }

    has(key: K): boolean {
      return this._indexOf(key) !== -1;
    }

    get(key: K): V | undefined {
      const idx = this._indexOf(key);
      return idx === -1 ? undefined : this._vals[idx];
    }

    set(key: K, value: V): this {
      const idx = this._indexOf(key);
      if (idx === -1) {
        this._keys.push(key);
        this._vals.push(value);
      } else {
        this._vals[idx] = value;
      }
      return this;
    }

    delete(key: K): boolean {
      const idx = this._indexOf(key);
      if (idx === -1) return false;
      this._keys.splice(idx, 1);
      this._vals.splice(idx, 1);
      return true;
    }

    clear(): void {
      this._keys.length = 0;
      this._vals.length = 0;
    }

    forEach(cb: (value: V, key: K, map: this) => void, thisArg?: any): void {
      for (let i = 0; i < this._keys.length; i++) {
        cb.call(thisArg, this._vals[i], this._keys[i], this);
      }
    }

    keys() {
      let i = 0;
      const keys = this._keys;
      const iterKey =
        typeof Symbol !== "undefined" && Symbol.iterator
          ? Symbol.iterator
          : "@@iterator";
      const iter: any = {
        next: () =>
          i < keys.length
            ? { value: keys[i++], done: false }
            : { value: undefined, done: true },
        [iterKey]: () => iter,
      };
      return iter;
    }

    values() {
      let i = 0;
      const vals = this._vals;
      const iterKey =
        typeof Symbol !== "undefined" && Symbol.iterator
          ? Symbol.iterator
          : "@@iterator";
      const iter: any = {
        next: () =>
          i < vals.length
            ? { value: vals[i++], done: false }
            : { value: undefined, done: true },
        [iterKey]: () => iter,
      };
      return iter;
    }

    entries() {
      let i = 0;
      const keys = this._keys;
      const vals = this._vals;
      const iterKey =
        typeof Symbol !== "undefined" && Symbol.iterator
          ? Symbol.iterator
          : "@@iterator";
      const iter: any = {
        next: () =>
          i < keys.length
            ? { value: [keys[i], vals[i++]] as [K, V], done: false }
            : { value: undefined, done: true },
        [iterKey]: () => iter,
      };
      return iter;
    }

    [typeof Symbol !== "undefined" && Symbol.iterator
      ? Symbol.iterator
      : "@@iterator"]() {
      return this.entries();
    }
  }

  globalObj.Map = PolyfillMap;
}

let hasCompleteSet = false;
if (typeof Set === "function") {
  try {
    const probe = new Set([1]);
    hasCompleteSet = probe.has(1) && typeof probe.values === "function";
  } catch {
    hasCompleteSet = false;
  }
}
if (!hasCompleteSet) {
  const globalObj = (
    typeof window !== "undefined" ? window : globalThis
  ) as any;

  class PolyfillSet<T = any> {
    private _items: T[] = [];

    constructor(values?: Iterable<T> | Array<T> | null) {
      if (values) {
        const list = Array.isArray(values) ? values : Array.from(values);
        for (let i = 0; i < list.length; i++) {
          this.add(list[i]);
        }
      }
    }

    get size(): number {
      return this._items.length;
    }

    private _indexOf(val: T): number {
      for (let i = 0; i < this._items.length; i++) {
        const v = this._items[i];
        if (v === val || (v !== v && val !== val)) return i;
      }
      return -1;
    }

    has(val: T): boolean {
      return this._indexOf(val) !== -1;
    }

    add(val: T): this {
      if (this._indexOf(val) === -1) {
        this._items.push(val);
      }
      return this;
    }

    delete(val: T): boolean {
      const idx = this._indexOf(val);
      if (idx === -1) return false;
      this._items.splice(idx, 1);
      return true;
    }

    clear(): void {
      this._items.length = 0;
    }

    forEach(cb: (value: T, value2: T, set: this) => void, thisArg?: any): void {
      for (let i = 0; i < this._items.length; i++) {
        const v = this._items[i];
        cb.call(thisArg, v, v, this);
      }
    }

    values() {
      let i = 0;
      const items = this._items;
      const iterKey =
        typeof Symbol !== "undefined" && Symbol.iterator
          ? Symbol.iterator
          : "@@iterator";
      const iter: any = {
        next: () =>
          i < items.length
            ? { value: items[i++], done: false }
            : { value: undefined, done: true },
        [iterKey]: () => iter,
      };
      return iter;
    }

    keys() {
      return this.values();
    }

    entries() {
      let i = 0;
      const items = this._items;
      const iterKey =
        typeof Symbol !== "undefined" && Symbol.iterator
          ? Symbol.iterator
          : "@@iterator";
      const iter: any = {
        next: () => {
          if (i >= items.length) return { value: undefined, done: true };
          const v = items[i++];
          return { value: [v, v] as [T, T], done: false };
        },
        [iterKey]: () => iter,
      };
      return iter;
    }

    [typeof Symbol !== "undefined" && Symbol.iterator
      ? Symbol.iterator
      : "@@iterator"]() {
      return this.values();
    }
  }

  globalObj.Set = PolyfillSet;
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  // 1. Detect :focus-visible selector support so legacy browsers can use html.no-focus-visible rules
  try {
    document.querySelector(":focus-visible");
  } catch {
    document.documentElement.classList.add("no-focus-visible");
  }

  // 2. Polyfill URLSearchParams when absent (Chrome < 49) OR plain-object record constructor (Chrome < 61)
  if (typeof window.URLSearchParams !== "function") {
    class PolyfillURLSearchParams {
      private _pairs: Array<[string, string]> = [];

      constructor(
        init?: string | string[][] | Record<string, string> | URLSearchParams
      ) {
        const safeDecode = (s: string): string => {
          const sp = s.replace(/\+/g, " ");
          try {
            return decodeURIComponent(sp);
          } catch {
            return sp;
          }
        };
        if (typeof init === "string") {
          const raw = init.charAt(0) === "?" ? init.slice(1) : init;
          if (raw) {
            const parts = raw.split("&");
            for (let i = 0; i < parts.length; i++) {
              const part = parts[i];
              if (!part) continue;
              const eqIdx = part.indexOf("=");
              const k = eqIdx === -1 ? part : part.slice(0, eqIdx);
              const v = eqIdx === -1 ? "" : part.slice(eqIdx + 1);
              this.append(safeDecode(k), safeDecode(v));
            }
          }
        } else if (Array.isArray(init)) {
          for (let i = 0; i < init.length; i++) {
            const pair = init[i];
            if (pair && pair.length >= 2) {
              this.append(String(pair[0]), String(pair[1]));
            }
          }
        } else if (init && typeof init === "object") {
          const rec = init as Record<string, string>;
          const keys = Object.keys(rec);
          for (let i = 0; i < keys.length; i++) {
            this.append(keys[i], String(rec[keys[i]]));
          }
        }
      }

      append(name: string, value: string): void {
        this._pairs.push([String(name), String(value)]);
      }

      delete(name: string): void {
        const key = String(name);
        this._pairs = this._pairs.filter((p) => p[0] !== key);
      }

      get(name: string): string | null {
        const key = String(name);
        for (let i = 0; i < this._pairs.length; i++) {
          if (this._pairs[i][0] === key) return this._pairs[i][1];
        }
        return null;
      }

      has(name: string): boolean {
        return this.get(name) !== null;
      }

      set(name: string, value: string): void {
        this.delete(name);
        this.append(name, value);
      }

      forEach(
        cb: (value: string, key: string, parent: this) => void,
        thisArg?: any
      ): void {
        for (let i = 0; i < this._pairs.length; i++) {
          cb.call(thisArg, this._pairs[i][1], this._pairs[i][0], this);
        }
      }

      entries() {
        let i = 0;
        const pairs = this._pairs;
        return {
          next: () =>
            i < pairs.length
              ? { value: pairs[i++], done: false }
              : { value: undefined, done: true },
        };
      }

      toString(): string {
        return this._pairs
          .map(
            (p) =>
              `${encodeURIComponent(p[0]).replace(/%20/g, "+")}=${encodeURIComponent(
                p[1]
              ).replace(/%20/g, "+")}`
          )
          .join("&");
      }
    }

    (window as any).URLSearchParams = PolyfillURLSearchParams;
  } else {
    try {
      const probe = new window.URLSearchParams({ a: "1" } as unknown as string);
      if (probe.toString() !== "a=1") {
        const NativeURLSearchParams = window.URLSearchParams;
        const PatchedURLSearchParams = function (
          init?:
            | string
            | string[][]
            | Record<string, string>
            | URLSearchParams
        ): URLSearchParams {
          if (
            init &&
            typeof init === "object" &&
            !Array.isArray(init) &&
            !(init instanceof NativeURLSearchParams) &&
            Object.prototype.toString.call(init) === "[object Object]"
          ) {
            const instance = new NativeURLSearchParams();
            const record = init as Record<string, string>;
            const keys = Object.keys(record);
            for (let i = 0; i < keys.length; i++) {
              const key = keys[i];
              instance.append(key, String(record[key]));
            }
            return instance;
          }
          return init === undefined
            ? new NativeURLSearchParams()
            : new NativeURLSearchParams(init as string);
        } as unknown as typeof URLSearchParams;
        PatchedURLSearchParams.prototype = NativeURLSearchParams.prototype;
        window.URLSearchParams = PatchedURLSearchParams;
      }
    } catch {
      // Ignore if URLSearchParams cannot be patched
    }
  }
}

// 2. Element.prototype.closest / append / replaceChildren (Chrome 41 / 54 / 86)
if (typeof Element !== "undefined") {
  if (!Element.prototype.closest) {
    Element.prototype.closest = function (selector: string) {
      let el: any = this;
      const matcher =
        el.matches ||
        el.webkitMatchesSelector ||
        el.msMatchesSelector;
      if (typeof matcher !== "function") return null;
      while (el && el.nodeType === 1) {
        if (matcher.call(el, selector)) return el;
        el = el.parentElement || el.parentNode;
      }
      return null;
    };
  }

  if (!Element.prototype.append) {
    Element.prototype.append = function (...nodes: (Node | string)[]) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        frag.appendChild(
          node instanceof Node ? node : document.createTextNode(String(node))
        );
      }
      this.appendChild(frag);
    };
  }

  if (!Element.prototype.replaceChildren) {
    Element.prototype.replaceChildren = function (...nodes: (Node | string)[]) {
      while (this.firstChild) {
        this.removeChild(this.firstChild);
      }
      if (nodes.length > 0) {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < nodes.length; i++) {
          const node = nodes[i];
          frag.appendChild(
            node instanceof Node ? node : document.createTextNode(String(node))
          );
        }
        this.appendChild(frag);
      }
    };
  }
}

// 3. String.prototype.padStart / padEnd (Chrome 57)
if (!String.prototype.padStart) {
  String.prototype.padStart = function (targetLength: number, padString = " ") {
    const len = targetLength >> 0;
    const str = String(this);
    if (str.length >= len) return str;
    const pad = String(padString || " ");
    const needed = len - str.length;
    let prefix = "";
    while (prefix.length < needed) {
      prefix += pad;
    }
    return prefix.slice(0, needed) + str;
  };
}

if (!String.prototype.padEnd) {
  String.prototype.padEnd = function (targetLength: number, padString = " ") {
    const len = targetLength >> 0;
    const str = String(this);
    if (str.length >= len) return str;
    const pad = String(padString || " ");
    const needed = len - str.length;
    let suffix = "";
    while (suffix.length < needed) {
      suffix += pad;
    }
    return str + suffix.slice(0, needed);
  };
}

// 4. Promise.prototype.finally (Chrome 63) & Promise.allSettled (Chrome 76)
if (typeof Promise !== "undefined") {
  if (!Promise.prototype.finally) {
    Promise.prototype.finally = function <T>(
      this: Promise<T>,
      onFinally?: (() => void) | null
    ): Promise<T> {
      const handler =
        typeof onFinally === "function" ? onFinally : () => undefined;
      return this.then(
        (value) => Promise.resolve(handler()).then(() => value),
        (reason) =>
          Promise.resolve(handler()).then(() => {
            throw reason;
          })
      );
    };
  }

  if (typeof (Promise as any).allSettled !== "function") {
    (Promise as any).allSettled = function (iterable: Iterable<unknown>) {
      const items = Array.from(iterable);
      return Promise.all(
        items.map((item) =>
          Promise.resolve(item).then(
            (value) => ({ status: "fulfilled" as const, value }),
            (reason) => ({ status: "rejected" as const, reason })
          )
        )
      );
    };
  }
}

// 5. Constructible DOMException (Chrome < 46), AbortController / AbortSignal (Chrome 66),
// XHR-backed fetch (Chrome < 42), and addEventListener({ signal, once }) (Chrome < 55 / 90)
if (typeof window !== "undefined") {
  let domExceptionConstructible = false;
  try {
    const NativeDE = (window as any).DOMException;
    if (typeof NativeDE === "function") {
      const probe = new NativeDE("test", "AbortError");
      domExceptionConstructible = probe && probe.name === "AbortError";
    }
  } catch {
    domExceptionConstructible = false;
  }
  if (!domExceptionConstructible) {
    const NativeDE = (window as any).DOMException;
    const PolyfillDOMException = function (
      message?: string,
      name?: string
    ) {
      const err = new Error(message === undefined ? "" : String(message));
      err.name = name === undefined ? "Error" : String(name);
      return err;
    } as any;
    if (NativeDE && NativeDE.prototype) {
      PolyfillDOMException.prototype = NativeDE.prototype;
    }
    (window as any).DOMException = PolyfillDOMException;
  }

  if (typeof (window as any).AbortController === "undefined") {
    type AbortListener = (ev: Event) => void;

    class PolyfillAbortSignal {
      aborted = false;
      reason: unknown = undefined;
      onabort: ((this: PolyfillAbortSignal, ev: Event) => void) | null = null;
      private listeners = new Map<EventListenerOrEventListenerObject, AbortListener>();

      addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions
      ) {
        if (type !== "abort" || !listener) return;
        const once = typeof options === "object" && options !== null && !!options.once;
        const rawFn: AbortListener =
          typeof listener === "function"
            ? listener
            : (ev: Event) => listener.handleEvent(ev);
        const fn: AbortListener = once
          ? (ev: Event) => {
              this.listeners.delete(listener);
              rawFn.call(this, ev);
            }
          : rawFn;
        this.listeners.set(listener, fn);
      }

      removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
        if (type !== "abort" || !listener) return;
        this.listeners.delete(listener);
      }

      dispatchEvent(event: Event): boolean {
        if (event.type !== "abort") return true;
        if (typeof this.onabort === "function") {
          this.onabort.call(this, event);
        }
        Array.from(this.listeners.values()).forEach((fn) => {
          try {
            fn.call(this, event);
          } catch {}
        });
        return true;
      }

      throwIfAborted() {
        if (this.aborted) {
          throw this.reason;
        }
      }
    }

    class PolyfillAbortController {
      readonly signal = new PolyfillAbortSignal();

      abort(reason?: unknown) {
        if (this.signal.aborted) return;
        this.signal.aborted = true;
        if (reason !== undefined) {
          this.signal.reason = reason;
        } else {
          try {
            this.signal.reason = new DOMException("Aborted", "AbortError");
          } catch {
            const err = new Error("Aborted");
            err.name = "AbortError";
            this.signal.reason = err;
          }
        }
        let evt: Event;
        try {
          evt = new Event("abort");
        } catch {
          evt = document.createEvent("Event");
          evt.initEvent("abort", false, false);
        }
        this.signal.dispatchEvent(evt);
      }
    }

    (window as any).AbortSignal = PolyfillAbortSignal;
    (window as any).AbortController = PolyfillAbortController;
  }

  // XHR-backed fetch polyfill for Chrome 37-41 (leaves window.ReadableStream/Request undefined
  // so hls.light-1.7.4 stays on its native XhrLoader).
  if (typeof window.fetch !== "function" && typeof XMLHttpRequest === "function") {
    const utf8ToArrayBuffer = (str: string): ArrayBuffer => {
      const bytes: number[] = [];
      for (let i = 0; i < str.length; i++) {
        let c = str.charCodeAt(i);
        if (c < 0x80) {
          bytes.push(c);
        } else if (c < 0x800) {
          bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
          const c2 = str.charCodeAt(++i);
          const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
          bytes.push(
            0xf0 | (cp >> 18),
            0x80 | ((cp >> 12) & 0x3f),
            0x80 | ((cp >> 6) & 0x3f),
            0x80 | (cp & 0x3f)
          );
        } else {
          bytes.push(
            0xe0 | (c >> 12),
            0x80 | ((c >> 6) & 0x3f),
            0x80 | (c & 0x3f)
          );
        }
      }
      const out = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) out[i] = bytes[i];
      return out.buffer;
    };

    const parseRawHeaders = (raw: string): Record<string, string> => {
      const map: Record<string, string> = {};
      if (!raw) return map;
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const val = line.slice(colon + 1).trim();
        map[key] = key in map ? `${map[key]}, ${val}` : val;
      }
      return map;
    };

    const createXhrResponse = (
      status: number,
      statusText: string,
      url: string,
      headerMap: Record<string, string>,
      bodyText: string
    ) => {
      const headers = {
        get(name: string): string | null {
          const key = String(name || "").toLowerCase();
          return Object.prototype.hasOwnProperty.call(headerMap, key)
            ? headerMap[key]
            : null;
        },
        has(name: string): boolean {
          const key = String(name || "").toLowerCase();
          return Object.prototype.hasOwnProperty.call(headerMap, key);
        },
      };
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        url,
        body: null,
        headers,
        text() {
          return Promise.resolve(bodyText);
        },
        json() {
          return new Promise((resolve, reject) => {
            try {
              resolve(JSON.parse(bodyText));
            } catch (e) {
              reject(e);
            }
          });
        },
        arrayBuffer() {
          return Promise.resolve(utf8ToArrayBuffer(bodyText));
        },
        clone() {
          return createXhrResponse(status, statusText, url, headerMap, bodyText);
        },
      };
    };

    (window as any).fetch = function (input: any, init?: any) {
      const opts = init || {};
      const url =
        typeof input === "string"
          ? input
          : input && typeof input.url === "string"
          ? input.url
          : String(input);
      const method = (opts.method ? String(opts.method) : "GET").toUpperCase();
      const signal = opts.signal;

      if (signal && signal.aborted) {
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      }

      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        let settled = false;

        const cleanup = () => {
          if (signal && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
          }
        };

        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            xhr.abort();
          } catch {}
          reject(new DOMException("Aborted", "AbortError"));
        };

        if (signal && typeof signal.addEventListener === "function") {
          signal.addEventListener("abort", onAbort, { once: true });
        }

        xhr.open(method, url, true);
        if (opts.credentials === "include") {
          xhr.withCredentials = true;
        }

        const reqHeaders = opts.headers;
        if (reqHeaders) {
          if (typeof reqHeaders.forEach === "function") {
            reqHeaders.forEach((value: any, key: string) => {
              try {
                xhr.setRequestHeader(key, String(value));
              } catch {}
            });
          } else if (typeof reqHeaders === "object") {
            const keys = Object.keys(reqHeaders);
            for (let i = 0; i < keys.length; i++) {
              const k = keys[i];
              try {
                xhr.setRequestHeader(k, String(reqHeaders[k]));
              } catch {}
            }
          }
        }

        xhr.onload = () => {
          if (settled) return;
          settled = true;
          cleanup();
          const status = xhr.status === 1223 ? 204 : xhr.status;
          if (status === 0) {
            reject(new TypeError("Network request failed"));
            return;
          }
          const bodyText =
            typeof xhr.responseText === "string"
              ? xhr.responseText
              : String((xhr as any).response || "");
          resolve(
            createXhrResponse(
              status,
              xhr.statusText || "",
              (xhr as any).responseURL || url,
              parseRawHeaders(xhr.getAllResponseHeaders() || ""),
              bodyText
            )
          );
        };

        xhr.onerror = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new TypeError("Network request failed"));
        };

        xhr.ontimeout = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new TypeError("Network request failed"));
        };

        xhr.onabort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new DOMException("Aborted", "AbortError"));
        };

        try {
          xhr.send(opts.body === undefined ? null : opts.body);
        } catch (err) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        }
      });
    };
  }

  // Test if EventTarget.addEventListener honors options objects (Chrome < 55) and { signal } (Chrome < 90)
  if (typeof EventTarget !== "undefined" && typeof (window as any).AbortController === "function") {
    let supportsListenerOptions = false;
    try {
      const optsProbe: any = {};
      Object.defineProperty(optsProbe, "once", {
        get() {
          supportsListenerOptions = true;
          return false;
        },
      });
      const testEl = document.createElement("div");
      testEl.addEventListener("x-opt-test", () => {}, optsProbe);
      testEl.removeEventListener("x-opt-test", () => {});
    } catch {
      supportsListenerOptions = false;
    }

    let supportsListenerSignal = false;
    try {
      const testEl = document.createElement("div");
      const testAc = new AbortController();
      let fired = false;
      testEl.addEventListener("x-sig-test", () => {
        fired = true;
      }, { signal: testAc.signal });
      testAc.abort();
      testEl.dispatchEvent(new Event("x-sig-test"));
      supportsListenerSignal = !fired;
    } catch {
      supportsListenerSignal = false;
    }

    if (!supportsListenerSignal || !supportsListenerOptions) {
      const origAdd = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (
        this: EventTarget,
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions
      ) {
        if (options && typeof options === "object") {
          const sig = options.signal;
          if ((sig && sig.aborted) || !listener) return;
          const captureFlag = !!options.capture;
          const onceFlag = !!options.once;
          let actualListener: EventListenerOrEventListenerObject = listener;
          if (onceFlag && !supportsListenerOptions) {
            actualListener = (ev: Event) => {
              this.removeEventListener(type, actualListener, captureFlag);
              if (typeof listener === "function") {
                listener.call(this, ev);
              } else if (typeof listener.handleEvent === "function") {
                listener.handleEvent(ev);
              }
            };
          }
          if (sig) {
            const onAbort = () => {
              this.removeEventListener(type, actualListener, captureFlag);
            };
            sig.addEventListener("abort", onAbort, { once: true });
          }
          if (supportsListenerOptions) {
            const cleanOpts: AddEventListenerOptions = {
              capture: captureFlag,
              once: onceFlag,
              passive: !!options.passive,
            };
            try {
              origAdd.call(this, type, actualListener, cleanOpts);
            } catch {
              origAdd.call(this, type, actualListener, captureFlag);
            }
          } else {
            origAdd.call(this, type, actualListener, captureFlag);
          }
          return;
        }
        origAdd.call(this, type, listener, !!options);
      };
    }
  }
}
