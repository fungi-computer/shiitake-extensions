import {
  CapabilityFailed,
  Mycelium,
  type ModuleRegistration,
} from "@fungi.computer/mycelium";
import {
  type AdmissionError,
  defineCollection,
  defineExtension,
  ExtensionCommandError,
  ExtensionStop,
  type ExtensionContextV0,
  type ExtensionRead,
  type ExtensionStateError,
  type ExtensionTx,
  type RosteredExtensionV0,
  type FiredTimerV0,
  type SettledRunV0,
} from "@fungi.computer/shiitake/extensions";
import { countAutomationCauses } from "../internal/count-automation-causes.js";
import { type ExtensionCommandCallerV0 } from "@fungi.computer/session-wire/extensions";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { z } from "zod";

import type { WhistleCatalogStepV1 } from "@fungi.computer/whistle/catalog";

import {
  ask,
  catalog,
  declined,
  done,
  freshRequestId,
} from "../internal/catalog.js";
import {
  EndedGoal,
  StoredEndedGoal,
  StoredGoal,
  endedGoalLimit,
  Goal,
  type GoalPauseCause,
  GoalCommandInput,
  goalContract,
  GoalReason,
  GoalLabel,
  goalLabelLimit,
  Objective,
} from "./contract.js";
import { questionContract } from "../question/contract.js";
import type { SubagentSource } from "../subagents/host.js";
import {
  clearConfirmation,
  goalMenuPrompt,
  endedGoalPrompt,
  replaceConfirmation,
} from "./prompts.js";

/** The rules the model follows; the describe page and an active goal's prompt share them. */
const rules =
  "You may start a goal yourself when none is current. Before marking complete audit every requirement against evidence. Block only after the same external impasse for three consecutive goal turns; a blocked goal stays paused until it is resumed. You may complete, block, clear or resume a goal that paused on its own. A goal a person or your delegator paused you may only complete. Only a person, the Agent that delegated this Session or the Agent that made you pauses or clears a live goal, from any of its Sessions; that Agent may resume its own pause with agents.goal. Person controls stay with the person. Use plan.update_plan for multi-step work. Before completing, mark finished plan steps completed, withdraw questions you no longer need with question.withdraw, and wait for any approval you asked for.";

const personRequest =
  "Do the person's new request now, even while a setup question or approval is parked. That card blocks setup, not independent work. Keep the setup goal and unanswered card parked and resumable; do not complete, clear or replace them for the new task. Do not use goal.wait to defer that request. Resume setup when its answer arrives.";

/** Hashed prose and policy: every constant goal reads comes from here. */
const config = {
  personRequest,
  continuation:
    "This continuation concerns only the current goal; it never replaces a new request from the person. Continue working toward the current goal described in the goal section. Find goal.get_goal and goal.update_goal with forage.search({query:'goal'}) and forage.describe. Audit every requirement against evidence before goal.update_goal({status:'complete', reason}). If the same external blocker persists for three goal turns, report blocked with a reason. Check for progress rather than repeating yourself. If there is nothing to do until something outside this turn happens (a child's reply, a person, the train, main), call goal.wait({reason, fallbackMinutes}) and end the turn instead of polling.",
  moduleDescription:
    "Session goal tools: create_goal({objective,label?}), get_goal({}), update_goal({status:'complete'|'blocked'|'clear'|'resume', reason}), wait({reason, fallbackMinutes}). " +
    rules,
  createDescription:
    "Create a Session goal, including autonomously. Fails while a goal is active or paused; a finished goal is history. After update_goal complete (or clear on a paused goal) in this same run, it queues the replacement, which takes over when this run settles.",
  getDescription:
    "Read the current goal. A requested terminal state remains provisional until successful settlement.",
  updateDescription:
    "Request complete only after actual achievement, or blocked only after the same external impasse for three consecutive goal turns; both also work on a paused goal, and settlement commits the request. Complete ends the goal; blocked pauses it for a person. clear abandons a paused goal with your reason. resume reactivates a paused goal now. A goal a person paused or stopped accepts only complete.",
  waitCheckMs: 60_000,
  waitDescription:
    "Say the goal is waiting on something outside this turn, then end the turn. The goal stays active and admits no goal turn and no stall count until another run in this Session settles (a child's reply, a person's message, a loop tick) or fallbackMinutes (default 20, 1 to 60) pass. A wait that runs out with nothing new makes the next one at least twice as long, up to 60; the answer says how long it really is. Use it instead of polling. Never use goal.wait to defer a new request from the person while setup is parked.",
  waitDefaultMinutes: 20,
  waitMaxMinutes: 60,
  waitingSummary: "Waiting on sub-agent",
  waitingOnSummary: "Waiting",
  replyReason: "your reply",
  promptLimit: 1_024,
  stallTurns: 3,
  stallReason: "Stalled: no progress for 3 turns",
  /** Why a goal paused when its tracked work did not complete. */
  stoppedReasons: {
    cancelled: "Stopped",
    failed: "Goal work failed",
    interrupted: "Goal work was interrupted",
    outcome_unknown: "Goal work ended without a known outcome",
  },
  /** Why a live goal paused when another turn of its Session did not complete. */
  otherStoppedReasons: {
    failed: "The last turn failed",
    interrupted: "The last turn was interrupted",
    outcome_unknown: "The last turn ended without a known outcome",
  },
  noTerminalReason: "Goal work ended without a final reply",
  idle: "Long-running objective? forage.describe({path:'goal'}) first.",
  guide:
    "Session goal tools: goal.create_goal, goal.get_goal, goal.update_goal. " +
    rules,
} as const;

/**
 * A goal the host keeps in front of a Session that still owes it something,
 * so it never rests on the model remembering to create one.
 */
export type HostGoal = Readonly<{
  /** What the goal asks for; a person reads it in the chat and the footer. */
  objective: string;
  /** The footer's short name for it. */
  label: string;
  /**
   * Whether this Session still owes it, read outside any write. A Session that
   * cannot be checked answers false; its next settled turn asks again.
   */
  owed: (sessionId: string) => Effect.Effect<boolean>;
  /**
   * This goal is a conversation. After a turn that asked the person something
   * it waits this long for their reply before it takes a turn of its own.
   */
  replyWaitMs: number;
}>;

/** One goal turn that ran with no person in it, for a host to count. */
export type UnattendedGoalTurn = Readonly<{
  /** The host's own setup goal, or any other. */
  kind: "setup" | "goal";
  /** The Session whose goal took the turn. */
  sessionId: string;
  /** How many in a row, this one included. */
  turns: number;
}>;

const promptEncoder = new TextEncoder();
const promptDecoder = new TextDecoder();

/** Encode only whole code points that fit the section's UTF-8 byte budget. */
function boundedPrompt(text: string, byteLimit: number): string {
  const bytes = new Uint8Array(byteLimit);
  const { written } = promptEncoder.encodeInto(text, bytes);
  return promptDecoder.decode(bytes.subarray(0, written));
}

