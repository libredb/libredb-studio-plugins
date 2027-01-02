/** Test Connection's cautions: a server of a version nobody tried, and a store with nothing for this user to read. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { type Reads, readServer } from "./monitoring";
import { readSchema } from "./schema";

const FIRST_MAJOR = 24;
const LAST_MAJOR = 25;

function aboutVersion(version: string | undefined): CheckCaution | undefined {
  if (version === undefined) {
    return { id: "version-unknown", text: "The version of this server could not be read." };
  }
  const major = Number(/^v?(\d{1,4})\./.exec(version)?.[1]);
  if (major >= FIRST_MAJOR && major <= LAST_MAJOR) return undefined;
  return {
    id: "version-not-tested",
    text: `This server is Dgraph ${version}. The provider has been tested with 24.1 and 25.5.`,
  };
}

const NOTHING: CheckCaution = Object.freeze({
  id: "nothing-to-read",
  text: "This store has no predicate, or none this user may read. Dgraph then answers ids alone.",
});

export async function checkCautions({ read, ask, filtered }: Reads): Promise<readonly CheckCaution[]> {
  const [{ version }, { predicates }] = await Promise.all([readServer({ ask, filtered }), readSchema(read)]);
  return [aboutVersion(version), predicates.size === 0 ? NOTHING : undefined].filter((each) => each !== undefined);
}
