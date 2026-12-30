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
  type ExtensionContextV0,
  type ExtensionRead,
  type ExtensionStateError,
  type ExtensionTx,
  type RosteredExtensionV0,
  type SendInputV0,
} from "@fungi.computer/shiitake/extensions";
import { countAutomationCauses } from "../internal/count-automation-causes.js";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  afterAdmitted,
  afterRefused,
  cancelled,
  occurrenceKey,
  paused,
  resumed,
  settled,
} from "@fungi.computer/almanac";
import { z } from "zod";
import { catalog, freshRequestId } from "../internal/catalog.js";
import { nextOccurrence } from "../internal/cron.js";
import { almanacContract, Schedule } from "./contract.js";

/** Hashed policy: every constant Almanac reads comes from here. */
const config = {
  /** First retry delay after a failed occurrence admission. */
  retryBaseMs: 30_000,
  /** Longest retry delay; one poisoned schedule never blocks the others. */
  retryMaxMs: 3_600_000,
  /** The one idle prompt line; the rules load with forage.describe. */
  idle: "Daily, weekly or one-time work? forage.describe({path:'schedule'}) first.",
} as const;

const collections = {
  // Causality is private host state, not part of a person's schedule or tool input.
  sources: defineCollection(
    Schema.Struct({
      scheduleId: Schedule.fields.id,
      workId: Schema.NullOr(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
      ),
      /** The first occurrence may start this conversation: it did not exist yet. */
      startsSession: Schema.optionalKey(Schema.Boolean),
      /** A member's new cause, until the first resumed occurrence is admitted. */
      resumed: Schema.optionalKey(Schema.Boolean),
    }),
    { key: (source) => source.scheduleId },
  ),
  schedules: defineCollection(Schedule, {
    key: (schedule) => schedule.id,
    index: (schedule) => schedule.state,
  }),
};

type Context = ExtensionContextV0<typeof collections, typeof config>;
type Step<A> = Effect.Effect<
  A,
  ExtensionCommandError | ExtensionStateError,
  ExtensionTx | ExtensionRead
>;

function rejected(
  reason: ExtensionCommandError["reason"],
  message: string,
): ExtensionCommandError {
  return new ExtensionCommandError({ reason, message });
}

function requireSchedule(ctx: Context, id: string): Step<Schedule> {
  return ctx.state.schedules.get(id).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(rejected("not_found", "Almanac schedule does not exist")),
        onSome: Effect.succeed,
      }),
    ),
  );
}

function sameSchedule(left: Schedule, right: Schedule): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.prompt === right.prompt &&
    left.cron?.expression === right.cron?.expression &&
    left.cron?.timeZone === right.cron?.timeZone &&
    (left.cron !== null || left.nextDueAt === right.nextDueAt)
  );
}

/**
 * The works the next occurrence continues. A schedule with no source row
 * predates them, so its cause is unknown; one a person made continues none.
 */
function continuedWork(
  schedule: Schedule,
  source: Option.Option<Readonly<{ workId: string | null; resumed?: boolean }>>,
): readonly (string | null)[] | undefined {
  if (Option.isSome(source) && source.value.resumed === true)
    return [source.value.workId];
  const prior = schedule.lastCommandId ?? Option.getOrNull(source)?.workId;
  if (prior != null) return [prior];
  return Option.isNone(source) ? [null] : undefined;
}

/** Create or replay one schedule; its request id is its identity. */
function create(
  ctx: Context,
  schedule: Schedule,
  workId?: string,
): Step<Schedule> {
  return Effect.gen(function* () {
    const existing = yield* ctx.state.schedules.get(schedule.id);
    if (Option.isSome(existing)) {
      if (sameSchedule(existing.value, schedule)) return existing.value;
      return yield* Effect.fail(
        rejected("conflict", "Schedule id is already used by another schedule"),
      );
    }
    yield* ctx.state.schedules.put(schedule);
    yield* ctx.state.sources.put({
      scheduleId: schedule.id,
      workId: workId ?? null,
      startsSession: yield* ctx.sessionPosition(schedule.sessionId).pipe(
        Effect.as(false),
        Effect.catch((error) =>
          error.reason === "session_absent"
            ? Effect.succeed(true)
            : Effect.fail(error),
        ),
      ),
    });
    yield* ctx.timers.set(schedule.id, schedule.nextDueAt);
    return schedule;
  });
}

