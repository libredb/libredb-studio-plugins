/**
 * The sign-in on a new connection, from the first message to the first ReadyForQuery.
 *
 * The server says how it wants the password: as it is, as PostgreSQL's MD5 answer, or as Redshift's own SHA-256 answer,
 * whose form AWS's JDBC driver shows (`core/v3/ConnectionFactoryImpl.java`, `util/ExtensibleDigest.java`). One answer is
 * given on one connection, and a refused one is never given again: the server locks a user after a few.
 *
 * Of the parameters the server reports only its version is read. One of their names stands for a secret.
 */
import { createHash, randomBytes } from "node:crypto";
import type { RedshiftEndpoint } from "./connection-options";
import { authenticationError, MalformedError, SASL_SIGN_IN, TOKEN_SIGN_IN, unknownSignIn } from "./errors";
import { secretForms } from "./server-text";
import { readReport, signInFailure } from "./server-failure";
import { Content, int32, LETTER, message, type MessageTaker } from "./wire";

const WANTS = Object.freeze({ nothing: 0, password: 3, md5: 5, sasl: 10, digest: 13, token: 14 });
/** The one algorithm of the digest answer that is known. */
const SHA_256 = 0;
/** The length of the nonce this side adds, as AWS's driver sends it. */
const NONCE_BYTES = 16;

/** What names a session to the server when it is asked to stop what the session runs. */
export interface CancelKey {
  readonly pid: number;
  readonly secret: number;
}

const md5 = (...parts: readonly (string | Buffer)[]): string => {
  const hash = createHash("md5");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};

const sha256 = (...parts: readonly (string | Buffer)[]): Buffer => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
};

const LETTERS: ReadonlySet<number> = new Set([
  LETTER.authentication,
  LETTER.parameter,
  LETTER.key,
  LETTER.notice,
  LETTER.error,
  LETTER.ready,
]);
const VERSION = Buffer.from("server_version");
/** The version Redshift gives itself, that of the PostgreSQL it comes from. */
const REDSHIFT_VERSION = /^8\.0\./;

export class SignIn implements MessageTaker {
  cancelKey: CancelKey | undefined;
  /** What no error may hold: the password, and what was made of it for the server. */
  readonly secrets: string[];
  isRedshift = false;
  private answered = false;
  private accepted = false;

  constructor(
    private readonly endpoint: RedshiftEndpoint,
    private readonly write: (bytes: Buffer) => void,
    /** Called once the server is ready for a statement. */
    private readonly ready: () => void,
  ) {
    this.secrets = [endpoint.password];
  }

  begins(letter: number): boolean {
    if (!LETTERS.has(letter)) throw new MalformedError();
    return letter !== LETTER.notice;
  }

  takes(letter: number, bytes: Buffer): void {
    if (letter === LETTER.error) {
      throw signInFailure(readReport(bytes), this.endpoint.database, secretForms(this.secrets));
    }
    const content = new Content(bytes);
    if (letter === LETTER.parameter) {
      // No other value is looked at, since it can be a secret.
      if (content.text().equals(VERSION)) this.isRedshift = REDSHIFT_VERSION.test(content.text().toString("latin1"));
      return;
    }
    if (letter === LETTER.authentication) return this.answer(content);
    if (!this.accepted) throw new MalformedError();
    if (letter === LETTER.key) {
      if (this.cancelKey !== undefined) throw new MalformedError();
      this.cancelKey = { pid: content.int32(), secret: content.int32() };
      return content.end();
    }
    if (content.byte() !== IDLE) throw new MalformedError();
    content.end();
    this.ready();
  }

  private answer(content: Content): void {
    if (this.accepted) throw new MalformedError();
    const wants = content.int32();
    if (wants === WANTS.nothing) {
      content.end();
      this.accepted = true;
      return;
    }
    // One answer for each connection: a server that asks again would be told the password in another form.
    if (this.answered) throw authenticationError("The server asked for the password a second time.");
    this.answered = true;
    const answer = this.answerTo(wants, content);
    content.end();
    this.write(answer);
  }

  private answerTo(wants: number, content: Content): Buffer {
    const { user, password } = this.endpoint;
    switch (wants) {
      case WANTS.password:
        return message("p", Buffer.from(`${password}\0`, "utf8"));
      case WANTS.md5: {
        const stored = md5(password, user);
        const answer = `md5${md5(stored, content.take(4))}`;
        this.secrets.push(stored, answer);
        return message("p", Buffer.from(`${answer}\0`, "latin1"));
      }
      case WANTS.digest:
        return this.digest(content);
      case WANTS.token:
        throw authenticationError(TOKEN_SIGN_IN);
      case WANTS.sasl:
        throw authenticationError(SASL_SIGN_IN);
      default:
        throw unknownSignIn(wants);
    }
  }

  private digest(content: Content): Buffer {
    if (content.int32() !== SHA_256) throw unknownSignIn(WANTS.digest);
    const salt = sized(content);
    const serverNonce = sized(content);
    const clientNonce = randomBytes(NONCE_BYTES);
    const stored = sha256(this.endpoint.password, salt);
    const answer = sha256(stored, serverNonce, clientNonce);
    this.secrets.push(stored.toString("hex"), answer.toString("hex"));
    return message("d", int32(answer.length), answer, int32(NONCE_BYTES), clientNonce);
  }
}

/** The status of a session in no transaction. */
const IDLE = 0x49;

function sized(content: Content): Buffer {
  return content.take(content.int32());
}
