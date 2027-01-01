/** The bounds of the package, each of which a refusal or a notice names where a reader meets it. */
export const BOUNDS = Object.freeze({
  /** The most of one answer, in bytes as it streams and in values once it is parsed. */
  answerMib: 32,
  answerParts: 1_000_000,
  answerDepth: 32,
  /** The most one request takes, whatever its call allows. */
  requestMs: 30_000,
  /** Requests open at once; a further one waits inside its own time. */
  inFlight: 4,
  /** The most looks at one message each that go out together. */
  looks: 201,
  /** The messages a browse without a limit shows. */
  messages: 50,
  /** The queues, addresses, topics or subscriptions of a list, and the consumers or connections of one. */
  listed: 10_000,
  clients: 1_000,
  /** The editor's text in bytes, and the parts of it in characters. */
  commandBytes: 16_384,
  filter: 8_192,
  name: 4_096,
  id: 1_024,
  /** How long a refused password is not sent, and the longest that grows to. */
  refusedMs: 10 * 60_000,
  refusedMostMs: 24 * 60 * 60_000,
  refusedSignIns: 1_000,
  /** How long a password the broker took counts as the right one, and the most a request waits for another's answer. */
  takenMs: 10_000,
  behindMs: 1_000,
});

/** A count as a sentence says it. */
export const counted = (count: number): string => count.toLocaleString("en-US");
