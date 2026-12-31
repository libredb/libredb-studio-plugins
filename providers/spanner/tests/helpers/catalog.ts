/** The emulator's answers to the package's statements over the catalog, played back by the scripted server. */
import captured from "../fixtures/catalog.json" with { type: "json" };
import { type Answer, type Field, type Received, type Script, value } from "./fake-spanner";
import type { Engine } from "./served";

interface Captured {
  readonly sql: string;
  readonly params: Readonly<Record<string, string | null>>;
  readonly fields?: readonly { readonly name: string; readonly type: { readonly code: string } }[];
  readonly values: readonly unknown[];
  readonly error?: { readonly status: number; readonly details: string };
}

const paramsOf = ({ request }: Received): Record<string, string | null> =>
  Object.fromEntries(
    Object.entries((request.params?.fields ?? {}) as Record<string, { stringValue?: string }>).map(([name, each]) => [
      name,
      each.stringValue ?? null,
    ]),
  );
const keyOf = (sql: string, params: object): string => JSON.stringify([sql, Object.entries(params).sort()]);

/**
 * A server that answers each captured statement as the emulator did. One with values nobody captured has no rows, and a
 * statement of another text the server's own answer.
 */
export function catalogOf(engine: Engine, changed: (sql: string) => Answer | undefined = () => undefined): Script {
  const { answers, ddl } = captured[engine] as unknown as { answers: readonly Captured[]; ddl: readonly string[] };
  const byKey = new Map(answers.map((each) => [keyOf(each.sql, each.params), each]));
  return {
    ddl,
    answer: (sql, received) => {
      const own = changed(sql);
      if (own !== undefined) return own;
      const held = byKey.get(keyOf(sql, paramsOf(received)));
      if (held === undefined) {
        const alike = answers.find((each) => each.sql === sql && each.fields !== undefined);
        return alike === undefined ? undefined : [{ metadata: { row_type: { fields: alike.fields as Field[] } } }];
      }
      if (held.error !== undefined) return [held.error];
      const fields = (held.fields ?? []).map(({ name, type }): Field => ({ name, type: { code: type.code } }));
      return [{ metadata: { row_type: { fields } }, values: held.values.map(value) }];
    },
  };
}
