/** The catalogs of two real servers, replayed: `tests/live/cubrid-live.ts --capture` writes what they answered. */
import older from "../fixtures/catalog-11.2.json" with { type: "json" };
import newer from "../fixtures/catalog-11.4.json" with { type: "json" };
import type { Reply } from "./broker";
import { connected } from "./connected";
import { type Answers, askedWith, errorOf, type ReceivedRequest } from "./wire";

export const CATALOGS = Object.freeze({ "11.4": newer, "11.2": older });
export type Release = keyof typeof CATALOGS;

/** A connection to a broker that answers reads of the catalog as the server of `release` answered `user`. */
export async function catalogOf(release: Release, user: "dba" | "clerk" = "dba") {
  const answers: Answers = CATALOGS[release][user];
  let left: string[] = [];
  /** Texts nobody captured, which a changed query is. */
  const unknown: string[] = [];
  const intercept = (request: ReceivedRequest): Reply | undefined => {
    const text = askedWith(request);
    if (text !== undefined) {
      const found = answers[text];
      if (found === undefined) {
        unknown.push(text);
        return errorOf({ code: -1, message: `nobody captured ${text}` });
      }
      left = [...found];
    } else if (request.fn !== 3 && request.fn !== 8) return undefined;
    return Buffer.from(left.shift() ?? "", "hex");
  };
  const { broker, on } = await connected(undefined, { intercept });
  return { broker, on, unknown };
}
