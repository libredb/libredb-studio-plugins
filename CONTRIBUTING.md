# Contributing

Thank you for helping with the LibreDB providers.
The [README](README.md) says how to install, test and build a package; this page says how a change gets in and how it is released.

## Workflow

1. Open an issue first for anything larger than a small fix, so the approach can be agreed before you write it.
2. Branch from `main` and open the pull request against `main`.
3. Give the pull request a conventional title, such as `fix(postgres): ...` or `feat(sdk): ...`, naming the package it changes.
4. Keep a pull request to one provider package, and open one pull request per provider for work that touches several.
   Each provider is reviewed, released and pinned in Studio on its own, so a pull request across providers cannot be reviewed, released or reverted one provider at a time.
   Only maintainers open pull requests that span providers, such as a toolchain or dependency upgrade, and CI checks this on every pull request.

## Tests first

Every change in behaviour starts with a test that fails without it.
Each package keeps its tests under its own `tests/` directory, and the runner runs each test file in its own process, so a module mock in one file never reaches another.
A test that needs a real database server goes under `tests/live/` and is started by hand; CI does not run it.

## The gate

Run `bun run gate` before you ask for a review.
CI runs the same gate on every pull request, plus a dry run of the release that builds and packs every package, and a secret scan.
Line coverage must stay at 90% or more in each package.

## Changesets

The packages are versioned with [Changesets](https://github.com/changesets/changesets), because each package keeps its own version and changelog while all of them are released from this one repository, and a release publishes only the packages a change names.

A change that users of a package should receive needs a changeset:

1. Run `bunx changeset`, pick the packages you changed and the kind of bump (patch, minor or major).
2. Describe the change in a sentence or two, as it should read in the package's changelog.
3. Commit the file it writes under `.changeset/` with your change.

A change to the repository's own files, such as CI, scripts or these documents, needs no changeset.
CI's "Pull Request Changesets" check fails a pull request that changes any file of a package outside its `tests/` and `CHANGELOG.md` without adding a changeset that names that package (`scripts/pr-changesets.ts`).
A provider package's `package.json` counts only where its published form changes, so a change to its `dependencies`, `devDependencies` or `scripts` alone needs no changeset.
It also builds every provider's published files at the pull request's base and at its head, and fails it unless a changeset names each provider whose files differ, so a change to the lockfile or the toolchain names every provider it reaches (`scripts/pr-published-files.ts`).
A changeset that releases the SDK covers every provider that declares it, as the next paragraph describes, since the SDK release releases them too.
A Dependabot pull request that changes a provider's bundled dependency fails it too, until a maintainer adds the changeset.

Every provider package bundles the SDK code it uses, so each one declares `"@libredb/provider-sdk": "workspace:*"` in its `dependencies` (`scripts/tests/guards/provider-sdk-dependency.test.ts`).
With that declaration every SDK release also releases every provider package as a patch, rebuilt on the new SDK, and its changelog names the SDK version.
The published `package.json` carries no `dependencies`, so the declaration never reaches npm.

When a pull request with a changeset merges, the release workflow opens or updates a pull request titled `chore(release): version packages`, which raises the versions and writes the changelogs.
Merging that pull request publishes every package whose new version npm does not hold yet, through npm trusted publishing (OIDC) with provenance, and tags each release as `<package name>@<version>`.
No one publishes from a laptop.

The release then publishes the provider catalog, `@libredb/provider-catalog`, with a row for every provider version it published, so Studio's provider installer can tell which versions to install.
Its version follows the catalog's sequence, so it needs no changeset.
To withdraw a published provider version, add it to `catalog/withdrawals.json` with its reason and advisory, as [catalog/README.md](catalog/README.md) describes.

## How a change reaches Studio

LibreDB Studio takes these packages from npm at pinned versions.
So a provider change reaches Studio users in two steps: a release here, then a pull request in [LibreDB Studio](https://github.com/libredb/libredb-studio) that bumps the pin and passes Studio's own checks.

## Security

Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue.
