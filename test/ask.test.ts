import type { SandboxValue } from "@fungi.computer/mycelium";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { afterEach, expect, it, vi, describe } from "vitest";
import { z } from "zod";
import { bindSessionExtension } from "@fungi.computer/session-wire";
import {
  botanicalAgentExtensions,
  botanicalExtensionsWithSenderRouting,
} from "../src/roster.js";
import { openAgent, sqliteOwner } from "./fixtures/host.js";
import { questionHost, questions, mintedId } from "./fixtures/ask.js";
import {
  hubApprovalCaller,
  questionContract,
  recentOutcomeLimit,
} from "../src/question/contract.js";

afterEach(() => vi.useRealTimers());

const scout = {
  agentId: "agent-shiitake",
  sessionId: "session-shiitake",
  name: "Shiitake",
};
const questionId = "botanical-session-question";

function questionOf(host: Awaited<ReturnType<typeof questionHost>>["host"]) {
  return host.session("questions").extension(questionId);
}

/** What a goal reads to know a person decided something here. */
async function personResponses(
  host: Awaited<ReturnType<typeof questionHost>>["host"],
) {
  const session = host.session("questions");
  const view = bindSessionExtension(session, questionContract).view(
    await session.read(),
  );
  return view.status === "running" ? view.value?.personResponses : null;
}

it("a mail-sent run's ask waits on its sender and parks", async () => {
  const fixture = await questionHost(
    { questions, mode: "wait" },
    { extensions: botanicalExtensionsWithSenderRouting(), sender: scout },
  );
  const { store, host } = fixture;
  try {
    const { askId } = await fixture.park();
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([
      expect.objectContaining({
        id: askId,
        kind: "question",
        inbox: false,
        waitingOn: scout,
      }),
    ]);
    await expect(questionOf(host).call("list", {})).resolves.toEqual({
      asks: [
        expect.objectContaining({
          askId,
          status: "parked",
          waitingOn: scout,
        }),
      ],
      closed: [],
    });
    // The asking tool call rides on the open ask, so a client can tell which
    // call is waiting on its card.
    expect(JSON.stringify(await questionOf(host).call("list", {}))).toContain(
      '"toolCallId"',
    );
    // The child's turn settles with the item named in its reply to the sender.
    expect(fixture.settlements).toEqual([
      expect.objectContaining({
        waitingOnYou: [{ itemId: askId, kind: "question", summary: "Storage" }],
      }),
    ]);
  } finally {
    await host.close();
    store.close();
  }
});

it("a person-sent run's ask still needs you", async () => {
  const fixture = await questionHost(
    { questions, mode: "continue" },
    { extensions: botanicalExtensionsWithSenderRouting() },
  );
  const { store, host } = fixture;
  try {
    const { askId } = await fixture.park();
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([
      expect.objectContaining({ id: askId, kind: "question" }),
    ]);
    expect(snapshot.attention[0]).not.toHaveProperty("waitingOn");
    expect(snapshot.attention[0]).not.toHaveProperty("inbox");
    expect(fixture.settlements).toEqual([]);
  } finally {
    await host.close();
    store.close();
  }
});

it("the shared roster sends a mail-sent run's ask to a person", async () => {
  const fixture = await questionHost(
    { questions, mode: "continue" },
    { sender: scout },
  );
  const { store, host } = fixture;
  try {
    await fixture.park();
    expect(
      (await fixture.host.session("questions").read()).extensions[questionId],
    ).toMatchObject({ status: "running" });
    const [item] = (await host.session("questions").read()).attention;
    expect(item).not.toHaveProperty("waitingOn");
    expect(item).not.toHaveProperty("inbox");
  } finally {
    await host.close();
    store.close();
  }
});

it("answers a routed Ask from any Session of the Agent it waits on, never another Agent, attributed in the reply", async () => {
  const fixture = await questionHost(
    { questions, mode: "continue" },
    { extensions: botanicalExtensionsWithSenderRouting(), sender: scout },
  );
  const { store, host } = fixture;
  let reopened = host;
  try {
    const { askId } = await fixture.park();
    const input = {
      askId,
      requestId: "agent-answer-1",
      answers: { storage: { selected: ["SQLite"], text: "Keep it local." } },
    };
    await expect(questionOf(host).call("answerAgent", input)).rejects.toThrow(
      "authenticated Agent",
    );
    const imposter = { agentId: "agent-other", sessionId: scout.sessionId };
    await expect(
      questionOf(host).call("answerAgent", input, imposter),
    ).resolves.toMatchObject({
      result: { result: "refused", reason: "not_sender" },
    });
    await expect(questionOf(host).call("list", {})).resolves.toMatchObject({
      asks: [{ askId, status: "parked" }],
    });
    // The Agent restarted into a new Session; custody is the Agent's.
    const sender = {
      agentId: scout.agentId,
      sessionId: "session-shiitake-new",
    };
    const accepted = {
      result: {
        result: "accepted",
        via: "follow_up",
        commandId: mintedId,
      },
      answeredBy: { kind: "agent", agentId: scout.agentId },
    };
    await expect(
      questionOf(host).call("answerAgent", input, sender),
    ).resolves.toEqual(accepted);
    await host.close();
    reopened = await openAgent(
      store.owner,
      botanicalExtensionsWithSenderRouting(),
    );
    await expect(
      questionOf(reopened).call("answerAgent", input, sender),
    ).resolves.toEqual(accepted);
    await expect(
      questionOf(reopened).call(
        "answerAgent",
        { ...input, answers: { storage: { selected: ["PostgreSQL"] } } },
        sender,
      ),
    ).rejects.toThrow("used for a different response");
    const snapshot = await reopened.session("questions").read();
    expect(snapshot.attention).toEqual([]);
    // An Agent's answer is never counted as a person's.
    expect(await personResponses(reopened)).toBeUndefined();
    expect(snapshot.pending.prompts[0]?.text).toContain(
      `Answer from Agent ${scout.agentId} to ask ${askId}:`,
    );
  } finally {
    await reopened.close();
    store.close();
  }
});

it("a person may always answer a routed Ask", async () => {
  const fixture = await questionHost(
    { questions, mode: "continue" },
    { extensions: botanicalExtensionsWithSenderRouting(), sender: scout },
  );
  const { store, host } = fixture;
  try {
    const { askId } = await fixture.park();
    await expect(
      Effect.runPromise(
        host.agent
          .withMeta(undefined, "person")
          .session("questions")
          .extension(questionId)
          .call("answer", {
            askId,
            requestId: "person-answers-routed",
            answers: { storage: { selected: ["SQLite"] } },
          }),
      ),
    ).resolves.toMatchObject({
      result: "accepted",
      via: "follow_up",
      commandId: mintedId,
    });
    expect(await personResponses(host)).toBe(1);
    // The person's timeline names what was chosen from the closed outcome,
    // keyed by the ask the follow-up message's origin points at.
    await expect(questionOf(host).call("list", {})).resolves.toEqual({
      asks: [],
      closed: [
        {
          askId,
          // Parked: the answer reached the Agent as a follow-up message, so it
          // names no tool call and shows once, at that message.
          status: "answered",
          answers: { storage: { selected: ["SQLite"] } },
        },
      ],
    });
  } finally {
    await host.close();
    store.close();
  }
});

it("escalation from the Agent a routed Ask waits on makes the child need you", async () => {
  const fixture = await questionHost(
    { questions, mode: "continue" },
    { extensions: botanicalExtensionsWithSenderRouting(), sender: scout },
  );
  const { store, host } = fixture;
  try {
    const { askId } = await fixture.park();
    const sender = { agentId: scout.agentId, sessionId: scout.sessionId };
    await expect(
      questionOf(host).call(
        "escalateAgent",
        { askId },
        { agentId: "agent-other", sessionId: scout.sessionId },
      ),
    ).resolves.toEqual({ result: "refused", reason: "not_sender" });
    expect((await host.session("questions").read()).attention[0]).toMatchObject(
      { inbox: false, waitingOn: scout },
    );
    await expect(
      questionOf(host).call(
        "escalateAgent",
        { askId, note: "Needs the owner's budget decision" },
        sender,
      ),
    ).resolves.toEqual({ result: "escalated", to: "person" });
    const [item] = (await host.session("questions").read()).attention;
    expect(item).toMatchObject({
      id: askId,
      kind: "question",
      escalated: {
        by: scout,
        reason: "escalated",
        note: "Needs the owner's budget decision",
      },
    });
    expect(item).not.toHaveProperty("waitingOn");
    expect(item).not.toHaveProperty("inbox");
    // It no longer waits on the Agent, which can neither answer nor escalate again.
    await expect(
      questionOf(host).call(
        "answerAgent",
        {
          askId,
          requestId: "late-agent-answer",
          answers: { storage: { selected: ["SQLite"] } },
        },
        sender,
      ),
    ).resolves.toMatchObject({
      result: { result: "refused", reason: "not_sender" },
    });
    await expect(
      questionOf(host).call("answer", {
        askId,
        requestId: "person-answers-escalated",
        answers: { storage: { selected: ["PostgreSQL"] } },
      }),
    ).resolves.toMatchObject({ result: "accepted" });
  } finally {
    await host.close();
    store.close();
  }
});

it("a routed ask nobody answers still waits on its present sender a day later", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const createdAt = Date.parse("2026-10-27T12:00:00Z");
  vi.setSystemTime(createdAt);
  const fixture = await questionHost(
    { questions, mode: "continue" },
    {
      extensions: botanicalExtensionsWithSenderRouting(),
      sender: scout,
      recipientStatus: () => Effect.succeed("present"),
    },
  );
  const { store, host } = fixture;
  try {
    const { askId } = await fixture.park();
    // The backstop is core's own timer, not an expiry the asker chose.
    expect(
      (await host.session("questions").read()).attention[0],
    ).not.toHaveProperty("expiresAt");
    const expiresAt = createdAt + 900_000;
    vi.setSystemTime(expiresAt - 1);
    await host.reconcile();
    expect((await host.session("questions").read()).attention[0]).toMatchObject(
      { waitingOn: scout },
    );
    vi.setSystemTime(createdAt + 86_400_000);
    await host.reconcile();
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([
      expect.objectContaining({ id: askId, kind: "question" }),
    ]);
    expect(snapshot.attention[0]).toMatchObject({
      waitingOn: scout,
      inbox: false,
    });
    expect(snapshot.attention[0]).not.toHaveProperty("expiresAt");
    // The default never stood in for a decision: the ask is still open.
    expect(snapshot.pending.prompts).toEqual([]);
    await expect(questionOf(host).call("list", {})).resolves.toMatchObject({
      asks: [{ askId, status: "parked", waitingOn: scout }],
    });
    const timers = store.owner.sql
      .exec(
        `SELECT timer.key, job.not_before, job.state
         FROM shiitake_extension_timers AS timer
         JOIN watchdog_jobs AS job ON job.job_id = timer.job_id`,
      )
      .toArray();
    expect(timers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: `check:${askId}`,
          not_before: createdAt + 86_400_000 + 900_000,
          state: "queued",
        }),
      ]),
    );
  } finally {
    await host.close();
    store.close();
  }
});