/** One Session's current goal row; a finished goal leaves this collection. */
const GoalRow = Schema.Struct({
  ...StoredGoal.fields,
  sessionId: Schema.String,
  /** A model-requested terminal, committed only by its run's success. */
  pending: Schema.NullOr(
    Schema.Struct({
      state: Schema.Literals(["complete", "blocked", "cleared"]),
      reason: GoalReason,
    }),
  ),
  stalledTurns: Schema.Int,
  /**
   * The goal waits on something outside its turns. `until` is null while the
   * requesting run is still running; its settlement fixes the fallback instant.
   */
  waiting: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        reason: GoalReason,
        fallbackMs: Schema.Int,
        until: Schema.NullOr(Schema.Int),
      }),
    ),
  ),
  /** The question extension's person count this goal has already seen. */
  personResponses: Schema.optionalKey(Schema.Int),
  /** Goal turns settled since a person last said or decided anything. */
  unattendedTurns: Schema.optionalKey(Schema.Int),
  /** How long the last wait ran out for, while no person has said anything. */
  waitedMs: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  /** A replacement objective queued after this run's complete or clear. */
  successor: Schema.optionalKey(Schema.NullOr(Objective)),
  /** Presentation name for that replacement, independent of its objective. */
  successorLabel: Schema.optionalKey(Schema.NullOr(GoalLabel)),
  /** Request that set this revision; its retry replays. */
  revisionRequestId: Schema.String,
  /** Latest work whose settlement advances this goal. */
  trackedWorkId: Schema.String,
  /** Goal-owned causal work; an independent turn never replaces its origin. */
  causalWorkId: Schema.optionalKey(Schema.String),
});
type GoalRow = Schema.Schema.Type<typeof GoalRow>;

/** One Session's finished goals, newest last, and how many were dropped. */
const EndingsRow = Schema.Struct({
  sessionId: Schema.String,
  ended: Schema.Array(StoredEndedGoal).check(
    Schema.isMaxLength(endedGoalLimit),
  ),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const collections = {
  goals: defineCollection(GoalRow, {
    key: (goal) => goal.sessionId,
    index: (goal) => goal.state,
  }),
  endings: defineCollection(EndingsRow, {
    key: (endings) => endings.sessionId,
  }),
};

type Context = ExtensionContextV0<typeof collections, typeof config>;
type Step<A> = Effect.Effect<
  A,
  ExtensionCommandError | ExtensionStateError,
  ExtensionTx | ExtensionRead
>;

function committed(row: GoalRow): Goal {
  const goal: Goal = {
    revision: row.revision,
    objective: row.objective,
    state: row.state,
    startedAt: row.startedAt,
    pauseCause: row.pauseCause,
  };
  if (row.label !== undefined) Object.assign(goal, { label: row.label });
  return goal;
}

function commitGoal(ctx: Context, row: GoalRow) {
  return Effect.gen(function* () {
    yield* ctx.state.goals.put(row);
    yield* ctx.attention.clear(row.sessionId, "waiting-goal");
    if (
      row.state === "paused" &&
      (row.pauseCause?.kind === "blocked" || row.pauseCause?.kind === "stalled")
    )
      yield* ctx.attention
        .set(row.sessionId, {
          id: "paused-goal",
          kind: `goal-${row.pauseCause.kind}`,
          inbox: false,
          summary: goalLine(committed(row)).slice(0, 200),
          since: yield* Clock.currentTimeMillis,
        })
        .pipe(
          Effect.catchTag("ExtensionStateError", (error) =>
            error.reason === "session_absent"
              ? Effect.void
              : Effect.fail(error),
          ),
        );
    else yield* ctx.attention.clear(row.sessionId, "paused-goal");
  });
}

/**
 * Park an active goal behind a child command or a person's decision, and look
 * again later: what it waits on can close without any turn settling.
 */
function holdGoal(ctx: Context, goal: GoalRow) {
  return Effect.gen(function* () {
    yield* commitGoal(ctx, { ...goal, waiting: null });
    const now = yield* Clock.currentTimeMillis;
    yield* ctx.attention.set(goal.sessionId, {
      id: "waiting-goal",
      kind: "goal-waiting",
      inbox: false,
      summary: `${ctx.config.waitingSummary}: ${goal.objective}`.slice(0, 200),
      since: now,
    });
    yield* ctx.timers.set(
      waitTimerKey(goal.sessionId),
      now + ctx.config.waitCheckMs,
    );
  });
}

function conflict(message: string): ExtensionCommandError {
  return new ExtensionCommandError({ reason: "conflict", message });
}

function requireGoal(ctx: Context, sessionId: string): Step<GoalRow> {
  return ctx.state.goals.get(sessionId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(conflict("Session goal does not exist")),
        onSome: Effect.succeed,
      }),
    ),
  );
}

/** Pause a goal with the reason a person will see; provisional terminals drop. */
function paused(
  goal: GoalRow,
  kind: GoalPauseCause["kind"],
  detail: string | null,
): GoalRow {
  return {
    ...goal,
    state: "paused",
    pauseCause: { kind, detail },
    pending: null,
    waiting: null,
    successor: null,
    successorLabel: null,
  };
}

/**
 * Finish the current goal: it leaves the current slot and joins the
 * Session's bounded history, which the chat shows as one line.
 */
function finishGoal(
  ctx: Context,
  goal: GoalRow,
  outcome: EndedGoal["outcome"],
  reason: string | null,
  clearedBy?: string,
) {
  return Effect.gen(function* () {
    const endedAt = yield* Clock.currentTimeMillis;
    const afterSequence = yield* ctx.sessionPosition(goal.sessionId);
    const previous = Option.getOrUndefined(
      yield* ctx.state.endings.get(goal.sessionId),
    );
    const total = (previous?.total ?? 0) + 1;
    const ending: EndedGoal = {
      sequence: total,
      objective: goal.objective,
      outcome,
      reason,
      endedAt,
      afterSequence,
    };
    if (goal.label !== undefined) Object.assign(ending, { label: goal.label });
    if (clearedBy !== undefined) Object.assign(ending, { clearedBy });
    yield* ctx.state.endings.put({
      sessionId: goal.sessionId,
      ended: [...(previous?.ended ?? []), ending].slice(-endedGoalLimit),
      total,
    });
    yield* ctx.state.goals.remove(goal.sessionId);
    yield* ctx.attention.clear(goal.sessionId, "paused-goal");
    yield* ctx.attention.clear(goal.sessionId, "waiting-goal");
  });
}

/** Pause or reactivate the current goal without touching admitted work. */
function changeActivity(
  ctx: Context,
  sessionId: string,
  target: "active" | "paused",
): Step<GoalRow> {
  return Effect.gen(function* () {
    const goal = yield* requireGoal(ctx, sessionId);
    const changed: GoalRow =
      target === "active"
        ? {
            ...goal,
            state: "active",
            pauseCause: null,
            stalledTurns: 0,
            unattendedTurns: 0,
            waitedMs: null,
            waiting: null,
          }
        : paused(goal, "person", null);
    yield* commitGoal(ctx, changed);
    yield* ctx.observe(sessionId);
    return changed;
  });
}

/** The works a goal turn continues: its cause, then its latest turn. */
function continuedWork(goal: GoalRow): readonly (string | null)[] {
  return [...new Set([goal.causalWorkId ?? null, goal.trackedWorkId])];
}

/** Send one continuation turn if the Session is idle; returns the new row. */
function continueIfIdle(ctx: Context, goal: GoalRow, requestId: string) {
  return ctx
    .send({
      sessionId: goal.sessionId,
      requireExistingSession: true,
      when: "idle",
      correlation: goal.revision,
      continuesWorkIds: continuedWork(goal),
      prompt: {
        text: `Goal turn · ${goal.objective}`,
        requestId,
        delivery: "followUp",
      },
    })
    .pipe(
      Effect.map((admitted): GoalRow => {
        if (admitted._tag !== "Accepted") return goal;
        const next: GoalRow = { ...goal, trackedWorkId: admitted.commandId };
        return goal.causalWorkId === undefined
          ? next
          : { ...next, causalWorkId: admitted.commandId };
      }),
      Effect.catchTag("AdmissionError", (error) =>
        error.reason === "archived"
          ? Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) =>
                ctx.timers.set(
                  waitTimerKey(goal.sessionId),
                  now + ctx.config.waitCheckMs,
                ),
              ),
              Effect.as(goal),
            )
          : Effect.succeed(paused(goal, "failed", error.message)),
      ),
    );
}

