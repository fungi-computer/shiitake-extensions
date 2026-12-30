import {
  AgentCreateRefused,
  type AgentControlDirectory,
} from "@fungi.computer/shiitake/agent-control";
import { bindSessionExtension } from "@fungi.computer/session-wire";
import { afterEach, expect, it, vi } from "vitest";
import { goalContract } from "../src/goal/contract.js";
import { goalExtension } from "../src/goal/host.js";
import {
  adoptDelegatedGoal,
  assertOrdinaryAgentCreation,
  createConversationAgents,
  oysterAgentExtensions,
} from "../src/roster/conversation-agents.js";
import { botanicalAgentExtensions } from "../src/roster.js";
import { subagentsGrant } from "../src/subagents/host.js";
import { grantAll, openAgent, run, sqliteOwner } from "./fixtures/host.js";

afterEach(() => vi.restoreAllMocks());

function directory(): AgentControlDirectory {
  return {
    list: () =>
      Promise.resolve([
        { agentId: "maker", name: "Maker", createdBy: null },
        { agentId: "child", name: "Child", createdBy: "maker" },
        { agentId: "peer", name: "Peer", createdBy: null },
        { agentId: "cousin", name: "Cousin", createdBy: "another-maker" },
      ]),
    create: () => Promise.resolve({ agentId: "child", name: "Child" }),
    send: () =>
      Promise.resolve({ status: "accepted", commandId: "accepted-work" }),
    open: () =>
      Promise.reject(
        new Error("This roster-only fixture does not open Agents"),
      ),
  };
}

it("composes lazily without touching host storage", () => {
  const fixture = sqliteOwner();
  try {
    const exec = vi.spyOn(fixture.owner.sql, "exec");
    createConversationAgents(fixture.owner, () => "maker");
    expect(exec).not.toHaveBeenCalled();
  } finally {
    fixture.close();
  }
});

const rosterTable = (fixture: ReturnType<typeof sqliteOwner>) =>
  fixture.owner.sql
    .exec(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'oyster_%' ORDER BY name",
    )
    .toArray();

it("lists the Agents this Agent created, the same in every one of its Sessions", async () => {
  const fixture = sqliteOwner();
  try {
    const host = directory();
    const source = createConversationAgents(
      fixture.owner,
      () => "maker",
    ).source(host);
    // createdBy on the child's own Agent record is the one parent edge: a peer
    // the maker only sends work to, and another maker's child, are not listed.
    const children = {
      agents: [{ agentId: "child", name: "Child", sessionId: null }],
      more: 0,
    };
    expect(await source.read("parent", 10)).toEqual(children);
    expect(await source.read("a-new-parent-session", 10)).toEqual(children);
    expect(source.open).toBe(host.open);
    expect(await source.read("parent", 0)).toEqual({ agents: [], more: 1 });
    const archived = { ...host, list: () => Promise.resolve([]) };
    expect(
      await createConversationAgents(fixture.owner, () => "maker")
        .source(archived)
        .read("parent", 10),
    ).toEqual({ agents: [], more: 0 });
    // Reading the roster writes nothing: there is no per-Session record.
    expect(rosterTable(fixture)).toEqual([]);
  } finally {
    fixture.close();
  }
});

it("keeps no per-Session roster: create and send record only the accepted command", async () => {
  const fixture = sqliteOwner();
  try {
    const host = directory();
    const conversations = createConversationAgents(
      fixture.owner,
      () => "maker",
    );
    const recorded = conversations.recording(host);
    if (recorded.create === undefined || recorded.send === undefined)
      throw new Error("Expected the host's create and send doors");
    // Status reads custody from the Agent this directory acts for.
    expect(recorded.callerAgentId?.()).toBe("maker");
    expect(recorded).not.toHaveProperty("sentSessions");
    const signal = new AbortController().signal;
    await recorded.create({ requestId: "create" }, signal);
    expect(rosterTable(fixture)).toEqual([]);
    await recorded.send(
      {
        agentId: "child",
        sessionId: "child-session",
        requestId: "steer-work",
        text: "work",
        delivery: "steer",
      },
      "parent",
      signal,
    );
    expect(rosterTable(fixture)).toEqual([
      { name: "oyster_delegated_commands" },
    ]);
    expect(
      fixture.owner.sql
        .exec(
          "SELECT parent_session_id, agent_id, session_id, command_id FROM oyster_delegated_commands",
        )
        .toArray(),
    ).toEqual([
      {
        parent_session_id: "parent",
        agent_id: "child",
        session_id: "child-session",
        command_id: "accepted-work",
      },
    ]);
  } finally {
    fixture.close();
  }
});

