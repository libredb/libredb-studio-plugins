/** What the tests sign in with. None of it was ever a credential of a Dremio server. */
export const USER = "ada.example";
export const PASSWORD = "a-password-of-this-test";
/** A personal access token of the scripted server. */
export const TOKEN = "a-token-of-this-test";

export const PASSWORD_FIELDS = Object.freeze({ host: "127.0.0.1", user: USER, password: PASSWORD });
export const TOKEN_FIELDS = Object.freeze({ host: "127.0.0.1", authMethod: "token", password: TOKEN });
