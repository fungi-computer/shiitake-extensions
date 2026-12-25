import {
  AgentCreateRefused,
  createAgentControlSource,
  type AgentControlDirectory,
} from "@fungi.computer/shiitake/agent-control";
import type { CapabilitySource } from "@fungi.computer/mycelium";
import { describeFailureChain } from "@fungi.computer/mycelium/sandbox-failure";
import * as Redacted from "effect/Redacted";
import type { SqliteRow } from "@fungi.computer/shiitake";
import {
  bindSessionExtension,
  type Session,
} from "@fungi.computer/session-wire";
import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  botanicalAgentExtensions,
  botanicalExtensionsWithSkillSource,
  botanicalExtensionsWithSubagents,
} from "../roster.js";
import type { SkillSource } from "../skills/source.js";
import { goalContract } from "../goal/contract.js";
import type { SubagentSource } from "../subagents/host.js";

/** Host-pack creation admission; attachments/model selection retain their own owners. */
export function assertOrdinaryAgentCreation(
  input: Parameters<NonNullable<AgentControlDirectory["create"]>>[0],
) {
  if (input.model !== undefined)
    throw new Error(
      "Per-Agent model selection is unavailable on this creation door",
    );
  const held = new Set<string>(
    botanicalAgentExtensions.grants.map(({ id }) => id),
  );
  if (input.extensions?.some((id) => !held.has(id)))
    throw new AgentCreateRefused(
      "exceeds_creator",
      "this creation door grants only the ordinary base roster",
    );
}

const delegatedCommandRow = Schema.Struct({
  parent_session_id: Schema.String,
  agent_id: Schema.String,
  session_id: Schema.String,
  command_id: Schema.String,
  at: Schema.Number,
});
/** Private safety ceilings for command-status polling; not a delegation policy. */
const maxWatchedCommands = 64;
const pollMs = 2_000;
const maxWatchMs = 30 * 60_000;

/** The directory a conversation sends through; opening a recipient only needs its Sessions' extension doors. */
export type SendingDirectory = Omit<AgentControlDirectory, "open"> &
  Readonly<{
    /** Open the recipient's Session extension door for goal adoption. */
    open: (
      agentId: string,
      signal: AbortSignal,
    ) => Promise<
      Readonly<{
        /** Recipient Agent with a Session extension door. */
        agent: Readonly<{
          /** Address a recipient Session without loading its conversation. */
          session: (sessionId: string) => Pick<Session, "extension">;
        }>;
        /** Release the acquired recipient without stopping its work. */
        release: () => Promise<void>;
      }>
    >;
  }>;

/** The objective of a delegated lane: the named goal, else the send's first line. */
function laneObjective(text: string, goal: string | undefined): string {
  const named = goal?.trim();
  if (named !== undefined && named !== "") return named;
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "") ?? text.trim()
  ).slice(0, 4_000);
}

/** Adopt the first accepted turn once, even when the sender was offline at delivery. */
export async function adoptDelegatedGoal(
  session: Pick<Session, "extension">,
  input: Readonly<{
    text: string;
    goal: string | false | undefined;
    commandId: string;
  }>,
): Promise<void> {
  if (input.goal === false) return;
  await bindSessionExtension(session, goalContract).call("set", {
    objective: laneObjective(input.text, input.goal),
    expectedRevision: null,
    requestId: `lane-goal:${input.commandId}`,
    // The delegated prompt is already admitted; never enqueue it twice.
    adoptCommandId: input.commandId,
  });
}

/**
 * The sub-agent view of one Agent (Wiki: agent-runtime-tools-and-clients,
 * read-only sub-agent view). Its children are the Agents whose own record
 * names it as `createdBy`, the one parent edge, so every Session of the Agent
 * lists the same rows and nothing per Session is recorded. Accepted child
 * command receipts are kept only to reconcile against their owner's
 * settlement records for the sending conversation's goal guard; they grant
 * no authority over a child.
 */
