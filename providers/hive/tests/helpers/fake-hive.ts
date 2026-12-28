/**
 * A product in the test process: the calls of a session answered as Hive, Kyuubi and Impala answer them, over the
 * protocol server of `hive-server.ts`. A test says what its statements answer; the catalog is the same for every test.
 */
import { type HiveServer, type HiveServerOptions, type ReceivedCall, type Reply, startHiveServer } from "./hive-server";
import type { WireField, WireValue } from "./wire";

const OK: WireField = [1, { struct: [[1, { i32: 0 }]] }];

/** A status that is no success. */
export function failed(message: string, sqlState?: string, errorCode?: number): readonly WireField[] {
  return [[1, { struct: [[1, { i32: 3 }], ...words(message, sqlState, errorCode)] }]];
}

function words(message: string, sqlState?: string, errorCode?: number): readonly WireField[] {
  return [
    ...(sqlState === undefined ? [] : [[3, { string: sqlState }] as const]),
    ...(errorCode === undefined ? [] : [[4, { i32: errorCode }] as const]),
    [5, { string: message }],
  ];
}

/** The union member, the Thrift type and the writer of each type's values. */
const UNIONS: Readonly<Record<number, readonly [union: number, of: number, write: (value: never) => WireValue]>> = {
  0: [1, 2, (bool: boolean) => ({ bool })],
  1: [2, 3, (byte: number) => ({ byte })],
  2: [3, 6, (i16: number) => ({ i16 })],
  3: [4, 8, (i32: number) => ({ i32 })],
  4: [5, 10, (i64: bigint | number) => ({ i64 })],
  5: [6, 4, (double: number) => ({ double })],
  6: [6, 4, (double: number) => ({ double })],
  9: [8, 11, (string: Uint8Array) => ({ string })],
};
const TEXT = [7, 11, (string: string) => ({ string })] as const;
const EMPTY: Readonly<Record<number, unknown>> = { 0: false, 9: new Uint8Array() };

export interface FakeColumn {
  readonly name: string;
  readonly type: number;
  readonly qualifiers?: Readonly<Record<string, number>>;
}

/** `rows` as a row set whose columns have `types`. */
export function rowSet(types: readonly number[], rows: readonly (readonly unknown[])[]): readonly WireField[] {
  const columns = types.map((type, at): WireValue => {
    const [union, of, write] = UNIONS[type] ?? TEXT;
    const values = rows.map((row) => row[at] ?? EMPTY[type] ?? (type < 7 ? 0 : ""));
    const nulls = Buffer.alloc(Math.ceil(rows.length / 8));
    for (const [index, row] of rows.entries()) {
      if (row[at] === null) nulls[index >> 3] = (nulls[index >> 3] ?? 0) | (1 << (index & 7));
    }
    const list: WireValue = { list: values.map((value) => write(value as never)), of };
    return {
      struct: [
        [
          union,
          {
            struct: [
              [1, list],
              [2, { string: nulls }],
            ],
          },
        ],
      ],
    };
  });
  return [
    [1, { i64: 0 }],
    [2, { list: [], of: 12 }],
    [3, { list: columns, of: 12 }],
  ];
}

export function schemaOf(columns: readonly FakeColumn[]): WireValue {
  const list = columns.map(({ name, type, qualifiers }, at): WireValue => {
    const pairs = Object.entries(qualifiers ?? {}).map(
      ([key, count]) => [{ string: key }, { struct: [[1, { i32: count }]] }] as const,
    );
    const primitive: WireField[] = [
      [1, { i32: type }],
      ...(pairs.length === 0 ? [] : [[2, { struct: [[1, { map: pairs, key: 11, value: 12 }]] }] satisfies WireField]),
    ];
    const entry: WireValue = { struct: [[1, { struct: primitive }]] };
    return {
      struct: [
        [1, { string: name }],
        [2, { struct: [[1, { list: [entry], of: 12 }]] }],
        [3, { i32: at }],
      ],
    };
  });
  return { struct: [[1, { list, of: 12 }]] };
}