it.each(["archived", "absent"] as const)(
  "a routed ask whose sender is %s goes to a person at creation and on a durable check",
  async (gone) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.parse("2026-10-31T12:00:00Z");
    vi.setSystemTime(now);
    for (const atCreation of [true, false]) {
      let status: "present" | "archived" | "absent" = atCreation
        ? gone
        : "present";
      const fixture = await questionHost(
        { questions, mode: "continue" },
        {
          extensions: botanicalExtensionsWithSenderRouting(),
          sender: scout,
          recipientStatus: () => Effect.promise(() => Promise.resolve(status)),
        },
      );
      try {
        const { askId } = await fixture.park();
        if (!atCreation) {
          status = gone;
          vi.setSystemTime(now + 900_000);
          await fixture.host.reconcile();
        }
        const read = await fixture.host.session("questions").read();
        expect(read.extensions[questionId]).toMatchObject({
          status: "running",
        });
        const [item] = read.attention;
        expect(item).toMatchObject({
          id: askId,
          escalated: { by: scout, reason: `sender_${gone}` },
        });
        expect(item).not.toHaveProperty("waitingOn");
        expect(item).not.toHaveProperty("inbox");
        await expect(
          questionOf(fixture.host).call("list", {}),
        ).resolves.toMatchObject({
          asks: [{ escalated: { by: scout, reason: `sender_${gone}` } }],
        });
      } finally {
        await fixture.host.close();
        fixture.store.close();
        vi.setSystemTime(now);
      }
    }
  },
);

it.each(["archived", "absent"] as const)(
  "a made-by Agent's question waits on its maker, and goes to a person once the maker is %s",
  async (gone) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.parse("2026-11-18T12:00:00Z");
    vi.setSystemTime(now);
    for (const atCreation of [true, false]) {
      let status: "present" | "archived" | "absent" = atCreation
        ? gone
        : "present";
      const fixture = await questionHost(
        { questions, mode: "continue" },
        {
          extensions: botanicalExtensionsWithSenderRouting(),
          // The asking turn is a person's own message, which no mail sent.
          maker: scout,
          recipientStatus: () => Effect.promise(() => Promise.resolve(status)),
        },
      );
      try {
        const { askId } = await fixture.park();
        if (!atCreation) {
          expect(
            (await fixture.host.session("questions").read()).attention,
          ).toEqual([
            expect.objectContaining({
              id: askId,
              waitingOn: scout,
              inbox: false,
            }),
          ]);
          status = gone;
          vi.setSystemTime(now + 900_000);
          await fixture.host.reconcile();
        }
        const [item] = (await fixture.host.session("questions").read())
          .attention;
        expect(item).toMatchObject({
          id: askId,
          escalated: { by: scout, reason: `sender_${gone}` },
        });
        expect(item).not.toHaveProperty("waitingOn");
        expect(item).not.toHaveProperty("inbox");
      } finally {
        await fixture.host.close();
        fixture.store.close();
        vi.setSystemTime(now);
      }
    }
  },
);

it("escalation bubbles one exact Session at a time, reaching a person only at the root", async () => {
  const root = {
    agentId: "agent-root",
    sessionId: "root-session",
    name: "Levi's Shiitake",
  };
  const fixture = await questionHost(
    { questions, mode: "continue" },
    {
      extensions: botanicalExtensionsWithSenderRouting(),
      sender: scout,
      recipientParent: (recipient) =>
        Effect.promise(() =>
          Promise.resolve(recipient.agentId === scout.agentId ? root : null),
        ),
      recipientStatus: () => Effect.succeed("present"),
    },
  );
  try {
    const { askId } = await fixture.park();
    await expect(
      questionOf(fixture.host).call(
        "escalateAgent",
        { askId, note: "Budget" },
        scout,
      ),
    ).resolves.toEqual({ result: "escalated", to: "agent", waitingOn: root });
    expect(
      (await fixture.host.session("questions").read()).attention[0],
    ).toMatchObject({
      waitingOn: root,
      inbox: false,
      escalated: { by: scout, reason: "escalated", note: "Budget" },
    });
    await expect(
      questionOf(fixture.host).call(
        "escalateAgent",
        { askId, note: "Budget" },
        scout,
      ),
    ).resolves.toEqual({ result: "escalated", to: "agent", waitingOn: root });
    await expect(
      questionOf(fixture.host).call("escalateAgent", { askId }, scout),
    ).resolves.toEqual({ result: "refused", reason: "not_sender" });
    await expect(
      questionOf(fixture.host).call(
        "escalateAgent",
        { askId, note: "Owner needed" },
        root,
      ),
    ).resolves.toEqual({ result: "escalated", to: "person" });
    const [item] = (await fixture.host.session("questions").read()).attention;
    expect(item).toMatchObject({
      escalated: { by: root, reason: "escalated", note: "Owner needed" },
    });
    expect(item).not.toHaveProperty("waitingOn");
  } finally {
    await fixture.host.close();
    fixture.store.close();
  }
});

it.each(["archived", "absent"] as const)(
  "explicit escalation past an %s parent retains its actor and replays",
  async (status) => {
    const parent = {
      agentId: "gone-parent",
      sessionId: "parent-session",
      name: "Parent",
    };
    const fixture = await questionHost(
      { questions, mode: "continue" },
      {
        extensions: botanicalExtensionsWithSenderRouting(),
        sender: scout,
        recipientParent: () => Effect.succeed(parent),
        recipientStatus: (recipient) =>
          Effect.succeed(
            recipient.agentId === parent.agentId ? status : "present",
          ),
      },
    );
    try {
      const { askId } = await fixture.park();
      const escalate = () =>
        questionOf(fixture.host).call(
          "escalateAgent",
          { askId, note: "Budget" },
          scout,
        );
      await expect(escalate()).resolves.toEqual({
        result: "escalated",
        to: "person",
      });
      const [item] = (await fixture.host.session("questions").read()).attention;
      expect(item).toMatchObject({
        escalated: { by: scout, reason: "escalated", note: "Budget" },
      });
      expect(item).not.toHaveProperty("waitingOn");
      await expect(escalate()).resolves.toEqual({
        result: "escalated",
        to: "person",
      });
    } finally {
      await fixture.host.close();
      fixture.store.close();
    }
  },
);

it("an asynchronous host presence check does not stop the question owner", async () => {
  const fixture = await questionHost(
    { questions, mode: "continue" },
    {
      extensions: botanicalExtensionsWithSenderRouting(),
      sender: scout,
      recipientStatus: () =>
        Effect.promise(() => Promise.resolve("present" as const)),
    },
  );
  try {
    await fixture.park();
    expect(
      (await fixture.host.session("questions").read()).attention[0],
    ).toMatchObject({ waitingOn: scout, inbox: false });
  } finally {
    await fixture.host.close();
    fixture.store.close();
  }
});

it("unknown sender status never escalates", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  const fixture = await questionHost(
    { questions, mode: "continue" },
    {
      extensions: botanicalExtensionsWithSenderRouting(),
      sender: scout,
      recipientStatus: () => Effect.succeed("unknown"),
    },
  );
  try {
    await fixture.park();
    vi.setSystemTime(now + 86_400_000);
    await fixture.host.reconcile();
    expect(
      (await fixture.host.session("questions").read()).attention[0],
    ).toMatchObject({ waitingOn: scout, inbox: false });
  } finally {
    await fixture.host.close();
    fixture.store.close();
  }
});

it("an escalated routed ask stays open for the person past the backstop", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const createdAt = Date.parse("2026-10-27T12:00:00Z");
  vi.setSystemTime(createdAt);
  const fixture = await questionHost(
    { questions, mode: "continue" },
    { extensions: botanicalExtensionsWithSenderRouting(), sender: scout },
  );
  const { store, host } = fixture;
  try {
    const { askId } = await fixture.park();
    await expect(
      questionOf(host).call(
        "escalateAgent",
        { askId },
        { agentId: scout.agentId, sessionId: scout.sessionId },
      ),
    ).resolves.toEqual({ result: "escalated", to: "person" });
    vi.setSystemTime(createdAt + 900_000 * 4);
    await host.reconcile();
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([
      expect.objectContaining({ id: askId, kind: "question" }),
    ]);
    // Nothing answered for the person: no expiry, no default, no follow-up.
    expect(snapshot.pending.prompts).toEqual([]);
    await expect(questionOf(host).call("list", {})).resolves.toMatchObject({
      asks: [{ askId, status: "parked" }],
    });
  } finally {
    await host.close();
    store.close();
  }
});

it("a routed ask past its asker's expiry takes the asker's action, never a person", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const createdAt = Date.parse("2026-10-27T12:00:00Z");
  vi.setSystemTime(createdAt);
  const fixture = await questionHost(
    {
      questions,
      mode: "continue",
      onExpire: { afterMinutes: 600, action: "proceed_with_recommended" },
    },
    { extensions: botanicalExtensionsWithSenderRouting(), sender: scout },
  );
  const { store, host } = fixture;
  try {
    await fixture.park();
    vi.setSystemTime(createdAt + 600 * 60_000);
    await host.reconcile();
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([]);
    await expect(questionOf(host).call("list", {})).resolves.toEqual({
      asks: [],
      closed: [expect.objectContaining({ status: "expired" })],
    });
    expect(snapshot.pending.prompts).toHaveLength(1);
    expect(snapshot.pending.prompts[0]?.text).toContain("SQLite");
  } finally {
    await host.close();
    store.close();
  }
});

it("parks a question through the ordinary roster and retains its attention and projection after reopen", async () => {
  const fixture = await questionHost();
  const { store } = fixture;
  let host = fixture.host;
  try {
    const parked = await fixture.park();
    const before = await host.session("questions").read();
    expect(before.attention).toEqual([
      expect.objectContaining({
        extensionId: "botanical-session-question",
        id: parked.askId,
        kind: "question",
      }),
    ]);
    expect(before.extensions["botanical-session-question"]).toMatchObject({
      status: "running",
      value: { asks: [{ askId: parked.askId, questions, status: "parked" }] },
    });
    await host.close();
    host = await openAgent(store.owner, botanicalAgentExtensions);
    const reopened = await host.session("questions").read();
    expect(reopened.attention).toEqual(before.attention);
    expect(reopened.extensions["botanical-session-question"]).toEqual(
      before.extensions["botanical-session-question"],
    );
  } finally {
    await host.close();
    store.close();
  }
});

