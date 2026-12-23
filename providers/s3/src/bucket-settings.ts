/**
 * The settings of a bucket: what each read asks for, the error code that answers "not configured", and one reader for
 * the settings S3 answers as XML.
 *
 * A server answers a setting nobody made with an error, not an empty document, so that error is an answer. It is read
 * from the code and never from the status, which the servers do not agree on: RustFS answers the encryption code with
 * 400 and the public access block code with 500, and every other measured pair is 404.
 *
 * The XML reader keeps every element, a server's own ones included, because a setting shown without one of its rules
 * reads as a setting that does not have it. The names are the ones `aws s3api` prints for the same answer: a repeated
 * element is a list under its plural, and a few carry another name. An element whose text is not the number or the
 * boolean its name promises keeps its text.
 *
 * Browser-safe: no Node built-in, no server module and no `Buffer`.
 */
import type { S3Operation } from "./client";
import type { XmlElement } from "./xml";

/** The reads whose answer is a configuration document in XML. */
export type S3SettingOperation = Extract<
  S3Operation,
  | "GetBucketLifecycleConfiguration"
  | "GetBucketCors"
  | "GetBucketEncryption"
  | "GetObjectLockConfiguration"
  | "GetPublicAccessBlock"
  | "GetBucketNotificationConfiguration"
>;

/** Every read of a bucket's settings. */
export type S3BucketSettingOperation = S3SettingOperation | "GetBucketPolicy" | "GetBucketTagging";

interface SettingRead {
  /** The query name that selects the setting on the bucket's path. */
  readonly subresource: string;
  /** The error code of a bucket without the setting; absent where a server answers an empty document instead. */
  readonly notConfigured?: string;
  /** The connection is closed after the answer; absent, it is kept for the next request. */
  readonly closesConnection?: true;
}

export const S3_SETTING_READS: Readonly<Record<S3BucketSettingOperation, SettingRead>> = Object.freeze({
  GetBucketPolicy: { subresource: "policy", notConfigured: "NoSuchBucketPolicy" },
  GetBucketLifecycleConfiguration: { subresource: "lifecycle", notConfigured: "NoSuchLifecycleConfiguration" },
  GetBucketCors: { subresource: "cors", notConfigured: "NoSuchCORSConfiguration" },
  GetBucketTagging: { subresource: "tagging", notConfigured: "NoSuchTagSet" },
  GetBucketEncryption: {
    subresource: "encryption",
    notConfigured: "ServerSideEncryptionConfigurationNotFoundError",
  },
  GetObjectLockConfiguration: { subresource: "object-lock", notConfigured: "ObjectLockConfigurationNotFoundError" },
  GetPublicAccessBlock: {
    subresource: "publicAccessBlock",
    notConfigured: "NoSuchPublicAccessBlockConfiguration",
    // Ceph (v20.2.5) writes a second body past the answer of a bucket without one, and the next request on the
    // connection would fail on it.
    closesConnection: true,
  },
  GetBucketNotificationConfiguration: { subresource: "notification" },
});

const ROOTS: Readonly<Record<S3SettingOperation, string>> = Object.freeze({
  GetBucketLifecycleConfiguration: "LifecycleConfiguration",
  GetBucketCors: "CORSConfiguration",
  GetBucketEncryption: "ServerSideEncryptionConfiguration",
  GetObjectLockConfiguration: "ObjectLockConfiguration",
  GetPublicAccessBlock: "PublicAccessBlockConfiguration",
  GetBucketNotificationConfiguration: "NotificationConfiguration",
});

export type SettingValue = string | number | boolean | readonly SettingValue[] | BucketSetting;

/** One setting's document, or one element of it, under the AWS CLI's names. */
export interface BucketSetting {
  readonly [name: string]: SettingValue;
}

