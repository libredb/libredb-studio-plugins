/** A small store as `schema {}` tells it, with the server's own names among the others, and what answers a question. */

export const SCHEMA = Object.freeze({
  schema: [
    { predicate: "name", type: "string", index: true, tokenizer: ["term", "exact"], lang: true },
    { predicate: "age", type: "int" },
    { predicate: "nick", type: "string", list: true },
    { predicate: "email", type: "string", index: true, tokenizer: ["hash"], upsert: true, unique: true },
    { predicate: "friend", type: "uid", reverse: true, count: true, list: true },
    { predicate: "boss", type: "uid" },
    { predicate: "dgraph.type", type: "string", index: true, tokenizer: ["exact"], list: true },
    { predicate: "\u{1f600}", type: "default" },
    { predicate: "\uff5a", type: "default" },
  ],
  types: [
    { name: "Person", fields: ["name", "age", "friend", "~friend", "gone", "name"].map((name) => ({ name })) },
    { name: "Empty", fields: [] },
    { name: "dgraph.graphql", fields: [{ name: "dgraph.graphql.schema" }] },
  ],
});

/** Answers each question of the package with `data`, and records it. */
export function reading(data: unknown) {
  const asked: string[] = [];
  return {
    asked,
    read: async (text: string): Promise<unknown> => {
      asked.push(text);
      if (data instanceof Error) throw data;
      return data;
    },
  };
}
