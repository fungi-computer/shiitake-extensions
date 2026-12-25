import type {
  LaterSessionSummaryRow,
  SessionAgent,
  Session,
} from "@fungi.computer/session-wire";
import {
  defineExtension,
  type ExtensionGrantV0,
  type RosteredExtensionV0,
} from "@fungi.computer/shiitake/extensions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { catalog, done } from "../internal/catalog.js";
import { advanceAnswerFlow } from "../question/answer-flow.js";
import { AskProjection, questionContract } from "../question/contract.js";
import type { WhistleCatalogStepV1 } from "@fungi.computer/whistle/catalog";
import { describeFailureChain } from "@fungi.computer/mycelium/sandbox-failure";
import * as Redacted from "effect/Redacted";
import type { Answers } from "../question/contract.js";
import {
  maximumSubagents,
  maximumCountedSubagents,
  subagentsContract,
  type Subagent,
  type SubagentsProjection,
} from "./contract.js";
import { escalationLabel } from "./presentation.js";

/** A footer row for an ordinary Agent created by the current Agent. */
export type SubagentRecord = Readonly<{
  /** Identity of the ordinary created Agent. */
  agentId: string;
  /** Display name supplied by the host. */
  name: string;
  /** A host-selected conversation; null asks the view to read its latest one. */
  sessionId: string | null;
}>;

/** Owner reads used for status and exact delegated command settlement. */
export type SubagentAgent = Readonly<{
  /** Read the child's owner-ordered conversation summaries. */
  listSessions: SessionAgent["listSessions"];
  /** Open the read-only view of a selected child conversation. */
  session: (
    sessionId: string,
  ) => Pick<Session, "read" | "readSettlement" | "extension">;
}>;

/**
 * The host's read-only facts. `read` returns ordinary created Agents,
 * up to `limit` plus a count of those not read; `open` is the
 * host's existing per-operation Agent access (an `AgentControlDirectory`'s
 * `open` fits), and releasing it never stops the Agent's work.
 */
export type SubagentSource = Readonly<{
  /** A recorded accepted child command is still pending or running. Synchronous for settlement. */
  hasLiveChildCommand: (sessionId: string) => boolean;
  /** Enumerate children before presentation limits, within the status-read budget. */
  read: (
    sessionId: string,
    limit: number,
  ) => Promise<
    Readonly<{
      /** Created Agents included in this page. */
      agents: readonly SubagentRecord[];
      /** Additional created Agents outside this bounded read. */
      more: number;
    }>
  >;
  /** Acquire existing owner access for one child Agent. */
  open: (
    agentId: string,
    signal: AbortSignal,
  ) => Promise<
    Readonly<{
      /** Read-only Agent access held by this acquisition. */
      agent: SubagentAgent;
      /** Release this acquisition without stopping the Agent's work. */
      release: () => Promise<void>;
    }>
  >;
}>;

/** Private resource ceilings; none of them is product policy. */
export type SubagentTiming = Readonly<{
  /** A watcher's read refreshes rows at least this old. */
  refreshMs: number;
  /** While a live view watches a working or waiting row, refresh this often. */
  pollMs: number;
}>;

const defaultTiming: SubagentTiming = Object.freeze({
  refreshMs: 1_000,
  pollMs: 5_000,
});
/** Sessions held at once; evict unwatched rows first, then least recently read. */
const cachedSessions = 64;
/** Owner pages scanned for one child's row: 400 conversations. */
const statusPages = 2;

/** Host admission for the read-only created-Agent footer and human toggle. */
export const subagentsGrant: ExtensionGrantV0 = {
  id: subagentsContract.id,
  capabilities: ["projection", "commands"],
};

const settledState = {
  running: "working",
  needs_you: "needs_you",
  done: "idle",
  errored: "failed",
} as const;

/**
 * The owner orders a page needs_you, running, then settled rows; a bounded
 * scan finds the child's own row, and anything else is unavailable.
 */
