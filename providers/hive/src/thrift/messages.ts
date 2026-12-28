/**
 * HiveServer2's calls the package sends, by the field ids of its `TCLIService`: what each asks and what is read from
 * its answer. The request is always field 1 of the call and the answer field 0 of the reply.
 */
import { MalformedError } from "../errors";
import { type Field, type ThriftStruct, type ThriftValue, TYPE } from "./codec";

/** One call: its name, its request and how its answer is read. */
export interface Call<Answer> {
  readonly name: string;
  readonly request: readonly Field[];
  read(answer: ThriftStruct): Answer;
}

/** What a server says of how a call or a statement went, its words as they came. */
export interface ServerStatus {
  readonly code: number;
  readonly sqlState: string | undefined;
  readonly errorCode: number | undefined;
  readonly message: string | undefined;
}

/** A session or an operation as the server names it. */
interface Identifier {
  readonly guid: Buffer;
  readonly secret: Buffer;
}

export type SessionHandle = Identifier;

export interface OperationHandle extends Identifier {
  readonly type: number;
  readonly hasResultSet: boolean;
}

/** `TStatusCode`: the two of a success, the one of a wait and the two of a failure. */
export const STATUS = Object.freeze({ success: 0, successWithInfo: 1, stillExecuting: 2, error: 3, invalidHandle: 4 });

/** `TOperationState`. */
export const STATE = Object.freeze({
  initialized: 0,
  running: 1,
  finished: 2,
  cancelled: 3,
  closed: 4,
  error: 5,
  unknown: 6,
  pending: 7,
  timedOut: 8,
});

/** The protocol version the package asks for, HiveServer2's version 10. */
const CLIENT_PROTOCOL = 9;
/** The first protocol version whose rows come as columns, the one form the package reads. */
export const COLUMNAR_PROTOCOL = 5;

/** The two of `TGetInfoType` every server answers: a Hive closes the socket on most others. */
export const INFO = Object.freeze({ product: 17, version: 18 });

function statusOf(answer: ThriftStruct): ServerStatus {
  const status = answer.struct(1);
  const code = status?.number(1);
  if (status === undefined || code === undefined) throw new MalformedError();
  // Kyuubi answers some failures with no message and its Java trace, whose first line names what went wrong.
  const [first] = status.list(2)?.texts() ?? [];
  return {
    code,
    sqlState: status.text(3),
    errorCode: status.number(4),
    message: status.text(5) ?? first?.replace(/^\*/, "").replace(/:\d+:\d+$/, ""),
  };
}

function identifierOf(handle: ThriftStruct | undefined): Identifier {
  const id = handle?.struct(1);
  const guid = id?.bytes(1);
  const secret = id?.bytes(2);
  if (guid === undefined || secret === undefined) throw new MalformedError();
  // Copied, so a handle kept for a session's life does not keep its whole message.
  return { guid: Buffer.from(guid), secret: Buffer.from(secret) };
}

function identifierFields({ guid, secret }: Identifier): readonly Field[] {
  return [
    [1, TYPE.string, guid],
    [2, TYPE.string, secret],
  ];
}

function sessionField(session: SessionHandle): Field {
  return [1, TYPE.struct, [[1, TYPE.struct, identifierFields(session)]]];
}

function operationField(operation: OperationHandle): Field {
  return [
    1,
    TYPE.struct,
    [
      [1, TYPE.struct, identifierFields(operation)],
      [2, TYPE.i32, operation.type],
      [3, TYPE.bool, operation.hasResultSet],
    ],
  ];
}

/** An answer that is a status alone. */
export interface StatusAnswer {
  readonly status: ServerStatus;
}

const statusAlone = (answer: ThriftStruct): StatusAnswer => ({ status: statusOf(answer) });

/** Whether the status says that the call was carried out, so the rest of its answer is there to read. */
export function succeeded({ code }: ServerStatus): boolean {
  return code === STATUS.success || code === STATUS.successWithInfo;
}

export interface OpenSessionAnswer extends StatusAnswer {
  readonly protocol: number;
  readonly session: SessionHandle | undefined;
}

export function openSession(user: string, configuration: Readonly<Record<string, string>>): Call<OpenSessionAnswer> {
  return {
    name: "OpenSession",
    // The password is not among them: the login of the transport carried it.
    request: [
      [1, TYPE.i32, CLIENT_PROTOCOL],
      [2, TYPE.string, user],
      [4, TYPE.map, configuration],
    ],
    read(answer) {
      const status = statusOf(answer);
      const protocol = answer.number(2) ?? 0;
      return { status, protocol, session: succeeded(status) ? identifierOf(answer.struct(3)) : undefined };
    },
  };
}

export function closeSession(session: SessionHandle): Call<StatusAnswer> {
  return { name: "CloseSession", request: [sessionField(session)], read: statusAlone };
}

export interface InfoAnswer extends StatusAnswer {
  readonly text: string | undefined;
}

