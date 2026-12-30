/** What the live checks and the captured fixtures find in a server: each type of value, odd names, and the roles. */
import type { Server } from "./server";

const typed = (name: string, type: string, more: object = {}) => ({ name, type, ...more });

/** The tables: database, name, key and, where the table has a type, its attributes. */
const TABLES: readonly (readonly [string, string, string, (readonly object[])?])[] = [
  [
    "shop",
    "typed",
    "id",
    [
      ...[
        typed("id", "ID"),
        typed("i", "Int"),
        typed("l", "Long"),
        typed("f", "Float"),
        typed("b", "BigInt", { indexed: true }),
      ],
      ...[typed("s", "String", { indexed: true }), typed("on", "Boolean"), typed("d", "Date"), typed("y", "Bytes")],
      ...[typed("a", "Any"), typed("bl", "Blob")],
    ],
  ],
  ["shop", "dog", "id", [typed("id", "ID"), typed("name", "String"), typed("age", "Int", { indexed: true })]],
  ["shop", "item", "id"],
  ["shop", "made", "id"],
  ["my data", "a.b c", "the key"],
];

/** The records of a table, as they are sent: a number keeps every digit. */
const RECORDS: readonly (readonly [string, string, string])[] = [
  [
    "shop",
    "typed",
    [
      '{"id":"p","i":7,"l":9007199254740991,"f":1.5,"b":12,"s":"it\'s","on":true,"d":"2026-12-29T10:11:12.345Z","a":{"x":[1,null]}}',
      '{"id":"b1","b":"9223372036854775807"}',
      '{"id":"b2","b":"-123456789012345678901234567890"}',
      '{"id":"y1","y":"hello","bl":"large"}',
      '{"id":"s1","s":"\\u0130zmir \\ud835\\udc00"}',
    ].join(),
  ],
  ["shop", "dog", '{"id":"1","name":"Rex","age":3},{"id":"2","name":"Ada","age":1},{"id":"3","name":"Bo","age":2}'],
  [
    "shop",
    "item",
    '{"id":1,"name":"bolt","price":1.5,"tags":["a","b"],"on":true},{"id":2,"name":"nut","price":2},{"id":"three","odd name":5,"a.b":1}',
  ],
  ["my data", "a.b c", '{"the key":1,"o k":2}'],
];

const READS = { read: true, insert: false, update: false, delete: false, attribute_permissions: [] as object[] };
/** A role for each user of the checks, each named like its user. */
const ROLES = {
  reader: { super_user: false, shop: { tables: { dog: READS, item: READS } } },
  narrow: {
    super_user: false,
    shop: {
      tables: {
        dog: {
          ...READS,
          attribute_permissions: [{ attribute_name: "name", read: true, insert: false, update: false, delete: false }],
        },
      },
    },
  },
  listed: { super_user: false, operations: ["sql"], shop: { tables: { dog: READS } } },
  writer: { super_user: false, shop: { tables: { item: { ...READS, insert: true, update: true, delete: true } } } },
} as const;
export type User = keyof typeof ROLES;

/** The rows of the table `many`, whose key is a word of SQL and one of whose attributes is another. */
export const MANY = 5_000;

export async function seed(server: Server, password: string): Promise<void> {
  /** One step after the other, since each needs the one before it. */
  const steps: (() => Promise<unknown>)[] = [
    () => server.op("create_database", { database: "empty" }),
    ...TABLES.map(
      ([database, table, primary_key, attributes]) =>
        () =>
          server.op("create_table", { database, table, primary_key, ...(attributes ? { attributes } : {}) }),
    ),
    ...RECORDS.map(([database, table, records]) => async () => {
      const { status, text } = await server.ask(
        `{"operation":"insert","database":"${database}","table":"${table}","records":[${records}]}`,
      );
      if (status !== 200) throw new Error(text);
    }),
    ...Object.entries(ROLES).flatMap(([name, permission]) => [
      () => server.op("add_role", { role: name, permission }),
      () => server.op("add_user", { role: name, username: name, password, active: true }),
    ]),
  ];
  for (const step of steps) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await step();
  }
}

export async function seedMany(server: Server): Promise<void> {
  const attributes = [typed("key", "Int"), typed("on", "Int"), typed("s", "String")];
  await server.op("create_table", { database: "shop", table: "many", primary_key: "key", attributes });
  const records = Array.from({ length: MANY }, (_, key) => ({ key, on: key % 7, s: key % 2 === 0 ? "even" : "Odd" }));
  await server.op("insert", { database: "shop", table: "many", records });
}