/** Whether this is the goal the host keeps in front of the Session. */
function isHostGoal(
  goal: Pick<GoalRow, "objective">,
  hostGoal: HostGoal | undefined,
): boolean {
  return goal.objective === hostGoal?.objective;
}

/** What clients see of a goal: the host's own one says so by its kind. */
function shown<G extends Goal | EndedGoal>(
  goal: G,
  hostGoal: HostGoal | undefined,
): G {
  return isHostGoal(goal, hostGoal) ? { ...goal, kind: "setup" } : goal;
}

/**
 * The host's goal stops after its own turns in a row that no person answered.
 * What the model did in them, goal.wait included, never moves that stop.
 */
function unanswered(
  ctx: Context,
  goal: GoalRow,
  hostGoal: HostGoal | undefined,
): boolean {
  return (
    isHostGoal(goal, hostGoal) && goal.stalledTurns >= ctx.config.stallTurns
  );
}

const decodeQuestions = Schema.decodeUnknownOption(
  questionContract.projection.schema,
);

/** What the question extension shows for this Session. */
function questions(ctx: Context, sessionId: string) {
  return ctx
    .peerProjection(questionContract.id, sessionId)
    .pipe(Effect.map((slot) => Option.flatMap(slot, decodeQuestions)));
}

/**
 * The goal as it stands once a person's answers and approval decisions are
 * counted: any new one starts the stop and the back-off again, as their words do.
 */
function heard(ctx: Context, goal: GoalRow) {
  return questions(ctx, goal.sessionId).pipe(
    Effect.map((shown) => {
      const personResponses =
        Option.getOrUndefined(shown)?.personResponses ?? 0;
      const answered = personResponses > (goal.personResponses ?? 0);
      const row: GoalRow = answered
        ? {
            ...goal,
            personResponses,
            stalledTurns: 0,
            unattendedTurns: 0,
            waitedMs: null,
          }
        : goal;
      return { row, answered };
    }),
  );
}

/**
 * How long a wait really lasts. Each wait that ran out doubles the next, so a
 * quiet Session is not billed a turn a minute. Only a person's words start
 * that again.
 */
function waitMinutes(
  ctx: Context,
  goal: GoalRow,
  asked: number,
  personSpoke: boolean,
  hostGoal: HostGoal | undefined,
): number {
  const doubled = personSpoke ? 0 : (2 * (goal.waitedMs ?? 0)) / 60_000;
  const floor =
    hostGoal !== undefined && isHostGoal(goal, hostGoal)
      ? hostGoal.replyWaitMs / 60_000
      : 0;
  return Math.min(
    ctx.config.waitMaxMinutes,
    Math.ceil(Math.max(asked, doubled, floor)),
  );
}

/** Arm the wait goal.wait uses: the next settled run, or the clock, ends it. */
function armWait(
  ctx: Context,
  goal: GoalRow,
  waiting: Readonly<{ reason: string; fallbackMs: number }>,
) {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const until = now + waiting.fallbackMs;
    yield* commitGoal(ctx, { ...goal, waiting: { ...waiting, until } });
    yield* ctx.attention.set(goal.sessionId, {
      id: "waiting-goal",
      kind: "goal-waiting",
      inbox: false,
      summary: `${ctx.config.waitingOnSummary}: ${waiting.reason}`.slice(
        0,
        200,
      ),
      since: now,
    });
    yield* ctx.timers.set(waitTimerKey(goal.sessionId), until);
  });
}

/** Leave the host's goal to the person until they reply. */
function awaitReply(ctx: Context, goal: GoalRow, hostGoal: HostGoal) {
  return armWait(ctx, goal, {
    reason: ctx.config.replyReason,
    fallbackMs: hostGoal.replyWaitMs,
  });
}

/**
 * Whether the host's goal has nothing to do until the person replies: the turn
 * asked them something, they already let one wait run out, or the goal's own
 * turn found nothing to do. Any other turn stopped part way, so the goal goes
 * straight on.
 */
function personIsNext(
  goal: GoalRow,
  run: Pick<SettledRunV0, "asksPerson" | "toolCalls">,
  ownTurn: boolean,
): boolean {
  return (
    run.asksPerson ||
    (goal.waitedMs ?? null) !== null ||
    (ownTurn && run.toolCalls === 0)
  );
}

/**
 * Advance one Session's goal from one settled run. Any successful run in
 * the Session becomes the tracked progress. Tracked work that did not
 * complete (Esc, failure, or a restart whose resumed turn could not finish),
 * or any other turn of the Session that failed or was stopped while the goal
 * was live,
 * pauses the goal until a person resumes it; a turn a restart resumed
 * settles here like any other, so the goal keeps going. An achieved goal
 * finishes and leaves the current slot.
 */
