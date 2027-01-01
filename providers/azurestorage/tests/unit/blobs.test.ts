/** Listed blobs as rows, captured of the emulator and as Microsoft documents versions, deleted blobs and folders. */
import { describe, expect, test } from "bun:test";
import { askBlobs, blobColumns, cellsOfBlob } from "../../src/blobs";
import { bodyOf, type CaptureName, CAPTURES } from "../helpers/captures";

const EVERYTHING = ["snapshots", "versions", "deleted", "metadata", "uncommittedblobs"];

async function rows(bytes: Buffer, include: readonly string[] = []) {
  const answer = { headers: new Map<string, string>(), headersCut: false, bytes, text: "" };
  const { items, next } = await askBlobs(async () => answer, { container: "trial", count: 9 });
  const columns = blobColumns(include);
  const cells = items.map((item) =>
    Object.fromEntries(
      [...cellsOfBlob(JSON.parse(JSON.stringify(item)), columns)].map(([name, { value }]) => [name, value]),
    ),
  );
  return { cells, next };
}
const captured = (name: CaptureName, include?: readonly string[]) => rows(bodyOf(CAPTURES[name]), include);
const list = (inner: string) =>
  Buffer.from(`<EnumerationResults><Blobs>${inner}</Blobs><NextMarker>2!9!x</NextMarker></EnumerationResults>`);
const TIME = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

test("a list has seven columns, and those include asks for", () => {
  expect(Object.keys(blobColumns())).toEqual([
    ...["name", "kind", "size", "modified", "content_type", "tier", "blob_type"],
  ]);
  expect(Object.keys(blobColumns(EVERYTHING)).slice(7)).toEqual([
    ...["snapshot", "version_id", "current", "deleted", "deleted_at", "days_left", "metadata"],
  ]);
  expect(Object.keys(blobColumns(["metadata", "versions"])).slice(7)).toEqual(["version_id", "current", "metadata"]);
});

test("the captured blobs are rows, a snapshot one of its own", async () => {
  const { cells, next } = await captured("blobs with everything", EVERYTHING);
  expect(next).toBeUndefined();
  expect(cells[0]).toEqual({
    name: "a/1.csv",
    kind: "blob",
    size: 17,
    modified: TIME,
    content_type: "text/csv",
    tier: "Hot",
    blob_type: "BlockBlob",
    metadata: { source: "ledger" },
  });
  const tops = cells.filter(({ name }) => name === "top.txt");
  expect(tops.map(({ snapshot, size }) => [typeof snapshot, size])).toEqual([
    ["string", 14],
    ["undefined", 15],
  ]);
  expect(cells.find(({ name }) => name === "cold.txt")?.tier).toBe("Archive");
  expect(cells.at(-1)).toMatchObject({ name: "unfinished.bin", size: 0 });
});

test("a folder has a name and a kind alone", async () => {
  const { cells } = await captured("blobs, a level");
  expect(cells[0]).toEqual({ name: "a/", kind: "folder" });
  const withProperties = await rows(
    list("<BlobPrefix><Name>d/</Name><Properties><ResourceType>directory</ResourceType></Properties></BlobPrefix>"),
  );
  expect(withProperties.cells).toEqual([{ name: "d/", kind: "folder" }]);
});

test("a version, a deleted blob and a directory are told as the service writes them", async () => {
  const { cells, next } = await rows(
    list(
      [
        "<Blob><Name>a</Name><VersionId>2026-12-01T00:00:00.1234567Z</VersionId><IsCurrentVersion>true</IsCurrentVersion><Properties/></Blob>",
        "<Blob><Name>b</Name><Deleted>true</Deleted><Properties><DeletedTime>Fri, 01 Jan 2027 00:00:00 GMT</DeletedTime><RemainingRetentionDays>6</RemainingRetentionDays></Properties></Blob>",
        "<Blob><Name>d</Name><Deleted>false</Deleted><Properties><ResourceType>directory</ResourceType><Content-Length>x</Content-Length></Properties></Blob>",
      ].join(""),
    ),
    EVERYTHING,
  );
  expect(next).toBe("2!9!x");
  expect(cells).toEqual([
    { name: "a", kind: "blob", version_id: "2026-12-01T00:00:00.1234567Z", current: true },
    { name: "b", kind: "blob", deleted: true, deleted_at: "2027-01-01T00:00:00Z", days_left: 6 },
    { name: "d", kind: "directory" },
  ]);
});

describe("what was not asked for", () => {
  test("is not shown where the service writes it", async () => {
    const { cells } = await rows(list("<Blob><Name>a</Name><Snapshot>s</Snapshot></Blob>"));
    expect(cells).toEqual([{ name: "a", kind: "blob" }]);
  });
});
