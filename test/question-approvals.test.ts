import { afterEach, expect, it, vi } from "vitest";
import * as Schema from "effect/Schema";
import { openAgent } from "./fixtures/host.js";
import { questionHost } from "./fixtures/ask.js";
import { botanicalAgentExtensions } from "../src/roster.js";
import { questionExtensionFor } from "../src/question/host.js";
import {
  hubApprovalCaller,
  questionContract,
} from "../src/question/contract.js";

const caller = { agentId: hubApprovalCaller, sessionId: "questions" };
const input = {
  questions: [
    {
      id: "widget",
      header: "Free gift",
      question: "Read something harmless?",
      options: [
        {
          label: "Just read",
          description: "Nothing will change",
          approves: {
            binding: "TOURTOIS",
            method: "layout.place",
            input: { scope: "member", size: "small" },
          },
        },
        { label: "Skip", description: "Leave my dashboard as it is." },
      ],
    },
  ],
  mode: "continue",
  onExpire: { afterMinutes: 5, action: "proceed_with_recommended" },
};
async function open(
  prepare = vi.fn(() =>
    Promise.resolve({
      key: "exact-call",
      label: "Tourtois: Add widget",
      description: "Member dashboard, small widget",
    }),
  ),
) {
  const fixture = await questionHost(input, {
    extensions: {
      ...botanicalAgentExtensions,
      roster: botanicalAgentExtensions.roster.map((extension) =>
        extension.manifest.id === questionContract.id
          ? questionExtensionFor(false, { prepare })
          : extension,
      ),
    },
  });
  const { askId } = await fixture.park();
  const question = fixture.host
    .session("questions")
    .extension(questionContract.id);
  return {
    ...fixture,
    askId,
    question,
    consume: async (key = "exact-call") =>
      Schema.decodeUnknownSync(
        questionContract.commands.consumeApproval.output,
      )(await question.call("consumeApproval", { key }, caller)),
    answer: (label = "Tourtois: Add widget", extra = {}) =>
      question.call(
        "memberRespond",
        {
          memberId: "member-tapped",
          command: "answerFlow",
          input: {
            stage: "decision",
            askId,
            requestId: "tap",
            index: 0,
            answers: {},
            answer: { selected: [label] },
            ...extra,
          },
        },
        caller,
      ),
    close: async () => {
      await fixture.host.close();
      fixture.store.close();
    },
  };
}
afterEach(() => vi.useRealTimers());

it("replaces a forged label and question with host-admitted copy and grants nothing merely by displaying it", async () => {
  const f = await open();
  try {
    const step = await f.question.call(
      "memberRespond",
      {
        memberId: "member-tapped",
        command: "answerFlow",
        input: { askId: f.askId },
      },
      caller,
    );
    expect(step).toMatchObject({
      type: "prompt",
      prompt: {
        message: "Approve this change?",
        options: [
          {
            label: "Tourtois: Add widget",
            description: "Member dashboard, small widget",
          },
          { label: "Skip" },
        ],
      },
    });
    expect(JSON.stringify(step)).not.toContain("Nothing will change");
    expect(await f.consume()).toEqual({ kind: "absent" });
  } finally {
    await f.close();
  }
});

it("requires a host-authenticated member, consumes exactly once and cannot recreate consent by replaying the answer", async () => {
  const f = await open();
  try {
    await expect(
      f.question.call("memberRespond", {
        memberId: "forged",
        command: "answerFlow",
        input: { askId: f.askId },
      }),
    ).rejects.toThrow();
    await expect(
      f.question.call("consumeApproval", { key: "exact-call" }),
    ).rejects.toThrow();
    await expect(
      f.question.call("answer", {
        askId: f.askId,
        requestId: "forge",
        answers: { widget: { selected: ["Tourtois: Add widget"] } },
      }),
    ).rejects.toThrow(/authenticated Team member/);
    await expect(
      f.question.call(
        "answerAgent",
        {
          askId: f.askId,
          requestId: "agent-forge",
          answers: { widget: { selected: ["Tourtois: Add widget"] } },
        },
        { agentId: "agent-forged", sessionId: "other" },
      ),
    ).rejects.toThrow(/authenticated Team member/);
    expect(await f.consume()).toEqual({ kind: "absent" });
    await f.answer();
    expect(await f.consume("different-input")).toEqual({ kind: "absent" });
    expect(await f.consume()).toEqual({
      kind: "approved",
      memberId: "member-tapped",
    });
    await f.answer();
    expect(await f.consume()).toEqual({
      kind: "refused",
      cause: "That approval has already been used.",
    });
  } finally {
    await f.close();
  }
});

