/**
 * The tree of the table model: every database with its tables and views. The server keeps its names in small letters
 * and lowers one in a statement itself.
 */
import type { ColumnSchema, KindCount } from "@libredb/provider-sdk/calls";
import { IotdbError, refusedBeforeSend } from "./errors";
import { isName, nameValue, quotedName } from "./names";
import {
  counted,
  lined,
  MAX_OBJECT_COLUMNS,
  MAX_LISTED,
  NOT_THERE,
  ObjectError,
  type ObjectPlace,
  type ObjectTree,
  recordsOf,
} from "./objects";
import type { Reader } from "./reads";
import { CODE } from "./refusals";

const MAX_SHOWN_DEVICES = 1_000;
/** The word the server states of a table that is in use, as nearly every one is. */
const IN_USE = "USING";
const NO_DEFINITION = "The server keeps no definition of its system views.";

const qualified = ({ container, name }: ObjectPlace): string => `${quotedName(container)}.${quotedName(name)}`;

const kindOf = (type: unknown): string => (type === "BASE TABLE" ? "table" : "view");

/** The tables and views of a database by name, or a failure where there are more than the tree lists. */
async function tablesOf(read: Reader, database: string): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const most = MAX_LISTED + 1;
  const answer = await read.whole(
    `SELECT table_name, table_type, status FROM information_schema.tables WHERE database = ${nameValue(database)} ORDER BY table_name LIMIT ${most}`,
    most,
  );
  if (answer.rows.length > MAX_LISTED) {
    throw new IotdbError(
      "query",
      `This database has more than ${counted(MAX_LISTED)} tables, more than the tree lists.`,
    );
  }
  return recordsOf(answer).filter(({ table_name: name }) => isName(name));
}

/** The statement a table or a view is made with, as the server writes it. */
async function definition(read: Reader, place: ObjectPlace, word: "TABLE" | "VIEW") {
  try {
    const { rows } = await read.whole(`SHOW CREATE ${word} ${qualified(place)}`, 1);
    const text = rows[0]?.[1];
    if (typeof text !== "string" || text === "") throw new ObjectError(NOT_THERE);
    return { text, language: "sql" as const };
  } catch (error) {
    const isSystem = place.container.toLowerCase() === "information_schema";
    if (isSystem && error instanceof IotdbError && error.code === CODE.semantic) throw new ObjectError(NO_DEFINITION);
    throw error;
  }
}

/** The tree of every database; `own` is the one of the connection. */
export function tableTree(own: string | undefined): ObjectTree {
  return {
    async containers(read) {
      const names = recordsOf(await read.whole("SHOW DATABASES", MAX_LISTED)).map(({ Database: name }) => name);
      return {
        containers: names
          .filter(isName)
          .toSorted()
          .map((name) => ({
            path: [name],
            name,
            level: 0,
            ...(name === own?.toLowerCase() ? { isSessionDefault: true } : {}),
          })),
      };
    },

    async count(read, container) {
      const counts: Record<string, KindCount & { count: number }> = { table: { count: 0 }, view: { count: 0 } };
      for (const { table_type: type } of await tablesOf(read, container)) {
        const kind = kindOf(type);
        counts[kind] = { count: counts[kind]!.count + 1 };
      }
      return counts;
    },

    async list(read, container, kind) {
      if (kind !== "table" && kind !== "view") {
        throw refusedBeforeSend("The tree of IoTDB holds no such kind. Nothing was sent.");
      }
      return (await tablesOf(read, container))
        .filter(({ table_type: type }) => kindOf(type) === kind)
        .map(({ table_name: name, status }) => ({
          path: [container, name as string],
          name: name as string,
          kind,
          ...(typeof status === "string" && status !== IN_USE ? { status } : {}),
        }));
    },

    async columns(read, place) {
      const answer = await read.whole(`DESCRIBE ${qualified(place)} DETAILS`, MAX_OBJECT_COLUMNS);
      return recordsOf(answer).flatMap(({ ColumnName: name, DataType: type, Category: category }): ColumnSchema[] => {
        if (typeof name !== "string" || typeof type !== "string") return [];
        const isTime = category === "TIME";
        return [
          {
            name,
            type: typeof category === "string" ? `${type} ${category}` : type,
            baseType: type,
            nullable: !isTime,
            // A row is known by its time and its tags together.
            isPrimary: isTime || category === "TAG",
          },
        ];
      });
    },

    parts(kind) {
      const word = kind === "view" ? "VIEW" : "TABLE";
      const text = {
        id: "definition",
        label: "Definition",
        read: (read: Reader, place: ObjectPlace) => definition(read, place, word),
      };
      if (word === "VIEW") return [text];
      return [
        text,
        {
          id: "devices",
          label: "Devices",
          read: async (read, place) => {
            const most = MAX_SHOWN_DEVICES + 1;
            const answer = await read.whole(`SHOW DEVICES FROM ${qualified(place)} LIMIT ${most}`, most);
            return lined(recordsOf(answer), MAX_SHOWN_DEVICES, "devices");
          },
        },
      ];
    },
  };
}