function settle(
  ctx: Context,
  run: SettledRunV0,
  subagents?: SubagentSource,
  hostGoal?: HostGoal,
  onUnattendedTurn?: (turn: UnattendedGoalTurn) => void,
) {
  return Effect.gen(function* () {
    const found = yield* ctx.state.goals.get(run.sessionId);
    if (Option.isNone(found)) return yield* askHostLater(ctx, run, hostGoal);
    const listened = yield* heard(ctx, found.value);
    const personSpoke =
      listened.answered || (yield* ctx.personInput(run)).joined;
    const ownTurn =
      run.origin?.extensionId === goalContract.id &&
      run.origin.correlation === listened.row.revision;
    const unattendedTurns = personSpoke
      ? 0
      : (listened.row.unattendedTurns ?? 0) + (ownTurn ? 1 : 0);
    if (ownTurn && !personSpoke)
      onUnattendedTurn?.({
        kind: isHostGoal(listened.row, hostGoal) ? "setup" : "goal",
        sessionId: run.sessionId,
        turns: unattendedTurns,
      });
    const goal: GoalRow = { ...listened.row, unattendedTurns };
    if (run.outcome !== "completed") {
      const tracked = run.workId === goal.trackedWorkId;
      if (!tracked && goal.state !== "active") return;
      const cancelled = run.outcome === "cancelled";
      // Esc stops a live goal even on another turn. Restart-resumed work never
      // settles here; other failures pause the goal with their own display line.
      const detail =
        tracked || cancelled
          ? ctx.config.stoppedReasons[run.outcome]
          : ctx.config.otherStoppedReasons[run.outcome];
      yield* commitGoal(
        ctx,
        paused(goal, cancelled ? "cancelled" : "failed", detail),
      );
      return yield* ctx.observe(run.sessionId);
    }
    if (run.terminal !== "completed") {
      yield* commitGoal(
        ctx,
        paused(goal, "no-terminal", ctx.config.noTerminalReason),
      );
      return yield* ctx.observe(run.sessionId);
    }
    const goalTurn = run.origin?.extensionId === goalContract.id;
    // A live child command or a question or approval a person has yet to
    // answer holds only the goal, including after an independent person task.
    // It never prevents admission or execution of the person's new request.
    const waitingForChild =
      (goalTurn && subagents?.hasLiveChildCommand(run.sessionId) === true) ||
      (yield* ctx.attention.awaitsDecision(run.sessionId));
    const waiting = goal.waiting ?? null;
    // The run that called goal.wait fixes the fallback instant as it settles.
    const requested =
      waiting !== null &&
      waiting.until === null &&
      run.workId === goal.trackedWorkId;
    // Any other run that settles while a wait is armed wakes the goal.
    const woken = waiting !== null && waiting.until !== null;
    const stalledTurns = isHostGoal(goal, hostGoal)
      ? personSpoke
        ? 0
        : goal.stalledTurns + (ownTurn ? 1 : 0)
      : requested
        ? goal.stalledTurns
        : ownTurn && run.toolCalls === 0
          ? goal.stalledTurns + 1
          : 0;
    const tracked: GoalRow = {
      ...goal,
      trackedWorkId: run.workId,
      stalledTurns,
      waitedMs: personSpoke ? null : (goal.waitedMs ?? null),
    };
    const stopped = unanswered(ctx, tracked, hostGoal);
    const pending = goal.trackedWorkId === run.workId ? goal.pending : null;
    if (pending?.state === "complete" || pending?.state === "cleared") {
      yield* ctx.timers.cancel(waitTimerKey(run.sessionId));
      yield* finishGoal(
        ctx,
        tracked,
        pending.state === "complete" ? "achieved" : "cleared",
        pending.reason,
      );
      if (goal.successor != null) {
        const next: GoalRow = {
          sessionId: run.sessionId,
          objective: goal.successor,
          state: "active",
          startedAt: yield* Clock.currentTimeMillis,
          pending: null,
          stalledTurns: 0,
          revision: `run:${run.workId}`,
          revisionRequestId: `run:${run.workId}`,
          trackedWorkId: run.workId,
          causalWorkId: run.workId,
          pauseCause: null,
          waiting: null,
          successor: null,
          successorLabel: null,
        };
        if (goal.successorLabel != null)
          Object.assign(next, { label: goal.successorLabel });
        yield* commitGoal(
          ctx,
          yield* continueIfIdle(ctx, next, `goal-continue:${run.workId}`),
        );
      }
    } else if (pending?.state === "blocked")
      yield* commitGoal(ctx, paused(tracked, "blocked", pending.reason));
    else if (goal.state === "active" && requested && !stopped) {
      // goal.wait: no continuation and no stall; the next settled run or the
      // fallback timer wakes the goal.
      yield* armWait(ctx, tracked, waiting);
    } else if (
      goal.state === "active" &&
      hostGoal !== undefined &&
      isHostGoal(goal, hostGoal) &&
      !waitingForChild &&
      !stopped &&
      personIsNext(tracked, run, ownTurn)
    ) {
      yield* awaitReply(ctx, tracked, hostGoal);
    } else if (
      goal.state === "active" &&
      woken &&
      !waitingForChild &&
      !stopped
    ) {
      yield* ctx.timers.cancel(waitTimerKey(run.sessionId));
      yield* commitGoal(
        ctx,
        yield* continueIfIdle(
          ctx,
          { ...tracked, waiting: null },
          `goal-continue:${run.workId}`,
        ),
      );
    } else if (
      goal.state === "active" &&
      !waitingForChild &&
      tracked.stalledTurns >= ctx.config.stallTurns
    )
      yield* commitGoal(
        ctx,
        paused(tracked, "stalled", ctx.config.stallReason),
      );
    else if (goal.state === "active" && waitingForChild) {
      // Keep the goal parked after any turn, including independent person work.
      // Recheck its external dependency without scheduling another model turn.
      yield* holdGoal(ctx, tracked);
    } else if (goal.state === "active")
      yield* commitGoal(
        ctx,
        yield* continueIfIdle(ctx, tracked, `goal-continue:${run.workId}`),
      );
    else yield* commitGoal(ctx, tracked);
    yield* ctx.observe(run.sessionId);
  });
}

const hostTimerPrefix = "host:";
/** Ends the key of a turn that left the person with a question. */
const askedSuffix = "\nasked";
/** The longest timer key the host door takes. */
const timerKeyLimit = 256;

/**
 * After a turn that finished with no goal, ask the host outside this write
 * whether the Session owes one. A Session that ever had a goal is left alone:
 * it was achieved, or a person cleared it.
 */
function askHostLater(
  ctx: Context,
  run: SettledRunV0,
  hostGoal: HostGoal | undefined,
) {
  return Effect.gen(function* () {
    const asked = run.asksPerson ? askedSuffix : "";
    const key = `${hostTimerPrefix}${run.workId}\n${run.sessionId}${asked}`;
    if (
      hostGoal === undefined ||
      run.outcome !== "completed" ||
      run.terminal !== "completed" ||
      key.length > timerKeyLimit ||
      Option.isSome(yield* ctx.state.endings.get(run.sessionId))
    )
      return;
    yield* ctx.timers.set(key, yield* Clock.currentTimeMillis);
  });
}

/**
 * Whether the person turned every card away and took none, read from the
 * question extension's own projection. A goal would then nag them.
 */
function turnedAway(ctx: Context, sessionId: string) {
  return questions(ctx, sessionId).pipe(
    Effect.map((shown) =>
      Option.match(shown, {
        onNone: () => false,
        onSome: ({ asks, closed = [] }) =>
          asks.length === 0 &&
          closed.length > 0 &&
          closed.every(({ status }) => status !== "answered"),
      }),
    ),
  );
}

/**
 * Whether the person let the host's goal go: it ended, or they dismissed every
 * card. A card that only ran out is nobody's decision.
 */
function setupLetGo(ctx: Context, sessionId: string) {
  return Effect.gen(function* () {
    if (Option.isSome(yield* ctx.state.goals.get(sessionId))) return false;
    if (Option.isSome(yield* ctx.state.endings.get(sessionId))) return true;
    const shown = Option.getOrUndefined(yield* questions(ctx, sessionId));
    const closed = shown?.closed ?? [];
    return (
      shown?.asks.length === 0 &&
      closed.length > 0 &&
      closed.every(({ status }) => status === "declined")
    );
  });
}

/** Create the host's goal from the settled turn that left the Session without one. */
function armHostGoal(
  ctx: Context,
  sessionId: string,
  workId: string,
  asked: boolean,
  hostGoal: HostGoal,
  subagents: SubagentSource | undefined,
) {
  return Effect.gen(function* () {
    if (
      Option.isSome(yield* ctx.state.goals.get(sessionId)) ||
      Option.isSome(yield* ctx.state.endings.get(sessionId)) ||
      (yield* turnedAway(ctx, sessionId))
    )
      return;
    const armed: GoalRow = {
      sessionId,
      objective: hostGoal.objective,
      label: hostGoal.label,
      state: "active",
      startedAt: yield* Clock.currentTimeMillis,
      pending: null,
      stalledTurns: 0,
      revision: `run:${workId}`,
      revisionRequestId: `run:${workId}`,
      trackedWorkId: workId,
      causalWorkId: workId,
      pauseCause: null,
      waiting: null,
      successor: null,
      successorLabel: null,
      personResponses:
        Option.getOrUndefined(yield* questions(ctx, sessionId))
          ?.personResponses ?? 0,
    };
    // A card or approval a person has yet to answer holds it until then.
    const held =
      subagents?.hasLiveChildCommand(sessionId) === true ||
      (yield* ctx.attention.awaitsDecision(sessionId));
    if (held) yield* holdGoal(ctx, armed);
    else if (asked) yield* awaitReply(ctx, armed, hostGoal);
    else
      yield* commitGoal(
        ctx,
        yield* continueIfIdle(ctx, armed, `goal-host:${workId}`),
      );
    yield* ctx.observe(sessionId);
  });
}

