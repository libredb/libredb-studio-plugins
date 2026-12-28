# ChirpStack 4.20.2 answers

`answers.json` is what a real ChirpStack answered on 2026-12-28, whole and unedited but for the one replacement below.
The server was `chirpstack/chirpstack@sha256:8dc272e14f323c1cbc437a3fda2eff6a130bea060db9eb906d3a5bbdba772f74`, seeded by `tests/live/seed.ts` and asked by `tests/live/capture.ts`.
Run `bun run live:chirpstack --capture` from the package's directory to write it again: every identifier but the EUIs changes, and the tests read them from `ids`.

- `ids`: the identifiers of the seed's objects.
- `calls`: one unary call each, with the kind of key that asked (`tenant`, `admin` or `login`), the request, and the answer or the gRPC code and text that refused it.
- `streams`: what one stream sent in 2.5 seconds, the bodies as ChirpStack wrote them.

Bytes are in base64, and 64-bit numbers are text.

The value of the devices' `door_code` variable, the seed's own secret, is replaced by `removed`.
No other secret is in these answers, and the capture refuses to write a file that holds an API key or any key of the seed.

Nothing in `answers.json` is made by hand.
Answers the server did not give, such as a body that carries a key, are made in the tests that need them and say so there.
