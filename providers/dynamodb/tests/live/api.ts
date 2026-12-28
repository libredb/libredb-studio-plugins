/**
 * One signed request to a server of the live check, with any operation: the check creates tables, which the package
 * cannot. It is signed by the package's own signer, held to AWS's vectors.
 */
import { dynamoSigner } from "../../src/sigv4";
import type { Server } from "./stack";

export interface ApiAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export async function ask({ port, keys }: Server, operation: string, content: object): Promise<ApiAnswer> {
  const host = `127.0.0.1:${port}`;
  const body = JSON.stringify(content);
  const headers = {
    "content-type": "application/x-amz-json-1.0",
    "x-amz-target": `DynamoDB_20120810.${operation}`,
  };
  const signer = dynamoSigner(keys, "us-east-1", () => new Date());
  const signed = signer.sign({ method: "POST", host, path: "/", query: "", headers, body });
  const response = await fetch(`http://${host}/`, { method: "POST", headers: { ...headers, ...signed }, body });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** `ask` for a request that has to succeed. */
export async function must(server: Server, operation: string, content: object): Promise<Record<string, unknown>> {
  const { status, body } = await ask(server, operation, content);
  if (status !== 200) throw new Error(`${operation} on ${server.name} answered ${status}: ${JSON.stringify(body)}`);
  return body;
}
