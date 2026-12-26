/**
 * React picks its build from NODE_ENV when it is first loaded, and falls back
 * to the development one, which takes about three times as long per redraw.
 * bin.ts imports this file before anything that loads React, and none of its
 * own code runs until NODE_ENV is put back: commands the agent runs inherit
 * it, and `npm install` would skip a project's development dependencies.
 */
if (process.env.NODE_ENV === undefined) {
  process.env.NODE_ENV = "production";
  try {
    await Promise.all([
      import("react"),
      import("react/jsx-runtime"),
      import("ink"),
    ]);
  } finally {
    delete process.env.NODE_ENV;
  }
}

export {};