/** Create a one-shot schedule due at one instant. */
function createOneShot(
  ctx: Context,
  input: Readonly<{
    requestId: string;
    sessionId: string;
    prompt: string;
    dueAt: number;
    workId?: string;
  }>,
): Step<Schedule> {
  return create(
    ctx,
    {
      id: input.requestId,
      sessionId: input.sessionId,
      prompt: input.prompt,
      cron: null,
      nextDueAt: input.dueAt,
      state: "active",
      lastCommandId: null,
      lastError: null,
      attempt: 0,
    },
    input.workId,
  );
}

/** Create a recurring cron schedule; its first occurrence follows now. */
function createRecurring(
  ctx: Context,
  input: Readonly<{
    requestId: string;
    sessionId: string;
    prompt: string;
    expression: string;
    timeZone: string;
    workId?: string;
  }>,
): Step<Schedule> {
  return Effect.gen(function* () {
    const cron = { expression: input.expression, timeZone: input.timeZone };
    const now = yield* Clock.currentTimeMillis;
    return yield* create(
      ctx,
      {
        id: input.requestId,
        sessionId: input.sessionId,
        prompt: input.prompt,
        cron,
        nextDueAt: yield* nextOccurrence(cron, now),
        state: "active",
        lastCommandId: null,
        lastError: null,
        attempt: 0,
      },
      input.workId,
    );
  });
}

/** Cancel future occurrences; a settled schedule is returned as it is. */
function cancelSchedule(ctx: Context, scheduleId: string): Step<Schedule> {
  return Effect.gen(function* () {
    const schedule = yield* requireSchedule(ctx, scheduleId);
    if (settled(schedule)) return schedule;
    const next = cancelled(schedule);
    yield* ctx.state.schedules.put(next);
    yield* ctx.timers.cancel(schedule.id);
    // An occurrence that has not started is taken back; a running one is not.
    if (schedule.lastCommandId !== null)
      yield* ctx.withdrawWork({
        sessionId: schedule.sessionId,
        workId: schedule.lastCommandId,
      });
    return next;
  });
}

/** The Agent door and Session footer use the same lifecycle transitions. */
function pauseSchedule(ctx: Context, scheduleId: string): Step<Schedule> {
  return Effect.gen(function* () {
    const schedule = yield* requireSchedule(ctx, scheduleId);
    if (settled(schedule))
      return yield* Effect.fail(
        rejected("conflict", "A settled schedule cannot be paused"),
      );
    const next = paused(schedule);
    yield* ctx.state.schedules.put(next);
    yield* ctx.timers.cancel(schedule.id);
    return next;
  });
}

function resumeSchedule(ctx: Context, scheduleId: string): Step<Schedule> {
  return Effect.gen(function* () {
    const schedule = yield* requireSchedule(ctx, scheduleId);
    if (settled(schedule))
      return yield* Effect.fail(
        rejected("conflict", "A settled schedule cannot be resumed"),
      );
    const now = yield* Clock.currentTimeMillis;
    // A human resume is the retry: it clears the failure and skips
    // recurring occurrences missed while paused.
    const back = resumed(schedule, now);
    if (Result.isFailure(back))
      return yield* Effect.fail(rejected("invalid", back.failure.message));
    const source = yield* ctx.state.sources.get(schedule.id);
    const claimed = yield* ctx.claimUnknownWork({
      sessionId: schedule.sessionId,
      workIds: [
        ...new Set([
          ...(continuedWork(schedule, source) ?? []),
          ...(Option.getOrUndefined(source)?.workId == null
            ? []
            : [Option.getOrThrow(source).workId]),
        ]),
      ],
    });
    if (claimed !== null)
      yield* ctx.state.sources.put({
        ...Option.getOrUndefined(source),
        scheduleId: schedule.id,
        workId: claimed,
        resumed: true,
        // Keep the existing first-occurrence rule. A schedule whose Session
        // was deleted still has lastCommandId and cannot recreate it.
        startsSession: mayStartSession(source),
      });
    yield* ctx.state.schedules.put(back.success);
    yield* ctx.timers.set(schedule.id, back.success.nextDueAt);
    return back.success;
  });
}