/** `parent/child` elements that repeat, each with the name of its list. */
const LISTS: ReadonlyMap<string, string> = new Map([
  ["LifecycleConfiguration/Rule", "Rules"],
  ["Rule/Transition", "Transitions"],
  ["Rule/NoncurrentVersionTransition", "NoncurrentVersionTransitions"],
  ["And/Tag", "Tags"],
  ["CORSConfiguration/CORSRule", "CORSRules"],
  ["CORSRule/AllowedOrigin", "AllowedOrigins"],
  ["CORSRule/AllowedMethod", "AllowedMethods"],
  ["CORSRule/AllowedHeader", "AllowedHeaders"],
  ["CORSRule/ExposeHeader", "ExposeHeaders"],
  ["ServerSideEncryptionConfiguration/Rule", "Rules"],
  ["BlockedEncryptionTypes/EncryptionType", "EncryptionType"],
  ["NotificationConfiguration/TopicConfiguration", "TopicConfigurations"],
  ["NotificationConfiguration/QueueConfiguration", "QueueConfigurations"],
  ["NotificationConfiguration/CloudFunctionConfiguration", "LambdaFunctionConfigurations"],
  ["TopicConfiguration/Event", "Events"],
  ["QueueConfiguration/Event", "Events"],
  ["CloudFunctionConfiguration/Event", "Events"],
  ["S3Key/FilterRule", "FilterRules"],
]);

/** `parent/child` elements the AWS CLI prints under another name. */
const RENAMED: ReadonlyMap<string, string> = new Map([
  ["TopicConfiguration/Topic", "TopicArn"],
  ["QueueConfiguration/Queue", "QueueArn"],
  ["CloudFunctionConfiguration/CloudFunction", "LambdaFunctionArn"],
  ["Filter/S3Key", "Key"],
]);

const NUMBERS: ReadonlySet<string> = new Set([
  "Days",
  "Years",
  "DaysAfterInitiation",
  "NoncurrentDays",
  "NewerNoncurrentVersions",
  "ObjectSizeGreaterThan",
  "ObjectSizeLessThan",
  "MaxAgeSeconds",
]);

const BOOLEANS: ReadonlySet<string> = new Set([
  "ExpiredObjectDeleteMarker",
  "BucketKeyEnabled",
  "BlockPublicAcls",
  "IgnorePublicAcls",
  "BlockPublicPolicy",
  "RestrictPublicBuckets",
]);

/** Elements that hold elements, so one with none is an empty object and not an empty text. */
const CONTAINERS: ReadonlySet<string> = new Set(["Filter", "And", "S3Key", "EventBridgeConfiguration", "Expiration"]);

const DIGITS = /^\d+$/;

function leaf({ name, text }: XmlElement): SettingValue {
  if (CONTAINERS.has(name) && text.trim() === "") return {};
  if (NUMBERS.has(name) && DIGITS.test(text) && Number.isSafeInteger(Number(text))) return Number(text);
  if (BOOLEANS.has(name) && (text === "true" || text === "false")) return text === "true";
  return text;
}

function membersOf(element: XmlElement): BucketSetting {
  const members = new Map<string, { readonly values: SettingValue[]; list: boolean }>();
  for (const child of element.children) {
    const path = `${element.name}/${child.name}`;
    const list = LISTS.get(path);
    const name = list ?? RENAMED.get(path) ?? child.name;
    const member = members.get(name) ?? { values: [], list: false };
    member.values.push(child.children.length === 0 ? leaf(child) : membersOf(child));
    member.list ||= list !== undefined || member.values.length > 1;
    members.set(name, member);
  }
  return Object.fromEntries([...members].map(([name, { values, list }]) => [name, list ? values : values[0]]));
}

/** Text beside elements: no S3 document has it, and the reader has no place to keep it. */
function mixesText(element: XmlElement): boolean {
  return (element.children.length > 0 && element.text.trim() !== "") || element.children.some(mixesText);
}

/** The document of one setting; null when it holds nothing, which is a bucket without the setting. */
export function readBucketSetting(operation: S3SettingOperation, root: XmlElement): BucketSetting | null | undefined {
  if (root.name !== ROOTS[operation] || mixesText(root)) return undefined;
  if (root.children.length === 0) return root.text.trim() === "" ? null : undefined;
  return membersOf(root);
}
