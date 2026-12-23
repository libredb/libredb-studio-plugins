/**
 * The fake transport refuses what the SDK's byte transport refuses, by the SDK's own checks, so no unit test passes on a
 * header the wire would not carry.
 */
import { expect, test } from "bun:test";
import { fakeS3Transport, TEST_TRANSPORT_OPTIONS } from "../helpers/fake-transport";

test("a header name the SDK sets itself is refused when the transport is built", () => {
  const { createTransport, built } = fakeS3Transport(() => ({}));
  expect(() => createTransport({ ...TEST_TRANSPORT_OPTIONS, requestHeaderNames: ["content-md5"] })).toThrow(
    "Invalid requestHeaderNames: content-md5 is set by the transport or the connection",
  );
  expect(built).toEqual([]);
});

test("a request with a header the transport was not built with is refused, and nothing is answered", async () => {
  const { createTransport, exchanges } = fakeS3Transport(() => ({}));
  const request = {
    method: "GET",
    target: { path: "/sales", query: "" },
    headers: { "x-amz-checksum-algorithm": "SHA256" },
    signal: new AbortController().signal,
    maxResponseBytes: 1_000,
  } as const;
  await expect(createTransport(TEST_TRANSPORT_OPTIONS).request(request)).rejects.toThrow(
    "Invalid request headers: a header this transport does not list was given",
  );
  expect(exchanges).toEqual([]);
});
