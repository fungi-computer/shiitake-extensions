import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { fauxModel } from "@fungi.computer/mule/testing";
import { type SandboxRequest } from "@fungi.computer/mycelium";
import { fromTypedSandbox } from "@fungi.computer/mycelium/typed-sandbox";
import { bindSessionExtension } from "@fungi.computer/session-wire";
import type { ShiitakeEffectOptions } from "@fungi.computer/shiitake/effect";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { loopContract } from "../src/loop/contract.js";
import { loopExtension } from "../src/loop/host.js";
import {
  controlAgentScheduleWithContent,
  readAgentSchedulePage,
} from "../src/schedules/client.js";
import { grantAll, openAgent, sqliteOwner } from "./fixtures/host.js";

afterEach(() => {
  vi.useRealTimers();
});

type Turn = Parameters<ReturnType<typeof fauxModel>["setResponses"]>[0][number];

const textPart = z
  .object({ type: z.literal("text"), text: z.string() })
  .transform(({ text }) => text);
const startAt = Date.parse("2026-12-24T12:00:00Z");
const schedule = () =>
  fauxAssistantMessage(fauxToolCall("execute", { code: "schedule" }), {
    stopReason: "toolUse",
  });
const stopped = () => fauxAssistantMessage("", { stopReason: "aborted" });

/** One chat whose model follows `turns`; its only program is schedule_next. */
async function openLoop(turns: readonly Turn[]) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(startAt);
  const store = sqliteOwner();
  const faux = fauxModel([]);
  faux.setResponses([...turns]);
  const model: ShiitakeEffectOptions["model"] = {
    acquire: () =>
      Effect.succeed({
        retryable: () => false,
        model: faux.model,
        stream: faux.stream,
        release: Effect.void,
      }),
  };
  const host = await openAgent(store.owner, grantAll([loopExtension]), {
    model,
    tools: {
      modules: [],
      sources: [],
      sandbox: fromTypedSandbox({
        execute: async (request: SandboxRequest) => {
          const next = request.bindings.loop?.schedule_next;
          if (next === undefined) throw new Error("loop tools are missing");
          return await next({ delaySeconds: 600, reason: "check the kiln" });
        },
      }),
    },
  });
  const session = host.session("kiln");
  const loop = bindSessionExtension(session, loopContract);
  return {
    ...host,
    loop,
    say: (
      text: string,
      input: "person" | "host" = "person",
      delivery: "followUp" | "steer" = "followUp",
    ) =>
      Effect.runPromise(
        host.agent
          .withMeta(undefined, input)
          .session("kiln")
          .send(text, { requestId: text, delivery }),
      ),
    row: async () => {
      const view = loop.view(await session.read());
      if (view.status !== "running" || view.value === null)
        throw new Error("The Session has no loop");
      return view.value.loop;
    },
    prompts: async () =>
      (await session.read()).messages
        .filter(({ value }) => value.role === "user")
        .map(({ value }) =>
          [value.content]
            .flat()
            .map((part) => z.union([z.string(), textPart]).parse(part))
            .join(""),
        ),
    dispose: async () => {
      await host.close();
      store.close();
    },
  };
}

/**
 * The loop row 0.163.0 reads, copied from that release. An installed Trellis
 * decodes its whole list with it, strictly, so it must not follow the source.
 */
const releasedLoopRow = Schema.Struct({
  agentId: Schema.String,
  kind: Schema.Literal("loop"),
  schedule: Schema.Struct({
    loopId: Schema.String,
    origin: Schema.Literals(["human", "model"]),
    expiresAt: Schema.NullOr(Schema.Int),
    prompt: Schema.String,
    mode: Schema.Literals(["self_paced", "fixed_interval"]),
    cron: Schema.NullOr(
      Schema.Struct({ expression: Schema.String, timeZone: Schema.String }),
    ),
    state: Schema.Literals([
      "active",
      "paused",
      "finished",
      "failed",
      "cancelled",
    ]),
    commandId: Schema.String,
    reason: Schema.NullOr(Schema.String),
    nextDueAt: Schema.NullOr(Schema.Int),
    lastError: Schema.NullOr(Schema.String),
    consecutiveFailures: Schema.Int,
    sessionId: Schema.String,
  }),
});

const start = (host: Awaited<ReturnType<typeof openLoop>>) =>
  host.loop.call("startSelfPaced", {
    prompt: "Check the kiln",
    requestId: "kiln-loop",
  });

it("goes on after the answer when a person stops its run to say something", async () => {
  const host = await openLoop([
    stopped,
    fauxAssistantMessage("Answered."),
    schedule,
    fauxAssistantMessage("Checked."),
  ]);
  try {
    await start(host);
    await host.drain();
    expect(await host.row()).toMatchObject({
      state: "paused",
      waitsForAnswer: true,
      lastError: null,
    });
    await host.say("Use the other model");
    await host.drain();
    expect(await host.prompts()).toEqual([
      "Check the kiln",
      "Use the other model",
      "Check the kiln",
    ]);
    expect(await host.row()).toMatchObject({
      state: "active",
      nextDueAt: startAt + 600_000,
      lastError: null,
    });
  } finally {
    await host.dispose();
  }
});

it("lets the run that answers a person choose the loop's next time", async () => {
  const host = await openLoop([
    stopped,
    schedule,
    fauxAssistantMessage("Answered, next check in ten minutes."),
  ]);
  try {
    await start(host);
    await host.drain();
    await host.say("How is it going?");
    await host.drain();
    expect(await host.row()).toMatchObject({
      state: "active",
      nextDueAt: startAt + 600_000,
      reason: "check the kiln",
    });
    expect(await host.prompts()).toHaveLength(2);
  } finally {
    await host.dispose();
  }
});