export function getInfo(session: SessionHandle, info: number): Call<InfoAnswer> {
  return {
    name: "GetInfo",
    request: [sessionField(session), [2, TYPE.i32, info]],
    read: (answer) => ({ status: statusOf(answer), text: answer.struct(2)?.text(1) }),
  };
}

export interface OperationAnswer extends StatusAnswer {
  readonly operation: OperationHandle | undefined;
}

function operationAnswer(answer: ThriftStruct): OperationAnswer {
  const status = statusOf(answer);
  const handle = answer.struct(2);
  if (!succeeded(status)) return { status, operation: undefined };
  return {
    status,
    operation: { ...identifierOf(handle), type: handle?.number(2) ?? 0, hasResultSet: handle?.boolean(3) === true },
  };
}

export function executeStatement(
  session: SessionHandle,
  statement: string,
  timeoutSeconds: number,
): Call<OperationAnswer> {
  return {
    name: "ExecuteStatement",
    request: [
      sessionField(session),
      [2, TYPE.string, statement],
      [4, TYPE.bool, true],
      [5, TYPE.i64, BigInt(timeoutSeconds)],
    ],
    read: operationAnswer,
  };
}

export interface OperationStatusAnswer extends StatusAnswer {
  readonly state: number | undefined;
  /** What the server says of a statement that failed; its code is the operation's state. */
  readonly failure: ServerStatus;
  readonly hasResultSet: boolean;
  readonly modifiedRows: bigint | undefined;
}

export function getOperationStatus(operation: OperationHandle): Call<OperationStatusAnswer> {
  return {
    name: "GetOperationStatus",
    request: [operationField(operation)],
    read(answer) {
      const state = answer.number(2);
      return {
        status: statusOf(answer),
        state,
        failure: {
          code: state ?? STATE.unknown,
          sqlState: answer.text(3),
          errorCode: answer.number(4),
          message: answer.text(5),
        },
        hasResultSet: answer.boolean(9) === true,
        modifiedRows: answer.bigint(11),
      };
    },
  };
}

export interface SchemaAnswer extends StatusAnswer {
  readonly schema: ThriftStruct | undefined;
}

export function getResultSetMetadata(operation: OperationHandle): Call<SchemaAnswer> {
  return {
    name: "GetResultSetMetadata",
    request: [operationField(operation)],
    read: (answer) => ({ status: statusOf(answer), schema: answer.struct(2) }),
  };
}

export interface FetchAnswer extends StatusAnswer {
  readonly hasMoreRows: boolean;
  readonly rowSet: ThriftStruct | undefined;
}

export function fetchResults(operation: OperationHandle, rows: number): Call<FetchAnswer> {
  return {
    name: "FetchResults",
    request: [operationField(operation), [2, TYPE.i32, 0], [3, TYPE.i64, BigInt(rows)]],
    read: (answer) => ({
      status: statusOf(answer),
      hasMoreRows: answer.boolean(2) === true,
      rowSet: answer.struct(3),
    }),
  };
}

export function cancelOperation(operation: OperationHandle): Call<StatusAnswer> {
  return { name: "CancelOperation", request: [operationField(operation)], read: statusAlone };
}

export function closeOperation(operation: OperationHandle): Call<StatusAnswer> {
  return { name: "CloseOperation", request: [operationField(operation)], read: statusAlone };
}

export interface ClosedImpalaOperation extends StatusAnswer {
  /** The rows the statement wrote, over all its partitions, where the server says. */
  readonly modifiedRows: bigint | undefined;
}

/** Impala's own close of an operation, which alone says how many rows a statement wrote. */
export function closeImpalaOperation(operation: OperationHandle): Call<ClosedImpalaOperation> {
  return {
    name: "CloseImpalaOperation",
    request: [operationField(operation)],
    read(answer) {
      const status = statusOf(answer);
      const partitions = answer.struct(2)?.map(1);
      if (partitions === undefined) return { status, modifiedRows: undefined };
      let rows = BigInt(0);
      for (const [, written] of partitions.entries()) rows += writtenRows(written);
      return { status, modifiedRows: rows };
    },
  };
}

function writtenRows(value: ThriftValue): bigint {
  if (typeof value !== "bigint") throw new MalformedError();
  return value;
}

/** The databases whose name matches `pattern`. */
export function getSchemas(session: SessionHandle, pattern: string): Call<OperationAnswer> {
  return {
    name: "GetSchemas",
    request: [sessionField(session), [3, TYPE.string, pattern]],
    read: operationAnswer,
  };
}

/** The tables and views of the databases whose name matches `pattern`. */
export function getTables(session: SessionHandle, pattern: string): Call<OperationAnswer> {
  return {
    name: "GetTables",
    request: [sessionField(session), [3, TYPE.string, pattern]],
    read: operationAnswer,
  };
}

/** The columns of the tables whose database and name match. */
export function getColumns(session: SessionHandle, pattern: string, tablePattern: string): Call<OperationAnswer> {
  return {
    name: "GetColumns",
    request: [sessionField(session), [3, TYPE.string, pattern], [4, TYPE.string, tablePattern]],
    read: operationAnswer,
  };
}
