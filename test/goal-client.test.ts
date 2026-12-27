import * as Schema from "effect/Schema";
import { afterEach, expect, it, vi } from "vitest";
import { clientContributionSchemaV1 } from "@fungi.computer/shiitake/client-entry";
import goalClient from "../src/goal/client.js";
import {
  GoalProjection,
  GoalPauseCause,
  type EndedGoal,
  type Goal,
} from "../src/goal/contract.js";

const encode = Schema.encodeSync(GoalProjection);
const admit = Schema.decodeUnknownSync(clientContributionSchemaV1);
const startedAt = Date.parse("2026-10-18T14:02:30.000Z");

function contribution(
  goal: Goal | null,
  ended: readonly EndedGoal[] = [],
  omitted = 0,
) {
  if (goalClient.contribute === undefined)
    throw new Error("Goal client is missing");
  return admit(
    goalClient.contribute({
      status: "running",
      revision: "sha256:goal-test",
      value: encode({ goal, ended, omitted }),
      catalog: { protocol: "whistle.catalog/v1", commands: [] },
    }),
  );
}

const live: Goal = {
  revision: "set:menus",
  objective: "Tidy the menus",
  state: "active",
  startedAt,
  pauseCause: null,
};

afterEach(() => vi.unstubAllEnvs());

it.each([
  "person",
  "delegator",
  "blocked",
  "stalled",
  "cancelled",
  "failed",
  "no-terminal",
])(
  "decodes the closed %s pause cause without interpreting display prose",
  (kind) => {
    expect(
      Schema.decodeUnknownSync(GoalPauseCause)({
        kind,
        detail: "Blocked: words alone do not select a cause",
      }),
    ).toEqual({
      kind,
      detail: "Blocked: words alone do not select a cause",
    });
  },
);

it("rejects an unrecognized pause cause at the shared wire decoder", () => {
  expect(() =>
    Schema.decodeUnknownSync(GoalProjection)({
      goal: {
        ...live,
        state: "paused",
        pauseCause: { kind: "Blocked: needs access", detail: null },
      },
      ended: [],
      omitted: 0,
    }),
  ).toThrow();
});

it("R2 footer: a live goal is one worded line, 'Pursuing goal since 14:02', with a Pause control", () => {
  vi.stubEnv("TZ", "UTC");
  const result = contribution(live);
  expect(result.panel).toEqual([
    {
      id: "goal",
      title: "Pursuing goal since 14:02 · Tidy the menus",
      tone: "running",
      actions: [
        { id: "goal", label: "Pause goal", input: { action: "pause" } },
      ],
    },
  ]);
  // No second "Goal active" chip beside the run status.
  expect(result.chips).toEqual([]);
});

it("R2 footer: an agent-started goal shows the same status line as a person-started one", () => {
  vi.stubEnv("TZ", "UTC");
  const person = contribution(live);
  const agent = contribution({ ...live, revision: "run:agent-work" });
  expect(agent.panel).toEqual(person.panel);
});

it("draws nothing for the host's setup goal, live, paused or finished, and everything for a goal that only shares its name", () => {
  const paused = {
    state: "paused",
    pauseCause: { kind: "stalled", detail: "Nobody answered" },
  } as const;
  const finished: EndedGoal = {
    sequence: 1,
    objective: "Finish setup",
    label: "Setup",
    outcome: "achieved",
    reason: "Done",
    endedAt: startedAt,
    afterSequence: 30,
  };
  const named: Goal = { ...live, label: "Setup" };
  for (const state of [{}, paused]) {
    const hidden = contribution({ ...named, ...state, kind: "setup" }, [
      { ...finished, kind: "setup" },
    ]);
    expect(hidden.panel).toEqual([]);
    expect(hidden.timeline.cells).toEqual([]);
    const drawn = contribution({ ...named, ...state }, [finished]);
    expect(drawn.panel).toHaveLength(1);
    expect(drawn.timeline.cells).toHaveLength(1);
  }
});

