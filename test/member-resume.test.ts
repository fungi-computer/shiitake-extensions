import {
  FungiMessageMetaSchema,
  mergeWorkMetadata,
} from "@fungi.computer/agar/agents";
import { bindAgentExtension } from "@fungi.computer/session-wire";
import { afterEach, expect, it, vi } from "vitest";
import { WhistleCatalogStepSchema } from "@fungi.computer/whistle/catalog";
import * as Schema from "effect/Schema";
import type { InputSource } from "@fungi.computer/shiitake";
import type {
  Json,
  ExtensionCommandCallerV0,
} from "@fungi.computer/session-wire/extensions";

import { almanacContract } from "../src/almanac/contract.js";
import { almanacExtension } from "../src/almanac/host.js";
import { loopContract } from "../src/loop/contract.js";
import { loopExtension } from "../src/loop/host.js";
import { goalContract } from "../src/goal/contract.js";
import { goalExtension } from "../src/goal/host.js";
import { grantAll, openAgent, run, sqliteOwner } from "./fixtures/host.js";

const member = {
  author: {
    kind: "member",
    id: "member-now",
    name: "Member",
    authority: { kind: "team", role: "member" },
  },
} as const;
const unknown = { workOrigin: { kind: "unknown" } };
const hour = (value: number) =>
  new Date(`2026-09-26T${String(value).padStart(2, "0")}:00:05Z`);

afterEach(() => vi.useRealTimers());

it("a member's Resume gives an unknown loop a durable new member cause", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(hour(12));
  const store = sqliteOwner();
  const open = () =>
    openAgent(store.owner, grantAll([almanacExtension, loopExtension]), {
      meta: { schema: FungiMessageMetaSchema, mergeWork: mergeWorkMetadata },
      holdRepeat: (meta) =>
        Promise.resolve(
          meta !== undefined && JSON.stringify(meta).includes('"unknown"')
            ? "Paused: we cannot tell who started this. Press Resume to continue it as your Team's own work."
            : undefined,
        ),
    });
  let host = await open();
  try {
    await run(
      host.agent
        .session("garden")
        .extension(loopContract.id)
        .call("startFixedInterval", {
          requestId: "hourly",
          prompt: "Check the ferns",
          expression: "0 * * * *",
          timeZone: "UTC",
        }),
    );
    await host.drain();
    const old = {
      ...unknown,
      author: {
        kind: "member",
        id: "old-owner",
        name: "Old owner",
        authority: { kind: "team", role: "owner" },
      },
    };
    store.owner.sql.exec(
      "UPDATE session_work_metadata SET meta_json=?",
      JSON.stringify(old),
    );
    vi.setSystemTime(hour(13));
    await host.drain();
    await expect(
      bindAgentExtension(host, loopContract).call("list", {}),
    ).resolves.toMatchObject([{ state: "paused" }]);
    await run(
      host.agent
        .withMeta(member, "person")
        .session("garden")
        .extension(loopContract.id)
        .call("resume", {}),
    );
    // The durable receipt keeps the current member's role, never the older
    // owner's, while leaving the old work's evidence untouched.
    const receipt = store.owner.sql
      .exec(
        `SELECT m.meta_json,r.resumed_at FROM session_work_resumptions r
       JOIN session_work_metadata m USING(session_id,work_id)`,
      )
      .one();
    expect(receipt).toMatchObject({
      meta_json: JSON.stringify(member),
      resumed_at: hour(13).getTime(),
    });
    expect(
      store.owner.sql
        .exec(
          "SELECT * FROM session_work_metadata WHERE meta_json=?",
          JSON.stringify(old),
        )
        .toArray(),
    ).not.toHaveLength(0);
    await host.close();
    host = await open();
    vi.setSystemTime(hour(14));
    await host.drain();
    await expect(
      bindAgentExtension(host, loopContract).call("list", {}),
    ).resolves.toMatchObject([{ state: "active" }]);
    await expect(
      bindAgentExtension(host, loopContract).call("causes", {}),
    ).resolves.toMatchObject({ member: 1, unknown: 0 });
  } finally {
    await host.close();
    store.close();
  }
});

