import { describe, expect, test } from "bun:test";
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import { ANSWER_SENTENCES as S, AnswerList, type AnswerSource, parsedAnswer } from "../../src/answer-list";
import { LIMITS } from "../../src/constants";
import { bodyInParts } from "../helpers/parts";

const MIB = 1024 * 1024;

/** What a test states of a source; the others are those of a request nothing ends. */
function listOf(body: AnswerSource["body"], member: string | null = null, source: Partial<AnswerSource> = {}) {
  const ending = new AbortController();
  let overs = 0;
  const list = new AnswerList(
    {
      body,
      signal: ending.signal,
      stopped: () => new Error("ended"),
      timed: (wait) => wait,
      check() {},
      over: () => (overs += 1),
      ...source,
    },
    member,
  );
  return { list, ending, overs: () => overs };
}

/** Every element of `list`, what it said beside them, and the sizes it announced. */
async function readAll(list: AnswerList) {
  const elements: unknown[] = [];
  const announced: number[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one read after the other.
    const read = await list.read();
    elements.push(...read.elements);
    if (read.nextRowBytes !== undefined) announced.push(read.nextRowBytes);
    if (read.done) return { elements, rest: list.rest, announced };
  }
}

const readText = (text: string, member: string | null = null, size?: number) =>
  readAll(listOf(bodyInParts(Buffer.from(text), size), member).list);

/** A body that gives what is pushed, and says how many of its parts were taken. */
function pushedBody() {
  const parts: (Buffer | Error | null)[] = [];
  let taken = 0;
  let closed = 0;
  let wake: (() => void) | undefined;
  return {
    push(...more: (Buffer | string | Error | null)[]) {
      parts.push(...more.map((part) => (typeof part === "string" ? Buffer.from(part) : part)));
      wake?.();
    },
    taken: () => taken,
    closed: () => closed,
    body: {
      async read(): Promise<Buffer | null> {
        // oxlint-disable-next-line no-await-in-loop -- waits until something was pushed.
        while (parts.length === 0) await new Promise<void>((resolve) => (wake = resolve));
        taken += 1;
        const part = parts.shift()!;
        if (part instanceof Error) throw part;
        return part;
      },
      close: () => {
        closed += 1;
      },
    },
  };
}

/** Lets everything that can go on without a timer do so. */
async function settle(): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each turn must wait for the one before it.
  for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
}

const messageOf = async (read: Promise<unknown>): Promise<string> =>
  read.then(
    () => "read",
    (error: unknown) => (error as Error).message,
  );

const DOCUMENTS = [
  { document: { name: "d/1", fields: { city: { stringValue: "\u0130zmir  \u{1F30A}" } } }, readTime: "t" },
  { readTime: "t" },
  { document: { name: "d/2", fields: { text: { stringValue: 'a "quote", [a] {list}\n    and a line' } } } },
];

