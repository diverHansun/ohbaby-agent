import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: [
      "packages/*/src/**/*.test.ts",
      "packages/*/src/**/*.test.tsx",
      "apps/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.tsx",
      "tests/**/*.test.ts",
      "tests/**/*.test.tsx",
    ],
    exclude: ["**/node_modules/**", "**/dist/**", "**/*.e2e.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: [
        "packages/*/src/**/*.ts",
        "packages/*/src/**/*.tsx",
        "apps/*/src/**/*.ts",
        "apps/*/src/**/*.tsx",
      ],
      exclude: [
        "node_modules/",
        "**/dist/",
        "packages/**/*.test.ts",
        "packages/**/*.test.tsx",
        "apps/**/*.test.ts",
        "apps/**/*.test.tsx",
        "packages/**/__tests__/",
        "packages/*/src/index.ts",
      ],
    },
    setupFiles: ["tests/setup/vitest-env.ts"],
    testTimeout: 10000,
  },
  resolve: {
    alias: [
      {
        find: "ohbaby-llm",
        replacement: resolve(__dirname, "./packages/ohbaby-llm/src/index.ts"),
      },
      {
        find: "react/jsx-dev-runtime",
        replacement: resolve(
          __dirname,
          "./packages/ohbaby-cli/node_modules/react/jsx-dev-runtime.js",
        ),
      },
      {
        find: "react/jsx-runtime",
        replacement: resolve(
          __dirname,
          "./packages/ohbaby-cli/node_modules/react/jsx-runtime.js",
        ),
      },
      {
        find: "react",
        replacement: resolve(
          __dirname,
          "./packages/ohbaby-cli/node_modules/react/index.js",
        ),
      },
      {
        find: "ohbaby-agent/process-identity",
        replacement: resolve(
          __dirname,
          "./packages/ohbaby-agent/src/shell/process-identity.ts",
        ),
      },
      {
        find: "ohbaby-agent/home",
        replacement: resolve(
          __dirname,
          "./packages/ohbaby-agent/src/paths/ohbaby-home.ts",
        ),
      },
      {
        find: "ohbaby-agent",
        replacement: resolve(__dirname, "./packages/ohbaby-agent/src/index.ts"),
      },
      {
        find: "ohbaby-sdk",
        replacement: resolve(__dirname, "./packages/ohbaby-sdk/src/index.ts"),
      },
      {
        find: "ohbaby-cli",
        replacement: resolve(__dirname, "./packages/ohbaby-cli/src/index.ts"),
      },
      {
        find: "ohbaby-server/startup-records",
        replacement: resolve(
          __dirname,
          "./packages/ohbaby-server/src/runtime/daemon/startup-records.ts",
        ),
      },
      {
        find: "ohbaby-server",
        replacement: resolve(
          __dirname,
          "./packages/ohbaby-server/src/index.ts",
        ),
      },
    ],
  },
});