it.each([
  { source: "host", meta: member },
  { source: "app", meta: member },
  { source: "agent", meta: member },
  { source: "person", meta: undefined },
  {
    source: "person",
    meta: { author: { kind: "app", id: "app", name: "App" } },
  },
  {
    source: "person",
    meta: { author: { kind: "team-key", id: "key", name: "Key" } },
  },
  {
    source: "person",
    meta: {
      author: { kind: "channel", channel: "visitor", id: "v", name: "Visitor" },
    },
  },
  {
    source: "person",
    meta: member,
    caller: { agentId: "agent", sessionId: "sender" },
  },
] satisfies readonly {
  source: InputSource;
  meta: Json | undefined;
  caller?: ExtensionCommandCallerV0;
}[])("does not cure unknown work for $source / $meta", async (input) => {
  const { source, meta } = input;
  const store = sqliteOwner();
  const host = await openAgent(store.owner, grantAll([loopExtension]), {
    meta: { schema: FungiMessageMetaSchema, mergeWork: mergeWorkMetadata },
  });
  try {
    const loop = host.agent.session("garden").extension(loopContract.id);
    await run(
      loop.call("startFixedInterval", {
        requestId: "old",
        prompt: "Check",
        expression: "0 * * * *",
        timeZone: "UTC",
      }),
    );
    await host.drain();
    store.owner.sql.exec(
      "UPDATE session_work_metadata SET meta_json=?",
      JSON.stringify(unknown),
    );
    await run(loop.call("pause", {}));
    await run(
      host.agent
        .withMeta(meta, source)
        .session("garden")
        .extension(loopContract.id)
        .call("resume", {}, "caller" in input ? input.caller : undefined),
    );
    await expect(
      bindAgentExtension(host, loopContract).call("causes", {}),
    ).resolves.toMatchObject({ unknown: 1, member: 0 });
    expect(
      store.owner.sql.exec("SELECT * FROM session_work_resumptions").toArray(),
    ).toHaveLength(0);
  } finally {
    await host.close();
    store.close();
  }
});

it.each(["outside", "unknown"] as const)(
  "a signed-in member cannot cure %s work with a known outside source",
  async (kind) => {
    const store = sqliteOwner();
    const host = await openAgent(store.owner, grantAll([loopExtension]), {
      meta: { schema: FungiMessageMetaSchema, mergeWork: mergeWorkMetadata },
    });
    try {
      const loop = host.agent.session("garden").extension(loopContract.id);
      await run(
        loop.call("startFixedInterval", {
          requestId: "old",
          prompt: "Check",
          expression: "0 * * * *",
          timeZone: "UTC",
        }),
      );
      await host.drain();
      store.owner.sql.exec(
        "UPDATE session_work_metadata SET meta_json=?",
        JSON.stringify({
          workOrigin: {
            kind,
            sources: [
              { sessionId: "v", bindingId: "channel", provider: "web" },
            ],
          },
        }),
      );
      await run(loop.call("pause", {}));
      await run(
        host.agent
          .withMeta(member, "person")
          .session("garden")
          .extension(loopContract.id)
          .call("resume", {}),
      );
      await expect(
        bindAgentExtension(host, loopContract).call("causes", {}),
      ).resolves.toMatchObject({ [kind]: 1, member: 0 });
      expect(
        store.owner.sql
          .exec("SELECT * FROM session_work_resumptions")
          .toArray(),
      ).toHaveLength(0);
    } finally {
      await host.close();
      store.close();
    }
  },
);