async function findSession(
  agent: SubagentAgent,
  sessionId: string,
): Promise<LaterSessionSummaryRow | undefined> {
  let after: string | undefined;
  for (let page = 0; page < statusPages; page += 1) {
    const listed = await agent.listSessions(after);
    const row = listed.sessions.find((item) => item.sessionId === sessionId);
    if (row !== undefined || listed.next === undefined) return row;
    after = listed.next;
  }
  return undefined;
}

/** Read one child's owner-decided state; a failed read is unavailable, never idle. */
async function status(
  source: SubagentSource,
  record: SubagentRecord,
  signal: AbortSignal,
): Promise<Subagent> {
  const base: Omit<Subagent, "state"> = {
    agentId: record.agentId,
    name: record.name,
    sessionId: record.sessionId,
  };
  try {
    const opened = await source.open(record.agentId, signal);
    try {
      const row =
        record.sessionId === null
          ? (await opened.agent.listSessions()).sessions[0]
          : await findSession(opened.agent, record.sessionId);
      if (row === undefined && record.sessionId === null)
        return { ...base, state: "idle" };
      if (row === undefined || row.state === "unavailable")
        return { ...base, state: "unavailable" };
      const selected = { ...base, sessionId: row.sessionId };
      // An item waiting on an Agent is calm and leaves the inbox state alone,
      // so a finished child is read for it too. Escalated items wait on a person.
      const snapshot = await opened.agent
        .session(row.sessionId)
        .read({ limit: 1 });
      const slot = snapshot.extensions[questionContract.id];
      const asked =
        slot?.status === "running"
          ? Schema.decodeUnknownOption(AskProjection)(slot.value)
          : Option.none();
      const openAsks = Option.isSome(asked) ? asked.value.asks : [];
      const personal = snapshot.attention.find((item) => item.inbox !== false);
      const routed = snapshot.attention.find((item) => item.waitingOn);
      const selectedAttention = personal ?? routed;
      if (selectedAttention?.escalated !== undefined)
        Object.assign(selected, {
          escalated: {
            by: selectedAttention.escalated.by.name,
            reason: selectedAttention.escalated.reason,
          },
        });
      if (personal === undefined && routed?.waitingOn !== undefined) {
        const waiting: Subagent = {
          ...selected,
          state: "waiting_on_agent",
          attention: routed.summary,
          waitingOn: routed.waitingOn.name,
        };
        // A person may always answer first; the calm row offers it too.
        const routedAsk = openAsks.find((open) => open.askId === routed.id);
        return routedAsk === undefined
          ? waiting
          : {
              ...waiting,
              ask: { askId: routedAsk.askId, questions: routedAsk.questions },
            };
      }
      const attention = personal?.summary;
      if (
        personal === undefined &&
        (row.state === "running" || row.state === "errored")
      )
        return { ...selected, state: settledState[row.state] };
      // A state of a later host: neither finished nor waiting on a person.
      if (personal === undefined && row.state === "unknown")
        return { ...selected, state: "unavailable" };
      if (personal === undefined && row.state === "done")
        return { ...selected, state: "idle" };
      const ask = openAsks.find((open) => open.waitingOn === undefined);
      const needing: Subagent = { ...selected, state: "needs_you" };
      const summary =
        attention === undefined ? needing : { ...needing, attention };
      return ask === undefined
        ? summary
        : { ...summary, ask: { askId: ask.askId, questions: ask.questions } };
    } finally {
      await opened.release();
    }
  } catch (cause) {
    // The row shows unavailable; the operator log keeps why.
    Effect.runFork(
      Effect.logWarning("subagents.status", describeFailureChain(cause)),
    );
    return { ...base, state: "unavailable" };
  }
}

/** The rows a refresh reads; whether they are listed is the person's choice. */
type Rows = Omit<SubagentsProjection, "expanded">;

/** The cause in the child's own words, short enough for its row. */
const answerFailure = (cause: unknown): string => {
  const said = cause instanceof Error ? cause.message.trim() : "";
  return (said === "" ? "the sub-agent did not respond" : said).slice(0, 120);
};

