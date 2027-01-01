/** A password a broker refused is not sent again at once, by whichever session. */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { ActivemqError } from "../../src/errors";
import { type Before, signInOf } from "../../src/refused-sign-ins";

const MINUTE = 60_000;
afterEach(() => {
  setSystemTime();
});

/** Waits for the sign-in that is out, however it ends. */
const wait = ({ answer }: Before) =>
  answer.then(
    () => undefined,
    () => undefined,
  );

let accounts = 0;
/** An account no other test uses, with a broker that takes `right` and counts what arrives. */
function account(right = "right") {
  accounts += 1;
  const name = `account ${accounts}`;
  const state = { right, arrived: 0 };
  const signIn = (password: string) => {
    return signInOf(name, password).send(wait, async () => {
      state.arrived += 1;
      if (password !== state.right) throw new ActivemqError("authentication", "Wrong.");
      return "in";
    });
  };
  return { state, signIn, name };
}
const messageOf = (work: Promise<unknown>) => work.then(String, (error: Error) => error.message);

test("a refused password waits ten minutes, then three times as long each time, a day at most", async () => {
  const { state, signIn } = account();
  let now = Date.now();
  for (const minutes of [10, 30, 90, 270, 810, 1_440, 1_440]) {
    setSystemTime(now);
    expect(await messageOf(signIn("wrong"))).toBe("Wrong.");
    const { arrived } = state;
    expect(await messageOf(signIn("wrong"))).toBe(
      `Nothing was sent: this password is tried again in ${minutes} minutes at the earliest, so that the broker does not shut Studio's address out. Wrong.`,
    );
    setSystemTime(now + minutes * MINUTE - 1_000);
    expect(await messageOf(signIn("wrong"))).toContain("in a minute at the earliest");
    expect(state.arrived).toBe(arrived);
    now += minutes * MINUTE + 1;
  }
});

test("another password is sent at once, and a right one ends the wait of its own", async () => {
  const { state, signIn } = account();
  await messageOf(signIn("wrong"));
  expect(await signIn("right")).toBe("in");
  state.right = "wrong";
  expect(await messageOf(signIn("wrong"))).toContain("Nothing was sent");
  setSystemTime(Date.now() + 11 * MINUTE);
  expect(await signIn("wrong")).toBe("in");
  expect(await signIn("wrong")).toBe("in");
});

test("another account does not wait", async () => {
  const [one, other] = [account(), account()];
  await messageOf(one.signIn("wrong"));
  expect(await messageOf(other.signIn("wrong"))).toBe("Wrong.");
});

test("a refusal that is none of the password is not held", async () => {
  const { send } = signInOf("account of a list", "right");
  let arrived = 0;
  const refuse = () =>
    messageOf(
      send(wait, async () => {
        arrived += 1;
        throw new ActivemqError("connection", "Not from here.");
      }),
    );
  expect([await refuse(), await refuse(), arrived]).toEqual(["Not from here.", "Not from here.", 2]);
});

describe("sessions that ask together", () => {
  test("send a wrong password once", async () => {
    let arrived = 0;
    const open = () =>
      messageOf(
        signInOf("five at once", "wrong").send(wait, async () => {
          arrived += 1;
          await Bun.sleep(5);
          throw new ActivemqError("authentication", "Wrong.");
        }),
      );
    const answers = await Promise.all(Array.from({ length: 5 }, open));
    expect(arrived).toBe(1);
    expect(answers.filter((each) => each.startsWith("Nothing was sent"))).toHaveLength(4);
  });

  test("open one behind the other, each with its own answer", async () => {
    let out = 0;
    let most = 0;
    const open = (at: number) =>
      signInOf("five that are right", "right").send(wait, async () => {
        out += 1;
        most = Math.max(most, out);
        await Bun.sleep(1);
        out -= 1;
        return at;
      });
    expect(await Promise.all([0, 1, 2, 3, 4].map(open))).toEqual([0, 1, 2, 3, 4]);
    expect(most).toBe(1);
  });

  test("wait no longer than they may", async () => {
    const never = signInOf("one that hangs", "a").send(wait, () => new Promise(() => undefined));
    void never;
    const late = signInOf("one that hangs", "a").send(
      () => Promise.reject(new ActivemqError("timeout", "Too long.")),
      async () => "in",
    );
    expect(await messageOf(late)).toBe("Too long.");
  });

  test("send a password that was changed meanwhile once, though each of them signed in before", async () => {
    const { state, name } = account();
    const sessions = [1, 2, 3].map(() => signInOf(name, "right"));
    const ask = (session: (typeof sessions)[number]) =>
      messageOf(
        session.send(wait, async () => {
          state.arrived += 1;
          await Bun.sleep(5);
          if (state.right !== "right") throw new ActivemqError("authentication", "Wrong.");
          return "in";
        }),
      );
    for (const session of sessions) expect(await ask(session)).toBe("in");
    state.right = "another";
    state.arrived = 0;
    setSystemTime(Date.now() + MINUTE);
    const answers = await Promise.all([...sessions, ...sessions].map(ask));
    expect(state.arrived).toBe(1);
    expect(answers.filter((each) => each.startsWith("Nothing was sent"))).toHaveLength(5);
  });

  test("ask at the same time once the password was taken a moment ago", async () => {
    const session = signInOf("one that was taken", "right");
    await session.send(wait, async () => "in");
    let out = 0;
    const all = Array.from({ length: 4 }, () =>
      session.send(wait, async () => {
        out += 1;
        await Bun.sleep(5);
        return out;
      }),
    );
    expect(await Promise.all(all)).toEqual([4, 4, 4, 4]);
  });

  test("go on where the one that is out takes its time", async () => {
    const answer = Promise.withResolvers<string>();
    const first = signInOf("one that reads long", "a").send(wait, () => answer.promise);
    const late = signInOf("one that reads long", "a").send(
      () => Promise.resolve(),
      async () => "in",
    );
    expect(await late).toBe("in");
    answer.resolve("read");
    expect(await first).toBe("read");
  });
});
