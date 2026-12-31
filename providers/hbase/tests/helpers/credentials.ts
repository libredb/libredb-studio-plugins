/** A password no server ever knew, with characters JSON and an address write otherwise. */
export const PASSWORD = 'fixture-password/Kq7+vN2xWb8"end';

export const SIGN_IN = Object.freeze({ user: "reader", password: PASSWORD });
export const BASIC = Buffer.from(`${SIGN_IN.user}:${PASSWORD}`).toString("base64");
