/** Answers of the client for a test that needs no socket: headers, a list as the services write one, and a `send`. */
import type { Answer } from "../../src/answer";
import type { Send } from "../../src/client";
import { AzureError } from "../../src/errors";
import type { AzureRequest, RowName } from "../../src/requests";

export const answerOf = (
  body: string | Uint8Array = "",
  headers: Readonly<Record<string, string>> = {},
  headersCut = false,
): Answer => ({
  headers: new Map(Object.entries(headers)),
  headersCut,
  bytes: Buffer.from(body as string),
  text: typeof body === "string" ? body : "",
});

const tag = (name: string, text: string): string => `<${name}>${text}</${name}>`;
const escaped = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

/** A list of names as the blob or the queue service writes it. */
export function listOf(list: "Containers" | "Queues", names: readonly string[], next = ""): string {
  const items = names.map((name) => tag(list.slice(0, -1), tag("Name", escaped(name)))).join("");
  return tag("EnumerationResults", `${tag(list, items)}${tag("NextMarker", next)}`);
}

/** A list of blobs and folders, a folder's name ending with a slash, each blob of 1 byte more than the one before. */
export function blobsOf(names: readonly string[], next = "", isFolder = (name: string) => name.endsWith("/")): string {
  const items = names.map((name, at) =>
    isFolder(name)
      ? tag("BlobPrefix", tag("Name", escaped(name)))
      : tag("Blob", tag("Name", escaped(name)) + tag("Properties", tag("Content-Length", String(at + 1)))),
  );
  return tag("EnumerationResults", `${tag("Blobs", items.join(""))}${tag("NextMarker", next)}`);
}

export const tablesOf = (names: readonly string[], next?: string): Answer =>
  answerOf(
    JSON.stringify({ value: names.map((TableName) => ({ TableName })) }),
    next === undefined ? {} : { "x-ms-continuation-nexttablename": next },
  );

export const refusal = (status: number, kind: "permission" | "query" | "authentication", message = "No."): AzureError =>
  new AzureError(kind, message, status, "Code");

type Answers = {
  readonly [Row in RowName]?: (request: AzureRequest<Row>) => Answer | AzureError | Promise<Answer>;
};

/** A `send` that answers by row, each request recorded; a row that is not given is a failure of the test. */
export function sending(answers: Answers): { readonly send: Send; readonly sent: AzureRequest[] } {
  const sent: AzureRequest[] = [];
  return {
    sent,
    send: async (request) => {
      sent.push(request);
      const answer = answers[request.row] as ((of: AzureRequest) => Answer | AzureError | Promise<Answer>) | undefined;
      if (answer === undefined) throw new Error(`not answered: ${request.row}`);
      const given = await answer(request);
      if (given instanceof AzureError) throw given;
      return given;
    },
  };
}