it("does not record refused create or send operations", async () => {
  const fixture = sqliteOwner();
  try {
    const conversations = createConversationAgents(
      fixture.owner,
      () => "maker",
    );
    const host: AgentControlDirectory = {
      ...directory(),
      create: () => Promise.reject(new Error("creation refused")),
      send: () => Promise.reject(new Error("send refused")),
    };
    const recorded = conversations.recording(host);
    if (recorded.create === undefined || recorded.send === undefined)
      throw new Error("Expected the host's create and send doors");
    const signal = new AbortController().signal;
    await expect(
      recorded.create({ requestId: "create" }, signal),
    ).rejects.toThrow("creation refused");
    await expect(
      recorded.send(
        {
          agentId: "child",
          sessionId: "child-session",
          requestId: "child-work",
          text: "work",
          delivery: "followUp",
        },
        "parent",
        signal,
      ),
    ).rejects.toThrow("send refused");
    expect(rosterTable(fixture)).toEqual([]);
    expect(conversations.source(host).hasLiveChildCommand("parent")).toBe(
      false,
    );
  } finally {
    fixture.close();
  }
});

it("does not count relay-held mail as accepted delegated work", async () => {
  const fixture = sqliteOwner();
  try {
    const conversations = createConversationAgents(
      fixture.owner,
      () => "maker",
    );
    const host: AgentControlDirectory = {
      ...directory(),
      send: () =>
        Promise.resolve({
          status: "held",
          reason: "recipient_offline",
          message: "waiting: recipient offline",
        }),
    };
    const recorded = conversations.recording(host);
    if (recorded.send === undefined) throw new Error("Expected send door");
    await recorded.send(
      {
        agentId: "child",
        requestId: "held-work",
        text: "work",
        delivery: "followUp",
      },
      "parent",
      new AbortController().signal,
    );
    expect(conversations.source(host).hasLiveChildCommand("parent")).toBe(
      false,
    );
  } finally {
    fixture.close();
  }
});

it.each([
  {
    goal: "Ship the fern lane",
    objective: "Ship the fern lane",
  },
  {
    goal: undefined,
    objective: "Build the fern lane",
  },
  { goal: false, objective: null },
] as const)(
  "a recipient can adopt held mail's accepted work on arrival ($goal)",
  async ({ goal, objective }) => {
    const fixture = sqliteOwner();
    const child = await openAgent(fixture.owner, grantAll([goalExtension]));
    try {
      const session = child.session("held-mail-session");
      const accepted = await run(
        child.agent
          .session("held-mail-session")
          .send("\n  Build the fern lane\nThen report", {
            requestId: "held-mail",
            delivery: "followUp",
          }),
      );
      const input = {
        commandId: accepted.commandId,
        text: "\n  Build the fern lane\nThen report",
        goal,
      };
      await adoptDelegatedGoal(session, input);
      await adoptDelegatedGoal(session, input);
      const view = bindSessionExtension(session, goalContract).view(
        await session.read(),
      );
      expect(view.status).toBe("running");
      if (view.status !== "running") throw new Error("Goal was unavailable");
      expect(view.value?.goal?.objective ?? null).toBe(objective);
    } finally {
      await child.close();
      fixture.close();
    }
  },
);