/** Read what a fired timer needs from outside, then act in one write. */
function prepareTimer(
  ctx: Context,
  timer: FiredTimerV0,
  subagents: SubagentSource | undefined,
  hostGoal: HostGoal | undefined,
) {
  return Effect.gen(function* () {
    if (!timer.key.startsWith(hostTimerPrefix))
      return recheckWaiting(ctx, timer, subagents, hostGoal);
    const [workId = "", sessionId = "", asked] = timer.key
      .slice(hostTimerPrefix.length)
      .split("\n");
    if (hostGoal === undefined || !(yield* hostGoal.owed(sessionId)))
      return Effect.void;
    return armHostGoal(
      ctx,
      sessionId,
      workId,
      asked !== undefined,
      hostGoal,
      subagents,
    );
  });
}

const waitTimerPrefix = "waiting:";
function waitTimerKey(sessionId: string): string {
  return `${waitTimerPrefix}${sessionId}`;
}

/**
 * Recheck a goal that is waiting on a child command: keep waiting while the
 * child is live, otherwise admit the next goal turn (an idle-only, replayed
 * admission, so a Session that already moved on is unaffected).
 */
function recheckWaiting(
  ctx: Context,
  timer: FiredTimerV0,
  subagents: SubagentSource | undefined,
  hostGoal: HostGoal | undefined,
) {
  return Effect.gen(function* () {
    if (!timer.key.startsWith(waitTimerPrefix)) return;
    const sessionId = timer.key.slice(waitTimerPrefix.length);
    const found = yield* ctx.state.goals.get(sessionId);
    if (Option.isNone(found) || found.value.state !== "active") return;
    const goal = (yield* heard(ctx, found.value)).row;
    const armed = goal.waiting ?? null;
    if (armed !== null) {
      // goal.wait's fallback: a re-armed wait ignores a stale firing.
      if (armed.until === null || armed.until > timer.firedAt) return;
      return yield* commitGoal(
        ctx,
        yield* continueIfIdle(
          ctx,
          {
            ...goal,
            waiting: null,
            waitedMs: armed.fallbackMs,
            stalledTurns: isHostGoal(goal, hostGoal) ? goal.stalledTurns : 0,
          },
          `goal-wait:${goal.trackedWorkId}`,
        ),
      ).pipe(Effect.andThen(ctx.observe(sessionId)));
    }
    if (
      subagents?.hasLiveChildCommand(sessionId) === true ||
      (yield* ctx.attention.awaitsDecision(sessionId))
    )
      return yield* ctx.timers.set(
        timer.key,
        timer.firedAt + ctx.config.waitCheckMs,
      );
    yield* commitGoal(
      ctx,
      unanswered(ctx, goal, hostGoal)
        ? paused(goal, "stalled", ctx.config.stallReason)
        : yield* continueIfIdle(ctx, goal, `goal-wait:${goal.trackedWorkId}`),
    );
    yield* ctx.observe(sessionId);
  });
}

/** Run one tool transaction and preserve its owner-admitted diagnostic. */
function toolCall<A>(
  ctx: Context,
  operation: string,
  body: Effect.Effect<
    A,
    ExtensionCommandError | ExtensionStateError,
    ExtensionTx | ExtensionRead
  >,
  /** Admission read before the write; its failure is the tool's. */
  beforeTransaction?: Effect.Effect<void, unknown>,
  signal?: AbortSignal,
): Promise<A> {
  const transaction = ctx.transact(body);
  const program =
    beforeTransaction === undefined
      ? transaction
      : beforeTransaction.pipe(Effect.flatMap(() => transaction));
  return Effect.runPromiseExit(
    program,
    signal === undefined ? undefined : { signal },
  ).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    const failure = Cause.squash(exit.cause);
    return Promise.reject(
      new CapabilityFailed({
        namespace: "goal",
        operation,
        cause: {
          kind: "OperationFailed",
          message:
            failure instanceof ExtensionStop
              ? failure.reason
              : failure instanceof Error
                ? failure.message
                : "Goal tool failed",
        },
      }),
    );
  });
}

// Mycelium's maintained operation interface takes Zod for model-tool I/O.
const toolObjective = z.string().min(1).max(4_000);
const toolState = z.enum([
  "active",
  "paused",
  "complete",
  "blocked",
  "cleared",
]);

