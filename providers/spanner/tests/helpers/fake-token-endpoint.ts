/**
 * Google's sign-in address as the package's transport meets it: a transport that records each request and answers what
 * the test hands it. It opens no socket.
 */
import type { TextTransport, TextTransportOptions } from "@libredb/provider-sdk/net";

type Sent = Parameters<TextTransport["request"]>[0];

export interface TokenAnswer {
  readonly status?: number;
  readonly body: object | string;
}

export class FakeTokenEndpoint {
  readonly requests: Sent[] = [];
  readonly built: TextTransportOptions[] = [];
  closed = 0;

  constructor(private readonly answer: (nth: number) => TokenAnswer | Promise<TokenAnswer> = tokenOf) {}

  readonly createTransport = (options: TextTransportOptions): TextTransport => {
    this.built.push(options);
    return {
      request: async (sent: Sent) => {
        this.requests.push(sent);
        const { status = 200, body } = await this.answer(this.requests.length);
        return { status, text: typeof body === "string" ? body : JSON.stringify(body), headers: {} };
      },
      close: () => {
        this.closed += 1;
      },
    } as unknown as TextTransport;
  };
}

/** A token of its own for each request. */
export function tokenOf(nth: number): TokenAnswer {
  return { body: { access_token: `ya29.made-token-number-${nth}`, expires_in: 3600, token_type: "Bearer" } };
}
