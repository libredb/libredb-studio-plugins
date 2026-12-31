/** An answer in parts over a fake that answers whole texts, as the SDK's text transport hands a body over. */
import type { TextRequest, TextResponse, TextTransportWithParts } from "@libredb/provider-sdk/net";

/** The body `text` in parts of `size` bytes. */
function partsOf({ text, ...head }: TextResponse, size = 60_000) {
  const bytes = Buffer.from(text);
  let at = 0;
  return {
    ...head,
    read: async () => {
      if (at >= bytes.length) return null;
      at += size;
      return bytes.subarray(at - size, at);
    },
    rest: async () => text,
    close: () => {},
  };
}

/** `requestInParts` of a fake transport whose `request` is `request`. */
export function inParts(request: (request: TextRequest) => Promise<TextResponse>, size?: number) {
  const requestInParts: TextTransportWithParts["requestInParts"] = async (asked) =>
    partsOf(await request({ ...asked, maxResponseBytes: Number.MAX_SAFE_INTEGER }), size);
  return requestInParts;
}