it("recovers a live question after process loss without asking twice", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ask-restart-"));
  const path = join(directory, "owner.sqlite");
  const first = await questionHost({ questions });
  let { host, store } = first;
  let running: Promise<void> | undefined;
  try {
    await Effect.runPromise(
      host.agent.session("questions").send("Choose storage", {
        requestId: "restart-storage",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    await expect
      .poll(() =>
        host
          .session("questions")
          .extension("botanical-session-question")
          .call("list", {}),
      )
      .toMatchObject({ asks: [{ status: "live" }] });
    const attention = (await host.session("questions").read()).attention;
    const askId = attention[0]?.id;
    if (askId === undefined) throw new Error("Expected a live question");
    store.copyTo(path);
    // Cleanup affects the original owner only; the copy retains the interrupted run.
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
    store = sqliteOwner(path);
    const restored = await questionHost({ questions }, { store });
    host = restored.host;
    running = host.drain();
    // The interrupted wait re-asks the same question: it adopts the open ask
    // and waits again instead of stacking a second card.
    const command = host
      .session("questions")
      .extension("botanical-session-question");
    await expect
      .poll(() => command.call("list", {}))
      .toMatchObject({ asks: [{ askId, status: "live" }] });
    expect((await host.session("questions").read()).attention).toEqual(
      attention,
    );
    const answers = { storage: { selected: ["SQLite"] } };
    expect(
      await command.call("answer", {
        askId,
        requestId: "answer-restored",
        answers,
      }),
    ).toEqual({ result: "accepted", via: "in_turn" });
    await running;
    expect(restored.result()).toEqual({ status: "answered", answers });
    await host.close();
    host = await openAgent(store.owner, botanicalAgentExtensions);
    await host.drain();
    const settled = await host.session("questions").read();
    expect(settled.pending.prompts).toEqual([]);
    expect(settled.attention).toEqual([]);
  } finally {
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
    rmSync(directory, { recursive: true });
  }
});

it.each(["reask", "settlement", "refused settlement"] as const)(
  "delivers an answer committed before process loss exactly once through %s",
  async (recovery) => {
    const directory = mkdtempSync(join(tmpdir(), "ask-answer-restart-"));
    const path = join(directory, "owner.sqlite");
    const first = await questionHost({ questions });
    let { host, store } = first;
    let running: Promise<void> | undefined;
    try {
      await Effect.runPromise(
        host.agent.session("questions").send("Choose storage", {
          requestId: "answer-before-restart",
          delivery: "followUp",
        }),
      );
      running = host.reconcile();
      await expect
        .poll(() =>
          host
            .session("questions")
            .extension("botanical-session-question")
            .call("list", {}),
        )
        .toMatchObject({ asks: [{ status: "live" }] });
      const askId = (await host.session("questions").read()).attention[0]?.id;
      if (askId === undefined) throw new Error("Expected a live question");
      const answer = {
        askId,
        requestId: "committed-answer",
        answers: { storage: { selected: ["SQLite"], text: "Keep it local." } },
      };
      const call = () =>
        host
          .session("questions")
          .extension("botanical-session-question")
          .call("answer", answer);
      const accepted = { result: "accepted", via: "in_turn" };
      expect(await call()).toEqual(accepted);
      expect(first.result()).toBeUndefined();
      if (recovery === "refused settlement")
        await Effect.runPromise(
          host.agent.session("questions").send("Conflicting follow-up", {
            requestId: `ask:${askId}`,
            delivery: "followUp",
          }),
        );
      store.copyTo(path);
      await Effect.runPromise(host.agent.session("questions").abort);
      await running;
      await host.close();
      store.close();
      store = sqliteOwner(path);
      const restored =
        recovery === "reask"
          ? await questionHost({ questions }, { store })
          : undefined;
      host =
        restored?.host ??
        (await openAgent(store.owner, botanicalAgentExtensions));
      await host.drain();
      if (restored !== undefined)
        expect(restored.result()).toEqual({
          status: "answered",
          answers: answer.answers,
        });
      const expectedFollowUps = recovery === "reask" ? 0 : 1;
      const assertDelivery = async () => {
        const snapshot = await host.session("questions").read();
        expect(snapshot.attention).toEqual([]);
        expect(snapshot.pending.prompts).toEqual([]);
        expect(snapshot.extensions["botanical-session-question"]).toMatchObject(
          {
            status: "running",
            value: { asks: [] },
          },
        );
        const prompts = snapshot.messages.flatMap(({ value }) =>
          value.role === "user" ? [value] : [],
        );
        expect(prompts).toHaveLength(1 + expectedFollowUps);
        if (expectedFollowUps === 1)
          expect(prompts[1]?.content).toEqual(
            expect.stringContaining(
              recovery === "refused settlement"
                ? "Conflicting follow-up"
                : `Answer to ask ${askId}:`,
            ),
          );
        expect(await call()).toEqual(accepted);
        if (recovery === "refused settlement")
          expect(
            await host
              .session("questions")
              .extension("botanical-session-question")
              .call("answer", {
                ...answer,
                requestId: "new-attempt-after-refusal",
              }),
          ).toEqual({ result: "closed", status: "undeliverable" });
      };
      await assertDelivery();
      await host.close();
      host = await openAgent(store.owner, botanicalAgentExtensions);
      await host.drain();
      await assertDelivery();
    } finally {
      await Effect.runPromise(host.agent.session("questions").abort);
      await running;
      await host.close();
      store.close();
      rmSync(directory, { recursive: true });
    }
  },
);

it.each(["reask", "settlement"] as const)(
  "recovers a consumed answer before tool-result commit through %s",
  async (recovery) => {
    const directory = mkdtempSync(join(tmpdir(), "ask-consumed-restart-"));
    const path = join(directory, "owner.sqlite");
    const release = Deferred.makeUnsafe<undefined>();
    const first = await questionHost(
      { questions },
      { afterResult: () => Effect.runPromise(Deferred.await(release)) },
    );
    let { host, store } = first;
    let running: Promise<void> | undefined;
    try {
      await Effect.runPromise(
        host.agent.session("questions").send("Choose storage", {
          requestId: "consumed-before-restart",
          delivery: "followUp",
        }),
      );
      running = host.reconcile();
      await expect
        .poll(() =>
          host
            .session("questions")
            .extension("botanical-session-question")
            .call("list", {}),
        )
        .toMatchObject({ asks: [{ status: "live" }] });
      const askId = (await host.session("questions").read()).attention[0]?.id;
      if (askId === undefined) throw new Error("Expected a live question");
      const answer = {
        askId,
        requestId: "consumed-answer",
        answers: { storage: { selected: ["SQLite"] } },
      };
      expect(
        await host
          .session("questions")
          .extension("botanical-session-question")
          .call("answer", answer),
      ).toEqual({ result: "accepted", via: "in_turn" });
      const result = { status: "answered", answers: answer.answers };
      await expect.poll(first.result).toEqual(result);
      store.copyTo(path);
      Effect.runSync(Deferred.succeed(release, undefined));
      await Effect.runPromise(host.agent.session("questions").abort);
      await running;
      await host.close();
      store.close();
      store = sqliteOwner(path);
      const restored =
        recovery === "reask"
          ? await questionHost({ questions }, { store })
          : undefined;
      host =
        restored?.host ??
        (await openAgent(store.owner, botanicalAgentExtensions));
      running = host.drain();
      if (restored !== undefined)
        await expect.poll(restored.result).toEqual(result);
      await running;
      const snapshot = await host.session("questions").read();
      expect(snapshot.attention).toEqual([]);
      expect(snapshot.pending.prompts).toEqual([]);
      expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
        status: "running",
        value: { asks: [] },
      });
      expect(
        snapshot.messages.filter(({ value }) => value.role === "user"),
      ).toHaveLength(recovery === "reask" ? 1 : 2);
      if (recovery === "settlement")
        expect(
          snapshot.messages.filter(({ value }) => value.role === "user")[1]
            ?.value.content,
        ).toContain(`Answer to ask ${askId}:`);
      expect(
        await host
          .session("questions")
          .extension("botanical-session-question")
          .call("answer", answer),
      ).toEqual({ result: "accepted", via: "in_turn" });
    } finally {
      Effect.runSync(Deferred.succeed(release, undefined));
      await Effect.runPromise(host.agent.session("questions").abort);
      await running;
      await host.close();
      store.close();
      rmSync(directory, { recursive: true });
    }
  },
);

it.each(["stop", "proceed_with_recommended"] as const)(
  "expires a parked question after reopen with one explicit %s follow-up",
  async (action) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const createdAt = Date.parse("2026-10-08T12:00:00Z");
    const expiresAt = createdAt + 5 * 60_000;
    vi.setSystemTime(createdAt);
    const fixture = await questionHost({
      questions,
      mode: "continue",
      onExpire: { afterMinutes: 5, action },
    });
    const { store } = fixture;
    let { host } = fixture;
    try {
      const parked = await fixture.park();
      expect((await host.session("questions").read()).attention).toEqual([
        expect.objectContaining({
          id: parked.askId,
          since: createdAt,
          expiresAt,
        }),
      ]);
      await host.close();
      host = await openAgent(store.owner, botanicalAgentExtensions);
      vi.setSystemTime(expiresAt - 1);
      await host.drain();
      expect((await host.session("questions").read()).attention).toHaveLength(
        1,
      );
      vi.setSystemTime(expiresAt);
      await host.reconcile();
      const expired = await host.session("questions").read();
      expect(expired.attention).toEqual([]);
      expect(expired.pending.prompts).toHaveLength(1);
      const followUp = expired.pending.prompts[0]?.text;
      expect(followUp).toContain(questions[0]?.question);
      expect(followUp).toEqual(expect.stringContaining("expired"));
      expect(followUp).toEqual(
        expect.stringContaining(
          action === "stop" ? "do not proceed" : "recommended default",
        ),
      );
      if (action === "proceed_with_recommended")
        expect(followUp).toEqual(expect.stringContaining("SQLite"));
      expect(
        await host
          .session("questions")
          .extension("botanical-session-question")
          .call("answer", {
            askId: parked.askId,
            requestId: "answer-after-expiry",
            answers: { storage: { selected: ["SQLite"] } },
          }),
      ).toEqual({ result: "closed", status: "expired" });
      await host.drain();
      await host.close();
      host = await openAgent(store.owner, botanicalAgentExtensions);
      await host.drain();
      const settled = await host.session("questions").read();
      expect(settled.attention).toEqual([]);
      expect(settled.pending.prompts).toEqual([]);
      expect(
        settled.messages.filter(
          ({ value }) => value.role === "user" && value.content === followUp,
        ),
      ).toHaveLength(1);
    } finally {
      await host.close();
      store.close();
    }
  },
);

it.each(["stop", "proceed_with_recommended"] as const)(
  "expires a live question in-turn with %s while its serial tick is still held",
  async (action) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const createdAt = Date.parse("2026-10-08T13:00:00Z");
    vi.setSystemTime(createdAt);
    const fixture = await questionHost(
      {
        questions: questions.map((question) => ({
          ...question,
          multiple: true,
        })),
        onExpire: { afterMinutes: 5, action },
      },
      { timeoutMs: 900_000 },
    );
    const { host, store } = fixture;
    let running: Promise<void> | undefined;
    try {
      await Effect.runPromise(
        host.agent.session("questions").send("Choose storage", {
          requestId: "live-expiry",
          delivery: "followUp",
        }),
      );
      running = host.reconcile();
      await expect
        .poll(() =>
          host
            .session("questions")
            .extension("botanical-session-question")
            .call("list", {}),
        )
        .toMatchObject({
          asks: [{ status: "live" }],
        });
      const attention = (await host.session("questions").read()).attention[0];
      if (attention?.expiresAt === undefined)
        throw new Error("Expected a live question with expiry");
      const askId = attention.id;
      expect(attention.expiresAt - attention.since).toBe(300_000);
      vi.setSystemTime(attention.expiresAt);
      await expect.poll(fixture.result).toEqual(
        action === "stop"
          ? { status: "expired", action: "stop" }
          : {
              status: "expired",
              action: "proceed_with_recommended",
              answers: { storage: { selected: ["SQLite"] } },
            },
      );
      await running;
      const snapshot = await host.session("questions").read();
      expect(snapshot.attention).toEqual([]);
      expect(snapshot.pending.prompts).toEqual([]);
      expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
        status: "running",
        value: { asks: [] },
      });
      expect(
        snapshot.messages.filter(({ value }) => value.role === "user"),
      ).toHaveLength(1);
      expect(
        await host
          .session("questions")
          .extension("botanical-session-question")
          .call("answer", {
            askId,
            requestId: "late-live-answer",
            answers: { storage: { selected: ["SQLite"] } },
          }),
      ).toEqual({ result: "closed", status: "expired" });
    } finally {
      await Effect.runPromise(host.agent.session("questions").abort);
      await running;
      await host.close();
      store.close();
    }
  },
);

