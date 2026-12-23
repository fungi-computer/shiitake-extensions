/**
 * Run in the recorded older checkout, not against the candidate extensions.
 * Produces stores through the actual v7 Goal/v1 Almanac public commands.
 */
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { fauxModel } from "@fungi.computer/mule/testing";
import { directSandbox } from "@fungi.computer/mycelium/testing";
import { fromTypedSandbox } from "@fungi.computer/mycelium/typed-sandbox";
import {
  bindAgentExtension,
  bindSessionExtension,
} from "@fungi.computer/session-wire";
import * as Effect from "effect/Effect";
import { goalExtension } from "../../src/goal/host.js";
import { goalContract } from "../../src/goal/contract.js";
import { almanacExtension } from "../../src/almanac/host.js";
import { almanacContract } from "../../src/almanac/contract.js";
import { grantAll, openAgent, run, sqliteOwner } from "./host.js";

const output = process.argv[2];
const sourceRevision = process.argv[3];
if (output === undefined || sourceRevision === undefined)
  throw new Error("Pass an empty output directory and the producing commit");
if (
  goalExtension.manifest.version !== "7.0.0" ||
  almanacExtension.manifest.version !== "1.3.0"
)
  throw new Error("Generate only with the recorded pre-provenance extensions");
await mkdir(output, { recursive: true });
const files: {
  file: string;
  sha256: string;
  extensionId: string;
  version: string;
  initialAt: number;
  dueAt: number;
}[] = [];

for (const kind of ["goal", "almanac"] as const) {
  const file =
    kind === "goal" ? "goal-v7.agent.sqlite" : "almanac-v1.agent.sqlite";
  const initialAt = Date.now();
  const store = sqliteOwner(join(output, file));
  const model = fauxModel([
    fauxAssistantMessage(
      fauxToolCall("execute", { code: "wait for the fixture timer" }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("The existing goal is waiting for its next turn."),
  ]);
  const extension = kind === "goal" ? goalExtension : almanacExtension;
  const host = await openAgent(
    store.owner,
    grantAll([extension]),
    kind === "goal"
      ? {
          model: {
            acquire: () =>
              Effect.succeed({
                retryable: () => false,
                model: model.model,
                stream: model.stream,
                release: Effect.void,
              }),
          },
          tools: {
            modules: [],
            sources: [],
            sandbox: fromTypedSandbox(
              directSandbox(async (bindings) => {
                const wait = bindings.goal?.wait;
                if (wait === undefined)
                  throw new Error("Older Goal wait was not offered");
                return await wait({
                  reason: "Continue the saved goal after restart",
                  fallbackMinutes: 1,
                });
              }),
            ),
          },
        }
      : {},
  );
  let dueAt: number;
  try {
    if (kind === "goal") {
      await bindSessionExtension(host.session("garden"), goalContract).call(
        "set",
        {
          objective: "Finish the existing garden goal",
          expectedRevision: null,
          requestId: "saved-goal",
        },
      );
      await host.drain();
    } else {
      await run(
        host.agent
          .session("garden")
          .send("Keep this existing garden conversation", {
            requestId: "saved-conversation",
          }),
      );
      await host.drain();
      await bindAgentExtension(host, almanacContract).call("createOneShot", {
        requestId: "saved-schedule",
        sessionId: "garden",
        prompt: "Run the existing garden schedule",
        dueAt: initialAt + 60_000,
      });
    }
    const pending = await host.pendingWork();
    if (pending.pending || pending.nextWakeAt === null)
      throw new Error("The older producer did not leave exactly deferred work");
    dueAt = pending.nextWakeAt;
  } finally {
    await host.close();
    store.close();
  }
  files.push({
    file,
    sha256: createHash("sha256")
      .update(await readFile(join(output, file)))
      .digest("hex"),
    extensionId: extension.manifest.id,
    version: extension.manifest.version,
    initialAt,
    dueAt,
  });
}
await writeFile(
  join(output, "producer.json"),
  JSON.stringify({ sourceRevision, files }, null, 2) + "\n",
);
console.info(JSON.stringify({ sourceRevision, files }, null, 2));
