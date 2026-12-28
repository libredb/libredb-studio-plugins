/**
 * What a MongoDB connection string may state beside the connection's own settings. The driver reads every option of
 * the string's query in any letter case (`lib/connection_string.js`, 7.10.0).
 *
 * TLS material is set in the connection's SSL / TLS settings, as PEM text. The driver opens the files `tlsCAFile`,
 * `tlsCertificateKeyFile` and `tlsCRLFile` name when it connects (`MongoClient.connect` in `lib/mongo_client.js`), on
 * the process that opens the connection, so a string that names one is refused by the parameter as written, by the
 * session before any client is made and by the paste reader before a string is kept. A sign-in with credentials the
 * process holds rather than ones the connection states (`ambientSignInRefusal`) is refused by the session the same way.
 * Options are read from the string alone: a database name typed in its field takes none (`OPTIONS_IN_DATABASE_NAME`).
 */

/** Why a database name that holds a `?` is refused where the address is built from the connection's fields. */
export const OPTIONS_IN_DATABASE_NAME =
  'Database Name holds "?", and a database name takes no options. Write only the name there, and the options in the ' +
  "connection string.";

/** Why a connection string that names a file with `parameter`, as written, is refused. */
export const certificateFileParameterRefused = (parameter: string): string =>
  parameter.toLowerCase() === "tlscrlfile"
    ? `The connection string names a file with ${parameter}, which Studio does not open, and a connection's SSL / ` +
      `TLS settings hold no certificate revocation list. Remove ${parameter} from the connection string.`
    : `The connection string names a file with ${parameter}, which Studio does not open. Remove ${parameter} from ` +
      "the connection string and paste the certificate or key into the connection's SSL / TLS settings instead.";

/** How a connection signs in: with what it states. */
const STATED_SIGN_IN =
  "sign in with the connection's user and password, or with a client certificate under SSL / TLS and " +
  "authMechanism=MONGODB-X509.";

/** Why a connection string that signs in with `mechanism`, as written, is refused. */
export const ambientSignInRefused = (mechanism: string): string =>
  `Studio signs in to MongoDB only with the credentials the connection states, so authMechanism=${mechanism} is not ` +
  `accepted. Remove it and ${STATED_SIGN_IN}`;

/** Why a connection string whose `authMechanismProperties` names `property`, as written, is refused. */
export const environmentPropertyRefused = (property: string): string =>
  `Studio signs in to MongoDB only with the credentials the connection states, so the ${property} authentication ` +
  `property is not accepted. Remove it from authMechanismProperties and ${STATED_SIGN_IN}`;

/** The file-naming parameters, in lower case. */
const CERTIFICATE_FILE_PARAMETERS: ReadonlySet<string> = new Set(["tlscafile", "tlscertificatekeyfile", "tlscrlfile"]);

/** The query parameter names of `connectionString`, each as written: what follows its first `?`, as the driver reads it. */
function queryParameterNames(connectionString: string): readonly string[] {
  const start = connectionString.indexOf("?");
  return start < 0 ? [] : [...new URLSearchParams(connectionString.slice(start + 1)).keys()];
}

/** The first parameter of `connectionString`, as written, that names a file, or undefined where none does. */
export function certificateFileParameter(connectionString: string): string | undefined {
  return queryParameterNames(connectionString).find((name) => CERTIFICATE_FILE_PARAMETERS.has(name.toLowerCase()));
}

/**
 * The mechanisms that sign in with credentials the process holds and the connection cannot state, in upper case:
 * `MONGODB-AWS`, whose credentials the driver takes from the AWS SDK's chain (the environment, the home directory's
 * files, instance metadata) and refuses from the string (`connection_string.js`, 7.10.0), and `GSSAPI`, which signs in
 * with the process's Kerberos credentials.
 */
const AMBIENT_MECHANISMS: ReadonlySet<string> = new Set(["MONGODB-AWS", "GSSAPI"]);

/**
 * The `authMechanismProperties` key with which `MONGODB-OIDC` signs in through a workflow the connection does not
 * state (`OIDC_WORKFLOWS` in `lib/cmap/auth/mongodb_oidc.js`), in upper case. The key is refused whatever its value,
 * so a workflow a later driver adds is refused too.
 */
const ENVIRONMENT_PROPERTY = "ENVIRONMENT";

/**
 * Why `connectionString` is refused for signing in with credentials the connection does not state, or undefined where
 * it signs in with none: an ambient mechanism (`AMBIENT_MECHANISMS`), or an `ENVIRONMENT` key among its
 * `authMechanismProperties`, each matched in any letter case and named as written.
 */
export function ambientSignInRefusal(connectionString: string): string | undefined {
  const start = connectionString.indexOf("?");
  if (start < 0) return undefined;
  for (const [name, value] of new URLSearchParams(connectionString.slice(start + 1))) {
    const key = name.toLowerCase();
    if (key === "authmechanism" && AMBIENT_MECHANISMS.has(value.trim().toUpperCase())) {
      return ambientSignInRefused(value);
    }
    if (key === "authmechanismproperties") {
      for (const pair of value.split(",")) {
        const property = pair.slice(0, pair.includes(":") ? pair.indexOf(":") : pair.length).trim();
        if (property.toUpperCase() === ENVIRONMENT_PROPERTY) return environmentPropertyRefused(property);
      }
    }
  }
  return undefined;
}

/**
 * Why a connection string that turns off the check of the server's name with `parameter`, as written, is refused
 * beside `mode`, a mode of the connection's SSL / TLS settings that checks it.
 */
export const nameCheckRelaxedBesideMode = (parameter: string, mode: string): string =>
  `The connection string turns off the check of the server's name with ${parameter}, and the connection's SSL / TLS ` +
  `settings choose "${mode}", which checks it. Remove ${parameter} from the connection string, or choose verify-ca ` +
  "or require under SSL / TLS.";

/** The modes of the connection's SSL / TLS settings that check the server's name. */
const CHECKS_SERVER_NAME: ReadonlySet<string> = new Set(["verify-system", "verify-full"]);

/**
 * The options that turn off the check of the server's name, in lower case. Measured with the driver 7.10.0: beside the
 * options object the session builds from a name-checking mode (`tls`, `rejectUnauthorized: true`), either one set
 * true still makes the client's `checkServerIdentity` accept any name.
 */
const NAME_CHECK_RELAXERS: ReadonlySet<string> = new Set(["tlsallowinvalidhostnames", "tlsinsecure"]);

/**
 * Why `connectionString` is refused beside `mode`, the mode of the connection's SSL / TLS settings, or undefined where
 * it is not: a mode that checks the server's name, beside an option that turns that check off set true, matched in
 * any letter case and named as written.
 */
export function nameCheckRelaxedRefusal(connectionString: string, mode: string | undefined): string | undefined {
  if (mode === undefined || !CHECKS_SERVER_NAME.has(mode)) return undefined;
  const start = connectionString.indexOf("?");
  if (start < 0) return undefined;
  for (const [name, value] of new URLSearchParams(connectionString.slice(start + 1))) {
    if (NAME_CHECK_RELAXERS.has(name.toLowerCase()) && value.toLowerCase() === "true") {
      return nameCheckRelaxedBesideMode(name, mode);
    }
  }
  return undefined;
}
