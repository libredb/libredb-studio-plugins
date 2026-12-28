# Captured answers of The Things Stack 3.37.0

`answers.json` holds what a real server answered to the package's own requests, and `auth-info.json` what it answered to `GET /api/v3/auth_info` for an API key of each kind.
`refusals.json` holds what it answered to requests it refuses, each beside the route and the ids asked for.

- Server: `thethingsnetwork/lorawan-stack` at the digest the manifest names as tested, with PostgreSQL and Redis at the digests in `tests/live/stack.ts`.
- Captured: 2026-12-28, by `bun run live:thethingsstack -- --capture`, which starts that server, fills it (`tests/live/seed.ts`) and writes the files (`tests/live/captures.ts`).
- Requests: each route with the field mask of `src/routes.ts`, a list with a limit of 1,000.
- Replaced: the id of each API key, by `KEYID`, and the `uplink_token` of each uplink, by `made-uplink-token`.
  Nothing else was changed, and nothing was added.

Every name, identifier, position and address in them is made up or belongs to a container network that no longer exists.
Session keys, root keys and gateway secrets are not in them, since the package does not ask for them; the tests that put such fields into an answer make them up in the test.