it("cancelling a run closes both its live and parked questions without a follow-up", async () => {
  const fixture = await questionHost(
    { questions },
    {
      priorInput: {
        questions: questions.map((question) => ({
          ...question,
          question: "Which store should hold the archive?",
        })),
        mode: "continue",
      },
    },
  );
  const { host, store } = fixture;
  const session = host.agent.session("questions");
  const commands = host
    .session("questions")
    .extension("botanical-session-question");
  let running: Promise<void> | undefined;
  try {
    await Effect.runPromise(
      session.send("Choose storage", {
        requestId: "cancel-questions",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    await expect
      .poll(async () => {
        const list = z
          .object({ asks: z.array(z.object({ status: z.string() })) })
          .parse(await commands.call("list", {}));
        return list.asks.map((ask) => ask.status).sort();
      })
      .toEqual(["live", "parked"]);
    const items = (await host.session("questions").read()).attention;
    expect(items).toHaveLength(2);
    await Effect.runPromise(session.abort);
    await running;
    await host.drain();
    await Effect.runPromise(session.abort);
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([]);
    expect(snapshot.pending.prompts).toEqual([]);
    expect(fixture.result()).toBeUndefined();
    expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
      status: "running",
      value: { asks: [] },
    });
    for (const item of items) {
      expect(
        await commands.call("answer", {
          askId: item.id,
          requestId: `after-cancel:${item.id}`,
          answers: { storage: { selected: ["SQLite"] } },
        }),
      ).toEqual({ result: "closed", status: "cancelled" });
    }
  } finally {
    await Effect.runPromise(session.abort);
    await running;
    await host.close();
    store.close();
  }
});

describe("where a question stands for a host that must not skip it", () => {
  const hub = { agentId: hubApprovalCaller, sessionId: "questions" };
  const stateOf = (
    host: Awaited<ReturnType<typeof questionHost>>["host"],
    input: Readonly<{ questionId: string; commandId?: string }>,
  ) => questionOf(host).call("asked", input, hub);

  it("says never, waiting for the turn that asked, then shown", async () => {
    const fixture = await questionHost();
    const { host, store } = fixture;
    try {
      const before = { questionId: "storage" };
      expect(await stateOf(host, before)).toEqual({ state: "never" });
      const { askId } = await fixture.park();
      const row = store.owner.sql
        .exec(
          "SELECT json_extract(value_json, '$.workId') AS workId FROM shiitake_extension_records WHERE extension_id = ? AND collection = 'asks'",
          questionId,
        )
        .toArray()[0];
      const asking = z.string().parse(row?.workId);
      expect(
        await stateOf(host, { questionId: "storage", commandId: asking }),
      ).toEqual({ state: "waiting" });
      expect(
        await stateOf(host, { questionId: "storage", commandId: "later" }),
      ).toEqual({ state: "shown" });
      expect(await stateOf(host, { questionId: "other" })).toEqual({
        state: "never",
      });
      await questionOf(host).call("decline", { askId, requestId: "no" });
      expect(
        await stateOf(host, { questionId: "storage", commandId: asking }),
      ).toEqual({ state: "shown" });
    } finally {
      await host.close();
      store.close();
    }
  });

  it("still says shown after many later cards", async () => {
    const later = recentOutcomeLimit + 1;
    let asked = 0;
    const fixture = await questionHost(undefined, {
      turns: later + 1,
      program: async (bindings) => {
        const ask = bindings.question?.ask;
        if (ask === undefined) throw new Error("question.ask is not offered");
        const [first] = questions;
        const id = asked === 0 ? "storage" : `later-${String(asked)}`;
        asked += 1;
        return await ask({ mode: "continue", questions: [{ ...first, id }] });
      },
    });
    const { host, store } = fixture;
    try {
      let { askId } = await fixture.park();
      // Each no starts the next turn, which asks something else.
      for (let at = 0; at < later; at += 1) {
        await questionOf(host).call("decline", {
          askId,
          requestId: `no-${String(at)}`,
        });
        await host.drain();
        ({ askId } = z.object({ askId: z.string() }).parse(fixture.result()));
      }
      expect(asked).toBe(later + 1);
      expect(await stateOf(host, { questionId: "storage" })).toEqual({
        state: "shown",
      });
    } finally {
      await host.close();
      store.close();
    }
  });

  it("answers only the Hub host", async () => {
    const { host, store } = await questionHost();
    try {
      await expect(
        questionOf(host).call("asked", { questionId: "storage" }),
      ).rejects.toThrow("Only the Hub host may use this command");
    } finally {
      await host.close();
      store.close();
    }
  });
});

it("answers a parked question once and replays the accepted result after restart", async () => {
  const fixture = await questionHost();
  const { store } = fixture;
  let host = fixture.host;
  try {
    const parked = await fixture.park();
    const answer = {
      askId: parked.askId,
      requestId: "answer-storage",
      answers: { storage: { selected: ["SQLite"], text: "Keep it local." } },
    };
    const call = (input: typeof answer) =>
      host
        .session("questions")
        .extension("botanical-session-question")
        .call("answer", input);
    const accepted = {
      result: "accepted",
      via: "follow_up",
      commandId: mintedId,
    };
    expect(await call(answer)).toEqual(accepted);
    expect(await call(answer)).toEqual(accepted);
    await expect(
      call({
        ...answer,
        answers: {
          storage: { selected: ["PostgreSQL"], text: "Keep it local." },
        },
      }),
    ).rejects.toMatchObject({ boundary: "store", cause: "conflict" });
    expect(await call({ ...answer, requestId: "another-answer" })).toEqual({
      result: "closed",
      status: "answered",
    });
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([]);
    expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
      status: "running",
      value: { asks: [] },
    });
    expect(snapshot.pending.prompts).toHaveLength(1);
    const prompt = snapshot.pending.prompts[0];
    expect(prompt?.delivery).toBe("followUp");
    expect(prompt?.text).toContain(questions[0]?.question);
    expect(prompt?.text).toContain("SQLite");
    expect(prompt?.text).toContain("Keep it local.");
    await host.close();
    host = await openAgent(store.owner, botanicalAgentExtensions);
    expect(await call(answer)).toEqual(accepted);
    await host.drain();
    expect(await call(answer)).toEqual(accepted);
    const settled = await host.session("questions").read();
    expect(
      settled.messages.filter(
        ({ value }) => value.role === "user" && value.content === prompt?.text,
      ),
    ).toHaveLength(1);
    expect(settled.pending.prompts).toEqual([]);
    expect(settled.attention).toEqual([]);
  } finally {
    await host.close();
    store.close();
  }
});

it("declines a parked question once, preserving the question and note in its follow-up", async () => {
  const fixture = await questionHost();
  const { host, store } = fixture;
  try {
    const parked = await fixture.park();
    const decline = {
      askId: parked.askId,
      requestId: "decline-storage",
      note: "I cannot choose yet; leave storage unchanged.",
    };
    const commands = host
      .session("questions")
      .extension("botanical-session-question");
    const accepted = {
      result: "accepted",
      via: "follow_up",
      commandId: mintedId,
    };
    expect(await commands.call("decline", decline)).toEqual(accepted);
    expect(await commands.call("decline", decline)).toEqual(accepted);
    await expect(
      commands.call("decline", { ...decline, note: "Different response" }),
    ).rejects.toMatchObject({ boundary: "store", cause: "conflict" });
    expect(
      await commands.call("answer", {
        askId: parked.askId,
        requestId: "answer-after-decline",
        answers: { storage: { selected: ["SQLite"] } },
      }),
    ).toEqual({ result: "closed", status: "declined" });
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([]);
    expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
      status: "running",
      value: { asks: [] },
    });
    expect(snapshot.pending.prompts).toHaveLength(1);
    expect(snapshot.pending.prompts[0]?.text).toContain("Declined");
    expect(snapshot.pending.prompts[0]?.text).toContain(questions[0]?.question);
    expect(snapshot.pending.prompts[0]?.text).toContain(decline.note);
    expect(snapshot.pending.prompts[0]?.delivery).toBe("followUp");
  } finally {
    await host.close();
    store.close();
  }
});

it("delivers an answer to the live waiting tool without admitting a follow-up", async () => {
  const fixture = await questionHost({ questions });
  const { host, store } = fixture;
  const session = host.agent.session("questions");
  const commands = host
    .session("questions")
    .extension("botanical-session-question");
  let running: Promise<void> | undefined;
  try {
    await Effect.runPromise(
      session.send("Choose storage", {
        requestId: "live-storage",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    await expect
      .poll(() => commands.call("list", {}))
      .toMatchObject({
        asks: [{ status: "live" }],
      });
    expect(fixture.result()).toBeUndefined();
    const item = (await host.session("questions").read()).attention[0];
    if (item === undefined) throw new Error("Live question has no attention");
    const answer = {
      askId: item.id,
      requestId: "answer-live-storage",
      answers: { storage: { selected: ["SQLite"], text: "Keep it local." } },
    };
    expect(await commands.call("answer", answer)).toEqual({
      result: "accepted",
      via: "in_turn",
    });
    expect((await host.session("questions").read()).attention).toEqual([]);
    await running;
    expect(fixture.result()).toEqual({
      status: "answered",
      answers: answer.answers,
    });
    expect(await commands.call("answer", answer)).toEqual({
      result: "accepted",
      via: "in_turn",
    });
    const snapshot = await host.session("questions").read();
    expect(snapshot.pending.prompts).toEqual([]);
    expect(
      snapshot.messages.filter(({ value }) => value.role === "user"),
    ).toHaveLength(1);
    expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
      status: "running",
      value: { asks: [] },
    });
  } finally {
    await Effect.runPromise(session.abort);
    await running;
    await host.close();
    store.close();
  }
});

it("replays the withdrawn outcome when the same work re-asks a parked question", async () => {
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      const ask = bindings.question?.ask;
      const withdraw = bindings.question?.withdraw;
      if (ask === undefined || withdraw === undefined)
        throw new Error("Missing Ask operations");
      const input = { questions, mode: "continue" };
      const parked = z.object({ askId: z.string() }).parse(await ask(input));
      expect(await withdraw({ askId: parked.askId })).toEqual({
        result: "closed",
        status: "withdrawn",
      });
      return ask(input);
    },
  });
  const { host, store } = fixture;
  try {
    await Effect.runPromise(
      host.agent.session("questions").send("Choose storage", {
        requestId: "reask-withdrawn",
        delivery: "followUp",
      }),
    );
    await host.drain();
    expect(fixture.result()).toEqual({ status: "withdrawn" });
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([]);
    expect(snapshot.pending.prompts).toEqual([]);
    expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
      value: { asks: [] },
    });
  } finally {
    await host.close();
    store.close();
  }
});