it("bounds each live child-command tick to three owner reads, then stops at settlement", async () => {
  const fixture = sqliteOwner();
  const childStore = sqliteOwner();
  const child = await openAgent(childStore.owner, {
    roster: [],
    grants: [],
  });
  try {
    const accepted = await run(
      child.agent.session("child-session").send("work", {
        requestId: "child-work",
        delivery: "followUp",
      }),
    );
    const host: AgentControlDirectory = {
      ...directory(),
      send: () => Promise.resolve(accepted),
    };
    const conversations = createConversationAgents(
      fixture.owner,
      () => "maker",
    );
    let reads = 0;
    const source = conversations.source({
      list: host.list,
      open: () =>
        Promise.resolve({
          agent: {
            listSessions: () => run(child.agent.listSessions()),
            session: () => ({
              extension: () => ({
                call: () => Promise.reject(new Error("unused")),
              }),
              read: (options) =>
                run(child.agent.session("child-session").read(options)),
              readSettlement: (commandId, options) => {
                return run(
                  child.agent
                    .session("child-session")
                    .readSettlement(commandId, options?.timeoutMs),
                ).then((settlement) => {
                  reads += 1;
                  return settlement;
                });
              },
            }),
          },
          release: () => Promise.resolve(),
        }),
    });
    const recorded = conversations.recording(host);
    if (recorded.send === undefined) throw new Error("Expected send door");
    await recorded.send(
      {
        agentId: "child",
        sessionId: "child-session",
        requestId: "child-work",
        text: "work",
        delivery: "followUp",
      },
      "parent",
      new AbortController().signal,
    );
    const childReads = vi.spyOn(childStore.owner.sql, "exec");
    expect(source.hasLiveChildCommand("parent")).toBe(true);
    expect(source.hasLiveChildCommand("not-parent")).toBe(false);
    await expect.poll(() => reads).toBe(1);
    expect(childReads.mock.calls.length).toBeLessThanOrEqual(3);
    expect(source.hasLiveChildCommand("parent")).toBe(true);
    childReads.mockClear();
    await expect.poll(() => reads).toBe(2);
    expect(childReads.mock.calls.length).toBeLessThanOrEqual(3);
    await child.drain();
    await expect.poll(() => source.hasLiveChildCommand("parent")).toBe(false);
  } finally {
    await child.close();
    childStore.close();
    fixture.close();
  }
});

it("uses the recipient's admitted Session when a delegated send omits one", async () => {
  const fixture = sqliteOwner();
  try {
    const conversations = createConversationAgents(
      fixture.owner,
      () => "maker",
    );
    const host: AgentControlDirectory = {
      ...directory(),
      send: () =>
        Promise.resolve({
          status: "accepted",
          commandId: "first-command",
          sessionId: "recipient-session",
        }),
    };
    const recorded = conversations.recording(host);
    if (recorded.send === undefined) throw new Error("Expected send door");
    await recorded.send(
      {
        agentId: "child",
        requestId: "first-send",
        text: "work",
        delivery: "followUp",
        goal: false,
      },
      "parent",
      new AbortController().signal,
    );
    expect(
      fixture.owner.sql
        .exec(
          "SELECT session_id FROM oyster_delegated_commands WHERE command_id = ?",
          "first-command",
        )
        .toArray(),
    ).toEqual([{ session_id: "recipient-session" }]);
  } finally {
    fixture.close();
  }
});

it("retains ordinary creation admission and the base roster plus subagent grant", () => {
  expect(() => {
    assertOrdinaryAgentCreation({
      requestId: "allowed",
      extensions: botanicalAgentExtensions.grants.map(({ id }) => id),
    });
  }).not.toThrow();
  expect(() => {
    assertOrdinaryAgentCreation({
      requestId: "denied",
      extensions: ["unheld-extension"],
    });
  }).toThrow(AgentCreateRefused);
  const host = directory();
  const fixture = sqliteOwner();
  try {
    const extensions = oysterAgentExtensions(
      createConversationAgents(fixture.owner, () => "maker").source(host),
    );
    expect(extensions.roster).toHaveLength(
      botanicalAgentExtensions.roster.length + 1,
    );
    expect(extensions.grants).toEqual([
      ...botanicalAgentExtensions.grants,
      subagentsGrant,
    ]);
  } finally {
    fixture.close();
  }
});

