/**
 * The two forms ChirpStack's identifiers have: 16 hexadecimal characters for a device (its DevEUI) and a gateway, and a
 * UUID for everything else.
 *
 * Either case is read and the lower case is answered, because that is the form to send: ChirpStack 4.20.2 reads both in
 * a single call, but builds a stream's Redis key from the text as sent, so a stream asked for an upper-case DevEUI
 * answers no entry and no error.
 */

const EUI = /^[0-9a-f]{16}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function read(value: unknown, form: RegExp): string | undefined {
  if (typeof value !== "string") return undefined;
  const lower = value.toLowerCase();
  return form.test(lower) ? lower : undefined;
}

/** A DevEUI or a gateway id in lower case, or undefined for any other value. */
export function readEui(value: unknown): string | undefined {
  return read(value, EUI);
}

/** A UUID in lower case, or undefined for any other value. */
export function readUuid(value: unknown): string | undefined {
  return read(value, UUID);
}