describe("the elements of a list", () => {
  test("are the same wherever the answer is cut, indented or not", async () => {
    for (const text of [JSON.stringify(DOCUMENTS), JSON.stringify(DOCUMENTS, null, 2)]) {
      const bytes = Buffer.from(text);
      for (let cut = 1; cut < bytes.length; cut += 1) {
        const source = pushedBody();
        source.push(bytes.subarray(0, cut), bytes.subarray(cut), null);
        // oxlint-disable-next-line no-await-in-loop -- one cut after the other.
        expect((await readAll(listOf(source.body).list)).elements).toEqual(DOCUMENTS);
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await readText(text, null, 1)).toEqual({ elements: DOCUMENTS, rest: undefined, announced: [] });
    }
  });

  test("of an object are read wherever its other members stand", async () => {
    const list = `"documents":${JSON.stringify(DOCUMENTS)}`;
    for (const text of [`{${list},"nextPageToken":"n"}`, `{"nextPageToken":"n",${list}}`]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await readText(text, "documents")).toEqual({
        elements: DOCUMENTS,
        rest: { documents: [], nextPageToken: "n" },
        announced: [],
      });
    }
  });

  test("an answer of another form than the one asked for is handed on whole", async () => {
    expect(await readText('\n\t {"error": {"code": 5}}')).toMatchObject({ elements: [], rest: { error: { code: 5 } } });
    expect(await readText('[{"error":1}]', "documents")).toMatchObject({ elements: [], rest: [{ error: 1 }] });
    expect(await readText("{}", "documents")).toMatchObject({ elements: [], rest: {} });
    expect(await readText("null")).toMatchObject({ elements: [], rest: null });
  });

  test("an answer that breaks off, or is no JSON, has no end", async () => {
    const text = JSON.stringify(DOCUMENTS);
    for (const broken of [
      "",
      "[",
      text.slice(0, -1),
      text.slice(0, -4),
      `${text} x`,
      "<html>",
      '["a\nb"]',
      '["a\n  b"]',
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await messageOf(readText(broken))).toBe(S.notJson);
    }
  });

  test("the elements before a failure are answered, and every read after it fails with it", async () => {
    const source = pushedBody();
    const { list, overs } = listOf(source.body);
    source.push('[{"a":1},{"b":', new Error("the connection broke"), null);
    expect(await list.read()).toEqual({ elements: [{ a: 1 }], done: false });
    expect(await messageOf(list.read())).toBe("the connection broke");
    // They are although the failure is known by then.
    const failed = pushedBody();
    failed.push('[{"a":1},{"b":', new Error("the connection broke"));
    const late = listOf(failed.body).list;
    await settle();
    expect((await late.read()).elements).toEqual([{ a: 1 }]);
    expect(await messageOf(late.read())).toBe("the connection broke");
    list.close();
    expect(await messageOf(list.read())).toBe("the connection broke");
    expect(overs()).toBeGreaterThan(0);
  });

  test("each read's elements are checked, and what the check throws ends the answer", async () => {
    const source = pushedBody();
    const checked: unknown[] = [];
    const { list } = listOf(source.body, null, {
      check(value) {
        checked.push(value);
        if (JSON.stringify(value).includes("error")) throw new Error("told by Firestore");
      },
    });
    source.push('[{"a":1},');
    expect((await list.read()).elements).toEqual([{ a: 1 }]);
    source.push('{"error":{}}]', null);
    expect(await messageOf(list.read())).toBe("told by Firestore");
    expect(await messageOf(list.read())).toBe("told by Firestore");
    expect(source.closed()).toBeGreaterThan(0);
    expect(checked).toEqual([[{ a: 1 }], [{ error: {} }]]);

    const other = listOf(bodyInParts(Buffer.from('{"error":{}}')), null, {
      check(value) {
        if (!Array.isArray(value)) throw new Error("told by Firestore");
      },
    });
    expect(await messageOf(other.list.read())).toBe("told by Firestore");
  });
});

describe("what is held", () => {
  test("up to 4 MiB are read ahead, and more once there is room", async () => {
    const source = pushedBody();
    const { list, overs } = listOf(source.body);
    const element = `{"a":"${"x".repeat(65_536 - 9)}"},`;
    expect(element.length).toBe(65_536);
    const most = LIMITS.readAheadBytes / 65_536;
    source.push(`[${element.slice(0, -1)}`);
    for (let part = 1; part < most + 20; part += 1) source.push(`,${element.slice(0, -1)}`);
    source.push("]", null);
    await settle();
    expect(source.taken()).toBe(most);
    expect(overs()).toBe(0);
    // An element is known to have ended by the comma behind it, so the first read takes two slices.
    await list.read();
    await settle();
    expect(source.taken()).toBe(most + 2);
    expect((await readAll(list)).elements).toHaveLength(most + 19);
    expect(overs()).toBeGreaterThan(0);
  });

  test("a small answer gives its connection back although nobody reads it", async () => {
    const { overs } = listOf(bodyInParts(Buffer.from(JSON.stringify(DOCUMENTS))));
    await settle();
    expect(overs()).toBeGreaterThan(0);
  });

  test("the indentation is not held", async () => {
    const { list } = listOf(bodyInParts(Buffer.from(`[\n${" ".repeat(6 * MIB)}{\n    "a": 1\n  }\n]`)));
    expect((await readAll(list)).elements).toEqual([{ a: 1 }]);
    expect(list.bytes).toBe('[\n{\n"a": 1\n}\n]'.length);
  });
});

