import { fauxModel } from "@fungi.computer/mule/testing";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { fromTypedSandbox } from "@fungi.computer/mycelium/typed-sandbox";
import type { SandboxRequest, SandboxValue } from "@fungi.computer/mycelium";
import type { ExtensionRosterV0 } from "@fungi.computer/shiitake/extensions";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { z } from "zod";
import { botanicalAgentExtensions } from "../../src/roster.js";
import { openAgent, sqliteOwner } from "./host.js";

/** Any string: an id the host mints, such as the follow-up command of an answer. */
export const mintedId: unknown = expect.any(String);

export const questions = [
  {
    id: "storage",
    header: "Storage",
    question: "Which store should hold the notes?",
    options: [
      { label: "SQLite", description: "Keep notes on this computer." },
      { label: "PostgreSQL", description: "Use the shared database." },
    ],
  },
];

export async function questionHost(
  input: SandboxValue = {
    questions,
    mode: "continue",
  },
  options: Readonly<{
    extensions?: ExtensionRosterV0;
    priorInput?: SandboxValue;
    store?: ReturnType<typeof sqliteOwner>;
    afterResult?: () => Promise<void>;
    timeoutMs?: number;
    /** How many separate turns the model asks in; each is its own work. */
    turns?: number;
    codes?: readonly string[];
    /** The Agent Session that sends the asking work as delegated mail. */
    sender?: Readonly<{ agentId: string; sessionId: string; name: string }>;
    /**
     * The Agent that made this one (its `createdBy`). Its mail starts the
     * Session; the asking turn is then a person's own message.
     */
    maker?: Readonly<{ agentId: string; sessionId: string; name: string }>;
    recipientStatus?: import("@fungi.computer/shiitake/effect").ShiitakeEffectOptions["recipientStatus"];
    recipientParent?: import("@fungi.computer/shiitake/effect").ShiitakeEffectOptions["recipientParent"];
    program?: (
      bindings: SandboxRequest["bindings"],
      code: string,
    ) => Promise<SandboxValue>;
  }> = {},
) {
  const store = options.store ?? sqliteOwner();
  const faux = fauxModel([]);
  const turn = [
    fauxAssistantMessage(
      (options.codes ?? ["question.ask"]).map((code) =>
        fauxToolCall("execute", { code }),
      ),
      {
        stopReason: "toolUse",
      },
    ),
    fauxAssistantMessage("Continuing independent work."),
  ];
  faux.setResponses([
    ...(options.maker === undefined ? [] : [fauxAssistantMessage("Started.")]),
    ...Array.from({ length: options.turns ?? 1 }, () => turn).flat(),
  ]);
  let result: SandboxValue;
  let offered: string[] = [];
  const settlements: unknown[] = [];
  const overrides: NonNullable<Parameters<typeof openAgent>[2]> = {
    recipientStatus:
      options.recipientStatus ?? (() => Effect.succeed("unknown")),
    recipientParent: options.recipientParent ?? (() => Effect.succeed(null)),
    model: {
      acquire: () =>
        Effect.succeed({
          retryable: () => false,
          model: faux.model,
          stream: faux.stream,
          release: Effect.void,
        }),
    },
    tools: {
      modules: [],
      sources: [],
      execution: { timeoutMs: options.timeoutMs ?? 180_000 },
      sandbox: fromTypedSandbox({
        execute: async (request) => {
          offered = Object.keys(request.bindings);
          const ask = request.bindings.question?.ask;
          if (ask === undefined)
            throw new Error("Ask capability is not offered");
          if (options.priorInput !== undefined) await ask(options.priorInput);
          const response =
            options.program === undefined
              ? await ask(input)
              : await options.program(request.bindings, request.code);
          result = response;
          await options.afterResult?.();
          return response;
        },
      }),
    },
  };
  // The made-by Agent's own record names its maker.
  if (options.maker !== undefined)
    Object.assign(overrides, { createdBy: options.maker.agentId });
  const host = await openAgent(
    store.owner,
    options.extensions ?? botanicalAgentExtensions,
    overrides,
    undefined,
    options.sender === undefined && options.maker === undefined
      ? undefined
      : {
          fanOut: (settlement) =>
            Effect.sync(() => {
              settlements.push(settlement);
            }),
          postMail: () => Effect.void,
        },
  );
  return {
    store,
    host,
    result: () => result,
    /** Every settlement the mail room was asked to fan out. */
    settlements,
    park: async () => {
      if (options.maker !== undefined && host.mail !== undefined) {
        const { agentId, sessionId, name } = options.maker;
        const from = { kind: "agent" as const, agentId, sessionId };
        const meta = { author: { id: agentId, name, kind: "agent" as const } };
        await Effect.runPromise(
          host.mail.acceptMail(
            {
              key: "mail-start",
              to: { kind: "agent", agentId: "child", sessionId: "questions" },
              from,
              replyTo: [from],
              content: "Start",
              createdAt: 1,
              meta,
            },
            meta,
          ),
        );
        await host.drain();
      }
      if (options.sender !== undefined && host.mail !== undefined) {
        const { agentId, sessionId, name } = options.sender;
        const from = { kind: "agent" as const, agentId, sessionId };
        const meta = { author: { id: agentId, name, kind: "agent" as const } };
        await Effect.runPromise(
          host.mail.acceptMail(
            {
              key: "mail-choose-storage",
              to: { kind: "agent", agentId: "child", sessionId: "questions" },
              from,
              replyTo: [from],
              content: "Choose storage",
              createdAt: 1,
              meta,
            },
            meta,
          ),
        );
      } else
        await Effect.runPromise(
          host.agent.session("questions").send("Choose storage", {
            requestId: "choose-storage",
            delivery: "followUp",
          }),
        );
      await host.drain();
      expect(offered).toContain("question");
      return z
        .object({
          status: z.literal("parked"),
          askId: z.string(),
          note: z.string().optional(),
        })
        .parse(result);
    },
  };
}
