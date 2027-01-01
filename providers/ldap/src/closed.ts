/**
 * The attributes that hold password data: a password, a hash of one, a key or a secret of another system. They are
 * asked for nowhere, no filter compares with them, and what a server sends of them is let go as it is read.
 *
 * A name is closed by this table, by its number, and by the way it ends, so an attribute of a schema nobody here has
 * seen is closed as well where its name says what it holds.
 */

type Row = readonly [name: string, number?: string, ...others: readonly string[]];

const NETSCAPE = "2.16.840.1.113730.3.1";
const NOVELL = "2.16.840.1.113719.1";
const OPENLDAP = "1.3.6.1.4.1.4203";
const SAMBA = "1.3.6.1.4.1.7165.2.1";
const DIRECTORY = "1.2.840.113556.1.4";
const LAPS = "1.2.840.113556.1.6.44.1";

export const CLOSED_ATTRIBUTES: readonly Row[] = Object.freeze([
  // Standards and Unix.
  ["userPassword", "2.5.4.35"],
  ["authPassword"],
  ["userPKCS12", `${NETSCAPE}.216`],
  ["pKCS8PrivateKey", `${OPENLDAP}.666.1.60`],
  ["dhcpKeySecret", `${NOVELL}.203.4.42`],
  ["pwdHistory", "1.3.6.1.4.1.42.2.27.8.1.20"],
  ["passwordHistory", `${NETSCAPE}.96`],
  // OpenLDAP.
  ["olcRootPW", `${OPENLDAP}.1.12.2.3.2.0.9`],
  ["olcSyncrepl", `${OPENLDAP}.1.12.2.3.2.0.11`],
  ["olcTLSCertificateKey", `${OPENLDAP}.1.12.2.3.0.99`],
  ["olcBkLloadTLSCertificateKey"],
  ["olcBkLloadBindconf"],
  ["olcDbACLBind", `${OPENLDAP}.1.12.2.3.2.3.4`],
  ["olcDbIDAssertBind", `${OPENLDAP}.1.12.2.3.2.3.7`],
  ["olcDbPass", `${OPENLDAP}.1.12.2.3.2.6.4`],
  ["olcMqttPassword"],
  ["olcMqttNotifyPassword"],
  ["oathSecret"],
  ["oathEncKey"],
  ["oathTokenPIN"],
  ["cAPrivateKey", `${OPENLDAP}.666.11.11.1.1`],
  ["userPrivateKey", `${OPENLDAP}.666.11.11.1.2`],
  // The log of changes holds what was written and what was compared with.
  ["reqAssertion", `${OPENLDAP}.666.11.5.1.15`],
  ["reqMod", `${OPENLDAP}.666.11.5.1.16`],
  ["reqOld", `${OPENLDAP}.666.11.5.1.17`],
  ["reqData", `${OPENLDAP}.666.11.5.1.29`],
  // 389 Directory Server.
  ["nsslapd-rootpw"],
  ["nsslapd-rootdnpw", `${NETSCAPE}.2208`],
  ["nsDS5ReplicaCredentials", `${NETSCAPE}.582`],
  ["nsDS5ReplicaBootstrapCredentials", `${NETSCAPE}.2372`],
  ["replicaCredentials", `${NETSCAPE}.202`],
  ["cirBindCredentials", `${NETSCAPE}.85`],
  ["dnaRemoteBindCred", `${NETSCAPE}.2157`],
  ["nsmultiplexorcredentials"],
  ["nsSymmetricKey", `${NETSCAPE}.2084`],
  ["nsBindPassword"],
  ["netscapeReversiblePassword", `${NETSCAPE}.812`],
  ["ntUserNtPassword", `${NETSCAPE}.2334`],
  ["mgrpApprovePassword"],
  ["susePasswordHash"],
  ["unhashed#user#password"],
  ["changes", `${NETSCAPE}.8`],
  // Kerberos and FreeIPA.
  ["krbPrincipalKey", `${NOVELL}.301.4.39.1`],
  ["krbMKey", `${NOVELL}.301.4.46.1`],
  ["krbPwdHistory", `${NOVELL}.301.4.44.1`],
  ["ipaNTHash"],
  ["ipatokenOTPkey"],
  ["ipatokenRadiusSecret"],
  ["ipaNTTrustAuthIncoming"],
  ["ipaNTTrustAuthOutgoing"],
  ["ipaPrivateKey"],
  ["ipaSecretKey"],
  // Samba's schema for other servers.
  ["sambaLMPassword", `${SAMBA}.24`],
  ["sambaNTPassword", `${SAMBA}.25`],
  ["sambaPasswordHistory", `${SAMBA}.54`],
  ["sambaClearTextPassword", `${SAMBA}.68`],
  ["sambaPreviousClearTextPassword", `${SAMBA}.69`],
  ["sambaTrustAuthOutgoing", `${SAMBA}.75`],
  ["sambaTrustAuthIncoming", `${SAMBA}.76`],
  // Domain controllers.
  ["unicodePwd", `${DIRECTORY}.90`],
  ["ntPwdHistory", `${DIRECTORY}.94`],
  ["lmPwdHistory", `${DIRECTORY}.160`],
  ["dBCSPwd", `${DIRECTORY}.55`],
  ["supplementalCredentials", `${DIRECTORY}.125`],
  ["pekList", `${DIRECTORY}.865`],
  ["currentValue", `${DIRECTORY}.27`],
  ["priorValue", `${DIRECTORY}.100`],
  ["initialAuthIncoming", `${DIRECTORY}.539`],
  ["initialAuthOutgoing", `${DIRECTORY}.540`],
  ["trustAuthIncoming", `${DIRECTORY}.129`],
  ["trustAuthOutgoing", `${DIRECTORY}.135`],
  ["msDS-ManagedPassword", `${DIRECTORY}.2196`],
  ["msDS-ExecuteScriptPassword", `${DIRECTORY}.1783`],
  ["msDS-KeyMaterial", `${DIRECTORY}.2316`],
  ["msKds-RootKeyData", `${DIRECTORY}.2175`],
  ["msKds-SecretAgreementParam", `${DIRECTORY}.2172`],
  ["msFVE-RecoveryPassword", `${DIRECTORY}.1964`],
  ["msFVE-KeyPackage", `${DIRECTORY}.1999`],
  ["msTPM-OwnerInformation", `${DIRECTORY}.1966`],
  ["msTPM-OwnerInformationTemp", `${DIRECTORY}.2108`],
  ["msPKIAccountCredentials", `${DIRECTORY}.1894`],
  ["msPKIDPAPIMasterKeys", `${DIRECTORY}.1893`],
  ["msPKI-CredentialRoamingTokens", `${DIRECTORY}.2050`],
  ["msDNS-SigningKeys", `${DIRECTORY}.2144`],
  ["unixUserPassword", `${DIRECTORY}.1910`],
  ["linkTrackSecret", `${DIRECTORY}.269`],
  ["mSMQEncryptKey", `${DIRECTORY}.936`],
  ["privateKey", `${DIRECTORY}.101`],
  // The passwords of local administrators (LAPS).
  ["ms-Mcs-AdmPwd"],
  ["msLAPS-Password", `${LAPS}.2`],
  ["msLAPS-EncryptedPassword", `${LAPS}.3`],
  ["msLAPS-EncryptedPasswordHistory", `${LAPS}.4`],
  ["msLAPS-EncryptedDSRMPassword", `${LAPS}.5`],
  ["msLAPS-EncryptedDSRMPasswordHistory", `${LAPS}.6`],
]);

