import type { SandboxBinding } from "@fungi.computer/mycelium";
import * as Effect from "effect/Effect";
import { afterEach, expect, it, vi } from "vitest";
import { questionHost, questions } from "./fixtures/ask.js";

afterEach(() => vi.useRealTimers());

it.each(["second answer", "withdraw", "extra answer key"] as const)(
  "preserves the first valid live answer against %s",
  async (race) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let withdraw: SandboxBinding | undefined;
    const fixture = await questionHost(undefined, {
      program: async (bindings) => {
        withdraw = bindings.question?.withdraw;
        const ask = bindings.question?.ask;
        if (ask === undefined) throw new Error("Missing Ask operation");
        return ask({ questions });
      },
    });
    const { host, store } = fixture;
    let running: Promise<void> | undefined;
    try {
      await Effect.runPromise(
        host.agent.session("questions").send("Choose storage", {
          requestId: "race-guards",
          delivery: "followUp",
        }),
      );
      running = host.reconcile();
      const session = host.session("questions");
      await expect
        .poll(async () => (await session.read()).attention.length)
        .toBe(1);
      const askId = (await session.read()).attention[0]?.id;
      if (askId === undefined) throw new Error("Expected live Ask");
      const command = session.extension("botanical-session-question");
      const answers = { storage: { selected: ["SQLite"] } };
      if (race === "extra answer key")
        await expect(
          command.call("answer", {
            askId,
            requestId: "extra-key",
            answers: { ...answers, unknown: { selected: ["PostgreSQL"] } },
          }),
        ).rejects.toMatchObject({ boundary: "contract", cause: "invalid" });
      expect(
        await command.call("answer", {
          askId,
          requestId: "first-answer",
          answers,
        }),
      ).toEqual({ result: "accepted", via: "in_turn" });
      expect(fixture.result()).toBeUndefined();
      // The answer went back as the asking call's result, so the closed outcome
      // names that call for a client to show the answer where it stands.
      // Let the turn deliver the answer and finish: the closed outcome is
      // recorded when the asking call's tool result commits, which the runtime
      // does as it runs, so wait for the turn itself rather than for a clock.
      await vi.advanceTimersByTimeAsync(1_000);
      await running;
      expect(JSON.stringify(await command.call("list", {}))).toContain(
        '"toolCallId":"tool:',
      );
      if (race === "second answer")
        expect(
          await command.call("answer", {
            askId,
            requestId: "second-answer",
            answers: { storage: { selected: ["PostgreSQL"] } },
          }),
        ).toEqual({ result: "closed", status: "answered" });
      if (race === "withdraw") {
        if (withdraw === undefined)
          throw new Error("Missing withdraw operation");
        expect(await withdraw({ askId })).toEqual({
          result: "closed",
          status: "answered",
        });
      }
      expect(fixture.result()).toEqual({ status: "answered", answers });
      const snapshot = await session.read();
      expect(snapshot.attention).toEqual([]);
      expect(snapshot.pending.prompts).toEqual([]);
    } finally {
      await Effect.runPromise(host.agent.session("questions").abort);
      await running;
      await host.close();
      store.close();
    }
  },
);

it("does not replace a parked pending answer when its expiry timer fires before settlement", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fixture = await questionHost({
    questions,
    mode: "continue",
    onExpire: { afterMinutes: 5, action: "proceed_with_recommended" },
  });
  const { host, store } = fixture;
  try {
    const { askId } = await fixture.park();
    const session = host.session("questions");
    const expiresAt = (await session.read()).attention[0]?.expiresAt;
    if (expiresAt === undefined) throw new Error("Expected expiry");
    // Durable crash checkpoint: the live human answer committed, then the
    // deadline-aborted waiter parked it, before onSettled could deliver it.
    // Seed only that pending response; ordinary admission owns the rest of the row.
    store.owner.sql.exec(
      `UPDATE shiitake_extension_records
       SET value_json = json_set(value_json, '$.pending', json(?))
       WHERE extension_id = ? AND collection = 'asks' AND key = ?`,
      JSON.stringify({
        status: "answered",
        answers: { storage: { selected: ["PostgreSQL"] } },
      }),
      "botanical-session-question",
      askId,
    );
    vi.setSystemTime(expiresAt);
    await host.drain();
    expect((await session.read()).pending.prompts).toEqual([]);
    expect(
      await session.extension("botanical-session-question").call("answer", {
        askId,
        requestId: "after-expiry",
        answers: { storage: { selected: ["SQLite"] } },
      }),
    ).toEqual({ result: "closed", status: "answered" });
    expect(
      (await host.extensions.list()).find(
        ({ id }) => id === "botanical-session-question",
      )?.status,
    ).toBe("running");
  } finally {
    await host.close();
    store.close();
  }
});

it.each([false, true])(
  "names the header field and its 12-character limit (expiry: %s)",
  async (expiry) => {
    const input = {
      questions: questions.map((question) => ({
        ...question,
        header: "A long header",
      })),
      mode: "continue",
    };
    const fixture = await questionHost(
      expiry
        ? {
            ...input,
            onExpire: { afterMinutes: 5, action: "stop" },
          }
        : input,
    );
    try {
      await Effect.runPromise(
        fixture.host.agent.session("questions").send("Choose storage", {
          requestId: "invalid-header",
          delivery: "followUp",
        }),
      );
      await fixture.host.drain();
      const snapshot = await fixture.host.session("questions").read();
      const text = snapshot.messages
        .flatMap(({ value }) =>
          value.role === "toolResult"
            ? value.content.flatMap((part) =>
                part.type === "text" ? [part.text] : [],
              )
            : [],
        )
        .join("\n");
      expect(text).toContain("Question header must be at most 12 characters.");
      expect(snapshot.attention).toEqual([]);
    } finally {
      await fixture.host.close();
      fixture.store.close();
    }
  },
);

