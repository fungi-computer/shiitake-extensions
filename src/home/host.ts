import { answerWithin, NoAnswerError } from "@fungi.computer/cairn/deadline";
export { withoutFirstConversation } from "./first-conversation.js";
import { Knapsack, type FilesPort } from "@fungi.computer/knapsack";
import {
  defineCollection,
  defineExtension,
  ExtensionCommandError,
  type ExtensionGrantV0,
  type RosteredExtensionV0,
  type RunIdentityV0,
} from "@fungi.computer/shiitake/extensions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ask, catalog, done } from "../internal/catalog.js";
import { Home, homeContract } from "./contract.js";
import {
  instructionSectionName,
  loadHomeInstructions,
} from "./instructions.js";
import { homeFilesRouting } from "./routing.js";

/** Past the 45 seconds a read may wait for a Computer that is starting. */
const instructionsLimitMs = 60_000;
/** A read that never ends is given up on, and the next run asks again. */
const sharedReadMs = 5 * 60_000;

function homeStatus(
  selected: HomeComputer | undefined,
  attachmentId: string | null | undefined,
): string {
  if (selected !== undefined) return `Home: ${selected.name}.`;
  if (attachmentId == null)
    return "No Home selected. Ask a person to choose /home <name>.";
  return "Home's default Computer is detached. Ask a person to choose /home <name>; there is no fallback.";
}

/** Already-scoped authority supplied by the host, never constructed by Home. */
export type HomeComputer = Readonly<{
  /** Attachment name offered to the person choosing Home. */
  name: string;
  /** Stable identity stored by the Home selection. */
  attachmentId: string;
  /** Already-scoped Files authority captured for this attachment. */
  port: FilesPort;
}>;

/** Hosts admit Home explicitly; no other extension receives the Files slot. */
export const homeGrant: ExtensionGrantV0 = {
  id: homeContract.id,
  capabilities: ["state", "files", "prompt", "projection", "commands"],
};

const config = {
  promptLimit: 4_000,
  guide:
    "Home supplies read, list, glob and grep over your default Computer. Bare paths and computer://home/ use Home; computer://<name>/ uses that captured attachment. apply_patch, when offered, also works on Home. Home's AGENTS.md and SYSTEM.md are loaded into your prompt each run. Only a person changes Home with /home <name>; ask them when no Home is available.",
};
const collections = {
  choice: defineCollection(Home, { key: () => "default" }),
};

/**
 * The Home choice a run uses: the recorded one, otherwise the only attachment.
 * Hosts that answer "which Home" outside a run apply this same rule.
 */
export function resolveHome(
  recorded: Home | null,
  computers: readonly Readonly<{ attachmentId: string }>[],
): Home | null {
  if (recorded !== null) return recorded;
  const sole = computers.length === 1 ? computers[0] : undefined;
  return sole === undefined ? null : { attachmentId: sole.attachmentId };
}

