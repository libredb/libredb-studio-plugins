/** A user no server ever had, the password it signs in with, the text Basic sign-in sends for the two, and a token. */
export const USER = "fixture-reader";
export const PASSWORD = "fixture-password/Kq7+vN2xWb8";
export const BASIC = Buffer.from(`${USER}:${PASSWORD}`, "utf8").toString("base64");
export const TOKEN = "1fixturetoken0k9r4tm9hs3c7ab2x5v8q1w6e3y0u4i7o2p5";

export const USER_FIELDS = Object.freeze({ user: USER, password: PASSWORD });
