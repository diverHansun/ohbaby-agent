/**
 * React selects its build on first import. Use the value from CLI startup,
 * before project configuration, defaulting to production for fast redraws.
 * Restore only NODE_ENV before the core host or a child command can inherit it.
 */
export async function preloadReact(
  initialNodeEnv: string | undefined,
): Promise<void> {
  const current = process.env.NODE_ENV;
  process.env.NODE_ENV = initialNodeEnv ?? "production";
  try {
    // Keep the selection in effect until every import settles, even on failure.
    const results = await Promise.allSettled([
      import("react"),
      import("react/jsx-runtime"),
      import("ink"),
    ]);
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  } finally {
    if (current === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = current;
  }
}