it("replays the closed outcome when the same work re-asks after an undeliverable follow-up", async () => {
  const retry = Deferred.makeUnsafe<undefined>();
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      const input = { questions, mode: "continue" };
      await ask(input);
      await Effect.runPromise(Deferred.await(retry));
      return ask(input);
    },
  });
  const { host, store } = fixture;
  let running: Promise<void> | undefined;
  try {
    const session = host.session("questions");
    await Effect.runPromise(
      host.agent.session("questions").send("Choose storage", {
        requestId: "reask-undeliverable",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    await expect
      .poll(async () => (await session.read()).attention.length)
      .toBe(1);
    const askId = (await session.read()).attention[0]?.id;
    if (askId === undefined) throw new Error("Expected parked Ask");
    await Effect.runPromise(
      host.agent.session("questions").send("Conflicting payload", {
        requestId: `ask:${askId}`,
        delivery: "followUp",
      }),
    );
    expect(
      await session.extension("botanical-session-question").call("answer", {
        askId,
        requestId: "undeliverable-answer",
        answers: { storage: { selected: ["SQLite"] } },
      }),
    ).toEqual({ result: "closed", status: "undeliverable" });
    Effect.runSync(Deferred.succeed(retry, undefined));
    await running;
    expect(fixture.result()).toMatchObject({
      status: "undeliverable",
    });
    expect(fixture.result()).toHaveProperty("reason", expect.any(String));
    expect((await session.read()).attention).toEqual([]);
    expect(
      await session.extension("botanical-session-question").call("list", {}),
    ).toMatchObject({
      asks: [],
    });
  } finally {
    Effect.runSync(Deferred.succeed(retry, undefined));
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
  }
});

it.each(["wait", "continue"] as const)(
  "withdraws a %s question once through the model operation and rejects later answers",
  async (mode) => {
    const ready = Deferred.makeUnsafe<string>();
    const fixture = await questionHost(undefined, {
      program: async (bindings) => {
        const ask = bindings.question?.ask;
        const withdraw = bindings.question?.withdraw;
        if (ask === undefined) throw new Error("Missing Ask operation");
        expect(Object.keys(bindings.question ?? {})).not.toContain("answer");
        const [response, withdrawn] = await Promise.all([
          ask({
            questions,
            mode,
            onExpire: { afterMinutes: 5, action: "stop" },
          }),
          (async () => {
            const askId = await Effect.runPromise(Deferred.await(ready));
            if (withdraw === undefined)
              throw new Error("Missing withdraw operation");
            const first = await withdraw({ askId });
            const second = await withdraw({ askId });
            return { first, second };
          })(),
        ]);
        return { ...withdrawn, response };
      },
    });
    let { host } = fixture;
    const { store } = fixture;
    let running: Promise<void> | undefined;
    try {
      await Effect.runPromise(
        host.agent.session("questions").send("Choose storage", {
          requestId: "withdraw-question",
          delivery: "followUp",
        }),
      );
      running = host.reconcile();
      await expect
        .poll(
          async () => (await host.session("questions").read()).attention.length,
        )
        .toBe(1);
      const askId = (await host.session("questions").read()).attention[0]?.id;
      if (askId === undefined) throw new Error("Expected question attention");
      Effect.runSync(Deferred.succeed(ready, askId));
      await expect.poll(fixture.result).toEqual({
        first: { result: "closed", status: "withdrawn" },
        second: { result: "closed", status: "withdrawn" },
        response:
          mode === "wait"
            ? { status: "withdrawn" }
            : { status: "parked", askId, note: mintedId },
      });
      await running;
      await host.close();
      host = await openAgent(store.owner, botanicalAgentExtensions);
      await host.drain();
      const snapshot = await host.session("questions").read();
      expect(snapshot.attention).toEqual([]);
      expect(snapshot.pending.prompts).toEqual([]);
      expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
        status: "running",
        value: { asks: [] },
      });
      expect(await host.pendingWork()).toEqual({
        pending: false,
        queued: false,
        nextWakeAt: null,
      });
      expect(
        await host
          .session("questions")
          .extension("botanical-session-question")
          .call("answer", {
            askId,
            requestId: "after-withdraw",
            answers: { storage: { selected: ["SQLite"] } },
          }),
      ).toEqual({ result: "closed", status: "withdrawn" });
    } finally {
      Effect.runSync(Deferred.succeed(ready, "cleanup"));
      await Effect.runPromise(host.agent.session("questions").abort);
      await running;
      await host.close();
      store.close();
    }
  },
);

it("parks after a short live window, well before the sandbox gate cuts a call at 120 s", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-10-08T15:00:00Z"));
  let startedAt = 0;
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      startedAt = Date.now();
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
        requestId: "deadline",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    await expect
      .poll(
        async () => (await host.session("questions").read()).attention.length,
      )
      .toBe(1);
    const askId = (await host.session("questions").read()).attention[0]?.id;
    expect(startedAt).toBeGreaterThan(0);
    vi.setSystemTime(startedAt + 89_000);
    expect(fixture.result()).toBeUndefined();
    vi.setSystemTime(startedAt + 91_000);
    await expect
      .poll(fixture.result)
      .toEqual({ status: "parked", askId, note: mintedId });
    await running;
    expect((await host.session("questions").read()).attention).toHaveLength(1);
  } finally {
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
  }
});

it("parks immediately when earlier execute work spent the available live window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      vi.setSystemTime(Date.now() + 130_000);
      return ask({ questions });
    },
  });
  try {
    const parked = await fixture.park();
    expect(
      (await fixture.host.session("questions").read()).attention[0]?.id,
    ).toBe(parked.askId);
  } finally {
    await fixture.host.close();
    fixture.store.close();
  }
});

it("parks a live Ask for a pending steer and lets Mule deliver that steer once", async () => {
  const fixture = await questionHost({ questions });
  const { host, store } = fixture;
  let running: Promise<void> | undefined;
  try {
    const session = host.agent.session("questions");
    await Effect.runPromise(
      session.send("Choose storage", {
        requestId: "before-steer",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    await expect
      .poll(
        async () => (await host.session("questions").read()).attention.length,
      )
      .toBe(1);
    const askId = (await host.session("questions").read()).attention[0]?.id;
    await Effect.runPromise(
      session.send("Work on the independent documentation first.", {
        requestId: "steer-during-question",
        delivery: "steer",
      }),
    );
    await expect
      .poll(fixture.result)
      .toEqual({ status: "parked", askId, note: mintedId });
    await running;
    const snapshot = await host.session("questions").read();
    expect(snapshot.pending.prompts).toEqual([]);
    expect(
      snapshot.messages.filter(
        ({ value }) =>
          value.role === "user" &&
          value.content === "Work on the independent documentation first.",
      ),
    ).toHaveLength(1);
    expect(snapshot.attention).toHaveLength(1);
  } finally {
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
  }
});

it("refuses a fifth open question and names the four retained questions", async () => {
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      const replies: SandboxValue[] = [];
      for (let index = 0; index < 5; index += 1) {
        replies.push(
          await ask({
            questions: questions.map((question) => ({
              ...question,
              question: `Which store should hold collection ${String(index)}?`,
            })),
            mode: "continue",
          }),
        );
      }
      return replies;
    },
  });
  const { host, store } = fixture;
  try {
    await Effect.runPromise(
      host.agent.session("questions").send("Choose five stores", {
        requestId: "five-questions",
        delivery: "followUp",
      }),
    );
    await host.drain();
    const replies = z
      .array(
        z.union([
          z.object({ status: z.literal("parked"), askId: z.string() }),
          z.object({
            status: z.literal("refused"),
            reason: z.literal("session_limit"),
            askIds: z.array(z.string()),
          }),
        ]),
      )
      .parse(fixture.result());
    expect(replies.slice(0, 4).map((reply) => reply.status)).toEqual([
      "parked",
      "parked",
      "parked",
      "parked",
    ]);
    const ids = (await host.session("questions").read()).attention.map(
      (item) => item.id,
    );
    expect(ids).toHaveLength(4);
    const refusal = replies[4];
    if (refusal?.status !== "refused")
      throw new Error("Expected fifth question refusal");
    expect(refusal.reason).toBe("session_limit");
    expect([...refusal.askIds].sort()).toEqual([...ids].sort());
  } finally {
    await host.close();
    store.close();
  }
});

it.each(["answer", "timer"] as const)(
  "records a %s follow-up admission conflict without stopping Ask",
  async (source) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fixture = await questionHost({
      questions,
      mode: "continue",
      onExpire: { afterMinutes: 5, action: "stop" },
    });
    let { host } = fixture;
    const { store } = fixture;
    try {
      const { askId } = await fixture.park();
      const expiry = (await host.session("questions").read()).attention[0]
        ?.expiresAt;
      if (expiry === undefined) throw new Error("Expected question expiry");
      await Effect.runPromise(
        host.agent
          .session("questions")
          .send("Conflicting admission with another payload", {
            requestId: `ask:${askId}`,
            delivery: "followUp",
          }),
      );
      if (source === "answer") {
        expect(
          await host
            .session("questions")
            .extension("botanical-session-question")
            .call("answer", {
              askId,
              requestId: "conflicted-answer",
              answers: { storage: { selected: ["SQLite"] } },
            }),
        ).toEqual({ result: "closed", status: "undeliverable" });
      } else vi.setSystemTime(expiry);
      await host.drain();
      await host.close();
      host = await openAgent(store.owner, botanicalAgentExtensions);
      await host.drain();
      const snapshot = await host.session("questions").read();
      expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
        status: "running",
        value: { asks: [] },
      });
      expect(snapshot.attention).toEqual([]);
      expect(snapshot.pending.prompts).toEqual([]);
      expect(
        snapshot.messages.filter(({ value }) => value.role === "user"),
      ).toHaveLength(2);
      expect(
        await host
          .session("questions")
          .extension("botanical-session-question")
          .call("answer", {
            askId,
            requestId: "late-conflict-answer",
            answers: { storage: { selected: ["SQLite"] } },
          }),
      ).toEqual({ result: "closed", status: "undeliverable" });
    } finally {
      await host.close();
      store.close();
    }
  },
);

it.each(["answer", "timer"] as const)(
  "closes a deleted Session's Ask as undeliverable from %s without recreating it",
  async (source) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fixture = await questionHost({
      questions,
      mode: "continue",
      onExpire: { afterMinutes: 5, action: "stop" },
    });
    let { host } = fixture;
    const { store } = fixture;
    try {
      const { askId } = await fixture.park();
      const expiry = (await host.session("questions").read()).attention[0]
        ?.expiresAt;
      if (expiry === undefined) throw new Error("Expected question expiry");
      expect(
        await Effect.runPromise(host.agent.deleteSession("questions")),
      ).toBe(true);
      const answer = {
        askId,
        requestId: "deleted-question-answer",
        answers: { storage: { selected: ["SQLite"] } },
      };
      if (source === "answer") {
        expect(
          await host
            .session("questions")
            .extension("botanical-session-question")
            .call("answer", answer),
        ).toEqual({ result: "closed", status: "undeliverable" });
      } else {
        vi.setSystemTime(expiry);
        await host.drain();
      }
      expect(
        (await Effect.runPromise(host.agent.listSessions())).sessions,
      ).toEqual([]);
      expect(
        (await host.extensions.list()).find(
          ({ id }) => id === "botanical-session-question",
        )?.status,
      ).toBe("running");
      await host.close();
      host = await openAgent(store.owner, botanicalAgentExtensions);
      await host.drain();
      expect(
        await host
          .session("questions")
          .extension("botanical-session-question")
          .call("answer", answer),
      ).toEqual({ result: "closed", status: "undeliverable" });
      expect(
        (await Effect.runPromise(host.agent.listSessions())).sessions,
      ).toEqual([]);
      expect(await host.pendingWork()).toEqual({
        pending: false,
        queued: false,
        nextWakeAt: null,
      });
    } finally {
      await host.close();
      store.close();
    }
  },
);

