import { bindSessionExtension } from "@fungi.computer/session-wire";
import { expect, it } from "vitest";
import { z } from "zod";

import { goalContract } from "../src/goal/contract.js";
import { goalExtension } from "../src/goal/host.js";
import { loopContract } from "../src/loop/contract.js";
import { loopExtension } from "../src/loop/host.js";
import { planExtension } from "../src/plan/host.js";
import { questionContract } from "../src/question/contract.js";
import { questionExtension } from "../src/question/host.js";
import { grantAll, openAgent, sqliteOwner } from "./fixtures/host.js";

/** Leave a saved goal in the v7 representation, before causal provenance existed. */
function retainPreOriginGoal(store: ReturnType<typeof sqliteOwner>): void {
  store.owner.sql.exec(
    "UPDATE shiitake_extension_state SET state_version = 7 WHERE extension_id = ?",
    "botanical-session-goal",
  );
  const storedGoal = z
    .object({ value_json: z.string() })
    .parse(
      store.owner.sql
        .exec(
          "SELECT value_json FROM shiitake_extension_records WHERE extension_id = ? AND collection = ?",
          "botanical-session-goal",
          "goals",
        )
        .one(),
    );
  const oldGoalValue = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(storedGoal.value_json));
  delete oldGoalValue.causalWorkId;
  store.owner.sql.exec(
    "UPDATE shiitake_extension_records SET value_json = ? WHERE extension_id = ? AND collection = ?",
    JSON.stringify(oldGoalValue),
    "botanical-session-goal",
    "goals",
  );
}

it("reopens pre-origin Goal/Loop/Plan records without rewriting their bytes", async () => {
  const store = sqliteOwner();
  const roster = grantAll([goalExtension, loopExtension, planExtension]);
  let host = await openAgent(store.owner, roster);
  try {
    const goal = bindSessionExtension(host.session("garden"), goalContract);
    const admitted = await goal.call("set", {
      objective: "Keep the installed conversation usable",
      expectedRevision: null,
      requestId: "installed-goal",
    });
    const loop = bindSessionExtension(host.session("garden"), loopContract);
    await loop.call("startSelfPaced", {
      prompt: "Keep checking",
      requestId: "installed-loop",
    });
    await host.close();
    // Current records keep their representation across a cold reopen.
    for (const [id, version] of [
      ["botanical-session-goal", 7],
      ["botanical-session-loop", 3],
      ["botanical-session-plan", 2],
    ] as const)
      store.owner.sql.exec(
        "UPDATE shiitake_extension_state SET state_version = ? WHERE extension_id = ?",
        version,
        id,
      );
    const storedLoop = z
      .object({ value_json: z.string() })
      .parse(
        store.owner.sql
          .exec(
            "SELECT value_json FROM shiitake_extension_records WHERE extension_id = ? AND collection = ?",
            "botanical-session-loop",
            "loops",
          )
          .one(),
      );
    const oldLoopValue = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(storedLoop.value_json));
    delete oldLoopValue.consecutiveFailures;
    store.owner.sql.exec(
      "UPDATE shiitake_extension_records SET value_json = ? WHERE extension_id = ? AND collection = ?",
      JSON.stringify(oldLoopValue),
      "botanical-session-loop",
      "loops",
    );
    retainPreOriginGoal(store);
    const records = () =>
      store.owner.sql
        .exec(
          "SELECT * FROM shiitake_extension_records ORDER BY extension_id, collection, key",
        )
        .toArray();
    const before = records();
    host = await openAgent(store.owner, roster);
    const session = host.session("garden");
    const snapshot = await session.read();
    const reopened = bindSessionExtension(session, goalContract);
    expect(reopened.view(snapshot)).toMatchObject({
      status: "running",
      // A graceful close leaves the goal live; the store reopens it as it was.
      value: { goal: admitted.goal },
    });
    const reopenedLoop = bindSessionExtension(session, loopContract);
    expect(reopenedLoop.view(snapshot)).toMatchObject({
      status: "running",
      value: { loop: { consecutiveFailures: 0 } },
    });
    expect(records()).toEqual(before);
    await expect(reopenedLoop.call("pause", {})).resolves.toMatchObject({
      state: "paused",
      consecutiveFailures: 0,
    });
    expect(
      store.owner.sql
        .exec(
          "SELECT extension_id, state_version FROM shiitake_extension_state ORDER BY extension_id",
        )
        .toArray(),
    ).toEqual([
      { extension_id: "botanical-session-goal", state_version: 8 },
      { extension_id: "botanical-session-loop", state_version: 4 },
      { extension_id: "botanical-session-plan", state_version: 2 },
    ]);
  } finally {
    await host.close();
    store.close();
  }
});

it("opens Question while leaving the retired installed Ask ledger untouched", async () => {
  const store = sqliteOwner();
  const roster = grantAll([
    goalExtension,
    loopExtension,
    planExtension,
    questionExtension,
  ]);
  let host = await openAgent(store.owner, roster);
  try {
    const goal = bindSessionExtension(host.session("garden"), goalContract);
    const admitted = await goal.call("set", {
      objective: "Preserve the installed state through the Question rename",
      expectedRevision: null,
      requestId: "question-rename-goal",
    });
    await host.close();
    // The installed Ask ledger was v1. Represent the old installed
    // owner identity without introducing a runtime alias or migration.
    store.owner.sql.exec(
      "UPDATE shiitake_extension_state SET extension_id = ?, state_version = 1 WHERE extension_id = ?",
      "botanical-session-ask",
      "botanical-session-question",
    );
    retainPreOriginGoal(store);
    const records = () =>
      store.owner.sql
        .exec(
          "SELECT * FROM shiitake_extension_records ORDER BY extension_id, collection, key",
        )
        .toArray();
    const before = records();
    host = await openAgent(store.owner, roster);
    const session = host.session("garden");
    const snapshot = await session.read();
    expect(
      bindSessionExtension(session, goalContract).view(snapshot),
    ).toMatchObject({
      status: "running",
      // A graceful close leaves the goal live; the store reopens it as it was.
      value: { goal: admitted.goal },
    });
    expect(
      bindSessionExtension(session, questionContract).view(snapshot),
    ).toMatchObject({
      status: "running",
      value: { asks: [] },
    });
    expect(records()).toEqual(before);
    expect(
      store.owner.sql
        .exec(
          "SELECT extension_id,state_version FROM shiitake_extension_state ORDER BY extension_id",
        )
        .toArray(),
    ).toEqual([
      { extension_id: "botanical-session-ask", state_version: 1 },
      { extension_id: "botanical-session-goal", state_version: 8 },
      { extension_id: "botanical-session-loop", state_version: 4 },
      { extension_id: "botanical-session-plan", state_version: 2 },
      { extension_id: "botanical-session-question", state_version: 2 },
    ]);
  } finally {
    await host.close();
    store.close();
  }
});