/** Agent-scope choice with per-run tools and prompt over one captured table. */
export function homeExtension(options: {
  computers: {
    /** Read the table inside the synchronous Home choice transaction. */
    read: (context: Readonly<{ sessionId: string }>) => readonly HomeComputer[];
    /** True for work of someone outside the Team: no setup section reaches them. */
    outsider: (run: RunIdentityV0) => boolean;
    /**
     * Whether this Session may use Home's files. A refused one still loads the
     * AGENTS.md only, and is told nothing about Home or its Computers.
     */
    offersFiles?: (context: Readonly<{ sessionId: string }>) => boolean;
    /** Optional host preparation before run-scoped Files capture. */
    prepare?: (context: Readonly<{ sessionId: string }>) => Promise<void>;
    /**
     * Capture every run's chosen Home before loading or sharing instructions.
     * It must not throw: a failure here never stops the run.
     */
    chosen?: (home: HomeComputer, context: RunIdentityV0) => Promise<void>;
  };
}): RosteredExtensionV0 {
  // Core retains one RunIdentity for Files and every prompt request. Weak keys
  // release the captured prose with the run, including failure and cancellation.
  const prompts = new WeakMap<RunIdentityV0, string>();
  const instructions = new WeakMap<RunIdentityV0, readonly string[]>();
  const withoutFiles = new WeakSet<RunIdentityV0>();
  const homes = new WeakMap<RunIdentityV0, HomeComputer>();
  // The read under way for each Home. A call into the Computer does not stop on
  // a signal, so a later run joins it instead of queueing another behind it.
  const reading = new Map<
    string,
    Readonly<{ since: number; text: Promise<readonly string[] | null> }>
  >();
  const readHome = async (
    selected: HomeComputer,
    run: RunIdentityV0,
    agentsOnly: boolean,
  ) => {
    // Capture this run even when it shares an earlier instruction read.
    await options.computers.chosen?.(selected, run);
    // Never join an owner's broader instruction read from a restricted run.
    const outsider = options.computers.outsider(run);
    const key = `${selected.attachmentId}:${agentsOnly ? "agents" : "all"}:${outsider ? "outside" : "own"}`;
    const current = reading.get(key);
    if (current !== undefined && Date.now() - current.since < sharedReadMs)
      return current.text;
    const text = loadHomeInstructions({
      port: selected.port,
      executionId: `home-instructions/${run.workId}`,
      signal: AbortSignal.timeout(instructionsLimitMs),
      agentsOnly,
      outsider,
    });
    const started = { since: Date.now(), text };
    reading.set(key, started);
    const forget = () => {
      if (reading.get(key) === started) reading.delete(key);
    };
    void text.then(forget, forget);
    return text;
  };
  return defineExtension({ id: homeContract.id, version: "1.0.0" })
    .config(config)
    .state({ version: 1, migrations: {}, collections })
    .define({
      catalog: catalog([
        {
          id: "home",
          title: "Home Computer",
          category: "Settings",
          description: "Choose the default Computer",
          projections: {
            help: { order: 5 },
            palette: { order: 5 },
            slash: {
              aliases: ["home"],
              order: 5,
              arguments: {
                hint: "<name>",
                text: { field: "name", arguments: {} },
              },
            },
          },
        },
      ]),
      projection: {
        schema: Schema.NullOr(Home),
        read: (ctx) =>
          Option.some(Option.getOrNull(ctx.state.choice.peek("default"))),
      },
      files: async (ctx, run) => {
        await options.computers.prepare?.(run);
        const computers = [...options.computers.read(run)];
        const choice = ctx.state.update((state) => {
          const recorded = Option.getOrNull(state.choice.get("default"));
          const resolved = resolveHome(recorded, computers);
          if (recorded === null && resolved !== null)
            state.choice.put(resolved);
          return resolved;
        });
        const selected = computers.find(
          (computer) => computer.attachmentId === choice?.attachmentId,
        );
        const status = homeStatus(selected, choice?.attachmentId);
        const mounts = computers
          .map((computer) => `computer://${encodeURIComponent(computer.name)}/`)
          .join(", ");
        const offered = options.computers.offersFiles?.(run) ?? true;
        if (offered) {
          const prompt = `${ctx.config.guide}\n${status}\nCaptured mounts: ${mounts || "none"}.`;
          prompts.set(run, prompt.slice(0, ctx.config.promptLimit));
        } else withoutFiles.add(run);
        if (selected === undefined) return null;
        homes.set(run, selected);
        const tools = offered
          ? Knapsack.files({
              port: homeFilesRouting(computers, selected.port),
            }).tools
          : null;
        // Home's files are read once for this run, after the state transaction.
        // One limit covers the host's work and the read: a Computer that does
        // not answer must not hold the run for ever.
        return answerWithin(
          {
            service: "The Home Computer",
            ms: instructionsLimitMs,
            note: "Its AGENTS.md was not read for this run.",
          },
          () => readHome(selected, run, !offered),
        ).then(
          (text) => {
            if (text !== null) instructions.set(run, text);
            return tools;
          },
          (cause: unknown) => {
            if (!(cause instanceof NoAnswerError)) throw cause;
            if (offered)
              prompts.set(
                run,
                `${prompts.get(run) ?? ""}\n${cause.message}`.slice(
                  0,
                  ctx.config.promptLimit,
                ),
              );
            return tools;
          },
        );
      },
      prompt: async (_ctx, run) => {
        // A lowered live choice also narrows the next model request, not just
        // the next Files call. Never reuse broader captured instructions.
        if (
          !withoutFiles.has(run) &&
          options.computers.offersFiles?.(run) === false
        ) {
          withoutFiles.add(run);
          instructions.delete(run);
          const home = homes.get(run);
          if (home !== undefined) {
            const text = await answerWithin(
              { service: "The Home Computer", ms: instructionsLimitMs },
              () => readHome(home, run, true),
            ).catch((cause: unknown) => {
              if (!(cause instanceof NoAnswerError)) throw cause;
              return null;
            });
            if (text !== null) instructions.set(run, text);
          }
        }
        const pieces = instructions.get(run) ?? [];
        const home = withoutFiles.has(run)
          ? undefined
          : (prompts.get(run) ??
            "Home file tools were not captured. Ask the person to check Home's Files grant.");
        return [
          ...(home === undefined ? [] : [{ name: "home", text: home }]),
          ...pieces.map((text, index) => ({
            name: instructionSectionName(index),
            text,
          })),
        ];
      },
      commands: {
        specs: homeContract.commands,
        handlers: (ctx) => ({
          home: ({ input, sessionId }) =>
            Effect.gen(function* () {
              const computers = options.computers.read({ sessionId });
              if (input.name === undefined) {
                if (computers.length === 0)
                  return done({
                    type: "info",
                    message:
                      "No Computers attached. Attach one before choosing Home.",
                  });
                const recorded = Option.getOrNull(
                  yield* ctx.state.choice.get("default"),
                );
                const home = computers.find(
                  ({ attachmentId }) => attachmentId === recorded?.attachmentId,
                );
                const prompt = {
                  type: "choice",
                  message: "Choose a Home Computer",
                  summary: "The Agent reads and edits files here by default.",
                  options: computers.map(({ name }) => ({
                    value: name,
                    label: name,
                  })),
                } as const;
                return ask(
                  home === undefined
                    ? prompt
                    : { ...prompt, current: home.name },
                  {},
                  "name",
                );
              }
              const selected = computers.find(
                ({ name }) => name === input.name,
              );
              if (selected === undefined)
                return yield* Effect.fail(
                  new ExtensionCommandError({
                    reason: "invalid",
                    message: `Computer is not attached: ${input.name}`,
                  }),
                );
              yield* ctx.state.choice.put({
                attachmentId: selected.attachmentId,
              });
              yield* ctx.observe(sessionId);
              return done({
                type: "success",
                message: `Home: ${selected.name}`,
              });
            }),
          seed: ({ input }) =>
            Effect.gen(function* () {
              if (Option.isSome(yield* ctx.state.choice.get("default")))
                return { seeded: false };
              yield* ctx.state.choice.put(input);
              return { seeded: true };
            }),
        }),
      },
    });
}
