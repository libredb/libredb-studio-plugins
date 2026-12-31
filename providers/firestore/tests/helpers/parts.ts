/** Answers read in parts, made of the whole ones the package's fakes give. */
import type { TextAnswerInParts, TextResponse } from "@libredb/provider-sdk/net";

/** The body `bytes` in parts of `size` bytes. */
export function bodyInParts(bytes: Buffer, size = 65_536) {
  let at = 0;
  let closed = false;
  return {
    read: (): Promise<Buffer | null> => {
      if (closed) return Promise.reject(new Error("the body was closed"));
      const part = bytes.subarray(at, at + size);
      at += part.length;
      return Promise.resolve(part.length === 0 ? null : part);
    },
    close(): void {
      closed = true;
    },
  };
}

/** `response` as `requestInParts` answers it. */
export function inParts({ text, ...head }: TextResponse, size?: number): TextAnswerInParts {
  return {
    ...head,
    ...bodyInParts(Buffer.from(text), size),
    rest: () => Promise.resolve(text),
  };
}