it.each([undefined, false, "Ship the fern lane"] as const)(
  "returns accepted mail without reopening its recipient for goal intent %s",
  async (goal) => {
    const fixture = sqliteOwner();
    try {
      const accepted = {
        status: "accepted" as const,
        commandId: "accepted-work",
        sessionId: "recipient-session",
      };
      const open = vi.fn(() =>
        Promise.reject(new Error("Recipient extension door is unavailable")),
      );
      const send: NonNullable<AgentControlDirectory["send"]> = () =>
        Promise.resolve(accepted);
      const recorded = createConversationAgents(
        fixture.owner,
        () => "maker",
      ).recording({
        ...directory(),
        send,
        open,
      });
      let input: Parameters<typeof send>[0] = {
        agentId: "child",
        requestId: "accepted-once",
        text: "Build the fern lane",
        delivery: "followUp",
      };
      if (goal !== undefined) input = { ...input, goal };
      await expect(
        recorded.send(input, "parent", new AbortController().signal),
      ).resolves.toEqual(accepted);
      expect(open).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  },
);

it("the recipient adopts a new Session's goal; the sender only records its receipt", async () => {
  const fixture = sqliteOwner();
  const childStore = sqliteOwner();
  const child = await openAgent(childStore.owner, grantAll([goalExtension]));
  try {
    const conversations = createConversationAgents(
      fixture.owner,
      () => "maker",
    );
    // The recipient admits the send into its new Session, as delivery does.
    const accept: NonNullable<AgentControlDirectory["send"]> = async (task) => {
      const sessionId = `lane-${task.requestId}`;
      const admitted = await run(
        child.agent.session(sessionId).send(task.text, {
          requestId: task.requestId,
          delivery: "followUp",
        }),
      );
      if (task.delivery === "followUp" && task.sessionId === undefined)
        await adoptDelegatedGoal(child.session(sessionId), {
          text: task.text,
          goal: task.goal,
          commandId: admitted.commandId,
        });
      return { ...admitted, sessionId };
    };
    const host = {
      ...directory(),
      send: accept,
      open: () =>
        Promise.resolve({
          agent: { session: (sessionId: string) => child.session(sessionId) },
          release: () => Promise.resolve(),
        }),
    };
    const recorded = conversations.recording(host);
    const signal = new AbortController().signal;
    const objectiveOf = async (requestId: string) => {
      const session = child.session(`lane-${requestId}`);
      const view = bindSessionExtension(session, goalContract).view(
        await session.read(),
      );
      return view.status === "running"
        ? view.value?.goal?.objective
        : "stopped";
    };
    const base = {
      agentId: "child",
      text: "\nBuild the fern lane\nwith details",
      delivery: "followUp" as const,
    };
    await recorded.send({ ...base, requestId: "default" }, "parent", signal);
    await recorded.send(
      { ...base, requestId: "named", goal: "Ship the fern lane" },
      "parent",
      signal,
    );
    await recorded.send(
      { ...base, requestId: "quick", goal: false },
      "parent",
      signal,
    );
    expect(await objectiveOf("default")).toBe("Build the fern lane");
    expect(await objectiveOf("named")).toBe("Ship the fern lane");
    expect(await objectiveOf("quick")).toBeUndefined();
    // The goal adopts the send: the lane's own prompt is never repeated,
    // and its settlement starts the goal turns.
    await child.drain();
    const prompts = (await child.session("lane-named").read()).messages.flatMap(
      ({ value }) => {
        if (value.role !== "user") return [];
        const { content } = value;
        return Array.isArray(content)
          ? content.flatMap((part) => (part.type === "text" ? [part.text] : []))
          : [content];
      },
    );
    expect(prompts[0]).toBe(base.text);
    expect(prompts.filter((text) => text === "Ship the fern lane")).toEqual([]);
    expect(prompts.length).toBeGreaterThan(1);
    expect(prompts.slice(1).every((text) => text.startsWith("Goal turn"))).toBe(
      true,
    );
    await recorded.send(
      { ...base, requestId: "existing", sessionId: "lane-existing" },
      "parent",
      signal,
    );
    expect(await objectiveOf("existing")).toBeUndefined();
  } finally {
    await child.close();
    childStore.close();
    fixture.close();
  }
});
