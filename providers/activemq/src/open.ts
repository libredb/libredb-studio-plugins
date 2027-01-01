/**
 * The opening: one request whose answer names the broker and tells its version. The name is a part of every further
 * request, so it is taken apart and written anew, and a name of another form is no broker of this product.
 */
import { type JsonObject, objectOf } from "./answer";
import { ActivemqError, notBridge } from "./errors";

const SEVERAL = "This address serves several brokers, and a connection takes one.";
const VERSION = /^[0-9]{1,4}(?:\.[0-9]{1,4}){1,3}[0-9A-Za-z.+-]{0,60}$/;

export interface Opened {
  /** The broker's MBean name, which the others begin with. */
  readonly broker: string;
  readonly version: string;
  /** Whether it is a backup that waits for the broker it stands in for. */
  readonly isPassive: boolean;
}

/** The one MBean of an answer to the opening, by its name. */
function onlyBroker(value: unknown): readonly [name: string, attributes: JsonObject] {
  const [first, second] = Object.entries(objectOf(value));
  if (first === undefined) throw notBridge();
  if (second !== undefined) throw new ActivemqError("connection", SEVERAL);
  return [first[0], objectOf(first[1])];
}

function versionOf(version: unknown): string {
  if (typeof version !== "string" || !VERSION.test(version)) throw notBridge();
  return version;
}

const ARTEMIS = /^org\.apache\.activemq\.artemis:broker=("(?:[^"\\\n*?]|\\["\\*?n])*")$/;

export function openedArtemis(value: unknown): Opened {
  const [name, { Version: version, Active: active }] = onlyBroker(value);
  const quoted = ARTEMIS.exec(name)?.[1];
  if (quoted === undefined) throw notBridge();
  return {
    broker: `org.apache.activemq.artemis:broker=${quoted}`,
    version: versionOf(version),
    isPassive: active === false,
  };
}

/** The two parts of the name, in the order of either version. */
const CLASSIC =
  /^org\.apache\.activemq:(?:type=Broker,brokerName=([^,=:"*?\p{Cc}]{1,255})|brokerName=([^,=:"*?\p{Cc}]{1,255}),type=Broker)$/u;

export function openedClassic(value: unknown): Opened {
  const [name, { BrokerVersion: version }] = onlyBroker(value);
  const parts = CLASSIC.exec(name);
  const broker = parts?.[1] ?? parts?.[2];
  if (broker === undefined) throw notBridge();
  return {
    broker: `org.apache.activemq:type=Broker,brokerName=${broker}`,
    version: versionOf(version),
    isPassive: false,
  };
}
