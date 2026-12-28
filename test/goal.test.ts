import { parkedSetupRequestLaw } from "./fixtures/parked-setup.js";
import { fauxModel } from "@fungi.computer/mule/testing";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import type { SandboxRequest } from "@fungi.computer/mycelium";
import { fromTypedSandbox } from "@fungi.computer/mycelium/typed-sandbox";
import { bindSessionExtension } from "@fungi.computer/session-wire";
import { ShiitakeError } from "@fungi.computer/session-wire";
import type { ShiitakeEffectOptions } from "@fungi.computer/shiitake/effect";
import {
  defineExtension,
  ExtensionCommandError,
} from "@fungi.computer/shiitake/extensions";
import { ExtensionId } from "@fungi.computer/session-wire/extension-contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import { questionExtension } from "../src/question/host.js";
import { hubApprovalCaller } from "../src/question/contract.js";
import { goalContract } from "../src/goal/contract.js";
import { planContract } from "../src/plan/contract.js";
import { planExtension } from "../src/plan/host.js";
import { questions } from "./fixtures/ask.js";
import {
  goalExtension,
  goalExtensionFor,
  type UnattendedGoalTurn,
} from "../src/goal/host.js";
import type { SubagentSource } from "../src/subagents/host.js";
import { grantAll, openAgent, sqliteOwner } from "./fixtures/host.js";

/** The goal tool inputs this test sends through the sandbox bindings. */
type GoalToolInput = Readonly<Record<string, string | number>>;

type FauxResponse = Parameters<
  ReturnType<typeof fauxModel>["setResponses"]
>[0][number];

/** One shared faux model that answers each run in order. */
function scriptedModel(
  responses: readonly FauxResponse[],
): ShiitakeEffectOptions["model"] {
  const faux = fauxModel([]);
  faux.setResponses([...responses]);
  return {
    acquire: () =>
      Effect.succeed({
        retryable: () => false,
        model: faux.model,
        stream: faux.stream,
        release: Effect.void,
      }),
  };
}

async function openGoal(
  overrides: Parameters<typeof openAgent>[2] = {},
  store = sqliteOwner(),
  subagents?: SubagentSource,
  beforeComplete?: (
    sessionId: string,
  ) => Effect.Effect<void, ExtensionCommandError>,
) {
  const host = await openAgent(
    store.owner,
    grantAll([goalExtensionFor(subagents, beforeComplete)]),
    overrides,
  );
  const session = host.session("garden");
  const goal = bindSessionExtension(session, goalContract);
  const commands = async () => {
    const snapshot = await session.read();
    return (
      snapshot.pending.prompts.length +
      snapshot.messages.filter(({ value }) => value.role === "user").length
    );
  };
  return {
    ...host,
    store,
    goal,
    commands,
    view: async () => goal.view(await session.read()),
    dispose: async () => {
      await host.close();
      store.close();
    },
  };
}

async function expectPausedAttention(
  host: Awaited<ReturnType<typeof openGoal>>,
  summary: string,
  kind: "goal-blocked" | "goal-stalled",
) {
  expect((await host.session("garden").read()).attention).toEqual([
    expect.objectContaining({
      extensionId: goalContract.id,
      kind,
      inbox: false,
      summary,
    }),
  ]);
}

const delegator = {
  agentId: "shiitake",
  sessionId: "shiitake-session",
  name: "Shiitake",
};

async function delegatedGoal(overrides: Parameters<typeof openAgent>[2] = {}) {
  const store = sqliteOwner();
  const host = await openAgent(
    store.owner,
    grantAll([goalExtension]),
    overrides,
    undefined,
    {
      fanOut: () => Effect.void,
      postMail: () => Effect.void,
    },
  );
  if (host.mail === undefined) throw new Error("Missing mail host");
  const from = {
    kind: "agent" as const,
    agentId: delegator.agentId,
    sessionId: delegator.sessionId,
  };
  const accepted = await Effect.runPromise(
    host.mail.acceptMail(
      {
        key: "delegate-goal",
        from,
        to: { kind: "agent", agentId: "sol" },
        replyTo: [from],
        content: "Build the lane",
        createdAt: 1,
      },
      {
        author: { id: delegator.agentId, name: delegator.name, kind: "agent" },
      },
      undefined,
      () => undefined,
    ),
  );
  const row = (await Effect.runPromise(host.agent.listSessions())).sessions[0];
  if (row === undefined) throw new Error("Missing child Session");
  const session = host.session(row.sessionId);
  const goal = session.extension(goalContract.id);
  await goal.call("set", {
    objective: "Build the lane",
    expectedRevision: null,
    requestId: "goal",
    adoptCommandId: accepted.commandId,
  });
  return {
    ...host,
    goal,
    session,
    sessionId: row.sessionId,
    view: async () => (await session.read()).extensions[goalContract.id],
    dispose: async () => {
      await host.close();
      store.close();
    },
  };
}

it("the exact delegator pauses, resumes only its own pause, and clears with provenance", async () => {
  const host = await delegatedGoal();
  try {
    expect(
      await host.goal.call(
        "controlAgent",
        { action: "pause", reason: "Hold for review" },
        delegator,
      ),
    ).toMatchObject({
      result: "paused",
      goal: {
        state: "paused",
        pauseCause: { kind: "delegator", detail: "Shiitake: Hold for review" },
      },
    });
    expect(
      await host.goal.call(
        "controlAgent",
        { action: "resume", reason: "Review done" },
        delegator,
      ),
    ).toMatchObject({ result: "resumed", goal: { state: "active" } });
    await host.goal.call("pause", {});
    expect(
      await host.goal.call(
        "controlAgent",
        { action: "resume", reason: "Cannot take a person's pause" },
        delegator,
      ),
    ).toEqual({ result: "refused", reason: "not_paused_by_delegator" });
    await host.goal.call(
      "controlAgent",
      { action: "pause", reason: "Cannot relabel the person's pause" },
      delegator,
    );
    expect(
      await host.goal.call(
        "controlAgent",
        { action: "resume", reason: "Still forbidden" },
        delegator,
      ),
    ).toEqual({ result: "refused", reason: "not_paused_by_delegator" });
    expect(
      await host.goal.call(
        "controlAgent",
        { action: "clear", reason: "Superseded lane" },
        delegator,
      ),
    ).toEqual({ result: "cleared" });
    expect(await host.view()).toMatchObject({
      value: {
        goal: null,
        ended: [
          {
            outcome: "cleared",
            reason: "Superseded lane",
            clearedBy: delegator.agentId,
          },
        ],
      },
    });
    expect(
      await host.goal.call(
        "controlAgent",
        { action: "clear", reason: "Retry" },
        delegator,
      ),
    ).toEqual({ result: "no_goal" });
  } finally {
    await host.dispose();
  }
});

it("a sibling that later sent work is not the delegator; any other Session of the delegating Agent is", async () => {
  const host = await delegatedGoal();
  try {
    const sibling = {
      kind: "agent" as const,
      agentId: "sibling",
      sessionId: "sibling-session",
    };
    if (host.mail === undefined) throw new Error("Missing mail");
    await Effect.runPromise(
      host.mail.acceptMail({
        key: "sibling-work",
        from: sibling,
        to: { kind: "agent", agentId: "sol", sessionId: host.sessionId },
        replyTo: [sibling],
        content: "More work",
        createdAt: 2,
      }),
    );
    for (const action of ["pause", "resume", "clear"])
      expect(
        await host.goal.call(
          "controlAgent",
          { action, reason: "Not mine" },
          sibling,
        ),
      ).toEqual({ result: "refused", reason: "not_delegator" });
    // Custody is the delegating Agent's: a new Session of it pauses and resumes.
    const restarted = { ...delegator, sessionId: "other-session" };
    expect(
      await host.goal.call(
        "controlAgent",
        { action: "pause", reason: "Back after a restart" },
        restarted,
      ),
    ).toMatchObject({ result: "paused", goal: { state: "paused" } });
    expect(
      await host.goal.call(
        "controlAgent",
        { action: "resume", reason: "Carry on" },
        restarted,
      ),
    ).toMatchObject({ result: "resumed", goal: { state: "active" } });
    await expect(
      host.goal.call("controlAgent", {
        action: "clear",
        reason: "No authentication",
      }),
    ).rejects.toThrow("authenticated Agent");
    for (const command of ["goal", "pause", "resume", "clear", "set"]) {
      const input =
        command === "set"
          ? { objective: "Hijack", expectedRevision: null, requestId: "hijack" }
          : {};
      await expect(host.goal.call(command, input, delegator)).rejects.toThrow(
        "person",
      );
    }
  } finally {
    await host.dispose();
  }
});

