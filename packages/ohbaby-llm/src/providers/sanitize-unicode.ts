import { toUSVString } from "node:util";

/** Bound a diagnostic excerpt in UTF-16 units without splitting a surrogate pair. */
export function sliceHeadSafe(value: string, maxUnits: number): string {
  let end = Math.max(0, Math.min(value.length, maxUnits));
  if (
    end < value.length &&
    /[\uD800-\uDBFF]/.test(value.charAt(end - 1)) &&
    /[\uDC00-\uDFFF]/.test(value.charAt(end))
  )
    end--;
  return toUSVString(value.slice(0, end));
}

/** Signed blocks are opaque. For encrypted Responses items only the ciphertext is opaque. */
export type OpaqueWireFields = ReadonlyMap<object, true | "encrypted_content">;

/** Clean only the JSON sent to the SDK. Keep unchanged branches of the input. */
export function sanitizeWirePayload<T>(input: T, opaque?: OpaqueWireFields): T {
  function visit(value: unknown): unknown {
    if (typeof value === "string") return toUSVString(value);
    if (value === null || typeof value !== "object") return value;
    const preserved = opaque?.get(value);
    if (preserved === true) return value;

    if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      for (let index = 0; index < value.length; index++) {
        const item = visit(value[index]);
        if (item !== value[index]) (copy ??= value.slice())[index] = item;
      }
      return copy ?? value;
    }

    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const record = value as Record<string, unknown>;
    let entries: [string, unknown][] | undefined;
    const keys = Object.keys(record);
    for (const [index, key] of keys.entries()) {
      const cleanKey = toUSVString(key);
      const item = key === preserved ? record[key] : visit(record[key]);
      if (!entries && (cleanKey !== key || item !== record[key])) {
        entries = keys.slice(0, index).map((k) => [k, record[k]]);
      }
      entries?.push([cleanKey, item]);
    }
    if (!entries) return value;
    const result = Object.fromEntries(entries);
    if (Object.keys(result).length !== keys.length)
      throw new Error("JSON keys collide after Unicode normalization.");
    return result;
  }
  return visit(input) as T;
}