/** Session controls verify ownership before using the existing Agent transition. */
function controlSchedule(
  ctx: Context,
  sessionId: string,
  scheduleId: string,
  transition: (ctx: Context, scheduleId: string) => Step<Schedule>,
) {
  return Effect.gen(function* () {
    const schedule = yield* requireSchedule(ctx, scheduleId);
    if (schedule.sessionId !== sessionId)
      return yield* Effect.fail(
        rejected("not_found", "Schedule does not belong to this conversation"),
      );
    yield* transition(ctx, scheduleId);
    return { type: "done" as const };
  });
}

/**
 * Send the due occurrence through the door. The occurrence request id is
 * `id:occurrenceAt`, so a retried admission replays instead of duplicating.
 * A refused admission is this schedule's own visible state: it records the
 * error and backs off; it never stops Almanac or delays other schedules.
 */
/** Rows from before the flag: only one made outside a run may start its Session. */
const mayStartSession = (
  source: Option.Option<
    Readonly<{ workId: string | null; startsSession?: boolean }>
  >,
) =>
  Option.isSome(source) &&
  (source.value.startsSession ?? source.value.workId === null);

/** Ask the host, outside the transaction, before the prompt is sent again. */
function prepareFire(ctx: Context, id: string, now: number) {
  return Effect.gen(function* () {
    const found = ctx.state.read(({ schedules, sources }) => ({
      schedule: schedules.get(id),
      source: sources.get(id),
    }));
    let held: string | null = null;
    if (
      Option.isSome(found.schedule) &&
      found.schedule.value.state === "active"
    ) {
      const continued = continuedWork(found.schedule.value, found.source);
      if (continued !== undefined)
        held = yield* ctx.repeatHeld({
          sessionId: found.schedule.value.sessionId,
          continuesWorkIds: continued,
        });
    }
    return fire(ctx, id, now, held);
  });
}

function fire(ctx: Context, id: string, now: number, held: string | null) {
  return Effect.gen(function* () {
    const found = yield* ctx.state.schedules.get(id);
    if (Option.isNone(found) || found.value.state !== "active") return;
    const schedule = found.value;
    // Stop repeating and say why. A person resumes it.
    if (held !== null) {
      yield* ctx.timers.cancel(schedule.id);
      yield* ctx.state.schedules.put({
        ...schedule,
        state: "paused",
        lastError: held,
      });
      return;
    }
    // An occurrence still waiting or running stands for this one too, so a
    // slow schedule never collects a queue of paid runs.
    if (
      schedule.lastCommandId !== null &&
      (yield* ctx.workUnsettled({
        sessionId: schedule.sessionId,
        workId: schedule.lastCommandId,
      }))
    ) {
      const skipped = afterAdmitted(schedule, now);
      yield* ctx.state.schedules.put(skipped);
      if (skipped.state === "active")
        yield* ctx.timers.set(schedule.id, skipped.nextDueAt);
      return;
    }
    const source = yield* ctx.state.sources.get(schedule.id);
    const continued = continuedWork(schedule, source);
    let command: SendInputV0 = {
      sessionId: schedule.sessionId,
      // A conversation that is gone was deleted by a person and stays gone.
      requireExistingSession:
        schedule.lastCommandId !== null || !mayStartSession(source),
      when: "now",
      correlation: schedule.id,
      prompt: {
        text: schedule.prompt,
        requestId: occurrenceKey(schedule),
        delivery: "followUp",
      },
    };
    if (continued !== undefined)
      command = { ...command, continuesWorkIds: continued };
    const admitted = yield* Effect.result(ctx.send(command));
    if (
      Result.isFailure(admitted) &&
      admitted.failure.reason === "session_absent"
    ) {
      yield* ctx.state.schedules.put({
        ...cancelled(schedule),
        lastError: "Its conversation was deleted.",
      });
      return;
    }
    if (Result.isFailure(admitted) || admitted.success._tag === "NotReady") {
      const refused = afterRefused(
        schedule,
        now,
        Result.isFailure(admitted)
          ? admitted.failure.message
          : "Session did not accept the occurrence",
        { baseMs: config.retryBaseMs, maxMs: config.retryMaxMs },
      );
      yield* ctx.state.schedules.put(refused.schedule);
      yield* ctx.timers.set(schedule.id, refused.retryAt);
      return;
    }
    const next = afterAdmitted(
      { ...schedule, lastCommandId: admitted.success.commandId },
      now,
    );
    if (Option.isSome(source) && source.value.resumed === true)
      yield* ctx.state.sources.put({
        ...source.value,
        workId: admitted.success.commandId,
        resumed: false,
      });
    yield* ctx.state.schedules.put(next);
    if (next.state === "active")
      yield* ctx.timers.set(schedule.id, next.nextDueAt);
  });
}