it.each(["clear", "resume", "blocked", "complete"])(
  "a delegator-paused child's own %s is allowed only for completion",
  async (status) => {
    const outcomes: string[] = [];
    const host = await delegatedGoal({
      tools: updateEveryExecute(
        { status, reason: "Evidence recorded" },
        outcomes,
      ),
      model: scriptedModel([
        fauxAssistantMessage(fauxToolCall("execute", { code: "update" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Done"),
      ]),
    });
    try {
      await host.goal.call(
        "controlAgent",
        { action: "pause", reason: "Review" },
        delegator,
      );
      await host.drain();
      expect(outcomes).toHaveLength(1);
      if (status === "complete") {
        expect(await host.view()).toMatchObject({
          value: { goal: null, ended: [{ outcome: "achieved" }] },
        });
      } else {
        expect(outcomes[0]).toContain("only complete");
        expect(await host.view()).toMatchObject({
          value: {
            goal: { state: "paused", pauseCause: { kind: "delegator" } },
          },
        });
      }
    } finally {
      await host.dispose();
    }
  },
);

it("a person's pause records its typed cause without asking for human attention", async () => {
  const host = await openGoal();
  try {
    await host.goal.call("set", {
      objective: "Wait until tomorrow",
      expectedRevision: null,
      requestId: "person-pause",
    });
    await host.goal.call("pause", {});
    expect((await host.session("garden").read()).attention).toEqual([]);
    expect(await host.view()).toMatchObject({
      value: {
        goal: {
          state: "paused",
          pauseCause: { kind: "person", detail: null },
        },
      },
    });
  } finally {
    await host.dispose();
  }
});

it("person pause stays out of attention across resume, replacement and clear", async () => {
  const host = await openGoal();
  try {
    const first = await host.goal.call("set", {
      objective: "Tend the garden",
      expectedRevision: null,
      requestId: "attention-goal",
    });
    const before = await Effect.runPromise(host.agent.listSessions());
    expect(before.sessions[0]).toMatchObject({ state: "running" });
    await host.goal.call("pause", {});
    await host.goal.call("pause", {});
    expect((await host.session("garden").read()).attention).toEqual([]);
    expect(
      (await Effect.runPromise(host.agent.listSessions())).sessions,
    ).toEqual(before.sessions);

    await host.goal.call("resume", {});
    expect((await host.session("garden").read()).attention).toEqual([]);
    await host.goal.call("pause", {});
    await host.goal.call("set", {
      objective: "Plant the ferns",
      expectedRevision: first.goal.revision,
      requestId: "replace-attention-goal",
    });
    expect((await host.session("garden").read()).attention).toEqual([]);
    await host.goal.call("pause", {});
    expect((await host.session("garden").read()).attention).toEqual([]);
    await host.goal.call("clear", {});
    expect((await host.session("garden").read()).attention).toEqual([]);
  } finally {
    await host.dispose();
  }
});

it("bounds paused-goal attention to the existing 200-character summary contract", async () => {
  const host = await openGoal({
    tools: terminalTools("No access"),
    model: scriptedModel([
      fauxAssistantMessage(fauxToolCall("execute", { code: "block" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Blocked."),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "x".repeat(300),
      expectedRevision: null,
      requestId: "long-attention-goal",
    });
    await host.drain();
    const [attention] = (await host.session("garden").read()).attention;
    expect(attention).toMatchObject({ kind: "goal-blocked", inbox: false });
    expect(attention?.summary).toHaveLength(200);
  } finally {
    await host.dispose();
  }
});

/** A model whose reply after `before` waits until the test releases it. */
function heldModel(
  later: readonly FauxResponse[] = [],
  before: readonly FauxResponse[] = [],
) {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let start: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const faux = fauxModel([]);
  faux.setResponses([
    ...before,
    async () => {
      start();
      await held;
      return fauxAssistantMessage("late reply");
    },
    ...later,
  ]);
  return {
    model: {
      acquire: () =>
        Effect.succeed({
          retryable: () => false,
          model: faux.model,
          stream: faux.stream,
          release: Effect.void,
        }),
    } satisfies ShiitakeEffectOptions["model"],
    waitForStart: (running: Promise<void>) =>
      Promise.race([
        started,
        running.then(() => {
          throw new Error("Runtime finished before the held model was called");
        }),
      ]),
    release: () => {
      release();
    },
  };
}

/** Goal tools driven by the model's `execute` code: "block" or "complete". */
function terminalTools(
  reason: string,
): NonNullable<ShiitakeEffectOptions["tools"]> {
  return {
    modules: [],
    sources: [],
    sandbox: fromTypedSandbox({
      execute: async (request: SandboxRequest) => {
        const operation = request.bindings.goal?.update_goal;
        if (operation === undefined) throw new Error("goal tools are missing");
        return operation({
          status: request.code === "block" ? "blocked" : "complete",
          reason,
        });
      },
    }),
  };
}

it("sets a goal with one idempotent first admission and guards replacement by revision", async () => {
  const host = await openGoal();
  try {
    expect(await host.view()).toEqual({ status: "running", value: null });
    const first = await host.goal.call("set", {
      objective: "  ship the fern  ",
      expectedRevision: null,
      requestId: "set-1",
    });
    expect(first.goal).toMatchObject({
      objective: "  ship the fern  ",
      state: "active",
      pauseCause: null,
    });
    await expect(
      host.goal.call("set", {
        objective: "  ship the fern  ",
        expectedRevision: null,
        requestId: "set-1",
      }),
    ).resolves.toEqual(first);
    await expect(
      host.goal.call("set", {
        objective: "ship the fern",
        expectedRevision: null,
        requestId: "set-1",
      }),
    ).rejects.toMatchObject({ boundary: "contract", cause: "conflict" });
    await expect(
      host.goal.call("set", {
        objective: "Replace it",
        expectedRevision: null,
        requestId: "set-2",
      }),
    ).rejects.toMatchObject({ boundary: "store", cause: "conflict" });
    await expect(
      host.goal.call("set", {
        objective: "   ",
        expectedRevision: first.goal.revision,
        requestId: "set-3",
      }),
    ).rejects.toMatchObject({ boundary: "contract", cause: "invalid" });
    expect(await host.view()).toEqual({
      status: "running",
      value: {
        goal: first.goal,
        ended: [],
        omitted: 0,
      },
    });
  } finally {
    await host.dispose();
  }
});

it("continues an active goal once per settled run and stops continuing while paused", async () => {
  const host = await openGoal();
  try {
    await host.goal.call("set", {
      objective: "Tend the garden",
      expectedRevision: null,
      requestId: "tend",
    });
    await host.reconcile();
    // The set prompt settled; exactly one continuation is waiting.
    expect(await host.commands()).toBe(2);
    await host.goal.call("pause", {});
    await host.drain();
    expect(await host.commands()).toBe(2);
    expect(await host.view()).toMatchObject({
      status: "running",
      value: {
        goal: { state: "paused", pauseCause: { kind: "person", detail: null } },
      },
    });
    const messages = (await host.session("garden").read()).messages;
    expect(messages.map(({ value }) => value.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(messages[2]?.value.content).toBe("Goal turn · Tend the garden");
  } finally {
    await host.dispose();
  }
});

it("keeps continuation instructions in model context instead of the visible Goal turn", async () => {
  const prompts: string[] = [];
  const host = await openGoal({
    model: {
      acquire: () =>
        Effect.sync(() => {
          const faux = fauxModel([]);
          faux.setResponses([fauxAssistantMessage("done")]);
          return {
            retryable: () => false,
            model: faux.model,
            release: Effect.void,
            stream: (model, context, options) => {
              const system = context.messages[0];
              if (system?.role !== "system")
                throw new Error("Missing system prompt");
              prompts.push(getSystemMessageText(system));
              return faux.stream(model, context, options);
            },
          };
        }),
    },
  });
  try {
    const first = await host.goal.call("set", {
      objective: "Keep the menus tidy",
      expectedRevision: null,
      requestId: "menus",
    });
    await host.reconcile();
    await host.reconcile();
    await host.goal.call("pause", {});
    await host.drain();
    const messages = (await host.session("garden").read()).messages;
    expect(messages[0]?.origin).toEqual({
      extensionId: goalContract.id,
      correlation: null,
    });
    expect(messages[2]?.origin).toEqual({
      extensionId: goalContract.id,
      correlation: first.goal.revision,
    });
    expect(messages[2]?.value.content).toBe("Goal turn · Keep the menus tidy");
    expect(prompts[0]).toContain("Keep the menus tidy");
    expect(prompts[0]).not.toContain("Continue working toward");
    expect(prompts[1]).toContain(
      "Continue working toward the current goal described in the goal section.",
    );
    expect(prompts[1]).toContain(
      "Find goal.get_goal and goal.update_goal with forage.search({query:'goal'}) and forage.describe.",
    );
    expect(prompts[1]).toContain(
      "Audit every requirement against evidence before goal.update_goal({status:'complete', reason}).",
    );
    expect(prompts[1]).toContain(
      "If the same external blocker persists for three goal turns, report blocked with a reason.",
    );
    // The rules shared with the active goal's prompt end with the cleanup duties.
    expect(prompts[0]).toContain(
      "Before completing, mark finished plan steps completed, withdraw questions you no longer need with question.withdraw, and wait for any approval you asked for.",
    );
    expect(prompts[1]).toContain(
      "Check for progress rather than repeating yourself.",
    );
  } finally {
    await host.dispose();
  }
});

it("keeps the active Goal in context without directing a human-triggered run", async () => {
  const prompts: string[] = [];
  const host = await openGoal({
    model: {
      acquire: () =>
        Effect.sync(() => {
          const faux = fauxModel([]);
          faux.setResponses([fauxAssistantMessage("Answered the human")]);
          return {
            retryable: () => false,
            model: faux.model,
            release: Effect.void,
            stream: (model, context, options) => {
              const system = context.messages[0];
              if (system?.role !== "system")
                throw new Error("Missing system prompt");
              prompts.push(getSystemMessageText(system));
              return faux.stream(model, context, options);
            },
          };
        }),
    },
  });
  try {
    await host.goal.call("set", {
      objective: "Keep the menus tidy",
      expectedRevision: null,
      requestId: "human-goal",
    });
    await Effect.runPromise(
      host.agent
        .session("garden")
        .send("Answer this unrelated question instead", {
          delivery: "followUp",
          requestId: "human-question",
        }),
    );
    await host.reconcile();
    await host.reconcile();
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).toContain("Keep the menus tidy");
      expect(prompt).not.toContain("Continue working toward");
    }
    expect(await host.view()).toMatchObject({
      status: "running",
      value: { goal: { state: "active" } },
    });
    await host.goal.call("pause", {});
    await host.drain();
  } finally {
    await host.dispose();
  }
});

it("replies to a maximum multibyte objective without stopping Goal", async () => {
  const prompts: string[] = [];
  const host = await openGoal({
    model: {
      acquire: () =>
        Effect.sync(() => {
          const faux = fauxModel([]);
          faux.setResponses([fauxAssistantMessage("Still tending the goal")]);
          return {
            retryable: () => false,
            model: faux.model,
            release: Effect.void,
            stream: (model, context, options) => {
              const system = context.messages[0];
              if (system?.role !== "system")
                throw new Error("Missing system prompt");
              prompts.push(getSystemMessageText(system));
              return faux.stream(model, context, options);
            },
          };
        }),
    },
  });
  try {
    await host.goal.call("set", {
      objective: "€".repeat(4_000),
      expectedRevision: null,
      requestId: "multibyte-goal",
    });
    await host.reconcile();
    await host.reconcile();
    expect(
      (await host.session("garden").read()).messages.filter(
        ({ value }) => value.role === "assistant",
      ),
    ).toHaveLength(2);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      const sections = prompt.split("\n\n[extension:").slice(1);
      expect(sections.length).toBeGreaterThan(0);
      for (const section of sections) {
        const text = section.slice(section.indexOf("]\n") + 2);
        expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(
          1_024,
        );
        expect(text).not.toContain("�");
      }
      expect(prompt).toContain("€");
    }
    expect(prompts[1]).toContain("Continue working toward the current goal");
    expect(await host.view()).toMatchObject({
      status: "running",
      value: { goal: { state: "active" } },
    });
    await host.goal.call("pause", {});
    await host.drain();
    expect(await host.view()).toMatchObject({
      status: "running",
      value: { goal: { state: "paused" } },
    });
  } finally {
    await host.dispose();
  }
});

it("R3 an achieved goal commits only on successful settlement, then leaves the current slot for history", async () => {
  const calls: string[] = [];
  const results: unknown[] = [];
  const tools = {
    modules: [],
    sources: [],
    sandbox: fromTypedSandbox({
      execute: async (request: SandboxRequest) => {
        const code = request.code;
        calls.push(code);
        const goal = request.bindings.goal;
        if (goal === undefined) throw new Error("goal tools are missing");
        const call = (name: string, input: GoalToolInput) => {
          const operation = goal[name];
          if (operation === undefined) throw new Error(`missing ${name}`);
          return operation(input);
        };
        if (code === "create") {
          const created = await call("create_goal", {
            objective: "Finish the fern",
          });
          const rejected: string[] = [];
          for (const input of [
            { objective: "Replacement" },
            { objective: "Budgeted", token_budget: 1 },
          ])
            try {
              await call("create_goal", input);
            } catch (error) {
              if (!(error instanceof Error)) throw error;
              rejected.push(error.message);
            }
          results.push({ created, rejected });
          return created;
        }
        const result = await (code === "update"
          ? call("update_goal", {
              status: "complete",
              reason: "Verified the fern",
            })
          : call("get_goal", {}));
        results.push(result);
        return result;
      },
    }),
  };
  const host = await openGoal({
    tools,
    model: scriptedModel([
      fauxAssistantMessage(fauxToolCall("execute", { code: "create" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(fauxToolCall("execute", { code: "update" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(fauxToolCall("execute", { code: "get" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("goal complete"),
    ]),
  });
  try {
    await Effect.runPromise(
      host.agent.session("garden").send("Work on the fern", {
        requestId: "work",
        delivery: "followUp",
      }),
    );
    await host.drain();
    expect(calls).toEqual(["create", "update", "get"]);
    expect(results[0]).toMatchObject({
      created: { objective: "Finish the fern", state: "active" },
      rejected: [
        "A Session goal is already active or paused; complete it first, or only a person replaces it",
        expect.any(String),
      ],
    });
    // The model saw its provisional terminal before settlement committed it.
    expect(results[2]).toEqual({
      objective: "Finish the fern",
      state: "complete",
      reason: "Verified the fern",
    });
    expect(await host.view()).toMatchObject({
      status: "running",
      value: {
        goal: null,
        ended: [
          {
            sequence: 1,
            objective: "Finish the fern",
            outcome: "achieved",
            reason: "Verified the fern",
          },
        ],
        omitted: 0,
      },
    });
    const committed = await host.view();
    if (committed.status !== "running" || committed.value === null)
      throw new Error("Completed Goal projection unavailable");
    expect((await host.session("garden").read()).attention).toEqual([]);
    await host.drain();
    expect(await host.view()).toEqual(committed);
    expect(await host.commands()).toBe(1);
    await host.close();
    const reopened = await openGoal({}, host.store);
    try {
      await reopened.drain();
      expect(await reopened.view()).toEqual(committed);
    } finally {
      await reopened.close();
    }
  } finally {
    await host.dispose();
  }
});

it("R1 a failed run pauses the goal (never leaves it active) and a human resume retries it", async () => {
  let failNext = true;
  const faux = fauxModel([]);
  faux.setResponses([
    fauxAssistantMessage("resumed"),
    fauxAssistantMessage("still going"),
  ]);
  const host = await openGoal({
    model: {
      acquire: () =>
        Effect.suspend(() => {
          if (failNext) {
            failNext = false;
            return Effect.die(new Error("model unavailable"));
          }
          return Effect.succeed({
            retryable: () => false,
            model: faux.model,
            stream: faux.stream,
            release: Effect.void,
          });
        }),
    },
  });
  try {
    await host.goal.call("set", {
      objective: "Keep the lights on",
      expectedRevision: null,
      requestId: "lights",
    });
    await host.drain();
    expect(await host.view()).toMatchObject({
      status: "running",
      value: {
        goal: {
          state: "paused",
          pauseCause: { kind: "failed", detail: "Goal work failed" },
        },
      },
    });
    expect(await host.commands()).toBe(1);
    expect((await host.session("garden").read()).attention).toEqual([]);

    const resumed = await host.goal.call("resume", {});
    expect((await host.session("garden").read()).attention).toEqual([]);
    expect(resumed).toMatchObject({ state: "active", pauseCause: null });
    expect(await host.commands()).toBe(2);
    await host.goal.call("pause", {});
    await host.drain();
    expect(await host.view()).toMatchObject({
      value: {
        goal: { state: "paused", pauseCause: { kind: "person", detail: null } },
      },
    });
  } finally {
    await host.dispose();
  }
});

it("does not continue a paused goal or duplicate a continuation across cold reopens", async () => {
  const store = sqliteOwner();
  const first = await openGoal({}, store);
  await first.goal.call("set", {
    objective: "Rest",
    expectedRevision: null,
    requestId: "rest",
  });
  await first.goal.call("pause", {});
  await first.close();
  for (let reopen = 0; reopen < 2; reopen += 1) {
    const next = await openGoal({}, store);
    await next.drain();
    expect(await next.commands()).toBe(1);
    expect((await next.session("garden").read()).attention).toEqual([]);
    await next.close();
  }
  const last = await openGoal({}, store);
  try {
    await last.goal.call("resume", {});
    expect(await last.commands()).toBe(2);
    await last.goal.call("pause", {});
    await last.drain();
    expect(await last.commands()).toBe(2);
  } finally {
    await last.dispose();
  }
});

it("reports an unavailable goal when the host did not roster it", async () => {
  const store = sqliteOwner();
  const host = await openAgent(store.owner, grantAll([]));
  try {
    const goal = bindSessionExtension(host.session("garden"), goalContract);
    expect(goal.view(await host.session("garden").read())).toEqual({
      status: "unavailable",
    });
    await expect(goal.call("pause", {})).rejects.toMatchObject({
      boundary: "extensions",
      cause: "unavailable",
    });
  } finally {
    await host.close();
    store.close();
  }
});

it("pauses after three tool-free continuations and human resume resets the stall", async () => {
  const host = await openGoal();
  try {
    await host.goal.call("set", {
      objective: "Do something",
      expectedRevision: null,
      requestId: "stall",
    });
    await host.drain();
    expect(await host.commands()).toBe(4);
    await expectPausedAttention(
      host,
      "Goal paused: Do something (Stalled: no progress for 3 turns)",
      "goal-stalled",
    );
    expect(await host.view()).toMatchObject({
      value: {
        goal: {
          state: "paused",
          pauseCause: {
            kind: "stalled",
            detail: "Stalled: no progress for 3 turns",
          },
        },
      },
    });
    await host.goal.call("resume", {});
    await host.drain();
    expect(await host.commands()).toBe(7);
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "paused" } },
    });
  } finally {
    await host.dispose();
  }
});

it("completes a stalled goal from its own Agent's later command", async () => {
  const attempts: string[] = [];
  const host = await openGoal({
    tools: {
      modules: [],
      sources: [],
      sandbox: fromTypedSandbox({
        execute: async (request: SandboxRequest) => {
          const update = request.bindings.goal?.update_goal;
          if (update === undefined) throw new Error("goal tools are missing");
          try {
            const result = await update({
              status: "complete",
              reason: "Verified every requirement",
            });
            attempts.push(JSON.stringify(result));
            return result;
          } catch (error) {
            attempts.push(
              error instanceof Error ? error.message : String(error),
            );
            throw error;
          }
        },
      }),
    },
    model: scriptedModel([
      fauxAssistantMessage("first reply"),
      fauxAssistantMessage("waiting"),
      fauxAssistantMessage("waiting"),
      fauxAssistantMessage("waiting"),
      fauxAssistantMessage(fauxToolCall("execute", { code: "finish" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "Finish the fern",
      expectedRevision: null,
      requestId: "stalled-first-command",
    });
    await host.drain();
    await expectPausedAttention(
      host,
      "Goal paused: Finish the fern (Stalled: no progress for 3 turns)",
      "goal-stalled",
    );
    await Effect.runPromise(
      host.agent.session("garden").send("Finished; close your goal", {
        delivery: "followUp",
        requestId: "later-command",
      }),
    );
    await host.drain();
    expect(attempts).toEqual([
      JSON.stringify({
        objective: "Finish the fern",
        state: "complete",
        reason: "Verified every requirement",
      }),
    ]);
    expect(await host.view()).toMatchObject({
      value: {
        goal: null,
        ended: [{ outcome: "achieved", reason: "Verified every requirement" }],
      },
    });
  } finally {
    await host.dispose();
  }
});

/** A sandbox whose every execute sends one update_goal and records the outcome. */
function updateEveryExecute(
  input: GoalToolInput,
  outcomes: string[],
): NonNullable<NonNullable<Parameters<typeof openGoal>[0]>["tools"]> {
  return {
    modules: [],
    sources: [],
    sandbox: fromTypedSandbox({
      execute: async (request: SandboxRequest) => {
        const update = request.bindings.goal?.update_goal;
        if (update === undefined) throw new Error("goal tools are missing");
        try {
          const result = await update(input);
          outcomes.push(JSON.stringify(result));
          return result;
        } catch (error) {
          outcomes.push(error instanceof Error ? error.message : String(error));
          throw error;
        }
      },
    }),
  };
}

it("lets an Agent resume its own stalled goal, which admits the next goal turn", async () => {
  const outcomes: string[] = [];
  const host = await openGoal({
    tools: updateEveryExecute(
      { status: "resume", reason: "The builder reported back" },
      outcomes,
    ),
    model: scriptedModel([
      fauxAssistantMessage("first reply"),
      ...Array.from({ length: 3 }, () => fauxAssistantMessage("waiting")),
      fauxAssistantMessage(fauxToolCall("execute", { code: "resume" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("resumed"),
      ...Array.from({ length: 3 }, () => fauxAssistantMessage("waiting")),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "Integrate the lanes",
      expectedRevision: null,
      requestId: "self-resume",
    });
    await host.drain();
    expect(await host.commands()).toBe(4);
    await expectPausedAttention(
      host,
      "Goal paused: Integrate the lanes (Stalled: no progress for 3 turns)",
      "goal-stalled",
    );
    await Effect.runPromise(
      host.agent.session("garden").send("Builder: READY", {
        delivery: "followUp",
        requestId: "builder-ready",
      }),
    );
    await host.drain();
    expect(outcomes).toEqual([
      JSON.stringify({
        objective: "Integrate the lanes",
        state: "active",
        reason: "The builder reported back",
      }),
    ]);
    // The resumed goal ran three more goal turns of its own, then the
    // ordinary stall guard paused it again.
    expect(await host.commands()).toBe(8);
    await expectPausedAttention(
      host,
      "Goal paused: Integrate the lanes (Stalled: no progress for 3 turns)",
      "goal-stalled",
    );
  } finally {
    await host.dispose();
  }
});

it("refuses an Agent's resume of a goal a person paused", async () => {
  const outcomes: string[] = [];
  const host = await openGoal({
    tools: updateEveryExecute(
      { status: "resume", reason: "I want to keep going" },
      outcomes,
    ),
    model: scriptedModel([
      fauxAssistantMessage("first reply"),
      fauxAssistantMessage(fauxToolCall("execute", { code: "resume" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("still paused"),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "Hold for review",
      expectedRevision: null,
      requestId: "person-held",
    });
    await host.goal.call("pause", {});
    await host.drain();
    await Effect.runPromise(
      host.agent.session("garden").send("Please continue", {
        delivery: "followUp",
        requestId: "continue-please",
      }),
    );
    await host.drain();
    expect(outcomes).toEqual([
      "A person paused or stopped this goal; only complete is available to you",
    ]);
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "paused", pauseCause: { kind: "person" } } },
    });
  } finally {
    await host.dispose();
  }
});

it("rechecks a waiting goal on its timer and continues once the child command settles", async () => {
  const startAt = Date.parse("2026-10-26T12:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(startAt);
  let live = true;
  const subagents: SubagentSource = {
    hasLiveChildCommand: () => live,
    read: () => Promise.resolve({ agents: [], more: 0 }),
    open: () => Promise.reject(new Error("No child read in settlement")),
  };
  const host = await openGoal({}, sqliteOwner(), subagents);
  try {
    await host.goal.call("set", {
      objective: "Land the builder's work",
      expectedRevision: null,
      requestId: "timer-wait",
    });
    await host.drain();
    expect(await host.commands()).toBe(1);
    expect(await host.pendingWork()).toEqual({
      pending: false,
      queued: false,
      nextWakeAt: startAt + 60_000,
    });
    // Still live at the first check: the goal keeps waiting and re-arms.
    vi.setSystemTime(startAt + 60_000);
    await host.drain();
    expect(await host.commands()).toBe(1);
    expect((await host.session("garden").read()).attention).toEqual([
      expect.objectContaining({ kind: "goal-waiting" }),
    ]);
    // The child settled without mailing back: the next check continues.
    live = false;
    vi.setSystemTime(startAt + 120_000);
    await host.drain();
    expect(await host.commands()).toBe(4);
    await expectPausedAttention(
      host,
      "Goal paused: Land the builder's work (Stalled: no progress for 3 turns)",
      "goal-stalled",
    );
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it("keeps a waiting goal active when its timer reaches an archived Agent, then continues after restore", async () => {
  const startAt = Date.parse("2026-10-26T12:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(startAt);
  let archived = false;
  let live = true;
  const subagents: SubagentSource = {
    hasLiveChildCommand: () => live,
    read: () => Promise.resolve({ agents: [], more: 0 }),
    open: () => Promise.reject(new Error("No child read in settlement")),
  };
  const host = await openGoal(
    {
      admission: {
        assertOpen: () => {
          if (archived)
            throw new ShiitakeError(
              "contract",
              "archived",
              "Agent is archived",
            );
        },
      },
    },
    sqliteOwner(),
    subagents,
  );
  try {
    await host.goal.call("set", {
      objective: "Finish the child's work",
      expectedRevision: null,
      requestId: "archived-wait",
    });
    await host.drain();
    expect(await host.commands()).toBe(1);
    live = false;
    archived = true;
    vi.setSystemTime(startAt + 60_000);
    await host.drain();
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "active", pauseCause: null } },
    });
    expect(await host.commands()).toBe(1);
    expect(await host.pendingWork()).toEqual({
      pending: false,
      queued: false,
      nextWakeAt: startAt + 120_000,
    });
    archived = false;
    vi.setSystemTime(startAt + 120_000);
    await host.drain();
    expect(await host.commands()).toBeGreaterThan(1);
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it("rejects an old run's update after a goal is replaced", async () => {
  let entered = false;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const rejected: string[] = [];
  const host = await openGoal({
    tools: {
      modules: [],
      sources: [],
      sandbox: fromTypedSandbox({
        execute: async (request: SandboxRequest) => {
          const update = request.bindings.goal?.update_goal;
          if (update === undefined) throw new Error("goal tools are missing");
          entered = true;
          await held;
          try {
            return await update({ status: "complete", reason: "Old run" });
          } catch (error) {
            rejected.push(
              error instanceof Error ? error.message : String(error),
            );
            throw error;
          }
        },
      }),
    },
    model: scriptedModel([
      fauxAssistantMessage("starting"),
      fauxAssistantMessage(fauxToolCall("execute", { code: "finish" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("old result"),
      fauxAssistantMessage("new result"),
    ]),
  });
  let running: Promise<void> | undefined;
  try {
    const first = await host.goal.call("set", {
      objective: "First task",
      expectedRevision: null,
      requestId: "first-task",
    });
    await host.reconcile();
    running = host.reconcile();
    await expect.poll(() => entered).toBe(true);
    await host.goal.call("set", {
      objective: "New task",
      expectedRevision: first.goal.revision,
      requestId: "replacement-task",
    });
    release();
    await running;
    expect(rejected).toEqual(["Session goal work guard is stale"]);
    expect(await host.view()).toMatchObject({
      value: { goal: { objective: "New task" } },
    });
  } finally {
    release();
    await running;
    await host.dispose();
  }
});

it("waits visibly only for live child commands and resumes the ordinary stall guard after settlement", async () => {
  let live = true;
  const subagents: SubagentSource = {
    hasLiveChildCommand: () => live,
    read: () =>
      Promise.resolve({
        agents: [{ agentId: "child", name: "Child", sessionId: "child-work" }],
        more: 0,
      }),
    open: () =>
      Promise.reject(
        new Error("Progress lookup must not cross the settlement transaction"),
      ),
  };
  const host = await openGoal({}, sqliteOwner(), subagents);
  try {
    await host.goal.call("set", {
      objective: "Review the child work",
      expectedRevision: null,
      requestId: "delegated-goal",
    });
    await host.drain();
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "active" } },
    });
    expect(await host.commands()).toBe(1);
    expect((await host.session("garden").read()).attention).toEqual([
      expect.objectContaining({ kind: "goal-waiting", inbox: false }),
    ]);
    live = false;
    await Effect.runPromise(
      host.agent.session("garden").send("Child has reported progress", {
        requestId: "child-progress",
        delivery: "followUp",
      }),
    );
    await host.drain();
    expect(await host.commands()).toBe(5);
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "paused" } },
    });
    await expectPausedAttention(
      host,
      "Goal paused: Review the child work (Stalled: no progress for 3 turns)",
      "goal-stalled",
    );
  } finally {
    await host.dispose();
  }
});

it("a polling goal turn with a live child waits and admits no continuation", async () => {
  const subagents: SubagentSource = {
    hasLiveChildCommand: () => true,
    read: () => Promise.resolve({ agents: [], more: 0 }),
    open: () =>
      Promise.reject(new Error("No child read belongs in settlement")),
  };
  const host = await openGoal(
    {
      tools: {
        modules: [],
        sources: [],
        sandbox: fromTypedSandbox({
          execute: () => Promise.resolve({ content: [] }),
        }),
      },
      model: scriptedModel([
        fauxAssistantMessage(fauxToolCall("execute", { code: "poll" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Child still working"),
      ]),
    },
    sqliteOwner(),
    subagents,
  );
  try {
    await host.goal.call("set", {
      objective: "Land parent work",
      expectedRevision: null,
      requestId: "parent-polling",
    });
    await host.reconcile();
    expect(await host.commands()).toBe(1);
    expect((await host.session("garden").read()).attention).toEqual([
      expect.objectContaining({ kind: "goal-waiting" }),
    ]);
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "active" } },
    });
  } finally {
    await host.dispose();
  }
});

it("lets an Agent clear its own stalled goal with a reason; a person's clear records none", async () => {
  const cleared: unknown[] = [];
  const host = await openGoal({
    tools: {
      modules: [],
      sources: [],
      sandbox: fromTypedSandbox({
        execute: async (request: SandboxRequest) => {
          const update = request.bindings.goal?.update_goal;
          if (update === undefined) throw new Error("goal tools are missing");
          const result = await update({
            status: "clear",
            reason: "The lane landed elsewhere",
          });
          cleared.push(result);
          return result;
        },
      }),
    },
    model: scriptedModel([
      ...Array.from({ length: 4 }, () => fauxAssistantMessage("waiting")),
      fauxAssistantMessage(fauxToolCall("execute", { code: "clear" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("cleared"),
      ...Array.from({ length: 4 }, () => fauxAssistantMessage("waiting")),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "First child task",
      expectedRevision: null,
      requestId: "first-child-task",
    });
    await host.drain();
    await Effect.runPromise(
      host.agent.session("garden").send("Clear the paused goal", {
        requestId: "child-clear-command",
        delivery: "followUp",
      }),
    );
    await host.drain();
    expect(cleared).toEqual([
      {
        objective: "First child task",
        state: "cleared",
        reason: "The lane landed elsewhere",
      },
    ]);
    expect(await host.view()).toMatchObject({
      value: {
        goal: null,
        ended: [{ outcome: "cleared", reason: "The lane landed elsewhere" }],
      },
    });
    // The Session control is the person's command, not the child's model tool.
    await host.goal.call("set", {
      objective: "Second child task",
      expectedRevision: null,
      requestId: "second-child-task",
    });
    await host.drain();
    await expectPausedAttention(
      host,
      "Goal paused: Second child task (Stalled: no progress for 3 turns)",
      "goal-stalled",
    );
    await host.goal.call("clear", {});
    expect(await host.view()).toMatchObject({
      value: {
        goal: null,
        ended: [
          { outcome: "cleared", reason: "The lane landed elsewhere" },
          { outcome: "cleared", reason: null },
        ],
      },
    });
  } finally {
    await host.dispose();
  }
});

it("refuses a model's clear on an active person-set goal", async () => {
  const errors: string[] = [];
  const host = await openGoal({
    tools: {
      modules: [],
      sources: [],
      sandbox: fromTypedSandbox({
        execute: async (request: SandboxRequest) => {
          try {
            await request.bindings.goal?.update_goal?.({
              status: "clear",
              reason: "Giving up",
            });
          } catch (cause) {
            errors.push(cause instanceof Error ? cause.message : String(cause));
          }
          return { content: [] };
        },
      }),
    },
    model: scriptedModel([
      fauxAssistantMessage(fauxToolCall("execute", { code: "clear" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("I cannot clear an active goal"),
      ...Array.from({ length: 3 }, () => fauxAssistantMessage("waiting")),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "Keep tending",
      expectedRevision: null,
      requestId: "live-goal",
    });
    await host.drain();
    expect(errors).toEqual(["Only a paused Session goal can be cleared"]);
    expect(await host.view()).toMatchObject({
      value: { ended: [], goal: { objective: "Keep tending" } },
    });
  } finally {
    await host.dispose();
  }
});

it("keeps a person's pause human-held and distinguishes an absent goal for model updates", async () => {
  const errors: string[] = [];
  const host = await openGoal({
    tools: {
      modules: [],
      sources: [],
      sandbox: fromTypedSandbox({
        execute: async (request: SandboxRequest) => {
          try {
            await request.bindings.goal?.update_goal?.({
              status: "blocked",
              reason: "External blocker",
            });
          } catch (cause) {
            errors.push(cause instanceof Error ? cause.message : String(cause));
          }
          return { content: [] };
        },
      }),
    },
    model: scriptedModel([
      fauxAssistantMessage(fauxToolCall("execute", { code: "block" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Still paused"),
      fauxAssistantMessage(fauxToolCall("execute", { code: "block" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("No goal"),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "Wait",
      expectedRevision: null,
      requestId: "diagnostic-goal",
    });
    await host.goal.call("pause", {});
    await host.drain();
    await host.goal.call("clear", {});
    await Effect.runPromise(
      host.agent.session("garden").send("Check the goal", {
        requestId: "diagnostic-follow-up",
        delivery: "followUp",
      }),
    );
    await host.drain();
    expect(errors).toEqual([
      "A person paused or stopped this goal; only complete is available to you",
      "No Session goal",
    ]);
  } finally {
    await host.dispose();
  }
});

it("R3 a cleared goal is history, never current, and admits no further work", async () => {
  const host = await openGoal();
  try {
    await host.goal.call("set", {
      objective: "Rest",
      expectedRevision: null,
      requestId: "clear-me",
    });
    const before = Date.now();
    await host.goal.call("clear", {});
    await host.drain();
    const view = await host.view();
    const endedAt =
      view.status === "running" ? view.value?.ended[0]?.endedAt : undefined;
    expect(endedAt).toBeGreaterThanOrEqual(before);
    expect(view).toEqual({
      status: "running",
      value: {
        goal: null,
        ended: [
          {
            sequence: 1,
            objective: "Rest",
            outcome: "cleared",
            reason: null,
            endedAt,
            afterSequence: 0,
          },
        ],
        omitted: 0,
      },
    });
    expect(await host.commands()).toBe(1);
  } finally {
    await host.dispose();
  }
});

it("points at goal tools through a bounded prompt line on every ordinary run", async () => {
  const prompts: string[] = [];
  const faux = fauxModel([]);
  faux.setResponses([fauxAssistantMessage("done")]);
  const host = await openGoal({
    model: {
      acquire: () =>
        Effect.succeed({
          retryable: () => false,
          model: faux.model,
          release: Effect.void,
          stream: (model, context, options) => {
            const system = context.messages[0];
            if (system?.role !== "system")
              throw new Error("Missing system prompt");
            prompts.push(getSystemMessageText(system));
            return faux.stream(model, context, options);
          },
        }),
    },
  });
  try {
    await Effect.runPromise(
      host.agent
        .session("garden")
        .send("hello", { requestId: "guide", delivery: "followUp" }),
    );
    await host.drain();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("forage.describe({path:'goal'})");
    expect(prompts[0]).not.toContain("You may start a goal yourself");
    expect(prompts[0]?.length).toBeLessThan(1_200);
  } finally {
    await host.dispose();
  }
});

it("keeps a deleted Session absent when its retained goal is resumed", async () => {
  const host = await openGoal();
  try {
    await host.goal.call("set", {
      objective: "Finish the garden",
      requestId: "deleted-goal",
      expectedRevision: null,
    });
    await host.drain();
    expect(await host.view()).toMatchObject({
      status: "running",
      value: { goal: { state: "paused" } },
    });
    expect(await Effect.runPromise(host.agent.deleteSession("garden"))).toBe(
      true,
    );
    const resumed = await host.goal.call("resume", {});
    expect(resumed).toMatchObject({
      state: "paused",
    });
    expect(resumed.pauseCause).toMatchObject({ kind: "failed" });
    expect(resumed.pauseCause?.detail).toContain("unavailable");
    expect(
      (await Effect.runPromise(host.agent.listSessions())).sessions,
    ).toEqual([]);
    expect(
      (await host.extensions.list()).find(({ id }) => id === goalContract.id)
        ?.status,
    ).toBe("running");
  } finally {
    await host.dispose();
  }
});

it("R1 Esc pauses the goal: aborted goal work never stays active, and an unrelated message does not restart it", async () => {
  const held = heldModel([fauxAssistantMessage("Pizza sounds good.")]);
  const host = await openGoal({ model: held.model });
  let running: Promise<void> | undefined;
  try {
    await host.goal.call("set", {
      objective: "Tidy the menus",
      expectedRevision: null,
      requestId: "esc-goal",
    });
    running = host.reconcile();
    await held.waitForStart(running);
    await Effect.runPromise(host.agent.session("garden").abort);
    held.release();
    await running;
    await host.drain();
    expect(await host.view()).toMatchObject({
      status: "running",
      value: {
        goal: {
          state: "paused",
          pauseCause: { kind: "cancelled", detail: "Stopped" },
        },
      },
    });
    await Effect.runPromise(
      host.agent.session("garden").send("what should we eat for lunch?", {
        requestId: "lunch",
        delivery: "followUp",
      }),
    );
    await host.drain();
    // The lunch answer settles; the paused goal sends no hidden goal turn.
    expect(await host.commands()).toBe(2);
    expect((await host.session("garden").read()).attention).toEqual([]);
    expect(await host.view()).toMatchObject({
      value: {
        goal: {
          state: "paused",
          pauseCause: { kind: "cancelled", detail: "Stopped" },
        },
      },
    });
  } finally {
    held.release();
    await running;
    await host.dispose();
  }
});

/**
 * The store exactly as committed when the runtime is lost mid goal turn, as a
 * Hub deploy, a Durable Object eviction or a Local service restart leaves it.
 */
async function storeLostMidGoalTurn(directory: string) {
  const path = join(directory, "owner.sqlite");
  const held = heldModel();
  const store = sqliteOwner();
  const first = await openGoal({ model: held.model }, store);
  let running: Promise<void> | undefined;
  try {
    await first.goal.call("set", {
      objective: "Tidy the menus",
      expectedRevision: null,
      requestId: "closed-goal",
    });
    running = first.reconcile();
    await held.waitForStart(running);
    store.copyTo(path);
  } finally {
    await Effect.runPromise(first.agent.session("garden").abort);
    held.release();
    await running;
    await first.dispose();
  }
  return path;
}

it("R1 restart: when the interrupted goal turn auto-resumes, the goal stays live ('Pursuing goal since…')", async () => {
  const directory = mkdtempSync(join(tmpdir(), "goal-restart-"));
  const path = await storeLostMidGoalTurn(directory);
  // The resumed turn finishes; the goal's next turn then waits.
  const next = heldModel([], [fauxAssistantMessage("Resumed the menus.")]);
  const reopened = await openGoal({ model: next.model }, sqliteOwner(path));
  let running: Promise<void> | undefined;
  try {
    running = reopened.drain();
    await next.waitForStart(running);
    expect(await reopened.view()).toMatchObject({
      status: "running",
      value: { goal: { state: "active", pauseCause: null } },
    });
    const snapshot = await reopened.session("garden").read();
    // R6: reopening asks nothing.
    expect(snapshot.attention).toEqual([]);
    // The set prompt resumed, then Goal admitted its next turn.
    expect(await reopened.commands()).toBe(2);
    await reopened.goal.call("pause", {});
  } finally {
    next.release();
    await running;
    await reopened.dispose();
    rmSync(directory, { recursive: true });
  }
});

it("R1 restart: when the interrupted goal turn cannot resume, the goal pauses with a plain reason", async () => {
  const directory = mkdtempSync(join(tmpdir(), "goal-restart-"));
  const path = await storeLostMidGoalTurn(directory);
  const reopened = await openGoal(
    {
      model: {
        acquire: () => Effect.die(new Error("model unavailable after restart")),
      },
    },
    sqliteOwner(path),
  );
  try {
    await reopened.drain();
    expect(await reopened.view()).toMatchObject({
      status: "running",
      value: {
        goal: {
          state: "paused",
          pauseCause: { kind: "failed", detail: "Goal work failed" },
        },
      },
    });
    expect((await reopened.session("garden").read()).attention).toEqual([]);
    expect(await reopened.commands()).toBe(1);
  } finally {
    await reopened.dispose();
    rmSync(directory, { recursive: true });
  }
});

it("R4 a blocked goal pauses with its reason and resumes like any paused goal", async () => {
  const host = await openGoal({
    tools: terminalTools("No access to the release repo"),
    model: scriptedModel([
      fauxAssistantMessage(fauxToolCall("execute", { code: "block" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("I am blocked on repo access."),
      fauxAssistantMessage("Access arrived; continuing."),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "Write the release notes",
      expectedRevision: null,
      requestId: "blocked-goal",
    });
    await host.drain();
    expect(await host.view()).toMatchObject({
      value: {
        goal: {
          state: "paused",
          pauseCause: {
            kind: "blocked",
            detail: "No access to the release repo",
          },
        },
        ended: [],
      },
    });
    await expectPausedAttention(
      host,
      "Goal paused: Write the release notes (No access to the release repo)",
      "goal-blocked",
    );
    expect(await host.goal.call("pause", {})).toMatchObject({
      state: "paused",
      pauseCause: { kind: "person", detail: null },
    });
    expect((await host.session("garden").read()).attention).toEqual([]);
    expect(await host.goal.call("resume", {})).toMatchObject({
      state: "active",
      pauseCause: null,
    });
    expect((await host.session("garden").read()).attention).toEqual([]);
    expect(await host.commands()).toBe(2);
    await host.goal.call("pause", {});
    await host.drain();
  } finally {
    await host.dispose();
  }
});

it("R7 the replace prompt appears only for a live or paused goal, never for a finished one", async () => {
  const host = await openGoal();
  const set = (objective: string, requestId: string) =>
    host.goal.call("goal", { action: "set", objective, requestId });
  try {
    expect(await set("Tidy the menus", "first")).toEqual({ type: "done" });
    expect(await set("Write the release notes", "while-live")).toMatchObject({
      type: "prompt",
      prompt: {
        type: "confirmation",
        message: "Replace the live goal?",
        destructive: true,
        facts: [
          { label: "Current", value: "Tidy the menus" },
          { label: "New", value: "Write the release notes" },
        ],
      },
    });
    await host.goal.call("pause", {});
    expect(await set("Write the release notes", "while-paused")).toMatchObject({
      type: "prompt",
      prompt: {
        type: "confirmation",
        message: "Replace the paused goal?",
        destructive: true,
      },
    });
    // Clearing finishes the goal; the next goal starts without asking.
    expect(await host.goal.call("goal", { action: "clear" })).toEqual({
      type: "done",
    });
    expect(await set("Plan the next sprint", "after-clear")).toEqual({
      type: "done",
    });
    await host.goal.call("pause", {});
    await host.drain();
  } finally {
    await host.dispose();
  }
});

it("R7 an achieved goal never asks to be replaced", async () => {
  const host = await openGoal({
    tools: terminalTools("Menus are tidy"),
    model: scriptedModel([
      fauxAssistantMessage(fauxToolCall("execute", { code: "complete" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("The menus are tidy."),
      fauxAssistantMessage("Starting the notes."),
    ]),
  });
  try {
    await host.goal.call("goal", {
      action: "set",
      objective: "Tidy the menus",
      requestId: "achieve",
    });
    await host.drain();
    expect(await host.view()).toMatchObject({
      value: { goal: null, ended: [{ outcome: "achieved" }] },
    });
    expect(
      await host.goal.call("goal", {
        action: "set",
        objective: "Write the release notes",
        requestId: "next",
      }),
    ).toEqual({ type: "done" });
    await host.goal.call("pause", {});
    await host.drain();
  } finally {
    await host.dispose();
  }
});

it("replacing a goal records the old one as cleared history", async () => {
  const host = await openGoal();
  try {
    const first = await host.goal.call("set", {
      objective: "Tidy the menus",
      expectedRevision: null,
      requestId: "old",
    });
    await host.goal.call("set", {
      objective: "Write the release notes",
      expectedRevision: first.goal.revision,
      requestId: "new",
    });
    expect(await host.view()).toMatchObject({
      value: {
        goal: { objective: "Write the release notes", state: "active" },
        ended: [
          { sequence: 1, objective: "Tidy the menus", outcome: "cleared" },
        ],
      },
    });
    await host.goal.call("pause", {});
    await host.drain();
  } finally {
    await host.dispose();
  }
});

it("R1 Esc on a person's turn while the goal waits for it pauses the goal, never 'Pursuing' forever", async () => {
  // The goal's turn settles while the person's message is queued, so Goal
  // waits for the Session to go idle; the person then stops their own turn.
  const held = heldModel([], [fauxAssistantMessage("Goal work done.")]);
  const host = await openGoal({ model: held.model });
  let running: Promise<void> | undefined;
  try {
    await host.goal.call("set", {
      objective: "Tidy the menus",
      expectedRevision: null,
      requestId: "waiting-goal",
    });
    await Effect.runPromise(
      host.agent.session("garden").send("A question of my own", {
        requestId: "person",
        delivery: "followUp",
      }),
    );
    running = host.drain();
    await held.waitForStart(running);
    await Effect.runPromise(host.agent.session("garden").abort);
    held.release();
    await running;
    expect(await host.view()).toMatchObject({
      value: {
        goal: {
          state: "paused",
          pauseCause: { kind: "cancelled", detail: "Stopped" },
        },
      },
    });
    expect(await host.commands()).toBe(2);
  } finally {
    held.release();
    await running;
    await host.dispose();
  }
});

it("R1 a failed turn with no extension origin pauses the goal without assuming a human sender or starting new work", async () => {
  let call = 0;
  const faux = fauxModel([]);
  faux.setResponses([
    fauxAssistantMessage("Goal work done."),
    fauxAssistantMessage("Next goal turn."),
  ]);
  const host = await openGoal({
    model: {
      acquire: () =>
        Effect.suspend(() => {
          call += 1;
          // The person's turn (the second run) cannot reach its model.
          if (call === 2) return Effect.die(new Error("model unavailable"));
          return Effect.succeed({
            retryable: () => false,
            model: faux.model,
            stream: faux.stream,
            release: Effect.void,
          });
        }),
    },
  });
  try {
    await host.goal.call("set", {
      objective: "Tidy the menus",
      expectedRevision: null,
      requestId: "waiting-goal-failed",
    });
    await Effect.runPromise(
      host.agent.session("garden").send("A question of my own", {
        requestId: "person-failed",
        delivery: "followUp",
      }),
    );
    await host.reconcile();
    await host.reconcile();
    await host.drain();
    expect(await host.view()).toMatchObject({
      value: {
        goal: {
          state: "paused",
          pauseCause: { kind: "failed", detail: "The last turn failed" },
        },
      },
    });
    // No goal turn started after the failure.
    expect(await host.commands()).toBe(2);
    expect((await host.session("garden").read()).attention).toEqual([]);
  } finally {
    await host.dispose();
  }
});

it("R1 restart keeps a pending 'complete': the resumed turn finishes and the goal is achieved", async () => {
  const directory = mkdtempSync(join(tmpdir(), "goal-restart-"));
  const path = join(directory, "owner.sqlite");
  const held = heldModel(
    [],
    [
      fauxAssistantMessage(fauxToolCall("execute", { code: "complete" }), {
        stopReason: "toolUse",
      }),
    ],
  );
  const store = sqliteOwner();
  const first = await openGoal(
    { tools: terminalTools("Menus are tidy"), model: held.model },
    store,
  );
  let running: Promise<void> | undefined;
  try {
    await first.goal.call("set", {
      objective: "Tidy the menus",
      expectedRevision: null,
      requestId: "pending-complete",
    });
    running = first.reconcile();
    // The model already asked to complete; its final reply is in flight.
    await held.waitForStart(running);
    store.copyTo(path);
  } finally {
    await Effect.runPromise(first.agent.session("garden").abort);
    held.release();
    await running;
    await first.dispose();
  }
  const reopened = await openGoal(
    {
      tools: terminalTools("Menus are tidy"),
      model: scriptedModel([fauxAssistantMessage("The menus are tidy.")]),
    },
    sqliteOwner(path),
  );
  try {
    await reopened.drain();
    expect(await reopened.view()).toMatchObject({
      value: {
        goal: null,
        ended: [
          {
            objective: "Tidy the menus",
            outcome: "achieved",
            reason: "Menus are tidy",
          },
        ],
      },
    });
  } finally {
    await reopened.dispose();
    rmSync(directory, { recursive: true });
  }
});

it("R1 restart: the resumed turn may still report the goal complete", async () => {
  const directory = mkdtempSync(join(tmpdir(), "goal-restart-"));
  const path = await storeLostMidGoalTurn(directory);
  const reopened = await openGoal(
    {
      tools: terminalTools("Menus are tidy"),
      model: scriptedModel([
        fauxAssistantMessage(fauxToolCall("execute", { code: "complete" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("The menus are tidy."),
      ]),
    },
    sqliteOwner(path),
  );
  try {
    await reopened.drain();
    expect(await reopened.view()).toMatchObject({
      value: {
        goal: null,
        ended: [{ outcome: "achieved", reason: "Menus are tidy" }],
      },
    });
  } finally {
    await reopened.dispose();
    rmSync(directory, { recursive: true });
  }
});

it("the menu's Clear asks first and Keep leaves the goal in place", async () => {
  const host = await openGoal();
  try {
    await host.goal.call("goal", {
      action: "set",
      objective: "Tidy the menus",
      requestId: "first",
    });
    await host.goal.call("pause", {});
    expect(await host.goal.call("goal", { action: "clear-ask" })).toMatchObject(
      {
        type: "prompt",
        prompt: { type: "confirmation", destructive: true },
      },
    );
    expect(
      await host.goal.call("goal", { action: "clear", confirmed: false }),
    ).toMatchObject({ type: "done" });
    expect(await host.view()).toMatchObject({
      value: {
        goal: { objective: "Tidy the menus", state: "paused" },
        ended: [],
      },
    });
    expect(
      await host.goal.call("goal", { action: "clear", confirmed: true }),
    ).toEqual({ type: "done" });
    expect(await host.view()).toMatchObject({ value: { goal: null } });
  } finally {
    await host.dispose();
  }
});

it("the menu's Replace asks for the new goal and then asks a destructive confirmation", async () => {
  const host = await openGoal();
  try {
    await host.goal.call("goal", {
      action: "set",
      objective: "Tidy the menus",
      requestId: "first",
    });
    await host.goal.call("pause", {});
    const objective = await host.goal.call("goal", { action: "replace" });
    expect(objective).toMatchObject({
      type: "prompt",
      prompt: { type: "text" },
      next: { answer: "objective" },
    });
    if (objective.type !== "prompt") throw new Error("expected a prompt");
    expect(objective.next.arguments).not.toHaveProperty("confirmed");
    expect(
      await host.goal.call("goal", {
        ...objective.next.arguments,
        objective: "Write the release notes",
      }),
    ).toMatchObject({
      type: "prompt",
      prompt: {
        type: "confirmation",
        message: "Replace the paused goal?",
        destructive: true,
      },
      next: { answer: "confirmed" },
    });
    expect(await host.view()).toMatchObject({
      value: { goal: { objective: "Tidy the menus", state: "paused" } },
    });
  } finally {
    await host.dispose();
  }
});

/** A sandbox that runs each `execute` code as one goal tool call. */
function goalCaller(
  script: Readonly<Record<string, readonly [string, GoalToolInput]>>,
  results: unknown[] = [],
) {
  return {
    modules: [],
    sources: [],
    sandbox: fromTypedSandbox({
      execute: async (request: SandboxRequest) => {
        const step = script[request.code];
        const goal = request.bindings.goal;
        if (step === undefined || goal === undefined)
          throw new Error("goal tools are missing");
        const operation = goal[step[0]];
        if (operation === undefined) throw new Error(`missing ${step[0]}`);
        const result = await operation(step[1]);
        results.push(result);
        return result;
      },
    }),
  };
}

const callExecute = (code: string) =>
  fauxAssistantMessage(fauxToolCall("execute", { code }), {
    stopReason: "toolUse",
  });

const idleChild = (live: () => boolean): SubagentSource => ({
  hasLiveChildCommand: live,
  read: () => Promise.resolve({ agents: [], more: 0 }),
  open: () => Promise.reject(new Error("No child read belongs in settlement")),
});

it("goal.wait suppresses continuation and stall until another run settles", async () => {
  const results: unknown[] = [];
  const host = await openGoal({
    tools: goalCaller(
      {
        wait: ["wait", { reason: "train 682", fallbackMinutes: 20 }],
      },
      results,
    ),
    model: scriptedModel([
      callExecute("wait"),
      fauxAssistantMessage("Waiting on the train"),
      fauxAssistantMessage("A reply arrived"),
      callExecute("wait"),
      fauxAssistantMessage("Still waiting"),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "Land the train",
      expectedRevision: null,
      requestId: "wait-goal",
    });
    await host.drain();
    expect(results).toEqual([
      {
        objective: "Land the train",
        state: "active",
        reason: "train 682",
        fallbackMinutes: 20,
      },
    ]);
    // One turn, no goal continuation, no stall, and the reason is shown.
    expect(await host.commands()).toBe(1);
    expect((await host.session("garden").read()).attention).toEqual([
      expect.objectContaining({
        kind: "goal-waiting",
        summary: "Waiting: train 682",
      }),
    ]);
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "active", pauseCause: null } },
    });
    // The next settled run (a reply, a person) wakes it: exactly one goal turn.
    await Effect.runPromise(
      host.agent.session("garden").send("The train landed", {
        requestId: "reply-1",
        delivery: "followUp",
      }),
    );
    await host.drain();
    expect(await host.commands()).toBe(3);
    expect((await host.session("garden").read()).attention).toEqual([
      expect.objectContaining({ kind: "goal-waiting" }),
    ]);
  } finally {
    await host.dispose();
  }
});

/** A goal that asks to wait five minutes, with the clock in the test's hand. */
async function openWaitingGoal(script: readonly FauxResponse[]) {
  const startAt = Date.parse("2026-10-27T12:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(startAt);
  const results: { fallbackMinutes: number }[] = [];
  const host = await openGoal({
    tools: goalCaller(
      { wait: ["wait", { reason: "main", fallbackMinutes: 5 }] },
      results,
    ),
    model: scriptedModel(script),
  });
  await host.goal.call("set", {
    objective: "Land main",
    expectedRevision: null,
    requestId: "quiet-goal",
  });
  await host.drain();
  return {
    ...host,
    asked: () => results.map(({ fallbackMinutes }) => fallbackMinutes),
    expire: async () => {
      const { nextWakeAt } = await host.pendingWork();
      if (nextWakeAt === null) throw new Error("No wait is armed");
      vi.setSystemTime(nextWakeAt);
      await host.drain();
    },
    say: async (text: string, input: "person" | "host") => {
      await Effect.runPromise(
        host.agent
          .withMeta(undefined, input)
          .session("garden")
          .send(text, { requestId: text, delivery: "followUp" }),
      );
      await host.drain();
    },
    dispose: async () => {
      await host.dispose();
      vi.useRealTimers();
    },
  };
}

const waitTurns = (turns: number) =>
  Array.from({ length: turns }, () => [
    callExecute("wait"),
    fauxAssistantMessage("Waiting on main"),
  ]).flat();

it("doubles a wait that runs out, up to an hour, until a person speaks", async () => {
  const host = await openWaitingGoal([
    ...waitTurns(6),
    fauxAssistantMessage("Thanks, noted"),
    ...waitTurns(2),
  ]);
  try {
    for (let turn = 0; turn < 5; turn += 1) await host.expire();
    expect(host.asked()).toEqual([5, 10, 20, 40, 60, 60]);
    await host.say("Main moved", "person");
    expect(host.asked().slice(6)).toEqual([5]);
    await host.expire();
    expect(host.asked().slice(6)).toEqual([5, 10]);
  } finally {
    await host.dispose();
  }
});

it("keeps a doubled wait across a goal turn that did not wait", async () => {
  const host = await openWaitingGoal([
    ...waitTurns(2),
    fauxAssistantMessage("Looked at main"),
    ...waitTurns(1),
  ]);
  try {
    await host.expire();
    await host.expire();
    expect(host.asked()).toEqual([5, 10, 20]);
  } finally {
    await host.dispose();
  }
});

it("keeps a doubled wait across a run no person sent", async () => {
  const host = await openWaitingGoal([...waitTurns(5)]);
  try {
    await host.expire();
    // The run itself waits, then wakes the goal for one more turn that waits.
    await host.say("A helper reported back", "host");
    await host.expire();
    expect(host.asked()).toEqual([5, 10, 10, 20]);
  } finally {
    await host.dispose();
  }
});

it("the fallback timer admits one goal turn", async () => {
  const startAt = Date.parse("2026-10-27T12:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(startAt);
  const host = await openGoal({
    tools: goalCaller({
      wait: ["wait", { reason: "main", fallbackMinutes: 5 }],
    }),
    model: scriptedModel([
      callExecute("wait"),
      fauxAssistantMessage("Waiting on main"),
      callExecute("wait"),
      fauxAssistantMessage("Checked main, waiting again"),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "Land main",
      expectedRevision: null,
      requestId: "fallback-goal",
    });
    await host.drain();
    expect(await host.commands()).toBe(1);
    expect(await host.pendingWork()).toEqual({
      pending: false,
      queued: false,
      nextWakeAt: startAt + 5 * 60_000,
    });
    vi.setSystemTime(startAt + 4 * 60_000);
    await host.drain();
    expect(await host.commands()).toBe(1);
    vi.setSystemTime(startAt + 5 * 60_000);
    await host.drain();
    expect(await host.commands()).toBe(2);
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "active" } },
    });
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "an open question keeps the goal waiting, including routed=%s",
  async (routed) => {
    const asker = defineExtension({
      id: ExtensionId.make("test-asker"),
      version: "1.0.0",
    })
      .state({ version: 1, migrations: {}, collections: {} })
      .define({
        attention: true,
        commands: {
          specs: {
            ask: {
              scope: "session",
              input: Schema.Struct({}),
              output: Schema.Struct({}),
            },
          },
          handlers: (ctx) => ({
            ask: ({ sessionId }: { sessionId: string }) =>
              ctx.attention
                .set(sessionId, {
                  id: "q",
                  kind: "question",
                  summary: "Which branch?",
                  since: 1,
                  waitingOn: routed
                    ? {
                        agentId: "shiitake",
                        sessionId: "parent",
                        name: "Shiitake",
                      }
                    : undefined,
                })
                .pipe(Effect.as({})),
          }),
        },
      });
    const host = await openAgent(
      sqliteOwner().owner,
      grantAll([goalExtension, asker]),
    );
    try {
      const session = host.session("garden");
      await bindSessionExtension(session, goalContract).call("set", {
        objective: "Needs an answer",
        expectedRevision: null,
        requestId: "ask-goal",
      });
      await session.extension(asker.manifest.id).call("ask", {});
      await host.drain();
      // Three tool-free goal turns would have stalled it; one waiting turn runs.
      const read = await session.read();
      expect(
        read.messages.filter(({ value }) => value.role === "user"),
      ).toHaveLength(1);
      expect(read.attention.map(({ kind }) => kind).sort()).toEqual([
        "goal-waiting",
        "question",
      ]);
    } finally {
      await host.close();
    }
  },
);

it("twenty settled replies admit at most one goal turn each", async () => {
  const subagents = idleChild(() => true);
  const host = await openGoal({}, sqliteOwner(), subagents);
  try {
    await host.goal.call("set", {
      objective: "Review eight children",
      expectedRevision: null,
      requestId: "spam-goal",
    });
    await host.drain();
    let before = await host.commands();
    for (let reply = 0; reply < 20; reply += 1) {
      await Effect.runPromise(
        host.agent.session("garden").send(`Reply ${String(reply)}`, {
          requestId: `reply-${String(reply)}`,
          delivery: "followUp",
        }),
      );
      await host.drain();
      const after = await host.commands();
      // Session reads keep a bounded window; count while it still grows.
      if (after < 33) expect(after - before).toBe(2);
      before = after;
    }
    // Twenty replies never stalled or paused the goal.
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "active" } },
    });
  } finally {
    await host.dispose();
  }
});

it("create after complete in one run replaces the goal at settlement", async () => {
  const results: unknown[] = [];
  const host = await openGoal({
    tools: goalCaller(
      {
        done: ["update_goal", { status: "complete", reason: "Lane landed" }],
        next: ["create_goal", { objective: "Second lane" }],
        wait: ["wait", { reason: "second lane builds" }],
      },
      results,
    ),
    model: scriptedModel([
      callExecute("done"),
      callExecute("next"),
      fauxAssistantMessage("Retired and replaced"),
      callExecute("wait"),
      fauxAssistantMessage("Second lane under way"),
    ]),
  });
  try {
    await host.goal.call("set", {
      objective: "First lane",
      expectedRevision: null,
      requestId: "retire-goal",
    });
    await host.drain();
    expect(results.slice(0, 2)).toEqual([
      { objective: "First lane", state: "complete", reason: "Lane landed" },
      { objective: "Second lane", state: "active" },
    ]);
    expect(await host.view()).toMatchObject({
      value: {
        goal: { objective: "Second lane", state: "active" },
        ended: [
          {
            objective: "First lane",
            outcome: "achieved",
            reason: "Lane landed",
          },
        ],
      },
    });
    // The replacement takes over: its first goal turn was admitted.
    expect(await host.commands()).toBeGreaterThanOrEqual(2);
  } finally {
    await host.dispose();
  }
});

it("a goal that adopts already-settled work starts its first goal turn, once", async () => {
  const host = await openGoal();
  try {
    const sent = await Effect.runPromise(
      host.agent.session("garden").send("Build the fern lane", {
        requestId: "lane",
        delivery: "followUp",
      }),
    );
    await host.drain();
    expect(await host.commands()).toBe(1);
    const adopt = {
      objective: "Build the fern lane",
      expectedRevision: null,
      requestId: "lane-goal",
      adoptCommandId: sent.commandId,
    };
    const first = await host.goal.call("set", adopt);
    expect(first.accepted.commandId).toBe(sent.commandId);
    // The objective is not admitted again; one goal turn starts instead.
    const read = await host.session("garden").read();
    expect(read.pending.prompts.map(({ text }) => text)).toEqual([
      "Goal turn · Build the fern lane",
    ]);
    // A retry replays: no second goal turn.
    expect(await host.goal.call("set", adopt)).toEqual(first);
    expect(await host.commands()).toBe(2);
  } finally {
    await host.dispose();
  }
});

it("keeps the extension id agents.status reads the goal slot by", () => {
  // packages/shiitake/src/agent-control.ts reads this slot for a director.
  expect(goalContract.id).toBe("botanical-session-goal");
});

it("resumes setup after a plain-text name question and waits on the actual name card", async () => {
  const store = sqliteOwner();
  const calls: string[] = [];
  const host = await openAgent(
    store.owner,
    grantAll([goalExtension, questionExtension]),
    {
      tools: {
        modules: [],
        sources: [],
        sandbox: fromTypedSandbox({
          execute: async ({ bindings, code }) => {
            calls.push(code);
            const createGoal = bindings.goal?.create_goal;
            const completeGoal = bindings.goal?.update_goal;
            const ask = bindings.question?.ask;
            if (!createGoal || !completeGoal || !ask)
              throw new Error("Missing setup tools");
            const actions = new Map([
              [
                "arm setup",
                () =>
                  createGoal({
                    objective:
                      "Finish setup: one sample, answered name card, dashboard approval and cleanup. Resume the unfinished checklist.",
                  }),
              ],
              ["sample", () => Promise.resolve({ saved: "first-image.png" })],
              [
                "name card",
                () =>
                  ask({
                    questions: [
                      {
                        id: "name",
                        header: "Name",
                        question: "Choose a name for me",
                        options: [
                          {
                            label: "Keep Shiitake",
                            description: "Keep my current name.",
                          },
                          {
                            label: "Frame",
                            description: "Use a creative name.",
                          },
                          {
                            label: "Mosaic",
                            description: "Use an art-inspired name.",
                          },
                        ],
                      },
                    ],
                  }),
              ],
              ["dashboard", () => Promise.resolve({ kind: "denied" })],
              [
                "finish setup",
                () =>
                  completeGoal({
                    status: "complete",
                    reason:
                      "Name answered Keep; dashboard declined; setup progress cleaned up.",
                  }),
              ],
            ]);
            const action = actions.get(code);
            if (!action) throw new Error("Unexpected setup action");
            return action();
          },
        }),
      },
      model: scriptedModel([
        fauxAssistantMessage(fauxToolCall("execute", { code: "arm setup" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(fauxToolCall("execute", { code: "sample" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(
          "Your image is saved. Which name would you like me to use?",
        ),
        fauxAssistantMessage(fauxToolCall("execute", { code: "name card" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(fauxToolCall("execute", { code: "dashboard" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(
          fauxToolCall("execute", { code: "finish setup" }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Setup finished."),
      ]),
    },
  );
  let running: Promise<void> | undefined;
  try {
    const session = host.session("setup");
    await Effect.runPromise(
      host.agent.session("setup").send("Make an image for my friends", {
        requestId: "maker",
        delivery: "followUp",
      }),
    );
    await host.reconcile();
    // The plain-text question produced no attention, but the existing goal
    // automatically admitted the next turn without a person sending a nudge.
    const ended = await session.read();
    expect(ended.attention).toEqual([]);
    expect(ended.pending.prompts).toHaveLength(1);
    expect(calls).toEqual(["arm setup", "sample"]);
    running = host.reconcile();
    await expect
      .poll(async () => (await session.read()).attention.length)
      .toBe(1);
    const parked = await session.read();
    expect(calls).toEqual(["arm setup", "sample", "name card"]);
    expect(parked.pending.prompts).toHaveLength(0);
    const askId = parked.attention[0]?.id;
    if (askId === undefined) throw new Error("Missing name card");
    await session.extension("botanical-session-question").call("answer", {
      askId,
      requestId: "keep",
      answers: { name: { selected: ["Keep Shiitake"] } },
    });
    await running;
    await host.drain();
    expect(calls).toEqual([
      "arm setup",
      "sample",
      "name card",
      "dashboard",
      "finish setup",
    ]);
    expect((await session.read()).attention).toEqual([]);
    expect(
      bindSessionExtension(session, goalContract).view(await session.read()),
    ).toMatchObject({
      status: "running",
      value: { goal: null, ended: [{ outcome: "achieved" }] },
    });
  } finally {
    await host.close();
    await running;
    store.close();
  }
});

it.each([false, true])(
  "does a person's new task while setup is parked, then resumes the same setup (explicit wait: %s)",
  (explicitWait) =>
    parkedSetupRequestLaw(explicitWait, async ({ model, tools }) => {
      const store = sqliteOwner();
      const host = await openAgent(
        store.owner,
        grantAll([goalExtension, questionExtension]),
        {
          tools: {
            modules: tools.modules ?? [],
            sources: tools.sources ?? [],
            sandbox: fromTypedSandbox(tools.sandbox),
          },
          model: {
            acquire: () => Effect.succeed({ ...model, release: Effect.void }),
          },
        },
      );
      return {
        session: host.session("setup"),
        send: async (text, requestId) => {
          await Effect.runPromise(
            host.agent
              .session("setup")
              .send(text, { requestId, delivery: "followUp" }),
          );
        },
        drain: host.drain,
        close: async () => {
          await host.close();
          store.close();
        },
      };
    }),
);

it("a goal cannot complete while a question or approval waits for a person, and can once it is gone", async () => {
  const outcomes: string[] = [];
  const asker = defineExtension({
    id: ExtensionId.make("test-asker-open"),
    version: "1.0.0",
  })
    .state({ version: 1, migrations: {}, collections: {} })
    .define({
      attention: true,
      commands: {
        specs: {
          ask: {
            scope: "session",
            input: Schema.Struct({}),
            output: Schema.Struct({}),
          },
          close: {
            scope: "session",
            input: Schema.Struct({}),
            output: Schema.Struct({}),
          },
        },
        handlers: (ctx) => ({
          ask: ({ sessionId }: { sessionId: string }) =>
            ctx.attention
              .set(sessionId, {
                id: "q",
                kind: "question",
                summary: "Add the widget?",
                since: 1,
              })
              .pipe(Effect.as({})),
          close: ({ sessionId }: { sessionId: string }) =>
            ctx.attention.clear(sessionId, "q").pipe(Effect.as({})),
        }),
      },
    });
  const host = await openAgent(
    sqliteOwner().owner,
    grantAll([goalExtension, asker]),
    {
      tools: updateEveryExecute(
        { status: "complete", reason: "Everything is done" },
        outcomes,
      ),
      model: scriptedModel([
        fauxAssistantMessage(fauxToolCall("execute", { code: "done" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("still waiting"),
        fauxAssistantMessage(fauxToolCall("execute", { code: "done" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("finished"),
      ]),
    },
  );
  try {
    const session = host.session("garden");
    await bindSessionExtension(session, goalContract).call("set", {
      objective: "Add the widget",
      expectedRevision: null,
      requestId: "open-question-goal",
    });
    await session.extension(asker.manifest.id).call("ask", {});
    await host.drain();
    expect(outcomes[0]).toContain("still waiting for a person");
    expect((await session.read()).extensions[goalContract.id]).toMatchObject({
      value: { goal: { state: "active" } },
    });
    // Once nothing waits, the same completion is accepted.
    await session.extension(asker.manifest.id).call("close", {});
    await Effect.runPromise(
      host.agent.session("garden").send("Go on", {
        requestId: "go-on",
        delivery: "followUp",
      }),
    );
    await host.drain();
    expect(outcomes.some((outcome) => outcome.includes('"complete"'))).toBe(
      true,
    );
  } finally {
    await host.close();
  }
});

it("a goal cannot complete while a Hub-parked approval holds the Session, and can after its release", async () => {
  const outcomes: string[] = [];
  const host = await openAgent(
    sqliteOwner().owner,
    grantAll([goalExtension, questionExtension]),
    {
      tools: updateEveryExecute(
        { status: "complete", reason: "Everything is done" },
        outcomes,
      ),
      model: scriptedModel([
        fauxAssistantMessage(fauxToolCall("execute", { code: "done" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("still waiting"),
        fauxAssistantMessage(fauxToolCall("execute", { code: "done" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("finished"),
      ]),
    },
  );
  try {
    const session = host.session("garden");
    const question = session.extension("botanical-session-question");
    await bindSessionExtension(session, goalContract).call("set", {
      objective: "Add the widget",
      expectedRevision: null,
      requestId: "approval-goal",
    });
    const hub = { agentId: hubApprovalCaller, sessionId: "garden" };
    await question.call(
      "holdApproval",
      {
        approvalId: "record-1",
        summary: "Tourtois: Add a widget to your dashboard",
        expiresAt: Date.now() + 86_400_000,
      },
      hub,
    );
    await host.drain();
    expect(outcomes[0]).toContain("still waiting for a person");
    await question.call("releaseApproval", { approvalId: "record-1" }, hub);
    await Effect.runPromise(
      host.agent.session("garden").send("Go on", {
        requestId: "approval-go-on",
        delivery: "followUp",
      }),
    );
    await host.drain();
    expect(outcomes.some((outcome) => outcome.includes('"complete"'))).toBe(
      true,
    );
  } finally {
    await host.close();
  }
});

/** A Session with the goal, question and plan extensions and a sandbox that plans, asks or completes by code. */
async function endingHost(responses: readonly FauxResponse[]) {
  const store = sqliteOwner();
  const host = await openAgent(
    store.owner,
    grantAll([goalExtension, questionExtension, planExtension]),
    {
      model: scriptedModel(responses),
      tools: {
        modules: [],
        sources: [],
        sandbox: fromTypedSandbox({
          execute: async (request: SandboxRequest) => {
            if (request.code === "plan")
              return await request.bindings.plan?.update_plan?.({
                steps: [
                  { step: "Open the widget", status: "in_progress" },
                  { step: "Ship it", status: "pending" },
                ],
              });
            if (request.code === "complete")
              return await request.bindings.goal?.update_goal?.({
                status: "complete",
                reason: "Everything is done",
              });
            return await request.bindings.question?.ask?.({
              questions,
              mode: "continue",
            });
          },
        }),
      },
    },
  );
  const session = host.session("garden");
  const send = async (text: string, requestId: string) => {
    await Effect.runPromise(
      host.agent
        .session("garden")
        .send(text, { requestId, delivery: "followUp" }),
    );
    await host.drain();
  };
  const goal = (input: Record<string, string>) =>
    bindSessionExtension(session, goalContract).call("goal", input);
  const asksOpen = async () =>
    z
      .object({ asks: z.array(z.unknown()) })
      .parse(
        await session.extension("botanical-session-question").call("list", {}),
      ).asks.length;
  const steps = async () => {
    const view = bindSessionExtension(session, planContract).view(
      await session.read(),
    );
    if (view.status !== "running" || view.value === null)
      throw new Error("Plan projection did not open");
    return view.value.plan.steps.map(({ status }) => status);
  };
  return { store, host, send, goal, asksOpen, steps };
}

const toolRun = (...codes: string[]) =>
  fauxAssistantMessage(
    codes.map((code) => fauxToolCall("execute", { code })),
    { stopReason: "toolUse" },
  );

it("when a goal is cleared, its open asks are withdrawn and its plan closed, never marked done", async () => {
  const { host, send, goal, asksOpen, steps } = await endingHost([
    toolRun("plan", "ask"),
    fauxAssistantMessage("working"),
    fauxAssistantMessage("working on"),
    fauxAssistantMessage("and on"),
  ]);
  try {
    await send("Set up", "setup-1");
    expect(await asksOpen()).toBe(1);
    expect(await steps()).toEqual(["in_progress", "pending"]);
    // A person ends the goal; the next settled run reconciles it, by code.
    await goal({ action: "set", objective: "Set up", requestId: "goal-1" });
    await host.drain();
    await goal({ action: "clear" });
    await send("Go on", "go-on-1");
    expect(await asksOpen()).toBe(0);
    expect(await steps()).toEqual([]);
  } finally {
    await host.close();
  }
});

it("when a goal is achieved, its open plan steps are ticked by code", async () => {
  const { host, send, goal, steps } = await endingHost([
    toolRun("plan", "complete"),
    fauxAssistantMessage("finished"),
    fauxAssistantMessage("done"),
  ]);
  try {
    await goal({ action: "set", objective: "Set up", requestId: "goal-1" });
    await host.drain();
    expect(await steps()).toEqual(["completed", "completed"]);
    await send("Anything else", "after-1");
    expect(await steps()).toEqual(["completed", "completed"]);
  } finally {
    await host.close();
  }
});

it("a Session that ended a goal before the baseline existed keeps its open plan and ask", async () => {
  const { store, host, send, goal, asksOpen, steps } = await endingHost([
    fauxAssistantMessage("old goal turn"),
    toolRun("plan", "ask"),
    fauxAssistantMessage("working"),
    fauxAssistantMessage("more"),
  ]);
  try {
    await goal({ action: "set", objective: "Old goal", requestId: "goal-0" });
    await goal({ action: "clear" });
    await host.drain();
    await send("Set up", "setup-1");
    // The stored shape from before the count: no baseline rows at all.
    store.owner.sql.exec(
      "DELETE FROM shiitake_extension_records WHERE collection = 'goalEnds'",
    );
    expect(await asksOpen()).toBe(1);
    await send("Go on", "go-on-1");
    expect(await asksOpen()).toBe(1);
    expect(await steps()).toEqual(["in_progress", "pending"]);
    // The first run recorded the baseline; a later ending now acts.
    const baselines = store.owner.sql
      .exec(
        "SELECT key FROM shiitake_extension_records WHERE collection = 'goalEnds'",
      )
      .toArray();
    expect(baselines).toHaveLength(2);
  } finally {
    await host.close();
  }
});

it.each([false, true])(
  "waits for the host's setup receipt before accepting completion (abort: %s)",
  async (abort) => {
    let entered: () => void = () => {
      throw new Error("Receipt check was not armed");
    };
    const checking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let commit: () => void = () => {
      throw new Error("Receipt write was not armed");
    };
    const writing = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let finished = false;
    const host = await openGoal(
      {
        tools: terminalTools("Setup hand-off complete"),
        model: scriptedModel([
          fauxAssistantMessage(fauxToolCall("execute", { code: "complete" }), {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage("Done"),
        ]),
      },
      sqliteOwner(),
      undefined,
      (sessionId) =>
        Effect.promise(async () => {
          expect(sessionId).toBe("garden");
          entered();
          await writing;
          expect(finished).toBe(true);
        }),
    );
    let running: Promise<void> | undefined;
    try {
      await host.goal.call("set", {
        objective: "Finish setup",
        expectedRevision: null,
        requestId: "setup-receipt-race",
      });
      running = host.reconcile();
      await Promise.race([
        checking,
        running.then(() => {
          throw new Error(
            "Goal settled before checking the host's setup receipt",
          );
        }),
      ]);
      expect(await host.view()).toMatchObject({
        value: { goal: { state: "active" }, ended: [] },
      });
      if (abort) await Effect.runPromise(host.agent.session("garden").abort);
      finished = true;
      commit();
      await running;
      if (abort) {
        await host.drain();
        expect(await host.view()).toMatchObject({
          value: {
            goal: { state: "paused", pauseCause: { kind: "cancelled" } },
            ended: [],
          },
        });
      } else {
        expect(await host.view()).toMatchObject({
          value: { goal: null, ended: [{ outcome: "achieved" }] },
        });
      }
    } finally {
      finished = true;
      commit();
      try {
        await running;
      } finally {
        await host.dispose();
      }
    }
  },
);

it("keeps a model's goal live when its host refuses completion without a setup receipt", async () => {
  const host = await openGoal(
    {
      tools: terminalTools("Setup hand-off complete"),
      model: scriptedModel([
        fauxAssistantMessage(fauxToolCall("execute", { code: "complete" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Setup still needs its completion receipt"),
      ]),
    },
    sqliteOwner(),
    undefined,
    () =>
      Effect.fail(
        new ExtensionCommandError({
          reason: "conflict",
          message: "Setup receipt is missing",
        }),
      ),
  );
  try {
    await host.goal.call("set", {
      objective: "Finish setup",
      expectedRevision: null,
      requestId: "missing-setup-receipt",
    });
    await host.reconcile();
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "active" }, ended: [] },
    });
  } finally {
    await host.dispose();
  }
});

it("keeps a model-created setup label separate from its full goal and opens the real finished receipt without another model call", async () => {
  const objective =
    "Finish setting up for you, including your first useful result, a name card and widget approvals.";
  const faux = fauxModel([
    fauxAssistantMessage(fauxToolCall("execute", { code: "finish setup" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("You are set up."),
  ]);
  const host = await openGoal({
    model: {
      acquire: () =>
        Effect.succeed({
          retryable: () => false,
          model: faux.model,
          stream: faux.stream,
          release: Effect.void,
        }),
    },
    tools: {
      modules: [],
      sources: [],
      sandbox: fromTypedSandbox({
        execute: async ({ bindings }) => {
          const create = bindings.goal?.create_goal;
          const complete = bindings.goal?.update_goal;
          if (create === undefined || complete === undefined)
            throw new Error("Missing goal tools");
          await create({ objective, label: "Setup" });
          return complete({
            status: "complete",
            reason: "Verified every setup requirement",
          });
        },
      }),
    },
  });
  try {
    await Effect.runPromise(
      host.agent
        .session("garden")
        .send("Set me up", { requestId: "labelled-setup" }),
    );
    await host.drain();
    expect(await host.view()).toMatchObject({
      value: {
        goal: null,
        ended: [{ objective, label: "Setup", outcome: "achieved" }],
      },
    });
    const calls = faux.state.callCount;
    expect(
      await host.goal.call("goal", { action: "inspect", sequence: 1 }),
    ).toMatchObject({
      type: "prompt",
      prompt: { message: "Goal achieved · Setup", body: objective },
    });
    expect(
      await host.goal.call("goal", {
        action: "inspect",
        sequence: 1,
        closed: "close",
      }),
    ).toEqual({ type: "done" });
    expect(faux.state.callCount).toBe(calls);
  } finally {
    await host.dispose();
  }
});

it("keeps the complete person-set objective available after clearing, without a model turn", async () => {
  const objective = `Tidy ${"every menu ".repeat(300)}`;
  const faux = fauxModel([]);
  const host = await openGoal({
    model: {
      acquire: () =>
        Effect.succeed({
          retryable: () => false,
          model: faux.model,
          stream: faux.stream,
          release: Effect.void,
        }),
    },
  });
  try {
    await host.goal.call("set", {
      objective,
      expectedRevision: null,
      requestId: "long-person-goal",
    });
    await host.goal.call("clear", {});
    expect(
      await host.goal.call("goal", { action: "inspect", sequence: 1 }),
    ).toMatchObject({
      type: "prompt",
      prompt: { message: "Goal cleared", body: objective },
    });
    expect(faux.state.callCount).toBe(0);
  } finally {
    await host.dispose();
  }
});

it("exhausted supplier rate-limit retries pause an active goal until a person resumes it", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const faux = fauxModel([]);
  const refused = fauxAssistantMessage("", { stopReason: "error" });
  Object.assign(refused, {
    modelFailure: { provider: "OpenAI", cause: { code: "rate-limit" } },
  });
  faux.setResponses(Array.from({ length: 4 }, () => refused));
  const host = await openGoal({
    model: {
      acquire: () =>
        Effect.succeed({
          model: faux.model,
          stream: faux.stream,
          retryable: () => true,
          retryAfterMs: () => 60_000,
          release: Effect.void,
        }),
    },
  });
  let running: Promise<void> | undefined;
  try {
    await host.goal.call("set", {
      objective: "Finish the work",
      expectedRevision: null,
      requestId: "supplier-rate-limit-goal",
    });
    running = host.drain();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await vi.waitFor(async () => {
        expect(
          (await host.session("garden").read()).activity.retry?.attempt,
        ).toBe(attempt);
      });
      expect(await host.view()).toMatchObject({
        value: { goal: { state: "active" } },
      });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    await running;
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "paused", pauseCause: { kind: "failed" } } },
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await host.drain();
    expect(await host.view()).toMatchObject({
      value: { goal: { state: "paused" } },
    });
    expect(faux.state.callCount).toBe(4);
    expect(await host.commands()).toBe(1);
  } finally {
    await vi.runAllTimersAsync();
    await running;
    await host.dispose();
    vi.useRealTimers();
  }
});

/** How long the host's setup goal waits for a reply. */
const replyWaitMs = 600_000;

/**
 * A setup Session whose model shows the opening card and never touches a goal.
 * The host owes it one until the completion receipt is saved.
 */
async function openSetupTurn(script: readonly FauxResponse[]) {
  const store = sqliteOwner();
  const receipt = { saved: false };
  const refusals: string[] = [];
  const unattended: UnattendedGoalTurn[] = [];
  const owed = () => Effect.sync(() => !receipt.saved);
  const beforeComplete = () =>
    receipt.saved
      ? Effect.void
      : Effect.fail(
          new ExtensionCommandError({
            reason: "conflict",
            message: "Setup completion is still pending.",
          }),
        );
  const host = await openAgent(
    store.owner,
    grantAll([
      goalExtensionFor(
        undefined,
        beforeComplete,
        { objective: "Finish setup", label: "Setup", owed, replyWaitMs },
        (turn) => unattended.push(turn),
      ),
      questionExtension,
    ]),
    {
      model: scriptedModel(script),
      tools: {
        modules: [],
        sources: [],
        sandbox: fromTypedSandbox({
          execute: async ({ bindings, code }) => {
            if (code === "card") {
              const ask = bindings.question?.ask;
              if (ask === undefined) throw new Error("question is missing");
              return ask({ questions });
            }
            if (code === "wait") {
              const wait = bindings.goal?.wait;
              if (wait === undefined) throw new Error("goal.wait is missing");
              return wait({ reason: "your reply", fallbackMinutes: 1 });
            }
            if (code === "create") {
              const create = bindings.goal?.create_goal;
              if (create === undefined) throw new Error("goal is missing");
              return create({ objective: "Make the picture" }).catch(
                (cause: unknown) => {
                  refusals.push(cause instanceof Error ? cause.message : "?");
                  return null;
                },
              );
            }
            if (code === "receipt") receipt.saved = true;
            const update = bindings.goal?.update_goal;
            if (update === undefined) throw new Error("goal tools are missing");
            return update({ status: "complete", reason: "Done" }).catch(
              (cause: unknown) => {
                refusals.push(cause instanceof Error ? cause.message : "?");
                return null;
              },
            );
          },
        }),
      },
    },
  );
  const session = host.session("setup");
  const goal = bindSessionExtension(session, goalContract);
  return {
    ...host,
    session,
    goal,
    refusals,
    unattended,
    view: async () => goal.view(await session.read()),
    send: (
      text: string,
      requestId: string,
      input: "person" | "host" = "person",
    ) =>
      Effect.runPromise(
        host.agent
          .withMeta(undefined, input)
          .session("setup")
          .send(text, { requestId, delivery: "followUp" }),
      ),
    /** Wait for the live card, then close it the way a person does. */
    reply: async (kind: "answer" | "decline") => {
      const running = host.drain();
      await expect
        .poll(async () => (await session.read()).attention.length)
        .toBe(1);
      const askId = (await session.read()).attention[0]?.id;
      if (askId === undefined) throw new Error("Missing card");
      const question = session.extension("botanical-session-question");
      await (kind === "answer"
        ? question.call("answer", {
            askId,
            requestId: "pick",
            answers: { storage: { selected: ["SQLite"] } },
          })
        : question.call("decline", { askId, requestId: "pick" }));
      await running;
      await host.drain();
    },
    dispose: async () => {
      await host.close();
      store.close();
    },
  };
}

const execute = (code: string) =>
  fauxAssistantMessage(fauxToolCall("execute", { code }), {
    stopReason: "toolUse",
  });

it("arms the host's goal when the model never does, and ends it only on the completion receipt", async () => {
  const host = await openSetupTurn([
    execute("card"),
    fauxAssistantMessage("Here is your first thing."),
    execute("complete"),
    fauxAssistantMessage("Not yet."),
    execute("receipt"),
    fauxAssistantMessage("That's you set up."),
  ]);
  try {
    await host.send("What can we make?", "opener");
    await host.reply("answer");
    expect(host.refusals).toEqual([
      expect.stringContaining("Setup completion is still pending."),
    ]);
    expect(await host.view()).toMatchObject({
      value: {
        goal: null,
        ended: [{ kind: "setup", label: "Setup", outcome: "achieved" }],
      },
    });
    expect(
      (await host.session.read()).messages
        .map(({ value }) => value)
        .filter((value) => value.role === "user")
        .map((value) => value.content),
    ).toEqual([
      "What can we make?",
      "Goal turn · Finish setup",
      "Goal turn · Finish setup",
    ]);
  } finally {
    await host.dispose();
  }
});

/** How many turns the host's goal took by itself. */
const ownTurns = async (
  host: Awaited<ReturnType<typeof openSetupTurn>>,
): Promise<number> =>
  (await host.session.read()).messages.filter(
    ({ value }) =>
      value.role === "user" && value.content === "Goal turn · Finish setup",
  ).length;

/** Drain, then let the clock pass the longest wait, this many times. */
async function passHours(
  host: Awaited<ReturnType<typeof openSetupTurn>>,
  hours: number,
) {
  for (let hour = 0; hour < hours; hour += 1) {
    await host.drain();
    vi.setSystemTime(Date.now() + 3_600_000);
  }
  await host.drain();
}

const setupWaits = (turns: number) =>
  Array.from({ length: turns }, () => [
    execute("wait"),
    fauxAssistantMessage("Whenever you like."),
  ]).flat();

const stalledSetup = {
  value: {
    goal: {
      kind: "setup",
      objective: "Finish setup",
      state: "paused",
      pauseCause: { kind: "stalled" },
    },
  },
};

it("counts the setup goal's turns when the model waits, and only the person's words start the count again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-10-26T12:00:00.000Z"));
  const host = await openSetupTurn([
    fauxAssistantMessage("Making it now."),
    ...setupWaits(1),
    fauxAssistantMessage("My sister, got it."),
    ...setupWaits(1),
    fauxAssistantMessage("A helper reported back."),
    ...setupWaits(12),
  ]);
  try {
    await host.send("Make a picture", "first");
    await passHours(host, 0);
    expect(await ownTurns(host)).toBe(1);

    await host.send("For my sister", "second");
    await host.drain();
    expect(await ownTurns(host)).toBe(2);

    // Work that no person sent is not an answer.
    await host.send("The helper is done", "helper", "host");
    await passHours(host, 12);
    expect(await ownTurns(host)).toBe(4);
    expect(await host.view()).toMatchObject(stalledSetup);
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it("stops instead of taking another turn when what held its last one goes away", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-10-26T12:00:00.000Z"));
  const host = await openSetupTurn([
    fauxAssistantMessage("Making it now."),
    ...setupWaits(2),
    ...Array.from({ length: 6 }, () => fauxAssistantMessage("Still here.")),
  ]);
  const question = host.session.extension("botanical-session-question");
  const hub = { agentId: hubApprovalCaller, sessionId: "setup" };
  try {
    await host.send("Make a picture", "first");
    await passHours(host, 1);
    expect(await ownTurns(host)).toBe(2);
    // The third turn settles behind an approval, so the goal is held.
    await question.call(
      "holdApproval",
      {
        approvalId: "a1",
        summary: "Publish a page",
        expiresAt: Date.now() + 86_400_000,
      },
      hub,
    );
    vi.setSystemTime(Date.now() + 3_600_000);
    await host.drain();
    expect(await ownTurns(host)).toBe(3);
    await question.call("releaseApproval", { approvalId: "a1" }, hub);
    await passHours(host, 3);
    expect(await ownTurns(host)).toBe(3);
    expect(await host.view()).toMatchObject(stalledSetup);
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it("goes straight on when a setup turn stops with nothing asked, and waits when it asked", async () => {
  const startAt = Date.parse("2026-10-26T12:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(startAt);
  const host = await openSetupTurn([
    fauxAssistantMessage(
      "Here it is: “The socks? No idea.” Is this one just for fun?",
    ),
    fauxAssistantMessage("Saved. The widget was added to your dashboard."),
    execute("receipt"),
    fauxAssistantMessage("That's you set up."),
  ]);
  try {
    await host.send("Make a picture", "first");
    await host.drain();
    vi.setSystemTime(startAt + replyWaitMs - 1_000);
    await host.drain();
    expect(await ownTurns(host)).toBe(0);
    expect((await host.session.read()).attention).toContainEqual(
      expect.objectContaining({
        kind: "goal-waiting",
        summary: "Waiting: your reply",
      }),
    );

    // The reply's turn ends part way, so setup finishes with no further word.
    await host.send("Just for fun", "second");
    await host.drain();
    expect(await ownTurns(host)).toBe(1);
    expect(await host.view()).toMatchObject({
      value: { goal: null, ended: [{ label: "Setup", outcome: "achieved" }] },
    });
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it("takes setup up again at the person's next message when the supplier broke off its first answer", async () => {
  const host = await openSetupTurn([
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "Rate limit reached",
    }),
    fauxAssistantMessage("Making it now."),
    execute("receipt"),
    fauxAssistantMessage("That's you set up."),
  ]);
  try {
    // A turn that failed ends there: no goal turn runs on a supplier in trouble.
    await host.send("Make a picture", "first");
    await host.drain();
    expect(await ownTurns(host)).toBe(0);

    await host.send("Try again", "second");
    await host.drain();
    expect(await ownTurns(host)).toBe(1);
    expect(await host.view()).toMatchObject({
      value: { goal: null, ended: [{ kind: "setup", outcome: "achieved" }] },
    });
  } finally {
    await host.dispose();
  }
});

it("does not run turn after turn while the person it asked is away", async () => {
  const startAt = Date.parse("2026-10-26T12:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(startAt);
  const host = await openSetupTurn([
    fauxAssistantMessage("What is it for?"),
    execute("complete"),
    fauxAssistantMessage("Saved. Pick this up whenever you like."),
    fauxAssistantMessage("Still here."),
    fauxAssistantMessage("Whenever you like."),
  ]);
  try {
    await host.send("Make a picture", "first");
    for (const [waits, turns] of [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
      [5, 3],
    ] as const) {
      vi.setSystemTime(startAt + waits * replyWaitMs);
      await host.drain();
      expect(await ownTurns(host)).toBe(turns);
    }
    expect(await host.view()).toMatchObject(stalledSetup);
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

/** Let the turn under way raise its card, then answer it as a person. */
async function answerCard(
  host: Awaited<ReturnType<typeof openSetupTurn>>,
  requestId: string,
  input: "person" | "host" | "app" | "agent" = "person",
) {
  const running = host.drain();
  const card = async () =>
    (await host.session.read()).attention.find(
      ({ kind }) => kind === "question",
    )?.id;
  await expect.poll(card).toBeDefined();
  const askId = await card();
  if (askId === undefined) throw new Error("Missing card");
  const question = host.agent
    .withMeta(undefined, input)
    .session("setup")
    .extension("botanical-session-question");
  await Effect.runPromise(
    question.call("answer", {
      askId,
      requestId,
      answers: { storage: { selected: ["SQLite"] } },
    }),
  );
  await running;
}

it("starts the setup goal's count again when the person answers a card", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-10-26T12:00:00.000Z"));
  const host = await openSetupTurn([
    fauxAssistantMessage("Making it now."),
    ...setupWaits(2),
    execute("card"),
    fauxAssistantMessage("Saved."),
    ...setupWaits(6),
  ]);
  try {
    await host.send("Make a picture", "first");
    await passHours(host, 1);
    expect(await ownTurns(host)).toBe(2);
    vi.setSystemTime(Date.now() + 3_600_000);
    await answerCard(host, "pick");
    // The third turn was answered, so three more follow it before the stop.
    await passHours(host, 8);
    expect(await ownTurns(host)).toBe(6);
    expect(await host.view()).toMatchObject(stalledSetup);
    expect(host.unattended.map(({ turns }) => turns)).toEqual([1, 2, 1, 2, 3]);
    expect(host.unattended[0]).toEqual({
      kind: "setup",
      sessionId: "setup",
      turns: 1,
    });
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it.each(["host", "app", "agent"] as const)(
  "does not start the count again for a card answered from a %s request",
  async (source) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-10-26T12:00:00.000Z"));
    const host = await openSetupTurn([
      fauxAssistantMessage("Making it now."),
      ...setupWaits(2),
      execute("card"),
      fauxAssistantMessage("Saved."),
      ...setupWaits(6),
    ]);
    try {
      await host.send("Make a picture", "first");
      await passHours(host, 1);
      vi.setSystemTime(Date.now() + 3_600_000);
      await answerCard(host, "pick", source);
      await passHours(host, 8);
      expect(await ownTurns(host)).toBe(3);
      expect(await host.view()).toMatchObject(stalledSetup);
    } finally {
      await host.dispose();
      vi.useRealTimers();
    }
  },
);

it("starts the count again for an approval a person decided, not for one that ran out", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-10-26T12:00:00.000Z"));
  const host = await openSetupTurn([
    fauxAssistantMessage("Making it now."),
    ...setupWaits(2),
    ...Array.from({ length: 8 }, () => fauxAssistantMessage("Still here.")),
  ]);
  const question = host.session.extension("botanical-session-question");
  const hub = { agentId: hubApprovalCaller, sessionId: "setup" };
  try {
    await host.send("Make a picture", "first");
    await passHours(host, 1);
    await question.call(
      "holdApproval",
      {
        approvalId: "a1",
        summary: "Publish a page",
        expiresAt: Date.now() + 86_400_000,
      },
      hub,
    );
    vi.setSystemTime(Date.now() + 3_600_000);
    await host.drain();
    expect(await ownTurns(host)).toBe(3);
    await question.call(
      "releaseApproval",
      { approvalId: "a1", byPerson: true },
      hub,
    );
    await passHours(host, 6);
    expect(await ownTurns(host)).toBe(6);
    expect(await host.view()).toMatchObject(stalledSetup);
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it("lets the model set a goal once the person cleared the setup goal", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-10-26T12:00:00.000Z"));
  const host = await openSetupTurn([
    fauxAssistantMessage("Making it now."),
    ...setupWaits(1),
    execute("create"),
    fauxAssistantMessage("On it."),
    execute("complete"),
    fauxAssistantMessage("Done."),
  ]);
  try {
    await host.send("Make a picture", "first");
    await passHours(host, 0);
    await host.goal.call("clear", {});
    await host.send("Set yourself a goal for the picture", "second");
    await host.drain();
    expect(host.refusals).toEqual([]);
    expect(await host.view()).toMatchObject({
      value: {
        goal: null,
        ended: [
          { label: "Setup", outcome: "cleared" },
          { objective: "Make the picture", outcome: "achieved" },
        ],
      },
    });
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it("lets the model set a goal once the person dismissed the setup card", async () => {
  const host = await openSetupTurn([
    execute("card"),
    fauxAssistantMessage("No problem."),
    execute("create"),
    fauxAssistantMessage("On it."),
    execute("complete"),
    fauxAssistantMessage("Done."),
  ]);
  try {
    await host.send("What can we make?", "opener");
    await host.reply("decline");
    await host.send("Set yourself a goal for the picture", "second");
    await host.drain();
    expect(host.refusals).toEqual([]);
    expect(await host.view()).toMatchObject({
      value: {
        goal: null,
        ended: [{ objective: "Make the picture", outcome: "achieved" }],
      },
    });
  } finally {
    await host.dispose();
  }
});

it("never lets a goal the model starts stand in for the setup goal", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-10-26T12:00:00.000Z"));
  // The model works in every turn, so an ordinary goal would never stall.
  const host = await openSetupTurn([
    execute("create"),
    fauxAssistantMessage("What is it for?"),
    ...setupWaits(12),
  ]);
  try {
    await host.send("Make a picture", "first");
    await passHours(host, 12);
    expect(host.refusals).toHaveLength(1);
    expect(await ownTurns(host)).toBe(3);
    expect(await host.view()).toMatchObject(stalledSetup);
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});

it("arms no goal for a dismissed card", async () => {
  const host = await openSetupTurn([
    execute("card"),
    fauxAssistantMessage("No problem."),
  ]);
  try {
    await host.send("What can we make?", "opener");
    await host.reply("decline");
    expect(await host.view()).toEqual({ status: "running", value: null });
  } finally {
    await host.dispose();
  }
});

it("holds the host's goal while a person has yet to decide, and never re-arms a cleared one", async () => {
  const host = await openSetupTurn([
    fauxAssistantMessage("Waiting on you."),
    fauxAssistantMessage("Sure."),
  ]);
  try {
    await host.send("What can we make?", "opener");
    await host.session.extension("botanical-session-question").call(
      "holdApproval",
      {
        approvalId: "a1",
        summary: "Publish a page",
        expiresAt: Date.now() + 60_000_000,
      },
      { agentId: hubApprovalCaller, sessionId: "setup" },
    );
    await host.reconcile();
    await host.reconcile();
    const held = await host.session.read();
    expect(await host.view()).toMatchObject({
      value: { goal: { label: "Setup", state: "active" } },
    });
    expect(held.pending.prompts).toHaveLength(0);
    await host.goal.call("clear", {});
    await host.send("Never mind", "later");
    await host.drain();
    expect(await host.view()).toMatchObject({
      value: { goal: null, ended: [{ outcome: "cleared" }] },
    });
  } finally {
    await host.dispose();
  }
});

it("comes back to the host's goal when what held it closes without a turn", async () => {
  const startAt = Date.parse("2026-10-26T12:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(startAt);
  const host = await openSetupTurn([
    fauxAssistantMessage("Waiting on you."),
    fauxAssistantMessage("Back to setup."),
  ]);
  try {
    await host.send("What can we make?", "opener");
    const question = host.session.extension("botanical-session-question");
    const hub = { agentId: hubApprovalCaller, sessionId: "setup" };
    await question.call(
      "holdApproval",
      {
        approvalId: "a1",
        summary: "Publish a page",
        expiresAt: startAt + 86_400_000,
      },
      hub,
    );
    await host.drain();
    expect((await host.session.read()).attention).toContainEqual(
      expect.objectContaining({ kind: "goal-waiting" }),
    );
    // Expired or withdrawn: the hold lifts and no turn follows.
    await question.call("releaseApproval", { approvalId: "a1" }, hub);
    vi.setSystemTime(startAt + 6 * 60 * 60_000);
    await host.drain();
    expect(
      (await host.session.read()).messages.map(({ value }) => value.content),
    ).toContain("Goal turn · Finish setup");
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});