/** The model-facing goal tools for one run, fenced by the goal it saw. */
function goalModule(
  ctx: Context,
  sessionId: string,
  workId: string,
  initialRevision: string | null,
  admitChange?: (
    sessionId: string,
  ) => Effect.Effect<void, ExtensionCommandError>,
  hostGoal?: HostGoal,
): ModuleRegistration {
  const currentGoal = Effect.gen(function* () {
    const found = yield* ctx.state.goals.get(sessionId);
    if (Option.isNone(found))
      return yield* Effect.fail(conflict("No Session goal"));
    if (
      found.value.revision !== initialRevision &&
      found.value.revision !== `run:${workId}`
    )
      return yield* Effect.fail(conflict("Session goal work guard is stale"));
    return found.value;
  });
  /** The host's admission for a new goal, unless the person let its goal go. */
  const admitCreate =
    admitChange === undefined
      ? undefined
      : ctx
          .transact(
            hostGoal === undefined
              ? Effect.succeed(false)
              : setupLetGo(ctx, sessionId),
          )
          .pipe(
            Effect.flatMap((letGo) =>
              letGo ? Effect.void : admitChange(sessionId),
            ),
          );
  /** Completion waits on the host only for the host's own goal. */
  const admitComplete =
    admitChange === undefined
      ? undefined
      : ctx
          .transact(ctx.state.goals.get(sessionId))
          .pipe(
            Effect.flatMap((found) =>
              hostGoal !== undefined &&
              Option.isSome(found) &&
              !isHostGoal(found.value, hostGoal)
                ? Effect.void
                : admitChange(sessionId),
            ),
          );
  return Mycelium.module({
    id: "botanical.session-goal",
    name: "goal",
    description: ctx.config.moduleDescription,
    operations: {
      create_goal: Mycelium.operation({
        replay: "unsafe",
        description: ctx.config.createDescription,
        input: z.strictObject({
          objective: toolObjective,
          label: z.string().min(1).max(goalLabelLimit).optional(),
        }),
        output: z.strictObject({
          objective: toolObjective,
          state: z.literal("active"),
        }),
        execute: (input) =>
          toolCall(
            ctx,
            "create_goal",
            Effect.gen(function* () {
              const decoded = yield* Schema.decodeUnknownEffect(Objective)(
                input.objective,
              ).pipe(
                Effect.mapError(() => conflict("Goal objective is invalid")),
              );
              const label =
                input.label === undefined
                  ? undefined
                  : yield* Schema.decodeUnknownEffect(GoalLabel)(
                      input.label,
                    ).pipe(
                      Effect.mapError((cause) =>
                        conflict(`Goal label is invalid: ${cause.message}`),
                      ),
                    );
              const existing = yield* ctx.state.goals.get(sessionId);
              if (Option.isSome(existing)) {
                // A goal this run already finished (complete, or clear of a
                // paused one) hands over to the replacement at settlement.
                const retiring =
                  existing.value.trackedWorkId === workId &&
                  (existing.value.pending?.state === "complete" ||
                    existing.value.pending?.state === "cleared");
                if (!retiring)
                  return yield* Effect.fail(
                    conflict(
                      "A Session goal is already active or paused; complete it first, or only a person replaces it",
                    ),
                  );
                yield* ctx.state.goals.put({
                  ...existing.value,
                  successor: decoded,
                  successorLabel: label ?? null,
                });
                return { objective: decoded, state: "active" as const };
              }
              const created: GoalRow = {
                sessionId,
                objective: decoded,
                state: "active",
                startedAt: yield* Clock.currentTimeMillis,
                pending: null,
                stalledTurns: 0,
                revision: `run:${workId}`,
                revisionRequestId: `run:${workId}`,
                trackedWorkId: workId,
                causalWorkId: workId,
                pauseCause: null,
                waiting: null,
                successor: null,
                successorLabel: null,
              };
              if (label !== undefined) Object.assign(created, { label });
              yield* commitGoal(ctx, created);
              yield* ctx.observe(sessionId);
              return { objective: decoded, state: "active" as const };
            }),
            // While the host still keeps its goal for this Session, a goal of
            // the model's would take its place and escape its stop.
            admitCreate,
          ),
      }),
      get_goal: Mycelium.operation({
        replay: "safe",
        description: ctx.config.getDescription,
        input: z.strictObject({}),
        output: z.union([
          z.strictObject({
            objective: toolObjective,
            state: toolState,
            reason: z.string().nullable(),
          }),
          z.null(),
        ]),
        execute: () =>
          toolCall(
            ctx,
            "get_goal",
            ctx.state.goals.get(sessionId).pipe(
              Effect.map((found) =>
                Option.isNone(found)
                  ? null
                  : {
                      objective: found.value.objective,
                      state: found.value.pending?.state ?? found.value.state,
                      reason:
                        found.value.pending?.reason ??
                        found.value.pauseCause?.detail ??
                        null,
                    },
              ),
            ),
          ),
      }),
      wait: Mycelium.operation({
        replay: "unsafe",
        description: ctx.config.waitDescription,
        input: z.strictObject({
          reason: z.string().min(1).max(1_000),
          fallbackMinutes: z
            .number()
            .int()
            .min(1)
            .max(ctx.config.waitMaxMinutes)
            .optional(),
        }),
        output: z.strictObject({
          objective: toolObjective,
          state: z.literal("active"),
          reason: z.string(),
          fallbackMinutes: z.number().int(),
        }),
        execute: ({ reason, fallbackMinutes }) =>
          toolCall(
            ctx,
            "wait",
            Effect.gen(function* () {
              const decoded = yield* Schema.decodeUnknownEffect(GoalReason)(
                reason,
              ).pipe(Effect.mapError(() => conflict("Wait reason is invalid")));
              const goal = yield* currentGoal;
              if (goal.state !== "active")
                return yield* Effect.fail(
                  conflict("Only an active Session goal can wait"),
                );
              if (goal.pending != null)
                return yield* Effect.fail(
                  conflict("This run already requested a goal terminal"),
                );
              const person = yield* ctx.personInput({ sessionId, workId });
              const listened = yield* heard(ctx, goal);
              const minutes = waitMinutes(
                ctx,
                listened.row,
                fallbackMinutes ?? ctx.config.waitDefaultMinutes,
                person.joined,
                hostGoal,
              );
              yield* ctx.state.goals.put({
                ...goal,
                // This run's settlement starts the wait.
                trackedWorkId: workId,
                waiting: {
                  reason: decoded,
                  fallbackMs: minutes * 60_000,
                  until: null,
                },
              });
              return {
                objective: goal.objective,
                state: "active" as const,
                reason: decoded,
                fallbackMinutes: minutes,
              };
            }),
          ),
      }),
      update_goal: Mycelium.operation({
        replay: "unsafe",
        description: ctx.config.updateDescription,
        input: z.strictObject({
          status: z.enum(["complete", "blocked", "clear", "resume"]),
          reason: z.string().min(1).max(1_000),
        }),
        output: z.strictObject({
          objective: toolObjective,
          state: z.enum(["active", "complete", "blocked", "cleared"]),
          reason: z.string(),
        }),
        execute: ({ status, reason }, invocation) =>
          toolCall(
            ctx,
            "update_goal",
            Effect.gen(function* () {
              const decoded = yield* Schema.decodeUnknownEffect(GoalReason)(
                reason,
              ).pipe(Effect.mapError(() => conflict("Goal reason is invalid")));
              const goal = yield* currentGoal;
              // A person's pause or stop is theirs: the model may only finish it.
              if (status !== "complete" && heldByController(goal))
                return yield* Effect.fail(
                  conflict(
                    goal.pauseCause?.kind === "delegator"
                      ? "Your delegator paused this goal; only complete is available to you"
                      : "A person paused or stopped this goal; only complete is available to you",
                  ),
                );
              if (status === "resume") {
                const resumed = yield* modelResume(goal, workId, hostGoal);
                yield* commitGoal(ctx, resumed);
                yield* ctx.observe(sessionId);
                return {
                  objective: goal.objective,
                  state: "active" as const,
                  reason: decoded,
                };
              }
              // A question or a Hub-parked approval the Agent asked and a person has
              // yet to answer is unfinished work: the goal waits for it, or the
              // Agent withdraws it. Both are Session attention.
              if (
                status === "complete" &&
                (yield* ctx.attention.awaitsDecision(sessionId))
              )
                return yield* Effect.fail(
                  conflict(
                    "A question or approval is still waiting for a person; wait for the answer, or withdraw a question with question.withdraw, before completing the goal",
                  ),
                );
              // Only a person discards a live goal; the model may clear a paused one.
              if (status === "clear" && goal.state !== "paused")
                return yield* Effect.fail(
                  conflict("Only a paused Session goal can be cleared"),
                );
              const state = status === "clear" ? "cleared" : status;
              yield* commitGoal(ctx, {
                ...goal,
                // This run's settlement commits the provisional terminal.
                trackedWorkId: workId,
                pending: { state, reason: decoded },
              });
              return { objective: goal.objective, state, reason: decoded };
            }),
            status === "complete" ? admitComplete : undefined,
            invocation.signal,
          ),
      }),
    },
  });
}

/** A controller's pause: the child model may complete, never undo it. */
function heldByController(goal: GoalRow): boolean {
  return (
    goal.state === "paused" &&
    (goal.pauseCause?.kind === "person" ||
      goal.pauseCause?.kind === "delegator" ||
      goal.pauseCause?.kind === "cancelled")
  );
}

/**
 * The model resumes its own paused goal. The resuming run becomes the
 * tracked work, so its settlement admits the next goal turn. The host's goal
 * keeps its count: only the person's words start that again.
 */
function modelResume(
  goal: GoalRow,
  workId: string,
  hostGoal: HostGoal | undefined,
) {
  if (goal.state !== "paused")
    return Effect.fail(conflict("Session goal is not paused"));
  return Effect.succeed<GoalRow>({
    ...goal,
    state: "active",
    pauseCause: null,
    pending: null,
    stalledTurns: isHostGoal(goal, hostGoal) ? goal.stalledTurns : 0,
    trackedWorkId: workId,
  });
}

function pauseGoal(ctx: Context, sessionId: string): Step<Goal> {
  return changeActivity(ctx, sessionId, "paused").pipe(Effect.map(committed));
}

type CommandStep<A> = Effect.Effect<
  A,
  ExtensionCommandError | ExtensionStateError | AdmissionError,
  ExtensionTx | ExtensionRead
>;

