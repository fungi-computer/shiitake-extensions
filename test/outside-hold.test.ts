import {
  bindAgentExtension,
  bindSessionExtension,
} from "@fungi.computer/session-wire";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { fauxModel } from "@fungi.computer/mule/testing";
import * as Effect from "effect/Effect";
import { afterEach, expect, it, vi } from "vitest";

import { almanacContract } from "../src/almanac/contract.js";
import { almanacExtension } from "../src/almanac/host.js";
import { loopContract } from "../src/loop/contract.js";
import { loopExtension } from "../src/loop/host.js";
import { grantAll, openAgent, sqliteOwner } from "./fixtures/host.js";

const held = "Their channel no longer allows tools.";
const outside = JSON.stringify({
  workOrigin: {
    kind: "outside",
    sources: [{ sessionId: "s", bindingId: "b", provider: "web" }],
  },
});

afterEach(() => {
  vi.useRealTimers();
});

/** An Agent whose host holds every repeat of outside work while `lowered`. */
async function openHeld(state: { lowered: boolean; calls: number }) {
  const store = sqliteOwner();
  const open = () =>
    openAgent(store.owner, grantAll([almanacExtension, loopExtension]), {
      holdRepeat: (meta) =>
        Promise.resolve(
          state.lowered && JSON.stringify(meta ?? null).includes("outside")
            ? held
            : undefined,
        ),
      model: {
        acquire: () =>
          Effect.sync(() => {
            state.calls += 1;
            const faux = fauxModel([]);
            faux.setResponses([fauxAssistantMessage("done")]);
            return {
              retryable: () => false,
              model: faux.model,
              stream: faux.stream,
              release: Effect.void,
            };
          }),
      },
    });
  let host = await open();
  /** Make one accepted work an outside visitor's. */
  const markOutside = (workId: string) =>
    store.owner.sql.exec(
      "UPDATE session_work_metadata SET meta_json=? WHERE work_id=?",
      outside,
      workId,
    );
  const markAllOutside = () =>
    store.owner.sql.exec(
      "UPDATE session_work_metadata SET meta_json=?",
      outside,
    );
  return {
    host: () => host,
    restart: async () => {
      await host.close();
      host = await open();
    },
    markOutside,
    markAllOutside,
    dispose: async () => {
      await host.close();
      store.close();
    },
  };
}

const hour = (value: number) =>
  new Date(`2026-09-26T${String(value).padStart(2, "0")}:00:05Z`);

it("pauses an outside loop with the reason instead of calling the model, keeps a member loop going, and resumes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-26T12:00:30Z"));
  const state = { lowered: false, calls: 0 };
  const fixture = await openHeld(state);
  const host = fixture.host();
  try {
    const loop = (sessionId: string) =>
      bindSessionExtension(fixture.host().session(sessionId), loopContract);
    const start = async (sessionId: string) =>
      (
        await loop(sessionId).call("startFixedInterval", {
          requestId: sessionId,
          prompt: "Check the ferns",
          expression: "0 * * * *",
          timeZone: "UTC",
        })
      ).accepted.commandId;
    fixture.markOutside(await start("visitor"));
    await start("member");
    await host.drain();
    expect(state.calls).toBe(2);

    state.lowered = true;
    vi.setSystemTime(hour(13));
    await host.drain();
    expect(state.calls).toBe(3);
    const rows = await bindAgentExtension(host, loopContract).call("list", {});
    expect(JSON.stringify(rows)).toContain(held);
    expect(rows).toMatchObject(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: "visitor", state: "paused" }),
        expect.objectContaining({ sessionId: "member", state: "active" }),
      ]),
    );

    // A resume while the channel is still lowered pauses it again, also from
    // a new Agent over the same store, as after a restart.
    await fixture.restart();
    await loop("visitor").call("resume", {});
    vi.setSystemTime(hour(14));
    await fixture.host().drain();
    expect(state.calls).toBe(4);
    state.lowered = false;
    await loop("visitor").call("resume", {});
    vi.setSystemTime(hour(15));
    await fixture.host().drain();
    expect(state.calls).toBe(6);
  } finally {
    await fixture.dispose();
  }
});

it("pauses an outside schedule with the reason instead of calling the model", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-26T12:00:30Z"));
  const state = { lowered: false, calls: 0 };
  const fixture = await openHeld(state);
  const host = fixture.host();
  try {
    const almanac = bindAgentExtension(host, almanacContract);
    const { id } = await almanac.call("createRecurring", {
      requestId: "hourly",
      sessionId: "garden",
      prompt: "Check the ferns",
      expression: "0 * * * *",
      timeZone: "UTC",
    });
    vi.setSystemTime(hour(13));
    await host.drain();
    expect(state.calls).toBe(1);
    // The next occurrence continues the one that ran.
    fixture.markAllOutside();

    state.lowered = true;
    vi.setSystemTime(hour(14));
    await host.drain();
    expect(state.calls).toBe(1);
    await expect(
      almanac.call("read", { scheduleId: id }),
    ).resolves.toMatchObject({ state: "paused", lastError: held });

    state.lowered = false;
    await almanac.call("resume", { scheduleId: id });
    vi.setSystemTime(hour(15));
    await host.drain();
    expect(state.calls).toBe(2);
  } finally {
    await fixture.dispose();
  }
});
