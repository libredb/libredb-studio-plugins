/**
 * The tag set of `aws s3api put-object-tagging --tagging`: the AWS CLI's JSON, and nothing else it takes. Its shorthand
 * (`TagSet=[{Key=k,Value=v}]`) is refused rather than half read. The limits on a tag's count and length are the
 * server's to say, since servers differ in them.
 *
 * Pure. No refusal quotes a key or a value.
 */
import type { ObjectTag } from "../shapes";

const TAG_SET_SENTENCES = Object.freeze({
  shape: `--tagging takes the whole tag set as JSON, such as '{"TagSet":[{"Key":"env","Value":"dev"}]}'; an empty TagSet removes every tag.`,
  repeated: "--tagging names a tag key more than once: give each key one value.",
  unwritable: "--tagging holds a character XML cannot carry, and S3 takes a tag set as XML: write the tag without it.",
});

/** What a missing `--tagging` is told. */
export const TAG_SET_SHAPE = TAG_SET_SENTENCES.shape;

/** A character no XML 1.0 document holds, even as a reference. */
const UNWRITABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/;

const isUnwritable = (text: string): boolean => !text.isWellFormed() || UNWRITABLE.test(text);

/** The members of a plain JSON object, when it holds exactly `names`. */
function membersOf(value: unknown, names: readonly string[]): readonly unknown[] | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Readonly<Record<string, unknown>>;
  if (Object.keys(record).length !== names.length || !names.every((name) => Object.hasOwn(record, name)))
    return undefined;
  return names.map((name) => record[name]);
}

/** The tags `text` states, in its order, or the sentence that refuses it. */
export function readTagSet(text: string): readonly ObjectTag[] | string {
  let stated: unknown;
  try {
    stated = JSON.parse(text);
  } catch {
    return TAG_SET_SENTENCES.shape;
  }
  const [set] = membersOf(stated, ["TagSet"]) ?? [];
  if (!Array.isArray(set)) return TAG_SET_SENTENCES.shape;
  const tags: ObjectTag[] = [];
  for (const tag of set as readonly unknown[]) {
    const [key, value] = membersOf(tag, ["Key", "Value"]) ?? [];
    if (typeof key !== "string" || typeof value !== "string" || key === "") return TAG_SET_SENTENCES.shape;
    if (isUnwritable(key) || isUnwritable(value)) return TAG_SET_SENTENCES.unwritable;
    tags.push({ key, value });
  }
  return new Set(tags.map(({ key }) => key)).size < tags.length ? TAG_SET_SENTENCES.repeated : tags;
}