/** What a statement does: a result set where it names columns, else the count of the rows it wrote. */
export interface FakeStatement {
  readonly columns?: readonly FakeColumn[];
  readonly rows?: readonly (readonly unknown[])[];
  readonly written?: number;
  /** The state it stays in instead of finishing, with the words of a failure. */
  readonly state?: number;
  readonly failure?: string;
  readonly sqlState?: string;
  /** The answer to ExecuteStatement in place of a handle. */
  readonly instead?: Reply;
  /** The answer to one of its fetches in place of rows, counted from 0. */
  fetch?(index: number): Reply | undefined;
}

export type ProductName = "Apache Hive" | "Spark SQL" | "Impala";

export interface FakeOptions extends Pick<HiveServerOptions, "mode" | "tls" | "login"> {
  readonly product?: ProductName;
  readonly version?: string;
  statement?(text: string, session: string): FakeStatement;
  /** An answer in place of the product's. */
  instead?(call: ReceivedCall): Reply | undefined;
  /** What the answer to a call waits for. */
  before?(call: ReceivedCall): Promise<void> | undefined;
}

type Row = readonly unknown[];

const DATABASES = ["default", "shop", "a_b", "axb"];
const RELATIONS: readonly (readonly [database: string, name: string, type: string])[] = [
  ["shop", "a_b", "TABLE"],
  ["shop", "axb", "TABLE"],
  ["shop", "orders", "TABLE"],
  ["shop", "v_orders", "VIEW"],
  ["shop", "mv_orders", "MATERIALIZED_VIEW"],
];
/** name, type, size, digits, nullable. */
const COLUMNS: readonly (readonly [string, string, number | null, number | null, number])[] = [
  ["id", "BIGINT", 19, 0, 0],
  ["amount", "DECIMAL", 10, 2, 1],
  ["code", "VARCHAR", 6, null, 1],
  ["day", "DATE", 10, null, 1],
];

/** Whether `name` matches a pattern of the service, in which a backslash takes a wildcard as itself. */
function matches(pattern: string, name: string): boolean {
  const source = pattern.replaceAll(/\\(.)|([_%])|([^\\_%]+)/g, (_all, kept, wildcard, plain) => {
    if (wildcard !== undefined) return wildcard === "_" ? "." : ".*";
    return RegExp.escape(kept ?? plain);
  });
  return new RegExp(`^${source}$`).test(name);
}

/** The catalog's rows for a call, each value where the products put it. */
function catalogRows(call: ReceivedCall, impala: boolean): readonly Row[] {
  const { request } = call;
  const database = String(request["3"]);
  if (call.name === "GetSchemas") {
    const names = impala ? ["_impala_builtins", ...DATABASES] : DATABASES;
    return names.filter((name) => matches(database, name)).map((name) => [name, ""]);
  }
  const found = RELATIONS.filter(
    ([in_, , type]) => matches(database, in_) && !(impala && type === "MATERIALIZED_VIEW"),
  );
  if (call.name === "GetTables") return found.map(([in_, name, type]) => ["", in_, name, type, null]);
  return found
    .filter(([, name]) => matches(String(request["4"]), name))
    .flatMap(([in_, name]) =>
      COLUMNS.map(([column, type, size, digits, nullable]) => {
        return [null, in_, name, column, "0", type, size, null, digits, 10, nullable, ""];
      }),
    );
}

/** The types of a catalog's columns: text but for the sizes. */
const catalogTypes = (width: number): readonly number[] =>
  Array.from({ length: width }, (_, at) => ([6, 8, 9, 10].includes(at) ? 3 : 7));

export interface FakeHive extends HiveServer {
  /** The statements that were run, in their order. */
  readonly statements: string[];
  /** The names of the calls that are no reads of `GetInfo`. */
  sent(): string[];
}

