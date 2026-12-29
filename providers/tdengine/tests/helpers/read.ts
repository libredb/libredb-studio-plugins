/** What the package's own statements answer from a capture, read as the package reads them. */
import { type Read, readerOf } from "../../src/reads";
import { refusalOf } from "../../src/refusals";
import { captured, headOf } from "./captures";

export function capturedRead(version: string): Read {
  return readerOf({
    version,
    async statement(sql) {
      const answer = captured(version, sql);
      const { code, message } = answer.head as { readonly code: number; readonly message: string };
      if (code !== 0) throw refusalOf({ code, message }, []);
      left = answer.blocks.map((block) => Buffer.from(block, "base64"));
      return { head: { id: BigInt(1), columns: headOf(answer) } };
    },
    block: async () => left.shift(),
    end() {},
  });
}

/** The blocks of the statement that is being read; one is read at a time. */
let left: Buffer[] = [];