/** What the model reads from `schedule.describe`; also the module's description. */
const moduleDescription =
  "Durable schedules that send you a prompt in this Session when due: schedule.create({prompt,when}), schedule.list({}), schedule.cancel({scheduleId}). " +
  "when is {kind:'once',at:ISO-8601 instant with offset} or {kind:'cron',expression,timeZone?}; a cron expression has five fields, so every morning at 8 is '0 8 * * *' and Mondays at 9:30 is '30 9 * * 1', evaluated in timeZone (IANA, default UTC; use the person's zone when you know it). " +
  "Use a schedule for a daily or weekly cadence, or for one future time. Schedules persist until cancelled; tell the person what you scheduled and its id so they can cancel it.";

/** Run one tool transaction and keep the owner's own diagnostic. */
function toolCall<A>(
  ctx: Context,
  operation: string,
  body: Effect.Effect<
    A,
    ExtensionCommandError | ExtensionStateError | AdmissionError,
    ExtensionTx | ExtensionRead
  >,
): Promise<A> {
  return Effect.runPromiseExit(ctx.transact(body)).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    const failure = Cause.squash(exit.cause);
    return Promise.reject(
      new CapabilityFailed({
        namespace: "schedule",
        operation,
        cause: {
          kind: "OperationFailed",
          message:
            failure instanceof Error ? failure.message : "Schedule tool failed",
        },
      }),
    );
  });
}

// Mycelium's maintained operation interface takes Zod for model-tool I/O.
const toolSchedule = z.strictObject({
  id: z.string(),
  prompt: z.string(),
  cron: z
    .strictObject({ expression: z.string(), timeZone: z.string() })
    .nullable(),
  nextDueAt: z.number(),
  state: z.enum(["active", "paused", "cancelled", "finished"]),
  lastError: z.string().nullable(),
});

function projected(schedule: Schedule): z.output<typeof toolSchedule> {
  return {
    id: schedule.id,
    prompt: schedule.prompt,
    cron: schedule.cron,
    nextDueAt: schedule.nextDueAt,
    state: schedule.state,
    lastError: schedule.lastError,
  };
}

/** The model-facing create/list/cancel, over the same commands the Hub and Local read. */
function scheduleModule(
  ctx: Context,
  sessionId: string,
  workId: string,
): ModuleRegistration {
  return Mycelium.module({
    id: "botanical.almanac",
    name: "schedule",
    description: moduleDescription,
    operations: {
      create: Mycelium.operation({
        replay: "unsafe",
        description:
          "Schedule a prompt for this Session, once or on a cron cadence. Returns the schedule with its id and next due time.",
        input: z.strictObject({
          prompt: z.string().trim().min(1).max(4_000),
          when: z.union([
            z.strictObject({
              kind: z.literal("once"),
              at: z.iso.datetime({ offset: true }),
            }),
            z.strictObject({
              kind: z.literal("cron"),
              expression: z.string().trim().min(1).max(256),
              timeZone: z.string().trim().min(1).max(128).default("UTC"),
            }),
          ]),
        }),
        output: toolSchedule,
        execute: ({ prompt, when }) =>
          toolCall(
            ctx,
            "create",
            Effect.gen(function* () {
              const requestId = yield* freshRequestId;
              if (when.kind === "cron")
                return projected(
                  yield* createRecurring(ctx, {
                    requestId,
                    workId,
                    sessionId,
                    prompt,
                    expression: when.expression,
                    timeZone: when.timeZone,
                  }),
                );
              const dueAt = Date.parse(when.at);
              const now = yield* Clock.currentTimeMillis;
              if (dueAt <= now)
                return yield* Effect.fail(
                  rejected(
                    "invalid",
                    "A one-shot schedule must be in the future",
                  ),
                );
              return projected(
                yield* createOneShot(ctx, {
                  requestId,
                  workId,
                  sessionId,
                  prompt,
                  dueAt,
                }),
              );
            }),
          ),
      }),
      list: Mycelium.operation({
        replay: "safe",
        description:
          "List this Agent's schedules, with ids, cadence, state and next due time.",
        input: z.strictObject({}),
        output: z.array(toolSchedule),
        execute: () =>
          toolCall(
            ctx,
            "list",
            ctx.state.schedules
              .page({ limit: 64 })
              .pipe(Effect.map((rows) => rows.map(projected))),
          ),
      }),
      cancel: Mycelium.operation({
        replay: "unsafe",
        description:
          "Cancel a schedule's future occurrences by id; a finished or cancelled one is returned unchanged.",
        input: z.strictObject({ scheduleId: z.string() }),
        output: toolSchedule,
        execute: ({ scheduleId }) =>
          toolCall(
            ctx,
            "cancel",
            cancelSchedule(ctx, scheduleId).pipe(Effect.map(projected)),
          ),
      }),
    },
  });
}