export function createConversationAgents(
  storage: WatchdogSqliteOwner,
  /** The Agent this host runs, read when used: the parent of every Agent it created. */
  agentId: () => string,
) {
  // Composing a host does no storage I/O; the first record or read prepares it.
  let prepared = false;
  function sql() {
    if (!prepared) {
      storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS oyster_delegated_commands (parent_session_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL, command_id TEXT NOT NULL PRIMARY KEY, at INTEGER NOT NULL) STRICT",
      );
      prepared = true;
    }
    return storage.sql;
  }
  /** Watch one accepted child command until its owner records settlement. */
  function watch(
    sendingSessionId: string,
    childAgentId: string,
    sessionId: string,
    commandId: string,
  ) {
    sql().exec(
      "INSERT OR REPLACE INTO oyster_delegated_commands(parent_session_id, agent_id, session_id, command_id, at) VALUES (?, ?, ?, ?, ?)",
      sendingSessionId,
      childAgentId,
      sessionId,
      commandId,
      Date.now(),
    );
    sql().exec(
      "DELETE FROM oyster_delegated_commands WHERE command_id NOT IN (SELECT command_id FROM oyster_delegated_commands ORDER BY at DESC LIMIT ?)",
      maxWatchedCommands,
    );
  }
  /** The Agent's directory: it names its caller and watches accepted sends. */
  function recording<Directory extends SendingDirectory>(
    directory: Directory,
  ): Directory {
    const { send } = directory;
    let recorded: Directory = { ...directory, callerAgentId: agentId };
    if (send !== undefined)
      recorded = {
        ...recorded,
        send: async (task, sourceSessionId, signal, invocation) => {
          const accepted = await send(
            task,
            sourceSessionId,
            signal,
            invocation,
          );
          if (accepted.status === "accepted") {
            const sessionId = accepted.sessionId ?? task.sessionId;
            if (sessionId !== undefined)
              watch(
                sourceSessionId,
                task.agentId,
                sessionId,
                accepted.commandId,
              );
            // A send that opens a new Session puts it under a goal, so the
            // lane keeps working until it reports complete or blocked. A
            // retry replays the same request id, so the goal is set once.
            if (
              task.delivery === "followUp" &&
              task.sessionId === undefined &&
              task.goal !== false &&
              sessionId !== undefined
            ) {
              const opened = await directory.open(task.agentId, signal);
              try {
                await adoptDelegatedGoal(opened.agent.session(sessionId), {
                  text: task.text,
                  goal: task.goal,
                  commandId: accepted.commandId,
                });
              } finally {
                await opened.release();
              }
            }
          }
          return accepted;
        },
      };
    return recorded;
  }
  return {
    /** Bind the caller and send watching to the Agent's existing directory. */
    recording,
    /** Agent-control tools bound to the conversation that acquires them. */
    control: (
      directoryFor: (
        parentSessionId: string | undefined,
      ) => AgentControlDirectory,
    ): CapabilitySource => ({
      id: createAgentControlSource(recording(directoryFor(undefined))).id,
      acquire: (context) => {
        const parentSessionId = context.session?.sessionId;
        return createAgentControlSource(
          recording(directoryFor(parentSessionId)),
        ).acquire(context);
      },
    }),
    /** The footer rows: this Agent's children; archived and unknown Agents leave it. */
    source: (
      directory: Pick<AgentControlDirectory, "list"> &
        Pick<SubagentSource, "open">,
    ): SubagentSource => {
      const polling = new Set<string>();
      const signal = new AbortController().signal;
      function poll(commandId: string) {
        if (polling.has(commandId) || polling.size >= maxWatchedCommands)
          return;
        polling.add(commandId);
        const check = async () => {
          let raw: SqliteRow | undefined;
          try {
            raw = sql()
              .exec(
                "SELECT parent_session_id, agent_id, session_id, command_id, at FROM oyster_delegated_commands WHERE command_id = ?",
                commandId,
              )
              .toArray()[0];
          } catch (cause) {
            // The host's store was closed; no orphan poller may keep using it.
            Effect.runFork(
              Effect.logError(
                "subagents.command-store-read",
                Redacted.make(cause),
                describeFailureChain(cause),
              ),
            );
            polling.delete(commandId);
            return;
          }
          if (raw === undefined) {
            polling.delete(commandId);
            return;
          }
          const row = Schema.decodeUnknownSync(delegatedCommandRow)(raw);
          // An unobservable command cannot justify an indefinite live wait.
          if (Date.now() - row.at >= maxWatchMs) {
            sql().exec(
              "DELETE FROM oyster_delegated_commands WHERE command_id = ?",
              commandId,
            );
            polling.delete(commandId);
            return;
          }
          try {
            const opened = await directory.open(row.agent_id, signal);
            let settled: Awaited<
              ReturnType<
                ReturnType<typeof opened.agent.session>["readSettlement"]
              >
            >;
            try {
              settled = await opened.agent
                .session(row.session_id)
                .readSettlement(commandId, {
                  timeoutMs: 0,
                  signal,
                });
            } finally {
              await opened.release();
            }
            if (settled !== undefined) {
              sql().exec(
                "DELETE FROM oyster_delegated_commands WHERE command_id = ?",
                commandId,
              );
              polling.delete(commandId);
              return;
            }
          } catch (cause) {
            // An unreadable child is not proof of live work; do not hold the guard.
            Effect.runFork(
              Effect.logError(
                "subagents.command-status",
                Redacted.make(cause),
                describeFailureChain(cause),
              ),
            );
            try {
              sql().exec(
                "DELETE FROM oyster_delegated_commands WHERE command_id = ?",
                commandId,
              );
            } catch (closed) {
              // Host teardown closed storage while the remote read was pending.
              Effect.runFork(
                Effect.logError(
                  "subagents.command-store-closed",
                  Redacted.make(closed),
                  describeFailureChain(closed),
                ),
              );
            }
            polling.delete(commandId);
            return;
          }
          setTimeout(() => void check(), pollMs);
        };
        void check();
      }
      return {
        // Polling is demand-driven: only a parent whose goal asks about its
        // live children watches their receipts, including ones recorded
        // before a restart. Composing a host or sending mail does no polling.
        hasLiveChildCommand: (sessionId) => {
          const live = sql()
            .exec(
              "SELECT command_id FROM oyster_delegated_commands WHERE parent_session_id = ? AND at > ? ORDER BY at DESC LIMIT ?",
              sessionId,
              Date.now() - maxWatchMs,
              maxWatchedCommands,
            )
            .toArray()
            .map(
              (row) =>
                Schema.decodeUnknownSync(
                  Schema.Struct({ command_id: Schema.String }),
                )(row).command_id,
            );
          for (const commandId of live) poll(commandId);
          return live.length > 0;
        },
        // Every Session of this Agent lists the same children; the subagents
        // view shows each child's lead Session.
        read: async (_sessionId, limit) => {
          const agents = (await directory.list(new AbortController().signal))
            .filter((agent) => agent.createdBy === agentId())
            .map((agent) => ({
              agentId: agent.agentId,
              name: agent.name,
              sessionId: null,
            }));
          return {
            agents: agents.slice(0, limit),
            more: Math.max(0, agents.length - limit),
          };
        },
        open: directory.open,
      };
    },
  };
}

/**
 * Both hosts compose the ordinary roster and its read-only created-Agent
 * footer. A host that can read skills where its Agent works adds them.
 */
export function oysterAgentExtensions(
  source: SubagentSource,
  skills?: Readonly<{ source: SkillSource; empty: string }>,
) {
  return botanicalExtensionsWithSubagents(
    skills === undefined
      ? botanicalAgentExtensions
      : botanicalExtensionsWithSkillSource(
          botanicalAgentExtensions,
          skills.source,
          { empty: skills.empty },
        ),
    source,
  );
}
