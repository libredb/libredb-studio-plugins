/**
 * Test Connection's cautions: a server nobody tried, one without a leader, values that cannot be read, and what the
 * token, or its absence, means for what is shown. A write is never tried for one.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { leaderIn } from "./answers";
import type { Answer, Send } from "./client";
import { type ConsulError, isOfOneAnswer, isPermissionRefusal } from "./errors";
import { NO_LEADER } from "./monitoring";

/** A key that need not be there: what counts is whether the agent lets it be asked for. */
const TRIED = "libredb-studio";

export function aboutVersion(version: string | undefined): readonly CheckCaution[] {
  if (version === undefined) {
    return [{ id: "version-unknown", text: "This agent does not let its version be read." }];
  }
  const [, major = "", minor = ""] = /^(\d{1,6})\.(\d{1,6})\./.exec(version) ?? [];
  const place = major === "" ? -1 : Number(major) * 1_000_000 + Number(minor);
  const cautions: CheckCaution[] = [];
  if (place < 1_000_021 || place > 2_000_001) {
    const text = `This server is Consul ${version}. The provider has been tested with 1.21.5, 2.0.4 and 2.1.1.`;
    cautions.push({ id: "version-not-tested", text });
  }
  if (/\+ent/.test(version)) {
    cautions.push({
      id: "enterprise-not-tested",
      text: "This is Consul Enterprise, which has not been tested. Studio names no namespace and no partition, so it reads the token's own.",
    });
  }
  return cautions;
}

function aboutToken(policy: string | undefined): readonly CheckCaution[] {
  if (policy === "deny") {
    const text = "No ACL token was given. Studio has the rights of the anonymous token.";
    return [{ id: "no-token", text }];
  }
  if (policy !== "allow") return [];
  return [
    {
      id: "open-by-default",
      text: "This agent allows what no ACL rule forbids, and no token was given: everyone who reaches it has the same rights.",
    },
  ];
}

interface Tried {
  readonly answer?: Answer;
  readonly refusal?: ConsulError;
}

async function tried(asked: Promise<Answer>): Promise<Tried> {
  try {
    return { answer: await asked };
  } catch (error) {
    if (!isOfOneAnswer(error)) throw error;
    return { refusal: error };
  }
}

export async function checkCautions(
  send: Send,
  { version, hasToken }: { readonly version: string | undefined; readonly hasToken: boolean },
): Promise<readonly CheckCaution[]> {
  const [leader, values, services, names] = await Promise.all([
    tried(send({ name: "leader" })),
    tried(send({ name: "read", keys: [TRIED], stale: true })),
    tried(send({ name: "services", stale: true })),
    tried(send({ name: "names", prefix: "", separator: "/", stale: true })),
  ]);
  const cautions = [...aboutVersion(version)];
  if (leader.answer !== undefined && leaderIn(leader.answer.body) === "") {
    cautions.push({ id: "no-leader", text: NO_LEADER });
  }
  if (isPermissionRefusal(values.refusal)) cautions.push({ id: "values-not-reached", text: values.refusal.message });
  if (!hasToken) cautions.push(...aboutToken(services.answer?.defaultPolicy ?? names.answer?.defaultPolicy));
  if ([services, names].some(({ answer, refusal }) => isPermissionRefusal(refusal) || answer?.whole === "no")) {
    cautions.push({ id: "not-all-readable", text: "This token may not read everything, so lists are not whole." });
  }
  return cautions;
}