it("accepts a question header of exactly 12 characters", async () => {
  const fixture = await questionHost({
    questions: questions.map((question) => ({
      ...question,
      header: "Project plan",
    })),
    mode: "continue",
  });
  try {
    const { askId } = await fixture.park();
    expect(
      (await fixture.host.session("questions").read()).attention[0]?.id,
    ).toBe(askId);
  } finally {
    await fixture.host.close();
    fixture.store.close();
  }
});

it("ends a waiting ask whose record vanished without stopping the extension", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      return ask({ questions });
    },
  });
  const { host, store } = fixture;
  let running: Promise<void> | undefined;
  try {
    await Effect.runPromise(
      host.agent.session("questions").send("Choose storage", {
        requestId: "vanished",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    const session = host.session("questions");
    await expect
      .poll(async () => (await session.read()).attention.length)
      .toBe(1);
    // The record is gone while its call still waits: a normal end, not a defect.
    store.owner.sql.exec(
      "DELETE FROM shiitake_extension_records WHERE extension_id = ? AND collection = 'asks'",
      "botanical-session-question",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(fixture.result()).toEqual({ status: "withdrawn" });
    expect(
      (await host.extensions.list()).find(
        ({ id }) => id === "botanical-session-question",
      )?.status,
    ).toBe("running");
  } finally {
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
  }
});

it("returns withdrawn and keeps the extension running when settlement closed its waiting ask as cancelled", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      return ask({ questions });
    },
  });
  const { host, store } = fixture;
  let running: Promise<void> | undefined;
  try {
    await Effect.runPromise(
      host.agent.session("questions").send("Choose storage", {
        requestId: "cancelled-wait",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    const session = host.session("questions");
    await expect
      .poll(async () => (await session.read()).attention.length)
      .toBe(1);
    const askId = (await session.read()).attention[0]?.id;
    if (askId === undefined) throw new Error("Expected live Ask");
    // What settle() commits for a cancelled run while its call still waits:
    // the ask leaves `asks` and a cancelled record lands in `closed`.
    store.owner.sql.exec(
      `UPDATE shiitake_extension_records
       SET collection = 'closed',
           value_json = json_set(value_json, '$.status', 'settled',
             '$.pending', json('null'), '$.runAttemptId', json('null'),
             '$.outcome', json('{"status":"cancelled"}'),
             '$.replay', 'none', '$.delivery', json('{"via":"none"}'))
       WHERE extension_id = ? AND collection = 'asks' AND key = ?`,
      "botanical-session-question",
      askId,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(fixture.result()).toEqual({ status: "withdrawn" });
    expect(
      (await host.extensions.list()).find(
        ({ id }) => id === "botanical-session-question",
      )?.status,
    ).toBe("running");
  } finally {
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
  }
});

const option = (label: string) => ({ label, description: `About ${label}` });
const refusals = [
  [
    "an unknown top-level key",
    { questions, mode: "continue", extra: true },
    'Unrecognized key: "extra"',
  ],
  [
    "an unknown key beside onExpire",
    {
      questions,
      mode: "continue",
      onExpire: { afterMinutes: 5, action: "stop" },
      extra: true,
    },
    'Unrecognized key: "extra"',
  ],
  [
    "an unknown key inside onExpire",
    {
      questions,
      mode: "continue",
      onExpire: { afterMinutes: 5, action: "stop", extra: true },
    },
    'Unrecognized key: "extra"',
  ],
  [
    "an unknown key inside a question",
    {
      questions: questions.map((question) => ({ ...question, extra: true })),
      mode: "continue",
    },
    'Unrecognized key: "extra"',
  ],
  [
    "an id that breaks the shape rule",
    {
      questions: questions.map((question) => ({ ...question, id: "Bad Id" })),
      mode: "continue",
    },
    "Question id must be lowercase letters and digits starting with a letter",
  ],
  [
    "a blank header",
    {
      questions: questions.map((question) => ({ ...question, header: " " })),
      mode: "continue",
    },
    "Question header must not be blank.",
  ],
  [
    "repeated option labels",
    {
      questions: questions.map((question) => ({
        ...question,
        options: [option("Same"), option("Same")],
      })),
      mode: "continue",
    },
    "Option labels must be unique within a question.",
  ],
  [
    "repeated question ids",
    { questions: [...questions, ...questions], mode: "continue" },
    "Question ids must be unique within a call.",
  ],
  [
    "an expiry under five minutes",
    {
      questions,
      mode: "continue",
      onExpire: { afterMinutes: 4, action: "stop" },
    },
    "afterMinutes",
  ],
] as const;
it.each(refusals)(
  "tells the Agent why it refused %s",
  async (_name, input, message) => {
    const fixture = await questionHost(input);
    try {
      await Effect.runPromise(
        fixture.host.agent.session("questions").send("Choose storage", {
          requestId: "refused-input",
          delivery: "followUp",
        }),
      );
      await fixture.host.drain();
      const snapshot = await fixture.host.session("questions").read();
      const text = snapshot.messages
        .flatMap(({ value }) =>
          value.role === "toolResult"
            ? value.content.flatMap((part) =>
                part.type === "text" ? [part.text] : [],
              )
            : [],
        )
        .join("\n");
      expect(text).toContain(message);
      expect(text).not.toContain("Invalid input");
      expect(snapshot.attention).toEqual([]);
    } finally {
      await fixture.host.close();
      fixture.store.close();
    }
  },
);
