import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { mintedId, questionHost, questions } from "./fixtures/ask.js";

it("parks a live question within one poll when the person queues a follow-up", async () => {
  const fixture = await questionHost({ questions });
  const { host, store } = fixture;
  const session = host.agent.session("questions");
  let running: Promise<void> | undefined;
  try {
    await Effect.runPromise(
      session.send("Choose storage", {
        requestId: "ask-storage",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    await expect
      .poll(
        async () => (await host.session("questions").read()).attention.length,
      )
      .toBe(1);
    // The question is already waiting when the person types rather than
    // choosing an option. No answer-card command or steer is sent.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await Effect.runPromise(
      host.agent
        .withMeta(undefined, "person")
        .session("questions")
        .send("Actually, use a plain file instead.", {
          requestId: "typed-redirect",
          delivery: "followUp",
        }),
    );
    await expect
      .poll(() => fixture.result(), { timeout: 1_200, interval: 10 })
      .toEqual({ status: "parked", askId: mintedId, note: mintedId });
    await running;
    // Observing the admission must not consume the person's message.
    const snapshot = await host.session("questions").read();
    expect(snapshot.pending.prompts).toEqual([
      expect.objectContaining({
        requestId: "typed-redirect",
        delivery: "followUp",
        text: "Actually, use a plain file instead.",
      }),
    ]);
  } finally {
    await Effect.runPromise(session.abort);
    await running;
    await host.close();
    store.close();
  }
});

it.each(["app", "delegation", "host"] as const)(
  "keeps a live question waiting for a person when %s posts a follow-up",
  async (source) => {
    const fixture = await questionHost(
      { questions },
      {
        sender: {
          agentId: "delegate",
          sessionId: "delegated-work",
          name: "Delegate",
        },
      },
    );
    const { host, store } = fixture;
    const session = host.agent.session("questions");
    const mailHost = host.mail;
    if (mailHost === undefined) throw new Error("Missing mail host");
    let running: Promise<void> | undefined;
    try {
      await Effect.runPromise(
        session.send("Choose storage", {
          requestId: "ask-storage",
          delivery: "followUp",
        }),
      );
      running = host.reconcile();
      await expect
        .poll(
          async () => (await host.session("questions").read()).attention.length,
        )
        .toBe(1);
      if (source === "app") {
        await Effect.runPromise(
          mailHost.agent
            .withMeta({}, "app")
            .session("questions")
            .send("Automatic App report", {
              requestId: "automatic",
              delivery: "followUp",
            }),
        );
      } else if (source === "delegation") {
        await Effect.runPromise(
          mailHost.acceptMail({
            key: "automatic",
            to: { kind: "agent", agentId: "child", sessionId: "questions" },
            from: {
              kind: "agent",
              agentId: "delegate",
              sessionId: "delegated-work",
            },
            replyTo: [],
            content: "Delegation result",
            createdAt: Date.now(),
            meta: {
              author: { id: "delegate", name: "Delegate", kind: "agent" },
            },
          }),
        );
      } else {
        await Effect.runPromise(
          session.send("Automatic host report", {
            requestId: "automatic",
            delivery: "followUp",
          }),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(fixture.result()).toBeUndefined();
      await Effect.runPromise(
        mailHost.agent
          .withMeta({}, "person")
          .session("questions")
          .send("Use a plain file instead.", {
            requestId: "typed-redirect",
            delivery: "followUp",
          }),
      );
      await expect
        .poll(() => fixture.result(), { timeout: 1_200, interval: 10 })
        .toEqual({ status: "parked", askId: mintedId, note: mintedId });
      await running;
      expect(
        (await host.session("questions").read()).pending.prompts,
      ).toHaveLength(2);
    } finally {
      await Effect.runPromise(session.abort);
      await running;
      await host.close();
      store.close();
    }
  },
);
