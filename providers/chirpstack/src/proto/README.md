# ChirpStack v4.20.2 wire definitions

The package's gRPC client speaks ChirpStack's API as the `.proto` files in this directory define it.
Nothing here is edited by hand: the vendored files are upstream's bytes, and `descriptor.ts` is generated from them.

## Provenance

Every file but `google/LICENSE` comes from `chirpstack/chirpstack` at the tag `v4.20.2`, commit `fbdd5bf76b67807670a0240b11bffc7034ac09d5`.
`google/LICENSE` comes from `googleapis/googleapis` at the commit `2c30d35bd78a30fa133cd42c362930b7fa2c51e6`, the last commit that touched it, because ChirpStack ships Google's two files without their licence text.
The package's `tests/unit/descriptor.test.ts` holds every vendored file to the digest recorded here.

| Vendored file | Upstream path | SHA-256 |
|---|---|---|
| `LICENSE` | `LICENSE` | `47da514a8c728fb4873f12ffc574f8d4f16ea75973e69d2715cd4e2e02cb99d4` |
| `api/application.proto` | `api/proto/api/application.proto` | `c805de075a5b9826797b1688fdc5f8a99faf7e575c772e633df34b28d97a3883` |
| `api/device.proto` | `api/proto/api/device.proto` | `c98cc3778faa3d7a261e67136701b93891a86d59a078a314e4730029df61d90d` |
| `api/device_profile.proto` | `api/proto/api/device_profile.proto` | `4c7018d9a4beb23408dcc4c76ebfc564540d80a59fc0c9d1ae53564c999a8f06` |
| `api/gateway.proto` | `api/proto/api/gateway.proto` | `d9b2f4cecd1036d8717263e47a6d514512971c07af9fdae30aff77fba70071ee` |
| `api/internal.proto` | `api/proto/api/internal.proto` | `f47755502c33626fc053a0d4f6d82513576469bd19f4f6028a390963cbdc03d3` |
| `api/multicast_group.proto` | `api/proto/api/multicast_group.proto` | `e7937478e5f59a9acd679fe6ebf0d5fab59e8c7e4274d19bd80b3f84a9743e74` |
| `api/tenant.proto` | `api/proto/api/tenant.proto` | `56c508a26a02318f6b5070e01b3ccceb6dc11c2e7e8e833fdacc3dec32903411` |
| `api/user.proto` | `api/proto/api/user.proto` | `66235a907de1a407a921bb4ecaa509605f399211cbd14e117c6926b2b9578390` |
| `common/common.proto` | `api/proto/common/common.proto` | `2c92517e786d83bd05fe6b510b8df7d252097a854e7e9f009ed18a57cd874e70` |
| `google/LICENSE` | `LICENSE` | `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4` |
| `google/api/annotations.proto` | `api/proto/google/api/annotations.proto` | `d3d3b4bbe80c0481c35507376f5653fcfdfcbdc7f168aab097f25ae643b7ebe8` |
| `google/api/http.proto` | `api/proto/google/api/http.proto` | `2ffe191f209a9a68e30f0493c66d5ce15be8deac276d55bcd4127f8cc7f453e2` |

ChirpStack's files are under the MIT licence, and `google/api/annotations.proto` and `google/api/http.proto` are under the Apache License 2.0, as their headers say.
Seven of the `api` files define the services the package reads.
The eighth, `api/user.proto`, `common/common.proto` and the two Google files are here because those files import them.

## What the descriptor holds

`descriptor.ts` holds the 19 methods of `src/methods.ts` and the messages they reach, with the field names the `.proto` files spell and without their comments and REST routes.
No write, no method that answers a key and no field that carries one is in it, and `tests/unit/descriptor.test.ts` checks each of the three.

## Regenerating the descriptor

Run `node scripts/generate-chirpstack-descriptor.mjs` from the package's directory after any change in this directory or in `src/methods.ts`, and commit the result.
To move to another ChirpStack release, replace its files with that release's, update the tag, the commit and the digests above, and regenerate.
A new release is a provider change and is measured again like any other.