/** Botanical's Almanac on Shiitake timers and the one admission door. */
export const almanacExtension: RosteredExtensionV0 = defineExtension({
  id: almanacContract.id,
  version: "2.0.0",
})
  .config(config)
  // Existing schedules remain intact. Missing source records mean unknown,
  // never member authority, and are not filled with guessed values.
  .state({ version: 2, migrations: { 1: (row) => [row] }, collections })
  .define({
    catalog: catalog([
      {
        id: "pauseSchedule",
        title: "Pause schedule",
        category: "Conversation",
        description: "Pause a schedule in this conversation",
      },
      {
        id: "resumeSchedule",
        title: "Resume schedule",
        category: "Conversation",
        description: "Resume a schedule in this conversation",
      },
      {
        id: "cancelSchedule",
        title: "Cancel schedule",
        category: "Conversation",
        description: "Cancel a schedule in this conversation",
      },
    ]),
    projection: {
      schema: almanacContract.projection.schema,
      read: (ctx, sessionId) => {
        const schedules: Schedule[] = [];
        let more = 0;
        // Use the existing state index: settled rows never crowd out live work.
        for (const index of ["active", "paused"]) {
          let after: string | undefined;
          do {
            const page = ctx.state.schedules.peekPage({
              index,
              after,
              limit: 64,
            });
            const matching = page.filter(
              (schedule) => schedule.sessionId === sessionId,
            );
            const visible = matching.slice(0, 15 - schedules.length);
            schedules.push(...visible);
            more += matching.length - visible.length;
            after = page.length === 64 ? page.at(-1)?.id : undefined;
          } while (after !== undefined);
        }
        return Option.some({ schedules, more });
      },
    },
    prompt: () => Effect.succeed([{ name: "schedule", text: config.idle }]),
    tools: (ctx, { sessionId, workId }) =>
      Effect.succeed(Option.some(scheduleModule(ctx, sessionId, workId))),
    hooks: {
      onTimer: {
        prepare: (ctx, timer) => prepareFire(ctx, timer.key, timer.firedAt),
      },
    },
    commands: {
      specs: almanacContract.commands,
      handlers: (ctx) => ({
        createOneShot: ({ input }) => createOneShot(ctx, input),
        createRecurring: ({ input }) => createRecurring(ctx, input),
        causes: () =>
          countAutomationCauses(ctx.state.schedules, {
            key: (schedule) => schedule.id,
            cause: (schedule) =>
              ctx.state.sources.get(schedule.id).pipe(
                Effect.flatMap((source) =>
                  ctx.workCause({
                    sessionId: schedule.sessionId,
                    workIds: continuedWork(schedule, source) ?? [],
                  }),
                ),
              ),
          }),
        read: ({ input }) =>
          ctx.state.schedules
            .get(input.scheduleId)
            .pipe(Effect.map(Option.getOrNull)),
        list: ({ input }) =>
          ctx.state.schedules.page({
            after: input.after,
            limit: input.limit ?? 64,
          }),
        pause: ({ input }) => pauseSchedule(ctx, input.scheduleId),
        resume: ({ input }) => resumeSchedule(ctx, input.scheduleId),
        pauseSchedule: ({ sessionId, input }) =>
          controlSchedule(ctx, sessionId, input.scheduleId, pauseSchedule),
        resumeSchedule: ({ sessionId, input }) =>
          controlSchedule(ctx, sessionId, input.scheduleId, resumeSchedule),
        cancelSchedule: ({ sessionId, input }) =>
          controlSchedule(ctx, sessionId, input.scheduleId, cancelSchedule),
        cancel: ({ input }) => cancelSchedule(ctx, input.scheduleId),
      }),
    },
  });