/** The name the table writes, by each name and number of an attribute in lower case. */
const BY_NAME: ReadonlyMap<string, string> = new Map(
  CLOSED_ATTRIBUTES.flatMap(([name, ...others]) =>
    [name, ...others].flatMap((each) => (each === undefined ? [] : [[each.toLowerCase(), name] as const])),
  ),
);

const ENDS: readonly string[] = ["password", "passwd", "pwd", "secret", "credentials", "privatekey"];
/** A policy of Samba's schema: whether a user signs in before a change of the password. */
const OPEN: ReadonlySet<string> = new Set(["sambalogontochgpwd"]);

/** An attribute description without its options, as its table and its schema know it. */
function plainName(description: string): string {
  const [name = ""] = description.split(";", 1);
  return name
    .trim()
    .toLowerCase()
    .replace(/^oid\./, "");
}

/** Whether `description`, a name or a number with or without options, holds password data. */
export function isClosed(description: string): boolean {
  const name = plainName(description);
  return BY_NAME.has(name) || (!OPEN.has(name) && ENDS.some((end) => name.endsWith(end)));
}

/** How the table writes a closed attribute, or undefined for one that is closed by how it ends. */
export function closedName(description: string): string | undefined {
  return BY_NAME.get(plainName(description));
}

const SCHEMES =
  "SSHA|SHA|SMD5|MD5|CRYPT|PBKDF2|ARGON2|CLEARTEXT|CLEAR|NTHASH|LANMAN|SASL|KERBEROS|TOTP|HOTP|NS-MTA-MD5|AES|DES";
const HASH = new RegExp(`^\\{(?:${SCHEMES})[A-Za-z0-9./_-]*\\}`, "i");

/** Whether `value`, of an attribute that is open, is written as a password or its hash is (RFC 2307). */
export function isHash(value: string): boolean {
  return HASH.test(value);
}

/** The same of a value's bytes, which need not be text behind the scheme. */
export const holdsHash = (value: Buffer): boolean => isHash(value.toString("latin1", 0, 512));