function resumeGoal(ctx: Context, sessionId: string): CommandStep<Goal> {
  return Effect.gen(function* () {
    // A human resume is the retry: it clears the stop and admits one
    // continuation if the Session is idle.
    const resumed = yield* changeActivity(ctx, sessionId, "active");
    const claimed = yield* ctx.claimUnknownWork({
      sessionId,
      workIds: continuedWork(resumed),
    });
    const owned =
      claimed === null
        ? resumed
        : { ...resumed, trackedWorkId: claimed, causalWorkId: claimed };
    const continued = yield* continueIfIdle(
      ctx,
      owned,
      `goal-resume:${owned.revision}:${owned.trackedWorkId}`,
    );
    yield* commitGoal(ctx, continued);
    return committed(continued);
  });
}

function setGoal(
  ctx: Context,
  sessionId: string,
  input: Readonly<{
    objective: string;
    requestId: string;
    expectedRevision: string | null;
    adoptCommandId?: string;
    label?: string;
  }>,
) {
  return Effect.gen(function* () {
    const current = Option.getOrUndefined(
      yield* ctx.state.goals.get(sessionId),
    );
    const retried = current?.revisionRequestId === input.requestId;
    if (!retried && (current?.revision ?? null) !== input.expectedRevision)
      return yield* Effect.fail(
        conflict("Session goal changed; read it before replacing it"),
      );
    // Adopted work already carries the objective; anything else admits it.
    const admitted =
      input.adoptCommandId === undefined
        ? yield* ctx.send({
            sessionId,
            when: "now",
            prompt: {
              text: input.objective,
              requestId: input.requestId,
              delivery: "followUp",
            },
          })
        : ({
            _tag: "Accepted",
            commandId: input.adoptCommandId,
            delivery: retried ? "replay" : "new",
          } as const);
    if (admitted._tag !== "Accepted")
      return yield* Effect.fail(conflict("Session goal was not admitted"));
    const accepted = {
      status: "accepted" as const,
      commandId: admitted.commandId,
    };
    if (admitted.delivery === "replay") {
      // The door proved the request identical; the goal must still be it.
      if (
        current === undefined ||
        !retried ||
        current.objective !== input.objective ||
        current.label !== input.label
      )
        return yield* Effect.fail(
          conflict("Session goal changed after this request was accepted"),
        );
      return { goal: committed(current), accepted };
    }
    // A replaced goal ends as cleared: history, never current.
    if (current !== undefined && !retried)
      yield* finishGoal(ctx, current, "cleared", null);
    const row: GoalRow = {
      sessionId,
      objective: input.objective,
      state: "active",
      startedAt: yield* Clock.currentTimeMillis,
      pending: null,
      stalledTurns: 0,
      revision: `set:${input.requestId}`,
      revisionRequestId: input.requestId,
      trackedWorkId: admitted.commandId,
      causalWorkId: admitted.commandId,
      pauseCause: null,
      waiting: null,
      successor: null,
      successorLabel: null,
    };
    if (input.label !== undefined) Object.assign(row, { label: input.label });
    // Adopted work that already settled left the Session idle: start the
    // first goal turn now. Otherwise its settlement does.
    const started =
      input.adoptCommandId === undefined
        ? row
        : yield* continueIfIdle(ctx, row, `goal-adopt:${input.requestId}`);
    yield* commitGoal(ctx, started);
    yield* ctx.observe(sessionId);
    return { goal: committed(started), accepted };
  });
}

/** The one-line state the model prompt and attention summaries carry. */
function goalLine(goal: Goal): string {
  if (goal.state === "active") return `Pursuing goal: ${goal.objective}`;
  return goal.pauseCause?.detail == null
    ? `Goal paused: ${goal.objective}`
    : `Goal paused: ${goal.objective} (${goal.pauseCause.detail})`;
}

const objectivePrompt = {
  type: "text",
  message: "What should this Session work toward?",
  placeholder: "Describe the finished result",
} as const;

/** Clear the current goal into history; returns whether one was current. */
function clearGoal(ctx: Context, sessionId: string) {
  return Effect.gen(function* () {
    const current = yield* ctx.state.goals.get(sessionId);
    if (Option.isNone(current)) return false;
    yield* finishGoal(ctx, current.value, "cleared", null);
    yield* ctx.observe(sessionId);
    return true;
  });
}

/** Authentication is host context; authority is the delegating or making Agent's. */
function controlAgent(
  ctx: Context,
  sessionId: string,
  input: typeof goalContract.commands.controlAgent.input.Type,
  caller?: ExtensionCommandCallerV0,
) {
  return Effect.gen(function* () {
    if (caller === undefined)
      return yield* Effect.fail(
        new ExtensionCommandError({
          reason: "rejected",
          message: "Only an authenticated Agent can control a delegated goal",
        }),
      );
    // Custody is an Agent's, from any of its Sessions: the Agent whose mail
    // delegated this Session, and the Agent that made this one.
    const parent = yield* ctx.sessionParent(sessionId);
    const maker = yield* ctx.sessionMaker(sessionId);
    const controller = [parent, maker].find(
      (candidate) => candidate?.agentId === caller.agentId,
    );
    if (controller === undefined || controller === null)
      return { result: "refused", reason: "not_delegator" } as const;
    const current = yield* ctx.state.goals.get(sessionId);
    if (Option.isNone(current)) return { result: "no_goal" } as const;
    const goal = current.value;
    if (input.action === "clear") {
      yield* finishGoal(ctx, goal, "cleared", input.reason, caller.agentId);
      yield* ctx.observe(sessionId);
      return { result: "cleared" } as const;
    }
    if (input.action === "resume") {
      if (goal.state !== "paused" || goal.pauseCause?.kind !== "delegator")
        return {
          result: "refused",
          reason: "not_paused_by_delegator",
        } as const;
      return {
        result: "resumed",
        goal: yield* resumeGoal(ctx, sessionId),
      } as const;
    }
    // A parent cannot relabel a person's pause and then resume it.
    const next =
      heldByController(goal) && goal.pauseCause?.kind !== "delegator"
        ? goal
        : paused(goal, "delegator", `${controller.name}: ${input.reason}`);
    yield* commitGoal(ctx, next);
    yield* ctx.observe(sessionId);
    return { result: "paused", goal: committed(next) } as const;
  });
}