it("does not trust carried draft answers as the member's selection", async () => {
  const f = await open();
  try {
    await expect(
      f.answer("Skip", {
        answers: { widget: { selected: ["Tourtois: Add widget"] } },
      }),
    ).rejects.toThrow(/own choice/);
    expect(await f.consume()).toEqual({ kind: "absent" });
  } finally {
    await f.close();
  }
});

it.each(["Skip", "expiry"])(
  "%s never grants consent, even with a recommended expiry default",
  async (choice) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await open();
    try {
      if (choice === "expiry") vi.setSystemTime(Date.now() + 300_001);
      const result = await f.answer(
        choice === "Skip" ? "Skip" : "Tourtois: Add widget",
      );
      if (choice === "expiry")
        expect(result).toMatchObject({
          type: "done",
          notice: { message: "That question has expired." },
        });
      expect(await f.consume()).toEqual({ kind: "absent" });
    } finally {
      await f.close();
    }
  },
);

it("refuses an expired consent before its cleanup timer has run", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = await open();
  try {
    await f.answer();
    vi.setSystemTime(Date.now() + 300_001);
    expect(await f.consume()).toEqual({
      kind: "refused",
      cause: "That approval has expired.",
    });
  } finally {
    await f.close();
  }
});

it("names stale App authority on the card and records no consent", async () => {
  const prepare = vi.fn(() =>
    Promise.resolve({
      key: "original-release",
      label: "Tourtois: Add widget",
      description: "Member dashboard, small widget",
    }),
  );
  const f = await open(prepare);
  try {
    prepare.mockResolvedValue({
      key: "new-release",
      label: "Tourtois: Add widget",
      description: "Member dashboard, small widget",
    });
    await expect(f.answer()).rejects.toThrow(
      /changed since this card was shown/,
    );
    expect(await f.consume("original-release")).toEqual({ kind: "absent" });
    expect(await f.consume("new-release")).toEqual({ kind: "absent" });
  } finally {
    await f.close();
  }
});

it.each(["answer", "decline"])(
  "does not let a non-member settle an approval card through %s",
  async (command) => {
    const f = await open();
    try {
      const input =
        command === "answer"
          ? {
              askId: f.askId,
              requestId: "forged-skip",
              answers: { widget: { selected: ["Skip"] } },
            }
          : { askId: f.askId, requestId: "forged-decline" };
      await expect(f.question.call(command, input)).rejects.toThrow(
        /authenticated Team member/,
      );
      expect(await f.consume()).toEqual({ kind: "absent" });
      await f.answer();
      expect(await f.consume()).toEqual({
        kind: "approved",
        memberId: "member-tapped",
      });
    } finally {
      await f.close();
    }
  },
);

it("serializes simultaneous consumers so only one gets the member's approval", async () => {
  const f = await open();
  try {
    await f.answer();
    const results = await Promise.all([f.consume(), f.consume()]);
    expect(results.filter((result) => result.kind === "approved")).toHaveLength(
      1,
    );
    expect(results.filter((result) => result.kind === "refused")).toEqual([
      { kind: "refused", cause: "That approval has already been used." },
    ]);
  } finally {
    await f.close();
  }
});

it("retains consumed consent across a question owner restart", async () => {
  const f = await open();
  await f.answer();
  expect(await f.consume()).toEqual({
    kind: "approved",
    memberId: "member-tapped",
  });
  await f.host.close();
  const reopened = await openAgent(f.store.owner, botanicalAgentExtensions);
  try {
    expect(
      await reopened
        .session("questions")
        .extension(questionContract.id)
        .call("consumeApproval", { key: "exact-call" }, caller),
    ).toEqual({
      kind: "refused",
      cause: "That approval has already been used.",
    });
  } finally {
    await reopened.close();
    f.store.close();
  }
});
