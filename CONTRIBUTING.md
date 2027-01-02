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

## A new engine or compatible product

Every engine a manifest declares and every product under its `compatibility` stands in the published list `products.json` and in the list of the [README](README.md).
A pull request that adds one, or changes its name, also does this:

1. Add its line to `catalog/product-facts.json`: the category, and for a compatible product its id, which stays for ever, also when it gets an engine of its own.
   A new package adds its block there.
2. Run `bun run products:write` and commit what it changes in `README.md` and `catalog/`.
   It draws a generic icon for an engine without a logo; a logo of the product itself is optional, and goes to `catalog/logos/` with its source in `catalog/logo-sources.json`.

[catalog/README.md](catalog/README.md) describes the categories and the form of an id, and a test names the line that is missing.

## Changesets

The packages are versioned with [Changesets](https://github.com/changesets/changesets), because each package keeps its own version and changelog while all of them are released from this one repository, and a release publishes only the packages a change names.

A pull request that changes what a package would publish adds a changeset naming that package:

1. Run `bunx changeset`, pick the packages you changed and the kind of bump (patch, minor or major).
2. Describe the change in a sentence or two, as it should read in the package's changelog.
3. Commit the file it writes under `.changeset/` with your change.

A change to the repository's own files, such as CI, scripts or these documents, needs no changeset unless it reaches a published file, as the root LICENSE and scripts/release/published-form.ts do.
CI's "Pull Request Changesets" check measures what a package would publish: it builds the published files of the SDK and of every provider at the pull request's base and at its head, and fails the pull request unless a changeset names each package whose files differ (`scripts/pr-published-files.ts`).
So a change to the lockfile or the toolchain needs a changeset for every package it reaches, and a change that reaches no published file, such as a provider's source layout or comments, which its minified bundle drops, needs none.
A changeset that releases the SDK covers every provider that declares it, as the next paragraph describes, since the SDK release releases them too.
A Dependabot pull request that changes a provider's bundled dependency fails it too, until a maintainer adds the changeset.
The check also fails a pull request that deletes a changeset still pending on `main`, or removes a package from one, unless a changeset it adds names that package again, because the change it describes would never be released.
Rewording a pending changeset or changing its bump, to a lower one too, is not refused, since the package is still released.

Every provider package bundles the SDK code it uses, so each one declares `"@libredb/provider-sdk": "workspace:*"` in its `dependencies` (`scripts/tests/guards/provider-sdk-dependency.test.ts`).
With that declaration every SDK release also releases every provider package as a patch, rebuilt on the new SDK, and its changelog names the SDK version.
The published `package.json` carries no `dependencies`, so the declaration never reaches npm.

When a pull request with a changeset merges, the release workflow opens or updates a pull request titled `chore(release): version packages`, which raises the versions and writes the changelogs.
Merging that pull request publishes every package whose new version npm does not hold yet, through npm trusted publishing (OIDC) with provenance, and tags each release as `<package name>@<version>`.
No one publishes from a laptop.

The release then publishes the provider catalog, `@libredb/provider-catalog`, with a row for every provider version it published, so Studio's provider installer can tell which versions to install, and with the list of every engine and compatible product, `products.json`.
Beside them it publishes `needs.json`, which says which of those versions need a newer Studio and is worked out by the release, and a signature over the whole package.
Its version follows the catalog's sequence, so it needs no changeset.
If a release fails, run the same release again before anything else is merged.
It publishes what npm lacks: the provider packages by name, then the SDK, then the catalog.
To withdraw a published provider version, add it to `catalog/withdrawals.json` with its reason and advisory, as [catalog/README.md](catalog/README.md) describes.

## How a change reaches Studio

LibreDB Studio takes these packages from npm at pinned versions.
So a provider change reaches Studio users in two steps: a release here, then a pull request in [LibreDB Studio](https://github.com/libredb/libredb-studio) that bumps the pin and passes Studio's own checks.

## Security

Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue.
