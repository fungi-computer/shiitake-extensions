import { expect, it } from "vitest";
import * as Schema from "effect/Schema";
import { clientContributionSchemaV1 } from "@fungi.computer/shiitake/client-entry";
import { questionHost } from "./fixtures/ask.js";
import { answerThroughCatalog } from "./fixtures/answer-through-catalog.js";
import questionClient from "../src/question/client.js";
import { AskProjection } from "../src/question/contract.js";

const question = {
  id: "color",
  header: "Color",
  question: "Which color should we use?",
  options: [
    { label: "Blue", description: "Use the blue theme" },
    { label: "Green", description: "Use the green theme" },
  ],
};
const ask = (askId: string) => ({
  askId,

  questions: [question],
  status: "parked" as const,
  createdAt: 1,
  expiresAt: null,
});
const encode = Schema.encodeSync(AskProjection);
const admitted = Schema.decodeUnknownSync(clientContributionSchemaV1);
function rows(
  asks: readonly (ReturnType<typeof ask> & { toolCallId?: string })[],
) {
  if (questionClient.contribute === undefined)
    throw new Error("Missing Ask contribution");
  return admitted(
    questionClient.contribute({
      status: "running",
      revision: "sha256:ask-test",
      value: encode({ asks }),
      catalog: { protocol: "whistle.catalog/v1", commands: [] },
    }),
  ).panel;
}

it("publishes pending questions as footer rows with their existing advertised answer intent", () => {
  expect(rows([ask("ask-one")])).toEqual([
    {
      id: "ask-one",
      title: "Which color should we use?",
      detail: "Blue · Green",
      tone: "attention",
      actions: [
        {
          id: "answerFlow",
          label: "Answer",
          input: { askId: "ask-one" },
          awaiting: "question",
        },
      ],
    },
  ]);
});

it("carries the asking tool call in the answer intent, so a card ties to its call", () => {
  const [row] = rows([{ ...ask("ask-one"), toolCallId: "call-7" }]);
  expect(row?.actions?.[0]?.input).toEqual({
    askId: "ask-one",
    toolCallId: "call-7",
  });
});

it("keeps independent pending questions and removes answered or declined projections", () => {
  expect(rows([ask("ask-one"), ask("ask-two")]).map((row) => row.id)).toEqual([
    "ask-one",
    "ask-two",
  ]);
  expect(rows([ask("ask-two")]).map((row) => row.id)).toEqual(["ask-two"]);
  expect(rows([])).toEqual([]);
});

it("contributes nothing before observation or after detach", () => {
  expect(questionClient.contribute?.(undefined).panel).toEqual([]);
  expect(
    questionClient.contribute?.({
      status: "stopped",
      revision: "sha256:stopped",
      reason: "Detached",
    }).panel,
  ).toEqual([]);
});

it("a multiple question is one decision prompt", async () => {
  const fixture = await questionHost({
    mode: "continue",
    questions: [{ ...question, multiple: true }],
  });
  try {
    await fixture.park();
    const { prompts } = await answerThroughCatalog(fixture, [
      { selected: ["Blue", "Green"] },
    ]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ type: "decision", multiple: true });
  } finally {
    await fixture.host.close();
    fixture.store.close();
  }
});

it("reads the call that asked a still-open question as waiting for the person, never as a script", () => {
  const read = (toolCallId: string) =>
    questionClient.describeToolCall?.(toolCallId, {
      status: "running",
      revision: "sha256:ask-test",
      value: encode({ asks: [{ ...ask("ask-one"), toolCallId: "call-1" }] }),
      catalog: { protocol: "whistle.catalog/v1", commands: [] },
    });
  expect(read("call-1")).toEqual({
    text: "Waiting for your answer",
    own: false,
  });
  expect(read("call-2")).toBeUndefined();
});