type Entry = {
  value: Rows | undefined;
  /** Collapsed initially; `/agents` toggles whether the footer lists rows. */
  expanded: boolean;
  refreshedAt: number;
  readAt: number;
  refreshing: boolean;
  /** Why a child's last answer did not arrive, by the Ask it was for. */
  unsentAnswers: Map<string, string>;
  timer: ReturnType<typeof setTimeout> | undefined;
};

const live = (value: Rows | undefined) =>
  value?.agents.some(
    (agent) =>
      agent.state === "working" ||
      agent.state === "waiting_on_agent" ||
      agent.state === "needs_you",
  ) === true;

/**
 * One activation's in-memory rows. A watcher's projection read refreshes
 * stale rows outside the snapshot transaction. Only changed rows publish;
 * only an actual live-view registration keeps polling alive.
 */
function createRoster(
  source: SubagentSource,
  timing: SubagentTiming,
  publish: (sessionId: string) => Promise<void>,
  isObserved: (sessionId: string) => boolean,
) {
  const entries = new Map<string, Entry>();
  const lifetime = new AbortController();

  function forget(sessionId: string) {
    clearTimeout(entries.get(sessionId)?.timer);
    entries.delete(sessionId);
  }

  function schedule(sessionId: string, entry: Entry) {
    if (
      !lifetime.signal.aborted &&
      entries.get(sessionId) === entry &&
      entry.timer === undefined &&
      !entry.refreshing &&
      live(entry.value) &&
      isObserved(sessionId)
    )
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        if (isObserved(sessionId)) void refresh(sessionId, entry);
      }, timing.pollMs);
  }

  async function refresh(sessionId: string, entry: Entry) {
    entry.refreshing = true;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    try {
      const page = await source.read(sessionId, maximumCountedSubagents);
      const all: Subagent[] = [];
      // Bound concurrent owner reads, never truncate the counts to displayed rows.
      for (let offset = 0; offset < page.agents.length; offset += 8) {
        if (lifetime.signal.aborted) return;
        all.push(
          ...(await Promise.all(
            page.agents
              .slice(offset, offset + 8)
              .map((record) => status(source, record, lifetime.signal)),
          )),
        );
      }
      const counts = {
        working: 0,
        waiting_on_agent: 0,
        needs_you: 0,
        idle: 0,
        failed: 0,
        unavailable: 0,
      };
      const waitingOn = new Map<string, number>();
      const escalatedBy = new Map<
        string,
        SubagentsProjection["escalatedBy"][number]
      >();
      for (const child of all) {
        counts[child.state] += 1;
        if (child.state === "waiting_on_agent" && child.waitingOn !== undefined)
          waitingOn.set(
            child.waitingOn,
            (waitingOn.get(child.waitingOn) ?? 0) + 1,
          );
        if (child.state === "needs_you" && child.escalated !== undefined) {
          const { by: name, reason } = child.escalated;
          const key = `${reason}:${name}`;
          escalatedBy.set(key, {
            name,
            reason,
            count: (escalatedBy.get(key)?.count ?? 0) + 1,
          });
        }
      }
      const grouped = (names: Map<string, number>) =>
        [...names]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, count]) => ({ name, count }));
      const priority = {
        needs_you: 0,
        waiting_on_agent: 1,
        working: 2,
        failed: 3,
        unavailable: 4,
        idle: 5,
      } satisfies Record<Subagent["state"], number>;
      all.sort((a, b) => priority[a.state] - priority[b.state]);
      const value: Rows = {
        agents: all.slice(0, maximumSubagents - 1),
        more: Math.max(0, all.length - (maximumSubagents - 1)),
        uncounted: page.more,
        counts,
        escalated: [...escalatedBy.values()].reduce(
          (sum, group) => sum + group.count,
          0,
        ),
        waitingOn: grouped(waitingOn),
        escalatedBy: [...escalatedBy.values()].sort(
          (a, b) =>
            a.name.localeCompare(b.name) || a.reason.localeCompare(b.reason),
        ),
      };
      const changed = JSON.stringify(value) !== JSON.stringify(entry.value);
      entry.value = value;
      if (!lifetime.signal.aborted && changed) await publish(sessionId);
    } catch (cause) {
      Effect.runFork(
        Effect.logError(
          "subagents.refresh",
          Redacted.make(cause),
          describeFailureChain(cause),
        ),
      );
    } finally {
      entry.refreshedAt = Date.now();
      entry.refreshing = false;
    }
    schedule(sessionId, entry);
  }

  return {
    /** Flip whether the footer lists the rows; undefined while there is nothing to list. */
    toggle(sessionId: string): boolean | undefined {
      const entry = entries.get(sessionId);
      if (entry?.value === undefined || entry.value.agents.length === 0)
        return undefined;
      entry.expanded = !entry.expanded;
      return entry.expanded;
    },
    read(sessionId: string): SubagentsProjection | undefined {
      const now = Date.now();
      let entry = entries.get(sessionId);
      if (entry === undefined) {
        entry = {
          value: undefined,
          expanded: false,
          refreshedAt: Number.NEGATIVE_INFINITY,
          readAt: now,
          refreshing: false,
          unsentAnswers: new Map(),
          timer: undefined,
        };
        entries.set(sessionId, entry);
        if (entries.size > cachedSessions) {
          const oldest = [...entries].sort(
            ([leftId, left], [rightId, right]) =>
              Number(isObserved(leftId)) - Number(isObserved(rightId)) ||
              left.readAt - right.readAt,
          )[0];
          if (oldest !== undefined) forget(oldest[0]);
        }
      }
      entry.readAt = now;
      if (!entry.refreshing && now - entry.refreshedAt >= timing.refreshMs)
        void refresh(sessionId, entry);
      else schedule(sessionId, entry);
      return entry.value === undefined
        ? undefined
        : {
            ...entry.value,
            agents: entry.value.agents.map((agent) => {
              const answerFailed =
                agent.ask && entry.unsentAnswers.get(agent.ask.askId);
              return answerFailed === undefined
                ? agent
                : { ...agent, answerFailed };
            }),
            expanded: entry.expanded,
          };
    },
    /** The last read of one child of this conversation, if it is listed. */
    child(
      sessionId: string,
      agentId: string,
      childSessionId: string,
    ): Subagent | undefined {
      return entries
        .get(sessionId)
        ?.value?.agents.find(
          (agent) =>
            agent.agentId === agentId && agent.sessionId === childSessionId,
        );
    },
    /**
     * Hand a person's completed answer to the child's own question owner. The
     * command that asked returns first, so the answer is sent outside it; a
     * failure is logged, the row stays and names it, and the person can answer
     * again.
     */
    submit(
      sessionId: string,
      target: Readonly<{
        agentId: string;
        sessionId: string;
        askId: string;
        requestId: string;
        answers: Answers;
      }>,
    ) {
      const unsent = entries.get(sessionId)?.unsentAnswers;
      unsent?.delete(target.askId);
      void (async () => {
        const opened = await source.open(target.agentId, lifetime.signal);
        try {
          await opened.agent
            .session(target.sessionId)
            .extension(questionContract.id)
            .call("answer", {
              askId: target.askId,
              requestId: target.requestId,
              answers: target.answers,
            });
        } finally {
          await opened.release();
        }
        const entry = entries.get(sessionId);
        if (entry !== undefined && !entry.refreshing)
          await refresh(sessionId, entry);
      })().catch((cause: unknown) => {
        Effect.runFork(
          Effect.logError("subagents.answer", describeFailureChain(cause)),
        );
        unsent?.set(target.askId, answerFailure(cause));
        return publish(sessionId);
      });
    },
    close() {
      lifetime.abort();
      for (const sessionId of entries.keys()) forget(sessionId);
    },
  };
}