it("does not resend a withdrawn follow-up after restart or an exact answer retry", async () => {
  const fixture = await questionHost();
  let { host } = fixture;
  const { store } = fixture;
  try {
    const { askId } = await fixture.park();
    const answer = {
      askId,
      requestId: "withdraw-follow-up",
      answers: { storage: { selected: ["SQLite"] } },
    };
    expect(
      await host
        .session("questions")
        .extension("botanical-session-question")
        .call("answer", answer),
    ).toEqual({
      result: "accepted",
      via: "follow_up",
      commandId: mintedId,
    });
    const followUp = (await host.session("questions").read()).pending
      .prompts[0];
    if (followUp === undefined) throw new Error("Expected answer follow-up");
    await Effect.runPromise(
      host.agent
        .session("questions")
        .cancel({ commandId: followUp.commandId, onlyIfPending: true }),
    );
    await host.drain();
    await host.close();
    host = await openAgent(store.owner, botanicalAgentExtensions);
    await host.drain();
    expect(
      await host
        .session("questions")
        .extension("botanical-session-question")
        .call("answer", answer),
    ).toEqual({
      result: "accepted",
      via: "follow_up",
      commandId: mintedId,
    });
    const snapshot = await host.session("questions").read();
    expect(snapshot.pending.prompts).toEqual([]);
    expect(snapshot.attention).toEqual([]);
    expect(
      snapshot.messages.filter(({ value }) => value.role === "user"),
    ).toHaveLength(1);
    expect(await host.pendingWork()).toEqual({
      pending: false,
      queued: false,
      nextWakeAt: null,
    });
  } finally {
    await host.close();
    store.close();
  }
});

it("reuses a parked receipt after an answer commits before the original tool result", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ask-parked-answer-restart-"));
  const path = join(directory, "owner.sqlite");
  const release = Deferred.makeUnsafe<undefined>();
  const first = await questionHost(undefined, {
    afterResult: () => Effect.runPromise(Deferred.await(release)),
  });
  let { host, store } = first;
  let running: Promise<void> | undefined;
  try {
    await Effect.runPromise(
      host.agent.session("questions").send("Choose storage", {
        requestId: "parked-answer-crash",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    await expect.poll(first.result).toMatchObject({ status: "parked" });
    const parked = z
      .object({
        status: z.literal("parked"),
        askId: z.string(),
        note: z.string(),
      })
      .parse(first.result());
    expect(
      await host
        .session("questions")
        .extension("botanical-session-question")
        .call("answer", {
          askId: parked.askId,
          requestId: "answer-before-original-commit",
          answers: { storage: { selected: ["SQLite"] } },
        }),
    ).toEqual({
      result: "accepted",
      via: "follow_up",
      commandId: mintedId,
    });
    store.copyTo(path);
    Effect.runSync(Deferred.succeed(release, undefined));
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
    store = sqliteOwner(path);
    const restored = await questionHost(undefined, { store });
    host = restored.host;
    await host.drain();
    // The answer already went out by follow-up: the replayed call says so.
    expect(restored.result()).toEqual({
      status: "parked",
      askId: parked.askId,
      note: mintedId,
    });
    const snapshot = await host.session("questions").read();
    expect(snapshot.attention).toEqual([]);
    expect(snapshot.pending.prompts).toEqual([]);
    expect(
      snapshot.messages.filter(({ value }) => value.role === "user"),
    ).toHaveLength(2);
    expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
      status: "running",
      value: { asks: [] },
    });
  } finally {
    Effect.runSync(Deferred.succeed(release, undefined));
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
    rmSync(directory, { recursive: true });
  }
});

it("asking the same question again in a later turn joins the open ask and never stacks a card or spends the limit", async () => {
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      return ask({ questions, mode: "continue" });
    },
    turns: 5,
  });
  const { host, store } = fixture;
  try {
    const first = await fixture.park();
    for (const requestId of ["again-1", "again-2", "again-3", "again-4"]) {
      await Effect.runPromise(
        host.agent.session("questions").send("Choose storage", {
          requestId,
          delivery: "followUp",
        }),
      );
      await host.drain();
      // Four later turns, one ask: none was refused as a fifth open question.
      expect(fixture.result()).toEqual({
        status: "parked",
        askId: first.askId,
        note: mintedId,
      });
    }
    expect(
      (await host.session("questions").read()).attention.map(({ id }) => id),
    ).toEqual([first.askId]);
  } finally {
    await host.close();
    store.close();
  }
});

