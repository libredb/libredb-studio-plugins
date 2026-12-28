# The RabbitMQ captures

The package's replay, codec, hostile-peer, agent-boundary and MCP-boundary tests read what real RabbitMQ brokers sent and answered, byte for byte, from the files under this directory.
Every capture names the broker it came from in its `$captured` member: the image, its digest, the broker version and the day it was taken, and for a capture of a seeded broker the hash of the seed (`seedHash()` of `tests/live/rabbitmq-seed.ts`).

| Directory | What it holds | Written by |
|---|---|---|
| `4.4.1/amqp` | the same as `4.3.6/amqp` | `tests/live/rabbitmq-captures.ts` |
| `4.4.1/management` | the management API's errors and its answers to the GETs a `studio-reader` session sends to open, to list the tree and to read a stream; no browsing session, so no answer of a queue's detail, its bindings, the alarms or the plugin list | `tests/live/rabbitmq-captures.ts` |
| `4.4.1/agent-boundary` | the same as `4.3.6/agent-boundary` | `tests/live/rabbitmq-agent-boundary.ts` |
| `4.3.6/amqp`, `4.2.9/amqp`, `nightly/amqp` | each stream read's AMQP 0-9-1 conversation, both directions, and the broker's own errors | Studio's legacy `tests/live/rabbitmq-evidence.ts` |
| `4.3.6/management`, `4.2.9/management`, `nightly/management` | the management API's answers to every GET a surface sends, and its errors | Studio's legacy `tests/live/rabbitmq-evidence.ts` |
| `4.3.6/agent-boundary`, `4.2.9/agent-boundary` | what each broker does with every call the agent's closed table never sends, and the agent's own read | Studio's legacy `tests/live/rabbitmq-agent-boundary.ts`, on the broker its `run.sh` starts |
| `4.3.6/mcp-boundary` | each `run_rabbitmq_read` request as the MCP route ran it, admitted or refused, with the broker's counters | Studio's legacy `tests/live/rabbitmq-mcp-boundary.ts`, on the broker its `run.sh` starts |
| `queue-details.json` | the management API's answer for one queue's detail on 4.2.9, 4.3.6 and a 4.3.6 with its statistics off or replaced by totals, with and without a consumer, a shovel and a user of a 300-byte name among them | by hand: the answers of `GET /api/queues/%2F/<name>`, whole, on brokers its `$captured` member describes |
| `queue-listing.json` | the management API's answer to the console's queue read on 4.2.9, 4.3.6 and a 4.3.6 with its statistics off | by hand: the answer whole, on brokers its `$captured` member describes |
| `broker-listings.json` | the management API's answers to the console's other reads of the broker, to a user with the monitoring tag and one without it, on 4.2.9, 4.3.6 and a 4.3.6 with its statistics off in either way | by hand: the answers whole, on brokers its `$captured` member describes |
| `queue-peeks.json` | the management API's answer to each request a peek sends, on 4.2.9, 4.3.6 and 4.4.1: the queue's check, the feature flags and the POST, for queues of each kind, hostile headers, AMQP 1.0 messages and dead letters | by hand: the answers as sent, on brokers its `$captured` member describes |
| `docker` | the package's compose file and the files its brokers and the CI step mount | by hand; its README says what each does |
| `legacy-*.json` | Studio's legacy declaration, register row, capabilities, generators, language, admission and tree answers the package was held to at its move | copied from Studio's tree, as each test that reads one says |

The 4.4.1, 4.3.6 and 4.2.9 images are the three the manifest's compatibility names as tested; the nightly image is a 4.3 branch build that carries the broker's conversion fix, kept for the frames that fix changed.

## Frozen evidence

The three writers of the 4.3.6, 4.2.9 and nightly captures drove Studio's legacy RabbitMQ provider class through recording seams, and left with it when RabbitMQ moved into this package, at the parent of that move (242a431e9).
Each is frozen evidence, and each `run.sh` beside a boundary capture starts the broker it was taken on and records nothing.

The captures of a new broker version are taken with the package's own writers, `tests/live/rabbitmq-captures.ts` on a seeded broker and `tests/live/rabbitmq-agent-boundary.ts` on a fresh one, each as its header says.
They drive the package's record through a recording management transport and AMQP dial, and refuse a version that has captures.
No writer of the package takes an MCP-boundary capture, so 4.3.6 alone has one; `tests/live/rabbitmq-mcp-read.ts` checks that path on a live broker.
The live checks compare what Studio answers with the seed, and write nothing here.

The 4.3.6 and 4.2.9 401 capture of the guest user's localhost-only rule was taken with a broker configuration that restored that rule (`docker/rabbitmq/evidence/guest-loopback.conf` at 242a431e9); it left with its writer, and git history keeps it.
