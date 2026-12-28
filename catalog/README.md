# @libredb/provider-catalog

The provider catalog of [LibreDB Studio](https://github.com/libredb/libredb-studio): one file, `catalog.json`, which names every provider package version the release of [libredb-studio-plugins](https://github.com/libredb/libredb-studio-plugins) published.
Studio's provider installer verifies this package as it verifies a provider package, then installs a provider version only when the catalog holds a row for it with the same integrity and no withdrawal.
The package holds data only: no code, no dependency and no script.

## The document

```json
{
  "schema": "libredb.provider-catalog/1",
  "sequence": 14,
  "packages": {
    "@libredb/provider-redis": {
      "0.1.4": {
        "integrity": "sha512-...",
        "contract": "0.1",
        "engines": ["redis"],
        "native": false,
        "stateDirectory": false,
        "unpackedSize": 477909,
        "withdrawn": null,
        "review": null
      }
    }
  }
}
```

- `sequence` rises by one with each catalog the release publishes, and the package's version is `1.<sequence>.0`, so an older catalog can be told from a newer one.
- `integrity` is the npm integrity of the tarball the release published, `contract` the manifest's contract, `engines` the manifest's engine ids, `native` and `stateDirectory` whether the manifest's `runtime` declares native addons or a state directory, and `unpackedSize` the tarball's unpacked size.
- `withdrawn` is null, or the reason the version was withdrawn and its advisory.
- `review` is null: this schema defines no other value.

## How the release builds it

`scripts/release/publish.ts` and `scripts/release/catalog.ts` build the catalog in the release, after packing every package it publishes and before publishing any.
The base is the catalog of the registry's latest version of this package, since each of its rows names a version a release published before it.
Each provider version the release publishes adds its row, read from its manifest and from the tarball the release then publishes.
The catalog is published last, after every provider version it names, so it never names a version the registry lacks, and a release that cannot build it publishes nothing.
A provider version the registry holds without a row, which a release that failed before publishing its catalog leaves behind, gets its row in the next release, rebuilt and accepted only when its tarball's integrity is the registry's.

`seed.json` is the base of the first catalog only: the rows of every provider version published before the catalog existed that passes Studio's checks (its integrity, the registry's signature, provenance from the release workflow on `main`, and the trusted publisher).
It was written once, on 2026-12-14, from the registry's packuments, tarballs and attestations: 144 versions of the 42 provider packages pass.
Each `0.0.0-stage` placeholder and each `0.1.0`, published before the packages' trusted publishers were bound, fails those checks and has no row.
After the first catalog each of its rows must stay in the published catalog as the seed states it, so an edit to it is refused rather than ignored.

## Withdrawing a version

Add the version to `withdrawals.json`, with one line saying why and the advisory that says so, or `none` where there is none:

```json
{
  "@libredb/provider-redis": {
    "0.1.3": { "reason": "It reads a reply of more than 512 MiB into memory.", "advisory": "GHSA-xxxx-xxxx-xxxx" }
  }
}
```

The release that follows the merge publishes the next catalog with that row's `withdrawn` set, and Studio's installer refuses the version from then on.
A withdrawal stays: a release refuses a catalog whose withdrawals file no longer lists a version the published catalog withdraws.
The file needs no changeset, since the catalog's version follows its sequence and not Changesets.
