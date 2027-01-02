# libredb-studio-plugins

This repository holds the database providers of [LibreDB Studio](https://github.com/libredb/libredb-studio): `sdk/` is `@libredb/provider-sdk`, and each `providers/<name>/` is one provider package, `@libredb/provider-<name>`.
It is a Bun workspace, and every package is published to npm under its own version.
Studio takes the packages from npm at exact pinned versions, never from this repository, so a change reaches Studio users only after a release here and a pin bump there.
`README.md` and `CONTRIBUTING.md` are the contributor guides, `sdk/README.md` is the provider author's guide and `sdk/CONTRACT.md` holds the provider contract.

## Commands

Bun 1.5.0 and Node.js 24 are required; the release dry run also needs npm 11 or 12 (CI installs 12.2.3).

```bash
bun install --frozen-lockfile
bun scripts/run-tests.ts providers/postgres            # the tests of one package
bun scripts/run-tests.ts sdk/tests/sql/entry.test.ts   # one test file
bun scripts/run-tests.ts --list                        # what would run, running nothing
bun run typecheck    # the Bun version, then bun check over the whole repository
bun run lint         # the Bun version, then bun lint --type-aware, reading .oxlintrc.json; an unused disable comment is an error
bun run format       # the Bun version, then a bun fmt check over the JavaScript and TypeScript files; `bun run format:fix` writes
bun run knip         # unused files, exports and dependencies
(cd providers/postgres && node build.mjs --outdir "$PWD/../../dist/postgres")   # build one package; --outdir is absolute
bun run gate         # the Bun version, format, lint, typecheck, knip, every test with coverage, the coverage floor, every build
bun scripts/release/publish.ts --dry-run --all   # CI's release dry run: builds and packs every package, publishes nothing
bun providers/postgres/tests/live/postgres-read-only-live.ts   # a live check; it starts its own Docker containers
```

- Run tests through `scripts/run-tests.ts`, never `bun test <directory>`: the runner gives each test file its own process, because module state, globals, `process.env` and prototype members set by one file reach the next file in the same process (a module mock no longer does, since Bun 1.5).
- Flags for `bun test` go after a selector and `--`, as in `bun scripts/run-tests.ts sdk -- --bail`; `bun run test -- --bail` does not work.
- CI runs `bun run gate` on every pull request, with the release dry run and a secret scan, so run the gate before you call a change done.
  Line coverage must stay at 90% in each package (`scripts/check-coverage.mjs`), read from a full run, never a partial one.
- The runner starts one process per CPU and the gate is memory-heavy: run one full gate at a time, never two in parallel, and bound a test run with `--jobs=N`.
- `bun run format` checks the JavaScript and TypeScript files under `sdk/`, `providers/` and `scripts/` and the root `*.ts`, `*.mts` and `*.mjs`, the scope the `[fmt]` section of `bunfig.toml` lists (`scripts/tests/guards/format-scope.test.ts`).
  Both scripts pass `--no-config`, so no Prettier configuration and no `.editorconfig` in or above the checkout decides the verdict: the line width is `bunfig.toml`'s `printWidth`, and the indentation (two spaces), the line end (LF) and the final newline are bun fmt's defaults.
  A statement kept as written carries a bare `// prettier-ignore` on the line before it, with the reason on the line above that.

## Layout and constraints

- A provider package holds `package.json`, the manifest `libredb-provider.json`, `src/`, `build.mjs` (esbuild with `minify` and `keepNames`), `README.md`, `docs/<name>.md`, and `tests/` with `unit/`, `integration/`, `helpers/`, `fixtures/` and often `live/`.
- Every engine id a manifest declares needs `tests/integration/<type-id>-provider.test.ts` in the package that declares it.
- `tests/live/` drives real engines in Docker and the runner never collects it.
  Start a live file by hand; CI runs only those `.github/workflows/live-checks.yml` and `.github/workflows/host-acceptance.yml` name.
- Studio imports each built bundle into its own process, which is Node.js in its released image, while the tests here run under Bun: `src/` must work on Node 24 and on Bun.
  `engines.node` (`>=24.0.0`) is the floor promised to Studio, so do not raise it.
- A package imports only its own files, Node built-ins, its declared dependencies and `@libredb/provider-sdk`, never another provider package.
- In `sdk/src/` and `providers/*/src/`, the lint refuses `process.env`, `process.cwd()`, `globalThis`, `console`, the global `fetch` and a floating promise, and a disable comment for one of these fails a guard.
- The root `.oxlintrc.json` sets the lint rules; the `[lint]` table of `bunfig.toml` and every `.gitignore` also decide what `bun lint` reports, since it skips a git-ignored file even when it is tracked.
  `scripts/tests/guards/no-rule-lifting-files.test.ts` fails on a tracked lint configuration below the root, a tracked `.eslintignore`, a root `oxlint-suppressions.json` and a tracked file that git ignores.
  `scripts/tests/guards/lint-disable-reasons.test.ts` fails on a tracked lint disable comment with no reason after ` -- `.
- `sdk/src/` names no engine: an engine's fact belongs in that engine's package and manifest.
- The type check is `bun check`, Bun's own port of TypeScript, with `--incremental false` so it writes no build-info file.
  `typescript` is TypeScript 7, the native `tsc`, which builds the SDK's declarations and runs in its pack test.
  Code that needs the compiler API imports `@typescript/typescript6`.
- The SDK's `exports` point at `src/` on purpose and tsdown builds it only at pack time (`sdk/scripts/pack.ts`), so never add a `dist/` under `sdk/`.
- `sdk/src/manifest/digests.ts`, `absent-readings.ts` and `compose.ts` decide what Studio's reviewed grants mean: change them only when the task requires it, and say so.
- A change to a provider's manifest, to `sdk/src/manifest/`, to `.github/`, to the scripts the release runs or to the root `package.json`, `bunfig.toml` or `tsconfig.json` asks for the approval of a second person, whom `.github/CODEOWNERS` names.
  Give no other path an owner (`scripts/tests/guards/codeowners.test.ts`).
- `scripts/tests/`, mostly its `guards/`, holds repository-wide rules as tests, and a failing one names what to change.
  For example, a new engine or compatible product needs its line in `catalog/product-facts.json`, and a Markdown path cited in any tracked file must name a tracked file.

## Files to keep in step

- A package's `README.md` is held to its manifest (`scripts/tests/provider-readmes.test.ts`), and its `docs/<name>.md` states its fields and measured behaviour: update both with the change that makes them untrue.
- In a manifest, leave out a member the engine has none of: the validator refuses a member stated at the value its absence already reads as (`default-stated`).
- For a new package, engine or compatible product, or a changed product name, add its line to `catalog/product-facts.json` (its category, and the lasting id of a product where that is not its engine id) and run `bun run products:write`, as `catalog/README.md` says.
  A company's logo goes unchanged to `catalog/logos/<product id>.<ext>` with its source in `catalog/logo-sources.json`; the command draws an engine without one a generic icon.
- Generated files are written by their generators, never by hand.
  `bun.lock` comes from `bun install`.
  `sdk/src/manifest/manifest-types.generated.ts` and `manifest-schema.generated.ts` come from `bun run --cwd sdk manifest:types`, after a change to `manifest.schema.json`.
  The list between the markers of `README.md` and the new lines of `catalog/product-ids.json` and the generic icons of `catalog/logos/` come from `bun run products:write`.
  `scripts/contract-ratchet.baseline.json` comes from `bun run contract:ratchet:write`.
  Every `CHANGELOG.md` and version number comes from the release workflow.

## Changesets, patches and releases

- A pull request that changes what a package would publish adds a changeset naming that package, `.changeset/<short-name>.md`: front matter `"<package name>": patch` (or `minor`, `major`), then the changelog text, one sentence per line.
  `bunx changeset` writes one interactively.
  The "Pull Request Changesets" check builds the published files of the SDK and every provider at the base and the head and names each package whose files differ (`scripts/pr-published-files.ts`), so a change to CI, scripts or the repository's own documents that reaches no published file needs none, and a lockfile or toolchain change may need several.
  It also fails a pull request that deletes a changeset pending on `main` or removes a package from one, unless a changeset the pull request adds names that package again.
- Never run `scripts/release/publish.ts` without `--dry-run`, `bun run version-packages` or `npm publish`.
  A merge to `main` that carries changesets opens the `chore(release): version packages` pull request, and merging that one publishes from `.github/workflows/release.yml` alone: npm trusted publishing with provenance, only the versions npm lacks, one tag `<package name>@<version>` each.
- Make a dependency patch with `bun patch <name>@<version>`, then `bun patch --commit node_modules/<name> --patches-dir providers/<package>/patches`.
  It must be `providers/<package>/patches/<name>@<version>.patch`, named in the root `patchedDependencies` and recorded in `bun.lock`.
  A version bump of a patched dependency needs its patch remade: Bun only warns when a patch stops applying, and `scripts/tests/guards/patched-dependencies.test.ts` and the package's build test fail instead.

## Working rules

- Write everything that lands in the repository or on GitHub in English: code comments, documents, commit messages, pull request and issue text.
- Use no emoji, and never an em dash or an en dash: write a comma, a colon, a full stop or a plain hyphen.
- In Markdown, put each sentence on its own line.
- Add no AI attribution: no `Co-Authored-By` line for an AI in a commit, and no "Generated with ..." signature in a pull request, issue, comment or release note.
- Commit, push, open a pull request, merge or publish only when the human asks.
  Work on a branch from `main`, and never commit to `main` directly.
- Give commits and pull requests a conventional title that names the package: `fix(postgres): ...`, `feat(sdk): ...`, `test(redis): ...`, `ci: ...`.
- A pull request from outside the maintainers changes at most one provider package: split work across several providers into one pull request per provider (`scripts/pr-scope.ts` checks it in CI).
  Maintainers may open one pull request across providers, such as a dependency or toolchain upgrade.
- Match the style of the code around the change, and keep the diff to the task: no unrequested refactor, rename or file move.
- Start every change in behaviour with a test that fails without it.
  Start a bug fix by reproducing the bug the way a user meets it, before proposing a fix.
- Raise errors explicitly: no fallback, silent recovery or guard that hides a symptom.
- A lint failure or a flaky test is a real defect, held to the same standard as the feature work.
- For a defect unrelated to the task: fix it if it is small and in scope, otherwise record it as an issue, and never grow the current pull request with it.
- Report a vulnerability privately, as `SECURITY.md` says, never in a public issue or pull request.
