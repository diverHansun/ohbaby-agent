/** A bare tool schema describes a parameterless object at the provider boundary. */
export function toolParameterSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return Object.keys(schema).length === 0 ? { type: "object" } : schema;
}
