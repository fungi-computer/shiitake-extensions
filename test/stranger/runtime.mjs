import assert from "node:assert/strict";
import * as Schema from "effect/Schema";
import {
  LoopCommandInput,
  loopContract,
} from "@fungi.computer/shiitake-extensions/loop";
import {
  agentSchedulePageSchema,
  agentScheduleTargetSchema,
} from "@fungi.computer/shiitake-extensions/schedules";
// Load the native entrypoint without invoking an owner operation in this codec smoke.
import "@fungi.computer/shiitake-extensions/schedules/client";
assert.deepEqual(
  Schema.decodeUnknownSync(LoopCommandInput)({ action: "pause" }),
  { action: "pause" },
);
assert.equal(loopContract.commands.loop.scope, "session");
assert.deepEqual(
  Schema.decodeUnknownSync(agentSchedulePageSchema)({ items: [], next: null }),
  { items: [], next: null },
);
const target = {
  agentId: "agent-a",
  kind: "loop",
  sessionId: "session-a",
  loopId: "loop-a",
};
assert.deepEqual(agentScheduleTargetSchema.parse(target), target);

const { default: almanacClient } =
  await import("@fungi.computer/shiitake-extensions/almanac/client");
assert.equal(almanacClient.id, "botanical-almanac");
assert.deepEqual(almanacClient.contribute(undefined).panel, []);

const { selectHome } =
  await import("@fungi.computer/shiitake-extensions/home/client");
const selections = [];
await selectHome(
  {
    extension: (extension) => ({
      call: (command, input) => {
        selections.push({ extension, command, input });
        return Promise.resolve({
          type: "done",
          notice: { type: "success", message: "Home: studio" },
        });
      },
    }),
  },
  "studio",
);
assert.deepEqual(selections, [
  {
    extension: "botanical-home",
    command: "home",
    input: { name: "studio" },
  },
]);

const { memoryContract } =
  await import("@fungi.computer/shiitake-extensions/memory");
const { memoryExtension, memoryGrant } =
  await import("@fungi.computer/shiitake-extensions/memory/host");
assert.deepEqual(
  Schema.decodeUnknownSync(memoryContract.commands.memory.input)({
    setting: "off",
  }),
  { setting: "off" },
);
assert.equal(memoryContract.commands.memory.scope, "session");
assert.deepEqual(memoryGrant.capabilities, [
  "state",
  "prompt",
  "commands",
  "run_tools",
]);
const localMemory = memoryExtension();
assert.equal(localMemory.extension.manifest.id, "botanical-memory");
const hostedMemory = memoryExtension(
  (port) => (input, context) => port.read(input, context),
);
assert.equal(hostedMemory.extension.manifest.id, "botanical-memory");
