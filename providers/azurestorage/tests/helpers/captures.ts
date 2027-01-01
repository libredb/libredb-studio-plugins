/** The answers the live check captured of Azurite, by the address the package asks for each with. */
import answers from "../fixtures/azurite-3.38.0.json" with { type: "json" };
import { type AzureRequest, targetOf } from "../../src/requests";

export interface Capture {
  readonly request: AzureRequest;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly base64?: string;
}

export type CaptureName = keyof typeof answers;
export const CAPTURES = answers as unknown as Readonly<Record<CaptureName, Capture>>;

export const bodyOf = ({ body = "", base64 }: Capture): Buffer =>
  base64 === undefined ? Buffer.from(body, "utf8") : Buffer.from(base64, "base64");

/** What tells one request from another: its service, its address and the headers of its own. */
export function addressOf(request: AzureRequest): string {
  const { service, method, path, query, headers } = targetOf(request, "");
  return JSON.stringify([service, method, path, query, headers]);
}

/** The refusals, each asked for with another sign-in than the key, so the same address has an answer already. */
const isOfAnotherSignIn = (name: string): boolean => /^(?:wrong key|no right)/.test(name);

const BY_ADDRESS = new Map(
  Object.entries(CAPTURES)
    .filter(([name]) => !isOfAnotherSignIn(name))
    .map(([, capture]) => [addressOf(capture.request), capture]),
);

/** The captured answer to a request, undefined where none was asked for in just this form. */
export const captured = (address: string): Capture | undefined => BY_ADDRESS.get(address);
