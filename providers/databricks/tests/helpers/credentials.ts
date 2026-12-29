/** What the tests sign in with. None of it was ever a credential of Databricks', and none has the form of one. */
export const HOST = "example.cloud.databricks.com";
export const WAREHOUSE_ID = "0123456789abcdef";
export const TOKEN = "a-token-of-this-test";
export const CLIENT_ID = "a-client-of-this-test";
export const CLIENT_SECRET = "a-secret-of-this-test";

export const TOKEN_FIELDS = Object.freeze({ host: HOST, warehouse: WAREHOUSE_ID, password: TOKEN });
export const PRINCIPAL_FIELDS = Object.freeze({
  host: HOST,
  warehouse: WAREHOUSE_ID,
  authMethod: "oauth",
  user: CLIENT_ID,
  password: CLIENT_SECRET,
});
