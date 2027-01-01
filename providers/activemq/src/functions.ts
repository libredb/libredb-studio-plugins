/** The commands Studio writes for an object of the tree, and the package's function table. */

/** A name that stands in a command as it is. Any other is written as a text of JSON. */
const BARE = /^[A-Za-z0-9_][A-Za-z0-9_.:/$@+-]*$/;

const written = (name: string): string => (BARE.test(name) ? name : JSON.stringify(name));

const queueCommand = ([name = ""]: readonly string[]): string => `browse ${written(name)} limit 50`;
const consumersCommand = ([name = ""]: readonly string[]): string => `consumers ${written(name)}`;

const FUNCTIONS = Object.freeze({ queueCommand, consumersCommand });

/** The package's function table, by engine id and by the name the manifest states. */
export const ACTIVEMQ_FUNCTIONS = Object.freeze({ artemis: FUNCTIONS, activemq: FUNCTIONS });
