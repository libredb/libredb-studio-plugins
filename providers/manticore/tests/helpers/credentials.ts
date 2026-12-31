/** A sign-in no server ever knew. */
export const USER = "fixture-user";
export const PASSWORD = "fixture-password/Kq7+vN2xWb8";
export const BASIC = Buffer.from(`${USER}:${PASSWORD}`, "utf8").toString("base64");

export const SIGN_IN = Object.freeze({ user: USER, password: PASSWORD });
