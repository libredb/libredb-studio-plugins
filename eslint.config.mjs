import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

// libredb-studio's ESLint rules for its provider packages, written for this repository: the
// TypeScript recommended set, the warnings Studio keeps, the narrow type-aware promise rules
// over every package's source, and the provider source coupling lint.
// The rule messages cite libredb-studio's toolchain document by a URL pinned at the last commit before the split.
const eslintConfig = defineConfig([
  globalIgnores(["dist/**", "coverage/**"]),
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{js,mjs,cjs,ts,mts,cts}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": "warn",
      "prefer-const": "warn",
    },
  },
  // Narrow type-aware safety net: these rules need the real TypeScript type checker
  // (projectService), so they are scoped to the packages' source to keep lint fast and to
  // catch unhandled-promise bugs where they matter most.
  ...tseslint.config({
    files: ["sdk/src/**/*.ts", "providers/*/src/**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
    },
  }),
  // Provider source coupling lint, libredb-studio's rule for its provider packages: a
  // provider package's source reads no environment variable, no working directory, no
  // process-global state and no console, so a provider takes every value from the connection
  // and the context the host passes. It is a lint-time coupling check, not a security
  // control: a driver under node_modules reading a proxy variable, `const p = process`, a
  // `require` with a computed name, `createRequire(import.meta.url)("process")` and a dynamic
  // `import("node:process")` pass it, and the kit's poisoned-environment run is what checks a
  // provider at run time.
  // There is no exception list, and noInlineConfig makes an eslint-disable comment inert here,
  // because a per-line exception is an exception list too.
  // Every value reference to globalThis and global is refused, not only an assignment to one of
  // their properties: a provider that wrote process-global state through an alias
  // (`const holder = globalThis`) would pass a rule on the left-hand side of an assignment, which
  // cannot see it. A type-only `typeof globalThis` is
  // not a value reference and stays allowed.
  // console goes through no-restricted-globals rather than no-console, which misses
  // `const { warn } = console`.
  // A provider dials HTTP through the SDK's request (@libredb/provider-sdk/net), whose lookup
  // is the host's egress service and whose agent is the session's own, so the global fetch
  // (no lookup hook, and a proxy variable can carry it) and an HTTP module's global agent (a
  // socket pool shared with every other caller in the process) are refused: the agent
  // imported by name, read as a member or destructured, and a namespace import of an HTTP
  // module, which reaches it as a member (import the names used). A request that names no agent and
  // so falls back to the global one is not visible to a lint; the SDK's request always names
  // one.
  // The SDK (sdk/) is loaded into Studio's process with every provider, so it is covered too.
  {
    files: ["sdk/src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}", "providers/*/src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-properties": [
        "error",
        {
          object: "process",
          property: "env",
          message:
            'A provider reads no environment variable, proxy variables included: take the value from the connection or the context the host passes (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint").',
        },
        {
          object: "process",
          property: "cwd",
          message:
            'A provider does not depend on the working directory: take a path from the connection or the context the host passes (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint").',
        },
      ],
      "no-restricted-globals": [
        "error",
        {
          name: "globalThis",
          message:
            'A provider keeps no process-global state and reads none: keep state in the provider instance and take timers or clocks as parameters (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint").',
        },
        {
          name: "global",
          message:
            'A provider keeps no process-global state and reads none: keep state in the provider instance and take timers or clocks as parameters (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint").',
        },
        {
          name: "console",
          message:
            'A provider writes nothing to the console: report through the result, an error or the context the host passes (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint").',
        },
        {
          name: "fetch",
          message:
            "A provider dials HTTP through the SDK's request (@libredb/provider-sdk/net), whose lookup is the host's egress service and whose agent is the session's own, never fetch or a global agent (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, \"Provider source coupling lint\").",
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[property.name='globalAgent']",
          message:
            "A provider dials HTTP through the SDK's request (@libredb/provider-sdk/net), whose lookup is the host's egress service and whose agent is the session's own, never fetch or a global agent (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, \"Provider source coupling lint\").",
        },
        {
          selector: "ObjectPattern > Property[key.name='globalAgent']",
          message:
            "A provider dials HTTP through the SDK's request (@libredb/provider-sdk/net), whose lookup is the host's egress service and whose agent is the session's own, never fetch or a global agent (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, \"Provider source coupling lint\").",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "process",
              message:
                'A provider does not import process: its environment and working directory are the host\'s (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint").',
            },
            {
              name: "node:process",
              message:
                'A provider does not import process: its environment and working directory are the host\'s (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint").',
            },
            {
              name: "console",
              message:
                'A provider writes nothing to the console: report through the result, an error or the context the host passes (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint").',
            },
            {
              name: "node:console",
              message:
                'A provider writes nothing to the console: report through the result, an error or the context the host passes (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, "Provider source coupling lint").',
            },
            {
              name: "http",
              importNames: ["globalAgent"],
              message:
                "A provider dials HTTP through the SDK's request (@libredb/provider-sdk/net), whose lookup is the host's egress service and whose agent is the session's own, never fetch or a global agent (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, \"Provider source coupling lint\").",
            },
            {
              name: "node:http",
              importNames: ["globalAgent"],
              message:
                "A provider dials HTTP through the SDK's request (@libredb/provider-sdk/net), whose lookup is the host's egress service and whose agent is the session's own, never fetch or a global agent (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, \"Provider source coupling lint\").",
            },
            {
              name: "https",
              importNames: ["globalAgent"],
              message:
                "A provider dials HTTP through the SDK's request (@libredb/provider-sdk/net), whose lookup is the host's egress service and whose agent is the session's own, never fetch or a global agent (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, \"Provider source coupling lint\").",
            },
            {
              name: "node:https",
              importNames: ["globalAgent"],
              message:
                "A provider dials HTTP through the SDK's request (@libredb/provider-sdk/net), whose lookup is the host's egress service and whose agent is the session's own, never fetch or a global agent (https://github.com/libredb/libredb-studio/blob/5422b92b14b7c3ba4543a113f97d9eadbb3aa959/docs/TOOLCHAIN.md, \"Provider source coupling lint\").",
            },
          ],
        },
      ],
    },
  },
]);

export default eslintConfig;
