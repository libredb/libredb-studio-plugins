/** The reads one call of the record makes: each bounded, and the names of the keys their answers lost kept. */
import type { ChirpstackClient, EntryStream, ReadCall } from "./grpc-client";
import { leftOut, shownText } from "./shown-text";
import type { StreamMethod, UnaryAnswers, UnaryMethod } from "./messages";

/** The most time one unary read takes. */
const UNARY_DEADLINE_MS = 10_000;
/** The most characters of one label; ChirpStack takes names of up to 100. */
const LABEL_CHARACTERS = 200;

export interface Reads {
  call<Method extends UnaryMethod>(method: Method, request: object): Promise<UnaryAnswers[Method]>;
  /** Opens a stream whose entries lose their keys as answers do. */
  stream(method: StreamMethod, request: object, call: ReadCall): EntryStream;
  /** The sentence for the key members dropped from the answers so far; undefined when there are none. */
  leftOut(): string | undefined;
  /** A name the server wrote, as the tree shows it. */
  label(text: string): string;
}

/** Reads over `client`, opened with the key `secretForms` are of, that end at `call`'s deadline or, for a unary one, after ten seconds. */
export function readsOf(client: ChirpstackClient, call: ReadCall, secretForms: readonly string[]): Reads {
  const dropped = new Set<string>();
  const note = (names: readonly string[]) => {
    for (const name of names) dropped.add(name);
  };
  return {
    async call(method, request) {
      const deadline = Math.min(call.deadline, Date.now() + UNARY_DEADLINE_MS);
      const answer = await client.call(method, request, { deadline, signal: call.signal });
      note(answer.dropped);
      return answer.value;
    },
    stream(method, request, bounds) {
      const stream = client.stream(method, request, bounds);
      return {
        async read() {
          const entry = await stream.read();
          note(entry?.dropped ?? []);
          return entry;
        },
        get truncated() {
          return stream.truncated;
        },
        cancel: () => stream.cancel(),
      };
    },
    leftOut: () => (dropped.size === 0 ? undefined : leftOut(dropped, secretForms)),
    label: (text) => shownText(text, secretForms, LABEL_CHARACTERS),
  };
}
