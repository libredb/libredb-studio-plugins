/** The sign-ins of the tests, made of words that no answer holds by chance. */
export const TOKEN = "the-bearer-token-of-the-tests";
export const CLIENT_ID = "studio-client";
export const CLIENT_SECRET = "the-client-secret-of-the-tests";
export const ACCESS_KEY_ID = "TESTKEYID";
export const SECRET_ACCESS_KEY = "the-aws-secret-of-the-tests";

export const WITH_TOKEN = Object.freeze({ authMethod: "token", password: TOKEN });
export const WITH_OAUTH = Object.freeze({ authMethod: "oauth", user: CLIENT_ID, password: CLIENT_SECRET });
export const WITH_AWS = Object.freeze({ authMethod: "sigv4", user: ACCESS_KEY_ID, password: SECRET_ACCESS_KEY });
