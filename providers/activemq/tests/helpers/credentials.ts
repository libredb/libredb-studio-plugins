/** A user no broker ever had, the password it signs in with, and the text Basic sign-in sends for the two. */
export const USER = "fixture-reader";
export const PASSWORD = "fixture-password/Kq7+vN2xWb8";
export const BASIC = Buffer.from(`${USER}:${PASSWORD}`, "utf8").toString("base64");

export const USER_FIELDS = Object.freeze({ user: USER, password: PASSWORD });
