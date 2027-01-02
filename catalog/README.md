# @libredb/provider-catalog

The provider catalog of [LibreDB Studio](https://github.com/libredb/libredb-studio), in three files, the logos one of them names, and a signature over them all.
`catalog.json` names every provider package version the release of [libredb-studio-plugins](https://github.com/libredb/libredb-studio-plugins) published, and Studio's provider installer reads it.
`products.json` lists every database engine and every compatible product those packages connect to, for anyone who wants to show, count or search them.
`needs.json` names the provider versions that need a newer Studio, and the Studio release that is new enough.
`catalog.sigstore.json` is the release workflow's signature over every other file of the package.
Studio's provider installer verifies this package as it verifies a provider package, then installs a provider version only when the catalog holds a row for it with the same integrity and no withdrawal.
The package holds data only: no code, no dependency and no script.

## catalog.json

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

Studio reads this file as a closed document and refuses a member it does not know, so nothing is added to it without a new schema.

## products.json

One flat list with one row for each product, an engine first and then the products that connect through it:

```json
{
  "schema": "libredb.provider-products/1",
  "products": [
    {
      "id": "postgres",
      "name": "PostgreSQL",
      "kind": "engine",
      "engine": "postgres",
      "category": "SQL",
      "package": "@libredb/provider-postgres",
      "version": "0.5.8",
      "location": "external",
      "tested": ["18.4"],
      "logo": "https://cdn.jsdelivr.net/npm/@libredb/provider-catalog@1.<sequence>.0/logos/postgres.svg"
    },
    {
      "id": "timescaledb",
      "name": "TimescaleDB",
      "kind": "compatible",
      "engine": "postgres",
      "category": "Time-series",
      "package": "@libredb/provider-postgres",
      "version": "0.5.8",
      "location": "external",
      "tested": ["2.29.2"],
      "logo": "https://cdn.jsdelivr.net/npm/@libredb/provider-catalog@1.<sequence>.0/logos/timescaledb.svg"
    }
  ]
}
```

- `id` is the product's own id, unique over the whole list: lower case letters, digits and single hyphens between them.
- `name` is the name to show.
- `kind` is `engine` for an engine a package declares, and `compatible` for a product that connects through one because it speaks its protocol.
- `engine` is the engine id Studio connects the product through, for an engine its own.
- `category` is what the product is, by itself and not by its engine, one of `SQL`, `Analytics`, `Federated`, `Document`, `Key-value`, `Wide-column`, `Graph`, `Vector`, `Search`, `Time-series`, `Logs`, `Streaming`, `Object store`, `Industrial`, `Network`, `Directory`, `Platform`, `Office and CRM`, `Healthcare`.
- `package` and `version` are the provider package and its published version, which `catalog.json` beside it holds and does not withdraw.
- `location` is `external` for a database the user already has, and `embedded` for a store Studio carries and creates itself.
- `tested` names the versions the package was measured against, and is empty for an engine that was measured only through its compatible products.
- `logo` is the address of the product's picture in this very version of the package, an SVG, PNG or JPG file, or null for a compatible product without one.

Read it from the npm package, for example at `https://cdn.jsdelivr.net/npm/@libredb/provider-catalog/products.json`.
A cache may hold an address without a version for a week, so a build names an exact version, as in `@libredb/provider-catalog@1.<sequence>.0/products.json`.
Count from the list and keep no number beside it: the engines are the rows whose `kind` is `engine`, the products a user can connect to are the rows whose `location` is `external`, and the packages are the distinct values of `package`.
Ignore a member you do not know, since a later version may add one without a new schema.
An `id` stays with its product for ever, also when the product is renamed or gets an engine of its own, so it is safe to keep in a link or a table.
For an engine it is the engine id, unless the product was listed under another id before.
So take the engine id from `engine`, never from `id`, to join a row with a manifest or with the `engines` of `catalog.json`.
A package whose version is withdrawn has no row until a new version is released, and neither has a product that the repository has removed, or a compatible one it has renamed, since its package's published version.

A site can load `logo` as it stands, since the address names an exact version and its file never changes.
To serve the pictures itself instead, it copies the directory `logos` of this package, for example out of `npm pack @libredb/provider-catalog`, and uses the last part of each `logo` as the file name.

## needs.json

```json
{
  "schema": "libredb.provider-needs/1",
  "baseline": "0.23.0",
  "studio": [
    { "version": "2.9.0", "sdk": "0.21.0" }
  ],
  "packages": {
    "@libredb/provider-redis": { "0.2.0": { "sdk": "0.24.0" } }
  }
}
```

(The package row is an example.)

- `baseline` is a version of `@libredb/provider-sdk` that never changes: no Studio that reads this file holds an older one.
- `packages` holds a row for each provider version that needs a newer SDK than the baseline, and `sdk` is the oldest one whose Studio reads it.
  A version without a row needs no more than the baseline.
- `nativeWith` names the environment variables with which the version needs a native file it does not hold.
  Where each of them is unset or empty on the server, the version runs without the file.
  Where a version's row in `catalog.json` states `native` and it has no `nativeWith` here, it does not say that it works without its file, and Studio takes it as one that always needs it.
- `studio` lists the Studio releases on npm, each with the one SDK it holds, so the lowest release whose `sdk` is not below a row's is the one that row needs.
  Where none is listed, the version needs a Studio newer than any this catalog knows.

Ignore a member you do not know, since a later version may add one without a new schema.

## catalog.sigstore.json

npm's own provenance proves the package's tarball, and needs the registry.
This signature proves the files themselves, so a copy that came another way, from a mirror or as a directory, can be checked without one.

It is a [Sigstore](https://www.sigstore.dev/) bundle over an [in-toto statement](https://github.com/in-toto/attestation).
To check it, hold the package to all of these:

- The bundle verifies against the public Sigstore's trust root, for the issuer `https://token.actions.githubusercontent.com` and the identity `https://github.com/libredb/libredb-studio-plugins/.github/workflows/release.yml@refs/heads/main`, compared whole.
- The certificate names the source repository `https://github.com/libredb/libredb-studio-plugins`, in its extension `1.3.6.1.4.1.57264.1.12`.
- The payload type is `application/vnd.in-toto+json`, and the statement's `predicateType` is `https://github.com/libredb/libredb-studio-plugins/provider-catalog/v1`.
- The `predicate` states this package's name and version and the `sequence` of `catalog.json`.
- The statement's `subject` names exactly the files of the package but `catalog.sigstore.json`, each with its sha256.

The first two are how `scripts/release/sign-statement.mjs` checks the bundle before the release publishes it, with the npm package `sigstore`.

## Logos and rights

The company and project logos and the product names belong to their owners.
They are here only to name the product a package connects to.
A few are the mark of the company or the foundation behind a product and not the product's own, such as Microsoft's for Garnet and the feather of the Apache Software Foundation for Apache Kyuubi.
They are not under this package's MIT licence, and they imply no partnership with LibreDB and no approval by the owners.
`logo-sources.json`, which the package holds too, names the page or the icon set each file is from.
The Devicon files are under the MIT licence, copyright (c) 2015 konpa.
Simple Icons is under CC0-1.0, and states another licence for some of its icons: the line of a logo in `logo-sources.json` names the licence of that icon, such as the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) for the marks of the Apache Software Foundation.
The files it calls `LibreDB: generic icon` are LibreDB's own drawings under this package's licence, and are not the logo of the product they stand for.

## How the release builds it

`scripts/release/publish.ts` and `scripts/release/catalog.ts` build the catalog in the release, after packing every package it publishes and before publishing any.
The base is the catalog of the registry's latest version of this package, since each of its rows names a version a release published before it.
Each provider version the release publishes adds its row, read from its manifest and from the tarball the release then publishes.
The catalog is published last, after every provider version it names, so it never names a version the registry lacks, and a release that cannot build it publishes nothing.
Beside it goes `products.json`, which `scripts/release/products.ts` builds from the manifest each listed version was published with, so a row states what the version it names does.
`scripts/release/needs.ts` works out `needs.json`: the oldest released SDK whose own validator admits a version's manifest, or the one that brought the newest member its answers hold by the SDKs' own types, whichever is higher.
Nothing of it is written by hand, and a release and its dry run print each need with its reason, then each member newer than the baseline with the number of packages it holds back.
Then `scripts/release/statement.ts` names every file of the package for the signature, which is made before anything is published, so a release that cannot sign publishes nothing either.
A provider version the registry holds without a row, which a release that failed before publishing its catalog leaves behind, gets its row in the next release, rebuilt and accepted only when its tarball's integrity is the registry's.

`seed.json` is the base of the first catalog only: the rows of every provider version published before the catalog existed that passes Studio's checks (its integrity, the registry's signature, provenance from the release workflow on `main`, and the trusted publisher).
It was written once, on 2026-12-14, from the registry's packuments, tarballs and attestations: 144 versions of the 42 provider packages pass.
Each `0.0.0-stage` placeholder and each `0.1.0`, published before the packages' trusted publishers were bound, fails those checks and has no row.
After the first catalog each of its rows must stay in the published catalog as the seed states it, so an edit to it is refused rather than ignored.

## Adding a product

Two facts of `products.json` stand in no manifest: the category of a product, and its id where that is not its engine id.
They are written by hand in `product-facts.json`, with a block for each package and a line for each product by its name in the manifest:

```json
  "@libredb/provider-cassandra": {
    "Apache Cassandra": { "category": "Wide-column" },
    "ScyllaDB": { "category": "Wide-column", "id": "scylladb" }
  },
```

An engine states no id, since its engine id is its id.
The one exception is a product that was listed under another id before it got an engine of its own: when Apache Doris gets the engine `doris`, its line there keeps `"id": "apache-doris"`, and its logo keeps its file name.
The id of a compatible product is its well-known name in lower case with hyphens, such as `apache-doris`, without a status like "(incubating)".

Then run `bun run products:write`.
It sorts `product-facts.json`, adds the new ids to `product-ids.json`, writes the list of the repository's `README.md`, and draws the generic icon of an engine that has no logo file.
`product-ids.json` is the record of every id, and `scripts/tests/release/products.test.ts` fails when a recorded id is gone or names another product.
Where a product was renamed or is supported no longer, change its line of the record by hand in the same pull request, so the change is reviewed as one.

A run of the release publishes this package only when `catalog.json` or `needs.json` changes, so a change to a category or a logo alone reaches npm with the next run that publishes a provider version, or with the first run after a Studio release.
A Studio release starts no run here: a push to `main` does, and a start by hand.
These files need no changeset.

## Adding or changing a logo

A product has at most one file, `logos/<product id>.svg`, `.png` or `.jpg`, of at most 16 KiB, unchanged from its source.
Put it there, take out the file it replaces, and state its page, or its icon set with the version and the licence, on the product's line of `logo-sources.json`, where the ids are sorted.
An engine always has a file: `bun run products:write` draws its generic icon from the shapes in its manifest, writes the line `LibreDB: generic icon`, and overwrites no file.
After a change to those shapes, delete the generic icon and run the command again.
For some engines, such as Db2, Neo4j, Milvus, Qdrant, InfluxDB and Oxia, the owner's logo is deliberately not used, so replace a generic icon only when the maintainers decided it.
`scripts/release/logos.ts` holds the rules for a file: an SVG may hold shapes, gradients of its own and a title, and no script, style, link or reference out of the file.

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