describe("a wait re-ask of a parked question", () => {
  it("keeps identical questions from two sending Agents separate while an answer follows", async () => {
    const other = {
      agentId: "agent-other",
      sessionId: "session-other",
      name: "Other",
    };
    const allowAsk = Deferred.makeUnsafe<undefined>();
    const finish = Deferred.makeUnsafe<undefined>();
    let calls = 0;
    let secondResult: SandboxValue;
    const fixture = await questionHost(
      { questions, mode: "wait" },
      {
        extensions: botanicalExtensionsWithSenderRouting(),
        sender: scout,
        turns: 2,
        program: async (bindings) => {
          const ask = bindings.question?.ask;
          if (ask === undefined) throw new Error("Missing Ask operation");
          if (++calls === 1) return ask({ questions, mode: "wait" });
          await Effect.runPromise(Deferred.await(allowAsk));
          const result = await ask({ questions, mode: "wait" });
          secondResult = result;
          await Effect.runPromise(Deferred.await(finish));
          return result;
        },
      },
    );
    const { host, store } = fixture;
    let running: Promise<void> | undefined;
    try {
      const first = await fixture.park();
      if (host.mail === undefined) throw new Error("Missing mail host");
      const from = {
        kind: "agent" as const,
        agentId: other.agentId,
        sessionId: other.sessionId,
      };
      const meta = {
        author: { id: other.agentId, name: other.name, kind: "agent" as const },
      };
      await Effect.runPromise(
        host.mail.acceptMail(
          {
            key: "other-agent-same-question",
            to: { kind: "agent", agentId: "child", sessionId: "questions" },
            from,
            replyTo: [from],
            content: "Ask the same storage question",
            createdAt: 2,
            meta,
          },
          meta,
        ),
      );
      running = host.drain();
      await expect.poll(() => calls).toBe(2);
      expect(
        await questionOf(host).call(
          "answerAgent",
          {
            askId: first.askId,
            requestId: "first-agent-answer",
            answers: { storage: { selected: ["SQLite"] } },
          },
          scout,
        ),
      ).toMatchObject({ result: { result: "accepted", via: "follow_up" } });
      // B runs ahead of A's queued answer; that answer must not satisfy B's ask.
      Effect.runSync(Deferred.succeed(allowAsk, undefined));
      await expect.poll(() => secondResult).toMatchObject({ status: "parked" });
      const second = z
        .object({
          status: z.literal("parked"),
          askId: z.string(),
          note: z.string(),
        })
        .parse(secondResult);
      expect(second.askId).not.toBe(first.askId);
      expect(second.note).not.toContain("already sent");
      expect(await questionOf(host).call("list", {})).toMatchObject({
        asks: [{ askId: second.askId, status: "parked", waitingOn: other }],
      });
      const before = await host.session("questions").read();
      expect(before.attention.map(({ id }) => id)).toEqual([second.askId]);
      expect(before.pending.prompts.map(({ requestId }) => requestId)).toEqual([
        `ask:${first.askId}`,
      ]);
      expect(
        await questionOf(host).call(
          "answerAgent",
          {
            askId: second.askId,
            requestId: "wrong-agent-answer",
            answers: { storage: { selected: ["SQLite"] } },
          },
          scout,
        ),
      ).toMatchObject({ result: { result: "refused", reason: "not_sender" } });
      expect(
        await questionOf(host).call(
          "answerAgent",
          {
            askId: second.askId,
            requestId: "second-agent-answer",
            answers: { storage: { selected: ["PostgreSQL"] } },
          },
          other,
        ),
      ).toMatchObject({ result: { result: "accepted", via: "follow_up" } });
      Effect.runSync(Deferred.succeed(finish, undefined));
      await running;
      const settled = await host.session("questions").read();
      const firstMessages = settled.messages.filter(
        ({ origin }) =>
          origin?.extensionId === questionId &&
          origin.correlation === first.askId,
      );
      const secondMessages = settled.messages.filter(
        ({ origin }) =>
          origin?.extensionId === questionId &&
          origin.correlation === second.askId,
      );
      expect(firstMessages).toHaveLength(1);
      expect(firstMessages[0]?.value.content).toContain(
        `Answer from Agent ${scout.agentId}`,
      );
      expect(firstMessages[0]?.value.content).toContain("SQLite");
      expect(secondMessages).toHaveLength(1);
      expect(secondMessages[0]?.value.content).toContain(
        `Answer from Agent ${other.agentId}`,
      );
      expect(secondMessages[0]?.value.content).toContain("PostgreSQL");
      expect(secondMessages[0]?.value.content).not.toContain("SQLite");
      expect(settled.attention).toEqual([]);
      expect(settled.pending.prompts).toEqual([]);
    } finally {
      Effect.runSync(Deferred.succeed(allowAsk, undefined));
      Effect.runSync(Deferred.succeed(finish, undefined));
      await Effect.runPromise(host.agent.session("questions").abort);
      await running;
      await host.close();
      store.close();
    }
  });

  const answers = { storage: { selected: ["SQLite"] } };
  const followsNote: unknown = expect.stringContaining("already sent");

  it("returns answer follows when the answer wins before a later turn re-asks", async () => {
    let call = 0;
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      return ask({ questions, mode: ++call === 1 ? "continue" : "wait" });
    }, 2);
    let running: Promise<void> | undefined;
    try {
      const first = await fixture.park();
      await Effect.runPromise(
        fixture.session.send("Ask me again", {
          requestId: "ask-me-again",
          delivery: "followUp",
        }),
      );
      expect(
        await fixture.commands.call("answer", {
          askId: first.askId,
          requestId: "before-reask",
          answers,
        }),
      ).toMatchObject({ result: "accepted", via: "follow_up" });
      running = fixture.host.reconcile();
      await expect.poll(fixture.result).toEqual({
        status: "parked",
        askId: first.askId,
        note: followsNote,
      });
      await running;
      const snapshot = await fixture.host.session("questions").read();
      expect(snapshot.attention).toEqual([]);
      expect(snapshot.pending.prompts).toHaveLength(1);
      expect(snapshot.pending.prompts[0]?.requestId).toBe(`ask:${first.askId}`);
      await fixture.host.drain();
      settledDelivery(fixture, first.askId, "follow_up");
      const settled = await fixture.host.session("questions").read();
      const answerMessages = settled.messages.filter(
        ({ value, origin }) =>
          value.role === "user" &&
          origin?.extensionId === questionId &&
          origin.correlation === first.askId,
      );
      expect(answerMessages).toHaveLength(1);
      expect(answerMessages[0]?.value.content).toContain("SQLite");
    } finally {
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.close();
      fixture.store.close();
    }
  });

  async function reaskHost(
    program: NonNullable<
      NonNullable<Parameters<typeof questionHost>[1]>["program"]
    >,
    turns: number,
  ) {
    const fixture = await questionHost(undefined, { program, turns });
    const session = fixture.host.agent.session("questions");
    const commands = fixture.host
      .session("questions")
      .extension("botanical-session-question");
    return { ...fixture, session, commands };
  }

  async function secondTurn(
    fixture: Awaited<ReturnType<typeof reaskHost>>,
    status: "live" | "parked" = "live",
  ) {
    const accepted = await Effect.runPromise(
      fixture.session.send("Ask me again", {
        requestId: "ask-me-again",
        delivery: "followUp",
      }),
    );
    const running = fixture.host.reconcile();
    await expect
      .poll(() => fixture.commands.call("list", {}))
      .toMatchObject({ asks: [{ status }] });
    return { running, workId: accepted.commandId };
  }

  function records(
    fixture: Awaited<ReturnType<typeof reaskHost>>,
    collection: string,
  ) {
    return fixture.store.owner.sql
      .exec(
        `SELECT key, json_extract(value_json, '$.workId') AS workId,
        json_extract(value_json, '$.status') AS status,
        json_extract(value_json, '$.delivery.via') AS via,
        json_extract(value_json, '$.delivery.status') AS deliveryStatus
       FROM shiitake_extension_records WHERE extension_id = ? AND collection = ?`,
        questionId,
        collection,
      )
      .toArray();
  }

  function settledDelivery(
    fixture: Awaited<ReturnType<typeof reaskHost>>,
    askId: string,
    via: string,
  ) {
    expect(records(fixture, "deliveries")).toEqual([]);
    expect(records(fixture, "closed")).toEqual([
      expect.objectContaining({ key: askId, via, deliveryStatus: "settled" }),
    ]);
  }

  it.each(["answer first", "adopt first"] as const)(
    "serializes an answer during transfer: %s",
    async (order) => {
      const entered = Deferred.makeUnsafe<undefined>();
      const transfer = Deferred.makeUnsafe<undefined>();
      let call = 0;
      const fixture = await reaskHost(async (bindings) => {
        const ask = bindings.question?.ask;
        if (ask === undefined) throw new Error("Missing Ask operation");
        if (++call === 1) return ask({ questions, mode: "continue" });
        Effect.runSync(Deferred.succeed(entered, undefined));
        await Effect.runPromise(Deferred.await(transfer));
        return ask({ questions, mode: "wait" });
      }, 2);
      let running: Promise<void> | undefined;
      try {
        const first = await fixture.park();
        await Effect.runPromise(
          fixture.session.send("Ask me again", {
            requestId: "transfer-turn",
            delivery: "followUp",
          }),
        );
        running = fixture.host.reconcile();
        await Effect.runPromise(Deferred.await(entered));
        if (order === "adopt first") {
          Effect.runSync(Deferred.succeed(transfer, undefined));
          await expect
            .poll(() => fixture.commands.call("list", {}))
            .toMatchObject({ asks: [{ askId: first.askId, status: "live" }] });
        }
        expect(
          await fixture.commands.call("answer", {
            askId: first.askId,
            requestId: "during-transfer",
            answers,
          }),
        ).toMatchObject({
          result: "accepted",
          via: order === "answer first" ? "follow_up" : "in_turn",
        });
        Effect.runSync(Deferred.succeed(transfer, undefined));
        await expect.poll(fixture.result).toMatchObject(
          order === "answer first"
            ? {
                status: "parked",
                askId: first.askId,
                note: followsNote,
              }
            : { status: "answered", answers },
        );
        await running;
        const snapshot = await fixture.host.session("questions").read();
        expect(snapshot.attention).toEqual([]);
        expect(snapshot.pending.prompts).toHaveLength(
          order === "answer first" ? 1 : 0,
        );
        await fixture.host.drain();
        settledDelivery(
          fixture,
          first.askId,
          order === "answer first" ? "follow_up" : "in_turn",
        );
        const settled = await fixture.host.session("questions").read();
        const answerMessages = settled.messages.filter(
          ({ value, origin }) =>
            value.role === "user" &&
            origin?.extensionId === questionId &&
            origin.correlation === first.askId,
        );
        expect(answerMessages).toHaveLength(order === "answer first" ? 1 : 0);
        if (order === "answer first")
          expect(answerMessages[0]?.value.content).toContain("SQLite");
      } finally {
        Effect.runSync(Deferred.succeed(transfer, undefined));
        await Effect.runPromise(fixture.session.abort);
        await running;
        await fixture.host.close();
        fixture.store.close();
      }
    },
  );

  it("re-parks an adopted wait under its new turn before following up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let call = 0;
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      return ask({ questions, mode: ++call === 1 ? "continue" : "wait" });
    }, 2);
    let running: Promise<void> | undefined;
    try {
      const first = await fixture.park();
      const originalWork = records(fixture, "asks")[0]?.workId;
      const second = await secondTurn(fixture);
      running = second.running;
      const adoptedWork = records(fixture, "asks")[0]?.workId;
      expect(adoptedWork).toBe(second.workId);
      expect(adoptedWork).not.toBe(originalWork);
      vi.setSystemTime(Date.now() + 91_000);
      await expect
        .poll(fixture.result)
        .toMatchObject({ status: "parked", askId: first.askId });
      await running;
      expect(records(fixture, "asks")).toEqual([
        expect.objectContaining({
          key: first.askId,
          status: "parked",
          workId: adoptedWork,
        }),
      ]);
      expect(
        await fixture.commands.call("answer", {
          askId: first.askId,
          requestId: "after-adopted-window",
          answers,
        }),
      ).toMatchObject({ result: "accepted", via: "follow_up" });
      // deliverResponse continues the work owned by this same ask record.
      expect(records(fixture, "closed")).toEqual([
        expect.objectContaining({
          key: first.askId,
          workId: adoptedWork,
          via: "follow_up",
        }),
      ]);
      expect(
        (await fixture.host.session("questions").read()).pending.prompts,
      ).toHaveLength(1);
      await fixture.host.drain();
      settledDelivery(fixture, first.askId, "follow_up");
    } finally {
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.close();
      fixture.store.close();
    }
  });

  it("recognizes a pending answer delivered by settlement before re-asking", async () => {
    // Keep the waiter asleep so settlement owns delivery, regardless of CPU speed.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const end = Deferred.makeUnsafe<undefined>();
    let call = 0;
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      if (++call !== 1) return ask({ questions, mode: "wait" });
      // The execute finishes without consuming its still-pending Ask result.
      return Promise.race([
        ask({ questions, mode: "wait" }),
        Effect.runPromise(Deferred.await(end)).then(() => "Turn ended"),
      ]);
    }, 2);
    let running: Promise<void> | undefined;
    try {
      await Effect.runPromise(
        fixture.session.send("Choose storage", {
          requestId: "pending-at-settlement",
          delivery: "followUp",
        }),
      );
      running = fixture.host.reconcile();
      await expect
        .poll(() => fixture.commands.call("list", {}))
        .toMatchObject({ asks: [{ status: "live" }] });
      const first = (await fixture.host.session("questions").read())
        .attention[0];
      if (first === undefined) throw new Error("Missing live ask");
      expect(
        await fixture.commands.call("answer", {
          askId: first.id,
          requestId: "settle-pending-answer",
          answers,
        }),
      ).toEqual({ result: "accepted", via: "in_turn" });
      await Effect.runPromise(
        fixture.session.send("Ask me again", {
          requestId: "after-pending-settlement",
          delivery: "followUp",
        }),
      );
      Effect.runSync(Deferred.succeed(end, undefined));
      await running;
      expect(records(fixture, "closed")).toEqual([
        expect.objectContaining({
          key: first.id,
          via: "follow_up",
          deliveryStatus: "pending",
        }),
      ]);
      running = fixture.host.reconcile();
      await expect.poll(fixture.result).toMatchObject({
        status: "parked",
        askId: first.id,
        note: followsNote,
      });
      await running;
      const snapshot = await fixture.host.session("questions").read();
      expect(snapshot.attention).toEqual([]);
      expect(snapshot.pending.prompts).toHaveLength(1);
      await fixture.host.drain();
      settledDelivery(fixture, first.id, "follow_up");
    } finally {
      Effect.runSync(Deferred.succeed(end, undefined));
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.close();
      fixture.store.close();
    }
  });

  it("opens a fresh card after the earlier follow-up has settled", async () => {
    let call = 0;
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      if (++call === 2) return "Received the answer";
      return ask({ questions, mode: call === 1 ? "continue" : "wait" });
    }, 3);
    let running: Promise<void> | undefined;
    try {
      const first = await fixture.park();
      await fixture.commands.call("answer", {
        askId: first.askId,
        requestId: "before-fresh-reask",
        answers,
      });
      await fixture.host.drain();
      settledDelivery(fixture, first.askId, "follow_up");
      await Effect.runPromise(
        fixture.session.send("Ask me again", {
          requestId: "fresh-reask",
          delivery: "followUp",
        }),
      );
      running = fixture.host.reconcile();
      await expect
        .poll(() => fixture.commands.call("list", {}))
        .toMatchObject({ asks: [{ status: "live" }] });
      const item = (await fixture.host.session("questions").read())
        .attention[0];
      if (item === undefined) throw new Error("Missing fresh question card");
      expect(item.id).not.toBe(first.askId);
      await fixture.commands.call("answer", {
        askId: item.id,
        requestId: "fresh-answer",
        answers,
      });
      await running;
      expect(fixture.result()).toEqual({ status: "answered", answers });
    } finally {
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.close();
      fixture.store.close();
    }
  });

  it("does not adopt a live peer left under another turn after process loss", async () => {
    let call = 0;
    let secondResult: SandboxValue;
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      const result = await ask({
        questions,
        mode: ++call === 1 ? "continue" : "wait",
      });
      if (call === 2) secondResult = result;
      return result;
    }, 2);
    let running: Promise<void> | undefined;
    try {
      const first = await fixture.park();
      const originalWork = records(fixture, "asks")[0]?.workId;
      // Seed the durable live row that a lost earlier process can leave behind.
      fixture.store.owner.sql.exec(
        `UPDATE shiitake_extension_records SET value_json = json_set(value_json,
          '$.status', 'live', '$.runAttemptId', 'lost-attempt')
         WHERE extension_id = ? AND collection = 'asks' AND key = ?`,
        questionId,
        first.askId,
      );
      await Effect.runPromise(
        fixture.session.send("Ask me again", {
          requestId: "live-peer",
          delivery: "followUp",
        }),
      );
      running = fixture.host.reconcile();
      await expect
        .poll(() => secondResult)
        .toEqual({ status: "parked", askId: first.askId, note: first.note });
      await running;
      expect(records(fixture, "asks")).toEqual([
        expect.objectContaining({
          key: first.askId,
          status: "live",
          workId: originalWork,
        }),
      ]);
      expect(
        (await fixture.host.session("questions").read()).attention.map(
          ({ id }) => id,
        ),
      ).toEqual([first.askId]);
      expect(records(fixture, "deliveries")).toEqual([]);
    } finally {
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.close();
      fixture.store.close();
    }
  });

  it("in a later turn adopts the parked ask and returns the answer in that turn", async () => {
    let call = 0;
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      call += 1;
      return ask({ questions, mode: call === 1 ? "continue" : "wait" });
    }, 2);
    let running: Promise<void> | undefined;
    try {
      const first = await fixture.park();
      running = (await secondTurn(fixture)).running;
      const items = (await fixture.host.session("questions").read()).attention;
      expect(items.map(({ id }) => id)).toEqual([first.askId]);
      expect(
        await fixture.commands.call("answer", {
          askId: first.askId,
          requestId: "answer-adopted",
          answers,
        }),
      ).toEqual({ result: "accepted", via: "in_turn" });
      await running;
      expect(fixture.result()).toEqual({ status: "answered", answers });
      await fixture.host.drain();
      const snapshot = await fixture.host.session("questions").read();
      expect(snapshot.attention).toEqual([]);
      // The answer came back in the turn: no follow-up carried it again.
      expect(
        snapshot.messages.filter(({ value }) => value.role === "user"),
      ).toHaveLength(2);
      expect(snapshot.extensions["botanical-session-question"]).toMatchObject({
        status: "running",
        value: { asks: [] },
      });
    } finally {
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.close();
      fixture.store.close();
    }
  });

  it("in the same turn adopts the parked ask and returns the answer", async () => {
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      const parked = await ask({ questions, mode: "continue" });
      const again = await ask({ questions, mode: "wait" });
      return { parked, again };
    }, 1);
    let running: Promise<void> | undefined;
    try {
      await Effect.runPromise(
        fixture.session.send("Choose storage", {
          requestId: "same-turn",
          delivery: "followUp",
        }),
      );
      running = fixture.host.reconcile();
      await expect
        .poll(() => fixture.commands.call("list", {}))
        .toMatchObject({ asks: [{ status: "live" }] });
      const item = (await fixture.host.session("questions").read())
        .attention[0];
      if (item === undefined) throw new Error("Expected question attention");
      expect(
        await fixture.commands.call("answer", {
          askId: item.id,
          requestId: "answer-same-turn",
          answers,
        }),
      ).toEqual({ result: "accepted", via: "in_turn" });
      await running;
      expect(fixture.result()).toEqual({
        parked: { status: "parked", askId: item.id, note: mintedId },
        again: { status: "answered", answers },
      });
    } finally {
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.close();
      fixture.store.close();
    }
  });

  it("with two parallel waiters gives both the one answer", async () => {
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      await ask({ questions, mode: "continue" });
      return Promise.all([
        ask({ questions, mode: "wait" }),
        ask({ questions, mode: "wait" }),
      ]);
    }, 1);
    let running: Promise<void> | undefined;
    try {
      await Effect.runPromise(
        fixture.session.send("Choose storage", {
          requestId: "parallel",
          delivery: "followUp",
        }),
      );
      running = fixture.host.reconcile();
      await expect
        .poll(() => fixture.commands.call("list", {}))
        .toMatchObject({ asks: [{ status: "live" }] });
      const item = (await fixture.host.session("questions").read())
        .attention[0];
      if (item === undefined) throw new Error("Expected question attention");
      await fixture.commands.call("answer", {
        askId: item.id,
        requestId: "answer-parallel",
        answers,
      });
      await running;
      expect(fixture.result()).toEqual([
        { status: "answered", answers },
        { status: "answered", answers },
      ]);
      await fixture.host.drain();
      const snapshot = await fixture.host.session("questions").read();
      expect(snapshot.attention).toEqual([]);
      expect(
        snapshot.messages.filter(({ value }) => value.role === "user"),
      ).toHaveLength(1);
    } finally {
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.close();
      fixture.store.close();
    }
  });

  it("is withdrawn by Stop during the adopted wait, and nothing is delivered later", async () => {
    let call = 0;
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      call += 1;
      return ask({ questions, mode: call === 1 ? "continue" : "wait" });
    }, 2);
    let running: Promise<void> | undefined;
    try {
      const first = await fixture.park();
      running = (await secondTurn(fixture)).running;
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.drain();
      const snapshot = await fixture.host.session("questions").read();
      expect(snapshot.attention).toEqual([]);
      expect(snapshot.pending.prompts).toEqual([]);
      expect(
        await fixture.commands.call("answer", {
          askId: first.askId,
          requestId: "after-stop",
          answers,
        }),
      ).toEqual({ result: "closed", status: "cancelled" });
      expect(
        (await fixture.host.session("questions").read()).messages.filter(
          ({ value }) => value.role === "user",
        ),
      ).toHaveLength(2);
    } finally {
      await Effect.runPromise(fixture.session.abort);
      await running;
      await fixture.host.close();
      fixture.store.close();
    }
  });

  it("with mode continue still parks, with a note the model relays", async () => {
    const fixture = await reaskHost(async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      return ask({ questions, mode: "continue" });
    }, 2);
    try {
      const first = await fixture.park();
      expect(first.note).toMatch(/question card/);
      await Effect.runPromise(
        fixture.session.send("Ask me again", {
          requestId: "ask-me-again",
          delivery: "followUp",
        }),
      );
      await fixture.host.drain();
      expect(fixture.result()).toEqual({
        status: "parked",
        askId: first.askId,
        note: first.note,
      });
      expect(await fixture.commands.call("list", {})).toMatchObject({
        asks: [{ askId: first.askId, status: "parked" }],
      });
    } finally {
      await fixture.host.close();
      fixture.store.close();
    }
  });
});