it("R2 footer: a paused goal says 'Goal paused' and why, on the line itself, with a Resume control", () => {
  const result = contribution({
    ...live,
    state: "paused",
    pauseCause: { kind: "cancelled", detail: "Stopped" },
  });
  expect(result.panel).toEqual([
    {
      id: "goal",
      title: "Goal paused · Tidy the menus · Stopped",
      tone: "muted",
      actions: [
        { id: "goal", label: "Resume goal", input: { action: "resume" } },
      ],
    },
  ]);
  expect(result.chips).toEqual([]);
});

it("R2 footer: with no live or paused goal the footer shows nothing", () => {
  const result = contribution(null, [
    {
      sequence: 1,
      objective: "Tidy the menus",
      outcome: "achieved",
      reason: "Menus are tidy",
      endedAt: startedAt,
      afterSequence: 30,
    },
  ]);
  expect(result.panel).toEqual([]);
  expect(result.chips).toEqual([]);
});

it("R3 chat: each finished goal is exactly one chat line at its committed Session position", () => {
  const result = contribution(null, [
    {
      sequence: 1,
      objective: "Tidy the menus",
      outcome: "achieved",
      reason: "Menus are tidy",
      endedAt: startedAt,
      afterSequence: 30,
    },
    {
      sequence: 2,
      objective: "Write the release notes",
      outcome: "cleared",
      reason: null,
      endedAt: startedAt + 1,
      afterSequence: 45,
    },
  ]);
  expect(result.timeline).toEqual({
    omitted: 0,
    cells: [
      {
        id: "1",
        sequence: 1,
        at: startedAt,
        commandId: null,
        afterSequence: 30,
        rows: [
          {
            id: "goal-ended",
            title: "Goal achieved · Tidy the menus",
            detail: "Menus are tidy",
            tone: "settled",
            actions: [
              {
                id: "goal",
                label: "View goal",
                input: { action: "inspect", sequence: 1 },
              },
            ],
          },
        ],
      },
      {
        id: "2",
        sequence: 2,
        at: startedAt + 1,
        commandId: null,
        afterSequence: 45,
        rows: [
          {
            id: "goal-ended",
            title: "Goal cleared · Write the release notes",
            tone: "muted",
            actions: [
              {
                id: "goal",
                label: "View goal",
                input: { action: "inspect", sequence: 2 },
              },
            ],
          },
        ],
      },
    ],
  });
});

it("keeps a long objective whole in the detail while the line stays short", () => {
  const objective = `Tidy ${"every menu ".repeat(20)}`;
  const [row] = contribution({ ...live, objective }).panel;
  expect(row?.title.length).toBeLessThan(120);
  expect(row?.detail).toBe(objective);
});

it("a finished long goal offers its full objective instead of losing it after the line is shortened", () => {
  const objective = `Tidy ${"every menu ".repeat(300)}`;
  const result = contribution(null, [
    {
      sequence: 1,
      objective,
      outcome: "achieved",
      reason: "Verified the menus",
      endedAt: startedAt,
      afterSequence: 30,
    },
  ]);
  const row = result.timeline.cells[0]?.rows[0];
  expect(row?.actions).toContainEqual({
    id: "goal",
    label: "View goal",
    input: { action: "inspect", sequence: 1 },
  });
});

it("uses a setup label while keeping its operational objective in history", () => {
  const objective =
    "Finish setting up for you, including your first useful result, a name card and widget approvals.";
  const result = contribution(null, [
    {
      sequence: 1,
      objective,
      label: "Setup",
      outcome: "achieved",
      reason: "Verified",
      endedAt: startedAt,
      afterSequence: 30,
    },
  ]);
  expect(result.timeline.cells[0]?.rows[0]?.title).toBe(
    "Goal achieved · Setup",
  );
});

it("keeps the host-owned Goal achieved prefix before an Agent's label", () => {
  const result = contribution(null, [
    {
      sequence: 1,
      objective: "Inspect a sample",
      label: "Security check",
      outcome: "achieved",
      reason: "Agent's evidence",
      endedAt: startedAt,
      afterSequence: 30,
    },
  ]);
  expect(result.timeline.cells[0]?.rows[0]?.title).toBe(
    "Goal achieved · Security check",
  );
});
