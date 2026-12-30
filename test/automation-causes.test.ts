import {
  bindAgentExtension,
  bindSessionExtension,
} from "@fungi.computer/session-wire";
import { expect, it } from "vitest";

import { almanacContract } from "../src/almanac/contract.js";
import { almanacExtension } from "../src/almanac/host.js";
import { goalContract } from "../src/goal/contract.js";
import { goalExtension } from "../src/goal/host.js";
import { loopContract } from "../src/loop/contract.js";
import { loopExtension } from "../src/loop/host.js";
import { readAutomationCauses } from "../src/schedules/client.js";
import { grantAll, openAgent, sqliteOwner } from "./fixtures/host.js";

const source = { sessionId: "s", bindingId: "b", provider: "web" };

it("counts live loops, goals and schedules by the recorded cause, and nothing else", async () => {
  const store = sqliteOwner();
  const host = await openAgent(
    store.owner,
    grantAll([almanacExtension, goalExtension, loopExtension]),
  );
  try {
    const loop = async (sessionId: string) =>
      (
        await bindSessionExtension(host.session(sessionId), loopContract).call(
          "startFixedInterval",
          {
            requestId: sessionId,
            prompt: "Private Loop instruction",
            expression: "0 * * * *",
            timeZone: "UTC",
          },
        )
      ).accepted.commandId;
    const record = (sessionId: string, workId: string, meta: string) =>
      store.owner.sql.exec(
        "UPDATE session_work_metadata SET meta_json=? WHERE session_id=? AND work_id=?",
        meta,
        sessionId,
        workId,
      );
    await loop("member");
    record(
      "outside",
      await loop("outside"),
      JSON.stringify({
        workOrigin: { kind: "outside", sources: [source] },
      }),
    );
    record(
      "unknown",
      await loop("unknown"),
      JSON.stringify({ workOrigin: { kind: "unknown" } }),
    );
    const unrecorded = await loop("unrecorded");
    store.owner.sql.exec(
      "DELETE FROM session_work_metadata WHERE work_id=?",
      unrecorded,
    );
    await bindSessionExtension(host.session("aim"), goalContract).call("set", {
      requestId: "aim",
      objective: "Private objective",
      expectedRevision: null,
    });
    await bindAgentExtension(host, almanacContract).call("createOneShot", {
      requestId: "later",
      sessionId: "garden",
      prompt: "Private Almanac instruction",
      dueAt: Date.now() + 3_600_000,
    });

    await expect(readAutomationCauses(host)).resolves.toStrictEqual({
      unrecorded: 1,
      unknown: 1,
      outside: 1,
      member: 3,
    });
  } finally {
    await host.close();
    store.close();
  }
});