function personOnly<A, E, R>(
  caller: ExtensionCommandCallerV0 | undefined,
  command: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ExtensionCommandError, R> {
  return caller === undefined
    ? command
    : Effect.fail(
        new ExtensionCommandError({
          reason: "rejected",
          message: "Only a person may use person goal controls",
        }),
      );
}

/**
 * The human `/goal` conversation. Every step is decided here from the
 * committed goal, so every client shows the same choices.
 */
function humanGoal(
  ctx: Context,
  sessionId: string,
  input: Schema.Schema.Type<typeof GoalCommandInput>,
): CommandStep<WhistleCatalogStepV1> {
  return Effect.gen(function* () {
    const current = Option.getOrUndefined(
      yield* ctx.state.goals.get(sessionId),
    );
    if (!("action" in input)) {
      if (current === undefined)
        return ask(
          objectivePrompt,
          { action: "set", requestId: yield* freshRequestId },
          "objective",
        );
      const cause = yield* ctx.workCause({
        sessionId,
        workIds: continuedWork(current),
      });
      return ask(
        goalMenuPrompt(
          committed(current),
          yield* Clock.currentTimeMillis,
          cause === "unknown" || cause === "unrecorded",
        ),
        {},
        "action",
      );
    }
    switch (input.action) {
      case "inspect": {
        if (input.closed === "close") return { type: "done" };
        const history = Option.getOrUndefined(
          yield* ctx.state.endings.get(sessionId),
        );
        const ended = history?.ended.find(
          (row) => row.sequence === input.sequence,
        );
        return ended === undefined
          ? done({
              type: "info",
              message: "This goal is no longer in this conversation’s history.",
            })
          : ask(
              endedGoalPrompt(ended),
              { action: "inspect", sequence: input.sequence },
              "closed",
            );
      }
      case "clear-ask":
        // The menu's Clear: Keep is the focused answer to this destructive step.
        return ask(clearConfirmation, { action: "clear" }, "confirmed");
      case "clear":
        if (input.confirmed === false)
          return declined({ type: "info", message: "Kept the goal." });
        // The chat's ending line confirms a clear; only an empty one says so.
        return (yield* clearGoal(ctx, sessionId))
          ? { type: "done" }
          : done({ type: "info", message: "No goal to clear." });
      case "pause":
        yield* pauseGoal(ctx, sessionId);
        return { type: "done" };
      case "resume":
        yield* resumeGoal(ctx, sessionId);
        return { type: "done" };
      case "replace":
        return ask(
          objectivePrompt,
          {
            action: "set",
            requestId: yield* freshRequestId,
            expectedRevision: current?.revision ?? null,
          },
          "objective",
        );
      case "set": {
        const retried = current?.revisionRequestId === input.requestId;
        const setting = {
          objective: input.objective,
          requestId: input.requestId,
          expectedRevision: input.expectedRevision ?? current?.revision ?? null,
        };
        if (input.label !== undefined)
          Object.assign(setting, { label: input.label });
        // Only a live or paused goal is current, so only it asks first.
        const replacing = current !== undefined && !retried;
        if (replacing && input.confirmed === false)
          return declined({ type: "info", message: "Kept the current goal." });
        if (replacing && input.confirmed !== true)
          return ask(
            replaceConfirmation(committed(current), input.objective),
            { ...setting, action: "set", expectedRevision: current.revision },
            "confirmed",
          );
        yield* setGoal(ctx, sessionId, setting);
        // The committed Goal row already shows the state and objective.
        return { type: "done" };
      }
    }
  });
}

/** The commands this extension advertises to every client. */
export const goalCatalog = catalog([
  {
    id: "goal",
    title: "Goal",
    category: "Conversation",
    description: "Set what to work toward",
    projections: {
      help: { order: 2 },
      palette: { order: 2 },
      slash: {
        aliases: ["goal"],
        order: 2,
        arguments: {
          hint: "<objective>",
          words: [
            {
              word: "pause",
              description: "Pause the goal",
              arguments: { action: "pause" },
            },
            {
              word: "resume",
              description: "Resume the goal",
              arguments: { action: "resume" },
            },
            {
              word: "clear",
              description: "Clear the current goal",
              arguments: { action: "clear" },
            },
          ],
          text: {
            field: "objective",
            arguments: { action: "set" },
            requestIdField: "requestId",
          },
        },
      },
    },
  },
]);

/** Botanical's Session goal; hosts with created-Agent facts include them in progress. */
export function goalExtensionFor(
  subagents?: SubagentSource,
  /** Host admission that must settle before a model starts or completes a goal. */
  admitChange?: (
    sessionId: string,
  ) => Effect.Effect<void, ExtensionCommandError>,
  /** The goal the host arms for a Session that owes it. */
  hostGoal?: HostGoal,
  /** Told of each goal turn that settles with no person in it. */
  onUnattendedTurn?: (turn: UnattendedGoalTurn) => void,
): RosteredExtensionV0 {
  return (
    defineExtension({
      id: goalContract.id,
      version: "8.0.0",
    })
      .config(config)
      // Retain supported saved rows exactly. An absent causal reference means
      // origin unknown; it does not stop the goal or invent member authority.
      .state({ version: 8, migrations: { 7: (row) => [row] }, collections })
      .define({
        attention: true,
        prompt: (ctx, { sessionId, origin }) =>
          Effect.gen(function* () {
            const goal = Option.getOrNull(
              yield* ctx.state.goals.get(sessionId),
            );
            const text =
              goal === null
                ? ctx.config.idle
                : (goal.state === "active"
                    ? ctx.config.guide
                    : ctx.config.idle) +
                  "\n" +
                  goalLine(committed(goal));
            return [
              {
                name: "goal",
                text: boundedPrompt(text, ctx.config.promptLimit),
              },
              ...(goal !== null && origin === null
                ? [
                    {
                      name: "goal-person-request",
                      text: boundedPrompt(
                        ctx.config.personRequest,
                        ctx.config.promptLimit,
                      ),
                    },
                  ]
                : []),
              ...(goal?.state === "active" &&
              origin?.extensionId === goalContract.id &&
              origin.correlation !== null
                ? [
                    {
                      name: "goal-continuation",
                      text: boundedPrompt(
                        ctx.config.continuation,
                        ctx.config.promptLimit,
                      ),
                    },
                  ]
                : []),
            ];
          }),
        catalog: goalCatalog,
        projection: {
          schema: goalContract.projection.schema,
          read: (ctx, sessionId) => {
            const goal = Option.getOrUndefined(ctx.state.goals.peek(sessionId));
            const endings = Option.getOrUndefined(
              ctx.state.endings.peek(sessionId),
            );
            if (goal === undefined && endings === undefined)
              return Option.none();
            const ended = endings?.ended ?? [];
            return Option.some({
              goal:
                goal === undefined ? null : shown(committed(goal), hostGoal),
              ended: ended.map((ending) => shown(ending, hostGoal)),
              omitted: (endings?.total ?? 0) - ended.length,
            });
          },
        },
        hooks: {
          onSettled: (ctx, page) =>
            Effect.forEach(
              page,
              (run) => settle(ctx, run, subagents, hostGoal, onUnattendedTurn),
              { discard: true },
            ),
          onTimer: {
            prepare: (ctx, timer) =>
              prepareTimer(ctx, timer, subagents, hostGoal),
          },
        },
        tools: (ctx, { sessionId, workId }) =>
          ctx.state.goals
            .get(sessionId)
            .pipe(
              Effect.map((found) =>
                Option.some(
                  goalModule(
                    ctx,
                    sessionId,
                    workId,
                    Option.isSome(found) ? found.value.revision : null,
                    admitChange,
                    hostGoal,
                  ),
                ),
              ),
            ),
        commands: {
          specs: goalContract.commands,
          handlers: (ctx) => ({
            controlAgent: ({ sessionId, input, caller }) =>
              controlAgent(ctx, sessionId, input, caller),
            goal: ({ sessionId, input, caller }) =>
              personOnly(caller, humanGoal(ctx, sessionId, input)),
            pause: ({ sessionId, caller }) =>
              personOnly(caller, pauseGoal(ctx, sessionId)),
            resume: ({ sessionId, caller }) =>
              personOnly(caller, resumeGoal(ctx, sessionId)),
            clear: ({
              sessionId,
              caller,
            }: {
              sessionId: string;
              caller?: ExtensionCommandCallerV0;
            }) =>
              personOnly(caller, clearGoal(ctx, sessionId).pipe(Effect.as({}))),
            set: ({ sessionId, input, caller }) =>
              personOnly(caller, setGoal(ctx, sessionId, input)),
            causes: () =>
              countAutomationCauses(ctx.state.goals, {
                key: (goal) => goal.sessionId,
                cause: (goal) =>
                  ctx.workCause({
                    sessionId: goal.sessionId,
                    workIds: continuedWork(goal),
                  }),
              }),
          }),
        },
      })
  );
}

/** Ordinary roster when no created-Agent directory is available. */
export const goalExtension: RosteredExtensionV0 = goalExtensionFor();
