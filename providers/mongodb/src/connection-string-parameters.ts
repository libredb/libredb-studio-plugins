/**
 * What a MongoDB connection string may state beside the connection's own settings. The driver reads every option of
 * the string's query in any letter case (`lib/connection_string.js`, 7.10.0).
 *
 * TLS material is set in the connection's SSL / TLS settings, as PEM text. The driver opens the files `tlsCAFile`,
 * `tlsCertificateKeyFile` and `tlsCRLFile` name when it connects (`MongoClient.connect` in `lib/mongo_client.js`), on
 * the process that opens the connection, so a string that names one is refused by the parameter as written, by the
 * session before any client is made and by the paste reader before a string is kept.
 */

/** Why a connection string that names a file with `parameter`, as written, is refused. */
export const certificateFileParameterRefused = (parameter: string): string =>
  parameter.toLowerCase() === "tlscrlfile"
    ? `The connection string names a file with ${parameter}, which Studio does not open, and a connection's SSL / ` +
      `TLS settings hold no certificate revocation list. Remove ${parameter} from the connection string.`
    : `The connection string names a file with ${parameter}, which Studio does not open. Remove ${parameter} from ` +
      "the connection string and paste the certificate or key into the connection's SSL / TLS settings instead.";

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
