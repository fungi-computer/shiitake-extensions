import { expect, it } from "vitest";
import { loadHomeInstructions } from "../src/home/instructions.js";

const agents = [
  "# Fern",
  "## First conversation",
  'return await skill.load({name: "setup-fungi"});',
  "## House rules",
  "Talk in plain words.",
].join("\n");

const load = (outsider: boolean) =>
  loadHomeInstructions({
    port: {
      read: ({ path }) =>
        Promise.resolve({
          path,
          content: agents,
          offset: 0,
          nextOffset: null,
          truncated: false,
        }),
    },
    executionId: "home-outsider",
    signal: new AbortController().signal,
    agentsOnly: true,
    outsider,
  }).then((pieces) => (pieces ?? []).join(""));

it("leaves the setup section out of what an outsider's run reads", async () => {
  expect(await load(true)).not.toContain("setup-fungi");
  expect(await load(true)).toContain("Talk in plain words.");
  expect(await load(false)).toContain("setup-fungi");
});