it("a person's goal Resume takes over an old unknown goal", async () => {
  const store = sqliteOwner();
  const host = await openAgent(store.owner, grantAll([goalExtension]), {
    meta: { schema: FungiMessageMetaSchema, mergeWork: mergeWorkMetadata },
  });
  try {
    const goal = host.agent.session("garden").extension(goalContract.id);
    await run(
      goal.call("set", {
        requestId: "old",
        objective: "Check the ferns",
        expectedRevision: null,
      }),
    );
    await host.drain();
    store.owner.sql.exec("DELETE FROM session_work_metadata");
    const ownGoal = host.agent
      .withMeta(member, "person")
      .session("garden")
      .extension(goalContract.id);
    const menu = WhistleCatalogStepSchema.parse(
      await run(ownGoal.call("goal", {})),
    );
    if (menu.type !== "prompt" || menu.prompt.type !== "choice")
      throw new Error("Goal did not offer its menu");
    expect(menu.prompt.options).toContainEqual({
      value: "resume",
      label: "Resume goal",
    });
    expect(
      store.owner.sql.exec("SELECT * FROM session_work_resumptions").toArray(),
    ).toHaveLength(0);
    await run(ownGoal.call("goal", { action: "resume" }));
    await expect(
      bindAgentExtension(host, goalContract).call("causes", {}),
    ).resolves.toMatchObject({
      member: 1,
      unknown: 0,
      unrecorded: 0,
    });
  } finally {
    await host.close();
    store.close();
  }
});

it.each([false, true])(
  "keeps a member's active-goal continuation through old queued settlement (new outside source: %s)",
  async (outsideAfterResume) => {
    const store = sqliteOwner();
    const host = await openAgent(store.owner, grantAll([goalExtension]), {
      meta: { schema: FungiMessageMetaSchema, mergeWork: mergeWorkMetadata },
    });
    try {
      const goal = host.agent.session("garden").extension(goalContract.id);
      await run(
        goal.call("set", {
          requestId: "queued",
          objective: "Check the ferns",
          expectedRevision: null,
        }),
      );
      const old = Schema.decodeUnknownSync(Schema.String)(
        store.owner.sql.exec("SELECT work_id FROM session_work_metadata").one()
          .work_id,
      );
      store.owner.sql.exec(
        "UPDATE session_work_metadata SET meta_json=?",
        JSON.stringify(unknown),
      );
      const person = host.agent
        .withMeta(member, "person")
        .session("garden")
        .extension(goalContract.id);
      const menu = WhistleCatalogStepSchema.parse(
        await run(person.call("goal", {})),
      );
      if (menu.type !== "prompt" || menu.prompt.type !== "choice")
        throw new Error("Goal did not offer its menu");
      expect(menu.prompt.options).toContainEqual({
        value: "resume",
        label: "Continue goal",
      });
      await run(person.call("goal", { action: "resume" }));
      if (outsideAfterResume)
        store.owner.sql.exec(
          "UPDATE session_work_metadata SET meta_json=? WHERE work_id=?",
          JSON.stringify({
            workOrigin: {
              kind: "unknown",
              sources: [
                { sessionId: "visitor", bindingId: "web", provider: "web" },
              ],
            },
          }),
          old,
        );
      await host.drain();
      await expect(
        bindAgentExtension(host, goalContract).call("causes", {}),
      ).resolves.toMatchObject(
        outsideAfterResume
          ? { unknown: 1, member: 0 }
          : { member: 1, unknown: 0 },
      );
    } finally {
      await host.close();
      store.close();
    }
  },
);

it("a member's Resume takes over a schedule that predates source records", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(hour(12));
  const store = sqliteOwner();
  const host = await openAgent(store.owner, grantAll([almanacExtension]), {
    meta: { schema: FungiMessageMetaSchema, mergeWork: mergeWorkMetadata },
  });
  try {
    const almanac = bindAgentExtension(host, almanacContract);
    await almanac.call("createRecurring", {
      requestId: "old",
      sessionId: "garden",
      prompt: "Check the ferns",
      expression: "0 * * * *",
      timeZone: "UTC",
    });
    vi.setSystemTime(hour(13));
    await host.drain();
    // The old extension had schedules but no causal source collection.
    store.owner.sql.exec("DELETE FROM session_work_metadata");
    await almanac.call("pause", { scheduleId: "old" });
    await run(
      host.agent
        .withMeta(member, "person")
        .session("garden")
        .extension(almanacContract.id)
        .call("resumeSchedule", { scheduleId: "old" }),
    );
    await expect(almanac.call("causes", {})).resolves.toMatchObject({
      member: 1,
      unrecorded: 0,
    });
    vi.setSystemTime(hour(14));
    await host.drain();
    await expect(almanac.call("causes", {})).resolves.toMatchObject({
      member: 1,
      unknown: 0,
    });
  } finally {
    await host.close();
    store.close();
  }
});