it("a late ask still parks before the transport's 120 s cut, measured from the execute's start", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-10-08T15:00:00Z"));
  let startedAt = 0;
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      startedAt = Date.now();
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      // Earlier work in the script already spent 60 s.
      vi.setSystemTime(startedAt + 60_000);
      return ask({ questions });
    },
  });
  const { host, store } = fixture;
  let running: Promise<void> | undefined;
  try {
    await Effect.runPromise(
      host.agent.session("questions").send("Choose storage", {
        requestId: "late-ask",
        delivery: "followUp",
      }),
    );
    running = host.reconcile();
    await expect
      .poll(
        async () => (await host.session("questions").read()).attention.length,
      )
      .toBe(1);
    const askId = (await host.session("questions").read()).attention[0]?.id;
    vi.setSystemTime(startedAt + 100_000);
    expect(fixture.result()).toBeUndefined();
    vi.setSystemTime(startedAt + 111_000);
    await expect
      .poll(fixture.result)
      .toEqual({ status: "parked", askId, note: mintedId });
    await running;
  } finally {
    await Effect.runPromise(host.agent.session("questions").abort);
    await running;
    await host.close();
    store.close();
  }
});

it("the same question with a different expiry action is a different ask and never silently joins", async () => {
  let action: "stop" | "proceed_with_recommended" = "stop";
  const fixture = await questionHost(undefined, {
    program: async (bindings) => {
      const ask = bindings.question?.ask;
      if (ask === undefined) throw new Error("Missing Ask operation");
      return ask({
        questions: questions.map((question) => ({ ...question })),
        mode: "continue",
        onExpire: { afterMinutes: 30, action },
      });
    },
    turns: 2,
  });
  const { host, store } = fixture;
  try {
    const first = await fixture.park();
    action = "proceed_with_recommended";
    await Effect.runPromise(
      host.agent.session("questions").send("Choose storage", {
        requestId: "other-action",
        delivery: "followUp",
      }),
    );
    await host.drain();
    const second = fixture.result();
    expect(second).toMatchObject({ status: "parked" });
    expect(second).not.toEqual({ status: "parked", askId: first.askId });
    expect((await host.session("questions").read()).attention).toHaveLength(2);
  } finally {
    await host.close();
    store.close();
  }
});

describe("a Hub-parked approval held on the Session", () => {
  const hub = { agentId: hubApprovalCaller, sessionId: "questions" };
  const hold = (expiresAt: number) => ({
    approvalId: "record-1",
    summary: "Tourtois: Add a widget to your dashboard",
    expiresAt,
  });
  const approvals = async (
    host: Awaited<ReturnType<typeof questionHost>>["host"],
  ) =>
    (await host.session("questions").read()).attention.filter(
      ({ kind }) => kind === "approval",
    );

  it("is Session attention until it is released, and releasing twice is harmless", async () => {
    const fixture = await questionHost();
    const { host, store } = fixture;
    try {
      await fixture.park();
      const expiresAt = Date.now() + 86_400_000;
      await questionOf(host).call("holdApproval", hold(expiresAt), hub);
      // Holding again is an update, never a second item.
      await questionOf(host).call("holdApproval", hold(expiresAt), hub);
      expect(await approvals(host)).toEqual([
        expect.objectContaining({
          extensionId: questionId,
          id: "approval:record-1",
          summary: "Tourtois: Add a widget to your dashboard",
          expiresAt,
        }),
      ]);
      await questionOf(host).call(
        "releaseApproval",
        { approvalId: "record-1" },
        hub,
      );
      await questionOf(host).call(
        "releaseApproval",
        { approvalId: "record-1" },
        hub,
      );
      expect(await approvals(host)).toEqual([]);
    } finally {
      await host.close();
      store.close();
    }
  });

  it("can be held or released only by the Hub host, never by a human client or another Agent", async () => {
    const fixture = await questionHost();
    const { host, store } = fixture;
    try {
      await fixture.park();
      const input = hold(Date.now() + 86_400_000);
      await expect(
        questionOf(host).call("holdApproval", input),
      ).rejects.toThrow("Only the Hub host may use this command");
      await expect(
        questionOf(host).call("holdApproval", input, {
          agentId: "agent-someone-else",
          sessionId: "questions",
        }),
      ).rejects.toThrow("Only the Hub host");
      await questionOf(host).call("holdApproval", input, hub);
      await expect(
        questionOf(host).call("releaseApproval", { approvalId: "record-1" }),
      ).rejects.toThrow("Only the Hub host");
      expect(await approvals(host)).toHaveLength(1);
    } finally {
      await host.close();
      store.close();
    }
  });

  it("keeps a timer key within its cap however long the approval id is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const createdAt = Date.parse("2026-11-26T12:00:00Z");
    vi.setSystemTime(createdAt);
    const fixture = await questionHost();
    const { host, store } = fixture;
    try {
      await fixture.park();
      const approvalId = "r".repeat(128);
      const expiresAt = createdAt + 86_400_000;
      await questionOf(host).call(
        "holdApproval",
        { approvalId, summary: "Long", expiresAt },
        hub,
      );
      expect(await approvals(host)).toHaveLength(1);
      vi.setSystemTime(expiresAt + 11 * 60_000);
      await host.reconcile();
      expect(await approvals(host)).toEqual([]);
    } finally {
      await host.close();
      store.close();
    }
  });

  it("is cleared at its approval's expiry plus a margin even when nothing released it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const createdAt = Date.parse("2026-11-26T12:00:00Z");
    vi.setSystemTime(createdAt);
    const fixture = await questionHost();
    const { host, store } = fixture;
    try {
      await fixture.park();
      const expiresAt = createdAt + 86_400_000;
      await questionOf(host).call("holdApproval", hold(expiresAt), hub);
      vi.setSystemTime(expiresAt + 5 * 60_000);
      await host.reconcile();
      expect(await approvals(host)).toHaveLength(1);
      vi.setSystemTime(expiresAt + 11 * 60_000);
      await host.reconcile();
      expect(await approvals(host)).toEqual([]);
    } finally {
      await host.close();
      store.close();
    }
  });
});

it.each(
  (["answer", "decline"] as const).flatMap((command) =>
    (["person", "host", "app", "agent"] as const).map(
      (source) => [command, source] as const,
    ),
  ),
)("counts %s as a person's only from a %s request", async (command, source) => {
  const fixture = await questionHost({ questions, mode: "continue" });
  const { store, host } = fixture;
  try {
    const { askId } = await fixture.park();
    const reply = { askId, requestId: "reply" };
    await expect(
      Effect.runPromise(
        host.agent
          .withMeta(undefined, source)
          .session("questions")
          .extension(questionId)
          .call(
            command,
            command === "answer"
              ? { ...reply, answers: { storage: { selected: ["SQLite"] } } }
              : reply,
          ),
      ),
    ).resolves.toMatchObject({ result: "accepted" });
    expect(await personResponses(host)).toBe(
      source === "person" ? 1 : undefined,
    );
  } finally {
    await host.close();
    store.close();
  }
});
