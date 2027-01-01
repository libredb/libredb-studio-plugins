/** One run of the editor's text: read, held against what the server has, and answered page by page. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import { BOUNDS } from "./bounds";
import type { Reader } from "./client";
import { readCommand, type SearchCommand } from "./command";
import { refusedBeforeSend } from "./errors";
import { NO_ENTRY, noParts, NOT_THIS_ENTRY, unknownAttributes } from "./notices";
import { pagedRead } from "./pages";
import type { Positions } from "./positions";
import { isInContext, type Root } from "./root";
import type { Run } from "./runs";
import type { SchemaHolder } from "./schema";
import { listed } from "./shown";

export interface RunInput {
  readonly reader: Reader;
  readonly root: Root;
  readonly schema: SchemaHolder;
  readonly positions: Positions;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
}

/** Where a command that names no base searches: where the connection says, or where the server leaves no choice. */
function baseOf({ base }: SearchCommand, { reader, root }: RunInput): string {
  const known = base ?? reader.options.baseDn ?? root.defaultContext;
  if (known !== undefined) return known;
  const [only, ...others] = root.contexts;
  if (only === undefined) {
    throw refusedBeforeSend(
      "The server names no naming context to this sign-in. Set a Base DN, or write the base behind -b. Nothing was sent.",
    );
  }
  if (others.length === 0) return only;
  throw refusedBeforeSend(
    `This server has several naming contexts. Write one behind -b: ${listed(root.contexts)}. Nothing was sent.`,
  );
}

/** Why there may be no entry: what the server hides is told as well, and what the schema says of the filter. */
async function whyEmpty({ scope, filter }: SearchCommand, { reader, schema }: RunInput): Promise<readonly string[]> {
  const first = scope === "base" ? NOT_THIS_ENTRY : NO_ENTRY;
  const known = await schema.known(reader);
  if (known === undefined) return [first];
  const unknown = filter.attributes.filter((name) => !known.hasAttribute(name));
  const whole = filter.inParts.filter((name) => known.hasAttribute(name) && !known.takesParts(name));
  return [
    first,
    ...(unknown.length === 0 ? [] : [unknownAttributes(unknown)]),
    ...(whole.length === 0 ? [] : [noParts(whole)]),
  ];
}

/** The entries of a page, which are fewer where `attributes` ask for all there are: one entry may be a large one. */
function pageSize(attributes: readonly string[]): number {
  const isWide = attributes.length === 0 || attributes.some((name) => /^[*+@]/.test(name));
  return isWide ? BOUNDS.wideEntries : BOUNDS.narrowEntries;
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { statement, page, run } = input;
  try {
    const command = readCommand(statement);
    const { scope, filter, attributes, most, seconds, showsReferrals } = command;
    const base = baseOf(command, input);
    const source = await pagedRead({
      ...input,
      search: {
        base,
        scope,
        filter: filter.bytes,
        attributes,
        showsReferrals,
        ...(most === undefined ? {} : { sizeLimit: most }),
        ...(seconds === undefined ? {} : { timeLimit: seconds }),
      },
      size: isInContext(input.root, base) ? pageSize(attributes) : undefined,
      most,
      whyEmpty: () => whyEmpty(command, input),
    });
    return { results: [source], warnings: [], pageApplied: !("unlimited" in page) };
  } catch (error) {
    // A read that began lets go of its run as it is closed.
    run.end();
    throw error;
  }
}
