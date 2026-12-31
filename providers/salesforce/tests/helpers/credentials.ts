/** What the tests sign in with. None of it was ever a credential of Salesforce's, and none has the form of one. */
export const HOST = "example.my.salesforce.com";
export const CONSUMER_KEY = "a-consumer-key-of-this-test";
export const CONSUMER_SECRET = "a-consumer-secret-of-this-test";

export const FIELDS = Object.freeze({ host: HOST, user: CONSUMER_KEY, password: CONSUMER_SECRET });
