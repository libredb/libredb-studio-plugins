/** Messages as rows: the columns of each product in their fixed order, and one row of a message. */
import type { ColumnSchema } from "@libredb/provider-sdk/calls";
import type { Body } from "./body";

/** A column of a result, with its type as the tree shows it. */
export interface TypedColumn {
  readonly name: string;
  readonly type: "string" | "number" | "boolean" | "date" | "json";
}

const typed =
  (type: TypedColumn["type"]) =>
  (...names: readonly string[]): readonly TypedColumn[] =>
    names.map((name) => ({ name, type }));
export const columns = Object.freeze({
  string: typed("string"),
  number: typed("number"),
  boolean: typed("boolean"),
  date: typed("date"),
  json: typed("json"),
});

/** The columns both products have, and behind them those of one. */
export const messageColumns = (own: readonly TypedColumn[]): readonly TypedColumn[] =>
  Object.freeze([
    ...columns.number("position"),
    ...columns.string("id"),
    ...columns.date("time"),
    ...columns.string("type", "body", "body_form"),
    ...columns.number("body_bytes"),
    ...columns.json("properties"),
    ...columns.number("priority"),
    ...columns.boolean("persistent", "redelivered"),
    ...columns.date("expires"),
    ...columns.string("correlation_id", "reply_to", "jms_type", "group_id", "user_id"),
    ...own,
  ]);

/** What a broker answers of one message, by the column it stands in. */
export type Cells = Readonly<Record<string, unknown>>;

/** The cells of a body. */
export const bodyCells = ({ text, form, bytes }: Body): Cells => ({ body: text, body_form: form, body_bytes: bytes });

/** `cells` as a row under `shown`. */
export const rowOf = (shown: readonly TypedColumn[], cells: Cells): readonly unknown[] =>
  shown.map(({ name }) => cells[name]);

/** The columns as the tree shows those of a queue. */
export const schemaOf = (shown: readonly TypedColumn[]): readonly ColumnSchema[] =>
  shown.map(({ name, type }) => ({ name, type, nullable: name !== "position", isPrimary: false }));