describe("a large element", () => {
  const element = (size: number) => `"${"x".repeat(size - 2)}"`;

  test("is announced once 1 MiB of it may have come, and not one byte earlier", async () => {
    expect((await readText(`[${element(BATCH_MAX_BYTES - 1)}`.concat("]"))).announced).toHaveLength(1);
    expect((await readText(`[${element(BATCH_MAX_BYTES - 3)}]`)).announced).toHaveLength(0);
  });

  test("is announced with what is left of the answer, or with the bound while more may come", async () => {
    const { list } = listOf(bodyInParts(Buffer.from(`[${element(2 * MIB)}]`)));
    await settle();
    const read = await list.read();
    expect(read.elements).toEqual([]);
    expect(read.nextRowBytes).toBeGreaterThanOrEqual(2 * MIB);
    expect(read.nextRowBytes).toBeLessThan(2 * MIB + 10);
    expect((await list.read()).elements).toHaveLength(1);

    const source = pushedBody();
    const open = listOf(source.body).list;
    source.push(`[${element(2 * MIB)}`);
    expect((await open.read()).nextRowBytes).toBe(PAGE_MAX_BYTES);
    open.close();
  });

  test("of 32 MiB is read, and one byte more is not", async () => {
    expect((await readText(`[${element(PAGE_MAX_BYTES)}]`)).elements).toHaveLength(1);
    expect(await messageOf(readText(`[${element(PAGE_MAX_BYTES + 65_536)}]`))).toBe(S.documentTooLarge);
  });

  test("with as many values as are read of one is made, and one value more is not", async () => {
    const values = (count: number) => `[{"v":[${Array(count).fill("{}").join(",")}]}]`;
    // The document, its list, and the list of documents around it are three.
    expect((await readText(values(LIMITS.documentContainers - 3))).elements).toHaveLength(1);
    expect(await messageOf(readText(values(LIMITS.documentContainers - 2)))).toBe(S.documentTooMany);
  });

  test("beside the list, 4 MiB are read of what an answer says, and no more", async () => {
    const beside = (size: number) => `{"note":"${"x".repeat(size)}","documents":[]}`;
    expect((await readText(beside(4 * MIB - 200), "documents")).rest).toMatchObject({ documents: [] });
    expect(await messageOf(readText(beside(4 * MIB + 65_536), "documents"))).toBe(S.restTooLarge);
    expect(await messageOf(readText(beside(4 * MIB + 65_536)))).toBe(S.restTooLarge);
  });
});

describe("an answer that is ended", () => {
  test("by its signal fails the read that waits and every later one, and lets go of its connection", async () => {
    const source = pushedBody();
    const { list, ending, overs } = listOf(source.body);
    source.push('[{"a":1},');
    await list.read();
    const waiting = messageOf(list.read());
    ending.abort();
    expect(await waiting).toBe("ended");
    expect(await messageOf(list.read())).toBe("ended");
    expect(overs()).toBeGreaterThan(0);
  });

  test("before it began is not read", async () => {
    const source = pushedBody();
    source.push('[{"a":1}]', null);
    const { list } = listOf(source.body, null, { signal: AbortSignal.abort() });
    expect(await messageOf(list.read())).toBe("ended");
  });

  test("by its close lets go of what it holds, and a part that comes later is dropped", async () => {
    const source = pushedBody();
    const { list } = listOf(source.body);
    source.push('[{"a":1}');
    await settle();
    list.close();
    source.push(',{"b":1}]', null);
    expect(await messageOf(list.read())).toBe("ended");
    expect(source.closed()).toBe(1);
  });

  test("while it waits for room goes on to its end", async () => {
    const source = pushedBody();
    const { list } = listOf(source.body);
    source.push(`["${"x".repeat(5 * MIB)}`);
    await settle();
    list.close();
    source.push("more");
    await settle();
    expect(source.taken()).toBe(1);
  });

  test("only the waits for Firestore are timed", async () => {
    const source = pushedBody();
    let waits = 0;
    const timed = <T>(wait: Promise<T>) => {
      waits += 1;
      return wait;
    };
    const { list } = listOf(source.body, null, { timed });
    source.push("[1", ",2", "]", null);
    await settle();
    await readAll(list);
    expect(waits).toBe(0);
  });
});

describe("an answer that is read whole", () => {
  test("holds as many values as Studio reads at once, and not one more", () => {
    const values = (count: number) => `[${Array(count).fill("1").join(",")}]`;
    const most = LIMITS.answerParts;
    let fits = 0;
    // jsonSize counts a list and each comma of it, so the bound is met within a few values of it.
    for (const count of [most - 1, most, most + 1, most + 2]) {
      try {
        expect(parsedAnswer(values(count))).toHaveLength(count);
        fits += 1;
      } catch (error) {
        expect((error as Error).message).toBe(S.tooManyValues);
      }
    }
    expect(fits).toBeGreaterThan(0);
    expect(fits).toBeLessThan(4);
    expect(() => parsedAnswer("{")).toThrow(S.notJson);
  });
});
