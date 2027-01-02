/** Credentials no archive ever knew, with characters JSON and an address write otherwise. */
export const PASSWORD = 'fixture-pw/Kq7+vN2xWb8"end';
export const SIGN_IN = Object.freeze({ authMethod: "basic", user: "reader", password: PASSWORD });
export const BASIC = `Basic ${Buffer.from(`reader:${PASSWORD}`).toString("base64")}`;
export const SECRET = "fixture-secret-0001/a+b";