export async function startFakeHive(options: FakeOptions = {}): Promise<FakeHive> {
  const { product = "Apache Hive", version = "4.2.1", mode, tls, login } = options;
  const impala = product === "Impala";
  const hive = product === "Apache Hive";
  const statements: string[] = [];
  let made = 0;
  const operations = new Map<string, { statement: FakeStatement; at: number; fetches: number; state: number }>();
  const handle = (field: number, id: string, more: readonly WireField[] = []): WireField => [
    field,
    {
      struct: [
        [
          1,
          {
            struct: [
              [1, { string: id.padStart(16, "0") }],
              [2, { string: "s".repeat(16) }],
            ],
          },
        ],
        ...more,
      ],
    },
  ];
  const operation = (statement: FakeStatement): readonly WireField[] => {
    made += 1;
    const id = `op${made}`.padStart(16, "0");
    operations.set(id, { statement, at: 0, fetches: 0, state: statement.state ?? 2 });
    const more: WireField[] = [
      [2, { i32: 0 }],
      // Hive has not compiled the statement yet, so its status is what says it, and Impala's status never does.
      [3, { bool: statement.columns !== undefined && !hive }],
    ];
    return [OK, handle(2, id, more)];
  };
  const idOf = (call: ReceivedCall): string => {
    const named = call.request["1"] as Record<string, Record<string, string>>;
    return String(named["1"]?.["1"]);
  };

  function answer(call: ReceivedCall): Reply {
    const instead = options.instead?.(call);
    if (instead !== undefined) return instead;
    const { request } = call;
    switch (call.name) {
      case "OpenSession":
        made += 1;
        return [OK, [2, { i32: impala ? 5 : 9 }], handle(3, `session${made}`)];
      case "GetInfo":
        return [OK, [2, { struct: [[1, { string: request["2"] === 17 ? product : version }]] }]];
      case "GetSchemas":
      case "GetTables":
      case "GetColumns": {
        const rows = catalogRows(call, impala);
        const types = catalogTypes(rows[0]?.length ?? 1);
        return operation({ columns: types.map((type) => ({ name: "c", type })), rows });
      }
      case "ExecuteStatement": {
        const text = String(request["2"]);
        statements.push(text);
        const statement = options.statement?.(text, idOf(call)) ?? {};
        return statement.instead ?? operation(statement);
      }
      case "CloseSession":
        return [OK];
    }
    const found = operations.get(idOf(call));
    if (found === undefined) return failed("Invalid OperationHandle");
    const { statement } = found;
    switch (call.name) {
      case "GetOperationStatus":
        return [
          OK,
          [2, { i32: found.state }],
          ...(statement.failure === undefined ? [] : words(statement.failure, statement.sqlState)),
          ...(impala ? [] : [[9, { bool: statement.columns !== undefined }] satisfies WireField]),
          ...(impala || statement.written === undefined ? [] : [[11, { i64: statement.written }] satisfies WireField]),
        ];
      case "GetResultSetMetadata":
        return [OK, [2, schemaOf(statement.columns ?? [])]];
      case "FetchResults": {
        const given = statement.fetch?.(found.fetches);
        found.fetches += 1;
        if (given !== undefined) return given;
        const rows = (statement.rows ?? []).slice(found.at, found.at + Number(request["3"]));
        found.at += rows.length;
        const types = (statement.columns ?? []).map(({ type }) => type);
        // Hive and Kyuubi say that no row follows while rows are left.
        return [OK, [2, { bool: false }], [3, { struct: rowSet(types, rows) }]];
      }
      case "CancelOperation":
        found.state = 3;
        return [OK];
      case "CloseOperation":
        operations.delete(idOf(call));
        return [OK];
      case "CloseImpalaOperation": {
        operations.delete(idOf(call));
        const { written } = statement;
        if (written === undefined) return [OK];
        const pairs = [[{ string: "" }, { i64: written }]] as const;
        return [OK, [2, { struct: [[1, { map: pairs, key: 11, value: 10 }]] }]];
      }
      default:
        throw new Error(`the test server has no ${call.name}`);
    }
  }

  const server = await startHiveServer({
    async answer(call) {
      await options.before?.(call);
      return answer(call);
    },
    ...(mode === undefined ? {} : { mode }),
    ...(tls === undefined ? {} : { tls }),
    ...(login === undefined ? {} : { login }),
  });
  return Object.assign(server, {
    statements,
    sent: () => server.names().filter((name) => name !== "GetInfo"),
  });
}