/**
 * The read-only footer: ordinary Agents created by this Agent, one row each,
 * with their live status. It owns neither relationships nor durable state;
 * the Agent directory owns immutable creation attribution.
 * Its one command, `/agents`, only expands or collapses
 * the footer rows.
 */
export function subagentsExtension(
  options: Readonly<{ source: SubagentSource; timing?: SubagentTiming }>,
): RosteredExtensionV0 {
  const rosters = new WeakMap<object, ReturnType<typeof createRoster>>();
  return defineExtension({ id: subagentsContract.id, version: "1.0.0" })
    .config({})
    .define({
      hooks: {
        start: (ctx) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const roster = createRoster(
                options.source,
                options.timing ?? defaultTiming,
                (sessionId) =>
                  Effect.runPromise(
                    ctx.transact(ctx.observe(sessionId)).pipe(Effect.ignore),
                  ),
                ctx.isObserved,
              );
              rosters.set(ctx, roster);
              return roster;
            }),
            (roster) =>
              Effect.sync(() => {
                roster.close();
                rosters.delete(ctx);
              }),
          ).pipe(Effect.asVoid),
      },
      catalog: catalog([
        {
          id: "agents",
          title: "Agents",
          category: "Conversation",
          description: "Show or hide this conversation's sub-agents",
          projections: {
            help: { order: 6 },
            palette: { order: 6 },
            slash: { aliases: ["agents"], order: 6 },
          },
        },
        {
          // Reached only from a sub-agent row's Answer action.
          id: "answerChild",
          title: "Answer a sub-agent",
          category: "Conversation",
          description: "Answer a question a sub-agent has escalated to you",
        },
      ]),
      projection: {
        schema: subagentsContract.projection.schema,
        read: (ctx, sessionId) =>
          Option.fromUndefinedOr(rosters.get(ctx)?.read(sessionId)),
      },
      commands: {
        specs: subagentsContract.commands,
        handlers: (ctx) => ({
          agents: ({ sessionId }) =>
            Effect.gen(function* () {
              const expanded = rosters.get(ctx)?.toggle(sessionId);
              if (expanded === undefined)
                return done({
                  type: "info",
                  message: "This conversation has no sub-agents.",
                });
              yield* ctx.observe(sessionId);
              // The changed rows already show the result; don't echo the toggle.
              return { type: "done" } satisfies WhistleCatalogStepV1;
            }),
          answerChild: ({ sessionId, input }) =>
            Effect.gen(function* () {
              const roster = rosters.get(ctx);
              const row = roster?.child(
                sessionId,
                input.agentId,
                input.sessionId,
              );
              if (roster === undefined || row?.ask === undefined)
                return done({
                  type: "info",
                  message: "That question is no longer waiting.",
                });
              const outcome = yield* advanceAnswerFlow(
                { ...row.ask, closed: false },
                input,
              );
              if (outcome.type === "complete") {
                roster.submit(sessionId, {
                  agentId: input.agentId,
                  sessionId: input.sessionId,
                  askId: outcome.askId,
                  requestId: outcome.requestId,
                  answers: outcome.answers,
                });
                return done({
                  type: "success",
                  // The child's owner commits it; an answer that loses the race changes nothing.
                  message: `Sending your answer to ${row.name}.`,
                });
              }
              const step = outcome.step;
              // Each prompt continues here, naming the child it is for, and
              // says whose question it is: the composer shows only the prompt.
              return step.type === "prompt"
                ? {
                    ...step,
                    prompt: {
                      ...step.prompt,
                      summary: [
                        `${row.name} asks`,
                        escalationLabel(row.escalated),
                        step.prompt.summary,
                      ]
                        .filter((text) => text !== undefined)
                        .join(" · "),
                    },
                    next: {
                      ...step.next,
                      arguments: {
                        ...step.next.arguments,
                        agentId: input.agentId,
                        sessionId: input.sessionId,
                      },
                    },
                  }
                : step;
            }),
        }),
      },
    });
}
