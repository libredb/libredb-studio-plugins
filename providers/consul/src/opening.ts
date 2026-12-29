/**
 * The open's question: whether the server is Consul, knows the token and reaches the datacenter. The version alone
 * proves none of the last two, so the service `consul` is asked for beside it, which every datacenter has. That read
 * may be answered by any server, so a connection opens also while there is no leader.
 */
import { instancesIn, versionIn } from "./answers";
import type { Client, Send } from "./client";
import { type ConsulError, isOfOneAnswer, isPermissionRefusal } from "./errors";

const MAX_VERSION = 64;

/** The version as the package shows it, or undefined where the agent does not let it be read. */
export async function openServer(send: Send, shows: Client["shows"]): Promise<string | undefined> {
  // A closed route is no failure of the other one, and the call that needs it says so.
  const refusals: ConsulError[] = [];
  const tried = async <Read>(work: Promise<Read>): Promise<Read | undefined> => {
    try {
      return await work;
    } catch (error) {
      if (!isOfOneAnswer(error)) throw error;
      if (isPermissionRefusal(error)) refusals.push(error);
      return undefined;
    }
  };
  const [version] = await Promise.all([
    tried(send({ name: "version" }).then(({ body }) => shows(versionIn(body)).slice(0, MAX_VERSION))),
    tried(send({ name: "healthService", service: "consul", stale: true }).then(({ body }) => instancesIn(body))),
  ]);
  if (refusals.length === 2) throw refusals[0];
  return version;
}
