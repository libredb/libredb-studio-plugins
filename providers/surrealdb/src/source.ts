/** An object's source: the statement the server writes for it, and those of its fields, indexes and events. */
import {
  applySourceBound,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { ask, askMany, memberOf, plain } from "./ask";
import { isRefusal, SurrealdbError } from "./errors";
import type { Result, Send } from "./grpc-client";
import { quotedName, textOfName } from "./names";
import { GONE, type Kind, placeOf } from "./objects";

const FUNCTION = "fn::";

const DEFINITION = ["definition", "Definition"] as const;
const PARTS = ["parts", "Fields, indexes, events"] as const;

function part([id, label]: readonly [string, string], whole: string): ObjectSourcePart {
  const { text, truncated } = applySourceBound(whole, SOURCE_CHARACTER_LIMIT);
  return {
    id,
    label,
    text,
    language: "surrealql",
    form: "complete",
    origin: "regenerated",
    ...(truncated === undefined ? {} : { truncated }),
  };
}

/** The part of the text `read` answers, or the server's refusal in its place. */
function orRefused(named: readonly [string, string], read: () => string): ObjectSourcePart {
  try {
    return part(named, read());
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return { id: named[0], label: named[1], unavailable: error.message };
  }
}

function definition(result: Result | undefined): string {
  const text = plain(result);
  if (typeof text !== "string") throw new SurrealdbError("query", GONE);
  return `${text};`;
}

/** Every definition of a table's parts, one statement a line. */
function partsOf(answer: unknown): string {
  const lines = ["fields", "indexes", "events"].flatMap((name) =>
    Object.values(memberOf(answer, name) ?? {}).filter((text) => typeof text === "string"),
  );
  return lines.map((line) => `${line};`).join("\n");
}

export async function readSource(send: Send, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const { scope, name } = placeOf(path);
  if (kind === "function") {
    const own = name.startsWith(FUNCTION) ? name.slice(FUNCTION.length) : name;
    const text = await ask(send, `RETURN (INFO FOR DB).functions[${textOfName(own)}]`, scope);
    if (typeof text !== "string") throw new SurrealdbError("query", GONE);
    return { path, kind, parts: [part(DEFINITION, `${text};`)] };
  }
  const text = `RETURN (INFO FOR DB).tables[${textOfName(name)}];\nINFO FOR TABLE ${quotedName(name)}`;
  const [own, parts] = await askMany(send, { text, scope }, 2);
  const inside = orRefused(PARTS, () => partsOf(plain(parts)));
  // A part without a text is none: a table may have no field, index and event.
  const others = "text" in inside && inside.text === "" ? [] : [inside];
  return {
    path,
    kind,
    parts: [orRefused(DEFINITION, () => definition(own)), ...others],
  };
}
