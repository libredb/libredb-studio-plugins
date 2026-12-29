# Spanner wire definitions

The package's client speaks Spanner's gRPC API as the `.proto` files in this directory define it.
Nothing here is edited by hand: the vendored files are upstream's bytes, and `descriptor.ts` is generated from them.

## Provenance

The files come from `googleapis/googleapis` at the commit `c103646a1383cfaedcf3c4c8aa6a33f6c5b27bf5`; the repository has no releases.
Each file was fetched with `gh api -H "Accept: application/vnd.github.raw" "repos/googleapis/googleapis/contents/<upstream path>?ref=<commit>"`.
The package's `tests/unit/descriptor.test.ts` holds every vendored file to the digest recorded here.

| Vendored file | Upstream path | SHA-256 |
|---|---|---|
| `LICENSE` | `LICENSE` | `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4` |
| `google/longrunning/operations.proto` | `google/longrunning/operations.proto` | `5d2e7f9eeb55b8417b50e0a536a092babd32d26e4fbeb7099c6cdcda6e16db9c` |
| `google/rpc/status.proto` | `google/rpc/status.proto` | `f5bfd262e6705c7ae73f32e0ad8ee20ce8c0a2578df8c4f76ebf76b572f295ed` |
| `google/spanner/admin/database/v1/spanner_database_admin.proto` | `google/spanner/admin/database/v1/spanner_database_admin.proto` | `fa994e07e4dbfb8f5bbee68e94cbcb82a960efb1b295ee3149bb4bc4f6938c66` |
| `google/spanner/v1/commit_response.proto` | `google/spanner/v1/commit_response.proto` | `08babec895cfac4ed14d0b92e9a6538002234dbbee9be88a810ca539cfdb01c3` |
| `google/spanner/v1/result_set.proto` | `google/spanner/v1/result_set.proto` | `2b6f55981c999dfc361b2a62184469eae7a1aa8c049722b093181cd80ef15c28` |
| `google/spanner/v1/spanner.proto` | `google/spanner/v1/spanner.proto` | `2d8668014885d9d55dcdad00d7fb3a085d543f422779c51befdf2693d790aabb` |
| `google/spanner/v1/transaction.proto` | `google/spanner/v1/transaction.proto` | `a1831e30f7481cccada7616404c11ec38c6d49379db45c0996fe693ad4d17e53` |
| `google/spanner/v1/type.proto` | `google/spanner/v1/type.proto` | `a71cf6208ae59cb7966ba77d85bec55315718f244122275f4a6cc9fecba40abb` |

Every `.proto` file carries the Apache License 2.0 header, `LICENSE` is the repository's copy of that licence, and the repository has no NOTICE file at that commit.

## What the descriptor holds

The ten calls the package makes, and of their messages the fields it sends and reads: the lists `CALLS` and `KEPT` of the generator.
So the client cannot encode a mutation, a read by keys, a partitioned statement, a batch, or a transaction that begins inside a statement, whatever a caller asks of it.
The files these protos import and nothing here needs are not vendored; the generator parses each file by itself and fails where a kept field's type is missing.

## Regenerating the descriptor

Run `node scripts/generate-spanner-descriptor.mjs` from the package's directory after any change in this directory, and commit the result.
To move to another commit, replace the files, update the commit and the digests above, and regenerate; that is a provider change, measured again like any other.