it("goes on when its run ends early for a waiting message", async () => {
  let say: () => Promise<void> = () => Promise.resolve();
  const host = await openLoop([
    async () => {
      await say();
      return fauxAssistantMessage("You wrote, so I stop here.");
    },
    fauxAssistantMessage("Answered."),
    schedule,
    fauxAssistantMessage("Checked."),
  ]);
  say = async () => {
    await host.say("One question");
  };
  try {
    await start(host);
    await host.drain();
    expect(await host.prompts()).toEqual([
      "Check the kiln",
      "One question",
      "Check the kiln",
    ]);
    expect(await host.row()).toMatchObject({
      state: "active",
      nextDueAt: startAt + 600_000,
    });
  } finally {
    await host.dispose();
  }
});

it("goes on when a person's message joined its run", async () => {
  let say: () => Promise<void> = () => Promise.resolve();
  const host = await openLoop([
    async () => {
      await say();
      return fauxAssistantMessage("Checking.");
    },
    fauxAssistantMessage("Answered you."),
    schedule,
    fauxAssistantMessage("Checked."),
  ]);
  say = async () => {
    await host.say("One question", "person", "steer");
  };
  try {
    await start(host);
    await host.drain();
    expect(await host.prompts()).toEqual([
      "Check the kiln",
      "One question",
      "Check the kiln",
    ]);
    expect(await host.row()).toMatchObject({
      state: "active",
      nextDueAt: startAt + 600_000,
    });
  } finally {
    await host.dispose();
  }
});

it("keeps a fixed loop after its run is stopped, at its next time after the answer", async () => {
  const host = await openLoop([stopped, fauxAssistantMessage("Answered.")]);
  try {
    await host.loop.call("loop", {
      action: "start",
      text: "45m Check the kiln",
      requestId: "fixed",
    });
    await host.drain();
    await host.say("Use the other model");
    await host.drain();
    expect(await host.row()).toMatchObject({
      state: "active",
      nextDueAt: startAt + 45 * 60_000,
    });
  } finally {
    await host.dispose();
  }
});

it("a model switch during a run leaves the loop alone", async () => {
  let change: () => Promise<void> = () => Promise.resolve();
  const host = await openLoop([
    async () => {
      await change();
      return schedule();
    },
    fauxAssistantMessage("Checked."),
  ]);
  change = async () => {
    await Effect.runPromise(
      host.agent.session("kiln").modelPreference.set({
        providerId: "faux",
        modelId: "other",
      }),
    );
  };
  try {
    await start(host);
    await host.drain();
    expect(await host.row()).toMatchObject({
      state: "active",
      nextDueAt: startAt + 600_000,
    });
  } finally {
    await host.dispose();
  }
});

it("waits for a person after a stop: neither time nor another Agent starts it", async () => {
  const host = await openLoop([
    stopped,
    fauxAssistantMessage("Mail read."),
    fauxAssistantMessage("Answered."),
    schedule,
    fauxAssistantMessage("Checked."),
  ]);
  try {
    await start(host);
    await host.drain();
    vi.setSystemTime(startAt + 86_400_000);
    await host.drain();
    await host.say("Sub-agent report", "host");
    await host.drain();
    expect(await host.row()).toMatchObject({ state: "paused" });
    expect(await host.prompts()).toHaveLength(2);
    await host.say("Go on");
    await host.drain();
    expect(await host.row()).toMatchObject({ state: "active" });
  } finally {
    await host.dispose();
  }
});

it("stays paused after a message when a person paused it", async () => {
  const host = await openLoop([stopped, fauxAssistantMessage("Answered.")]);
  try {
    await start(host);
    await host.drain();
    await host.loop.call("pause", {});
    await host.say("Something else");
    await host.drain();
    expect(await host.row()).toMatchObject({ state: "paused" });
    expect(await host.prompts()).toHaveLength(2);
  } finally {
    await host.dispose();
  }
});

it("ends for good when a person stops the loop itself", async () => {
  const host = await openLoop([stopped, fauxAssistantMessage("Answered.")]);
  try {
    await start(host);
    await host.drain();
    await host.loop.call("stop", {});
    await host.say("Something else");
    await host.drain();
    expect(await host.row()).toMatchObject({ state: "cancelled" });
    expect(await host.prompts()).toHaveLength(2);
  } finally {
    await host.dispose();
  }
});

it("lists a waiting loop with an even pace in the shape installed Apps read", async () => {
  const host = await openLoop([stopped]);
  try {
    await host.loop.call("loop", {
      action: "start",
      text: "45m Check the kiln",
      requestId: "fixed",
    });
    await host.drain();
    const row = await host.row();
    expect(row).toMatchObject({
      waitsForAnswer: true,
      interval: { everyMs: 45 * 60_000 },
    });
    const page = await readAgentSchedulePage("agent", host, {
      after: { agentId: "agent", kind: "loop" },
    });
    const controlled = await controlAgentScheduleWithContent(
      host,
      {
        agentId: "agent",
        kind: "loop",
        sessionId: "kiln",
        loopId: row.loopId,
      },
      "pause",
    );
    const read = Schema.decodeUnknownSync(releasedLoopRow, {
      onExcessProperty: "error",
    });
    expect(
      [...page.items, controlled].map((item) => read(item).schedule),
    ).toMatchObject([
      { state: "paused", reason: "every 45 minutes", expiresAt: null },
      { state: "paused", reason: "every 45 minutes", expiresAt: null },
    ]);
  } finally {
    await host.dispose();
  }
});
