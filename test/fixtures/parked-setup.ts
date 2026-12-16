import { expect } from "vitest";
import { fauxModel } from "@fungi.computer/mule/testing";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import {
  bindSessionExtension,
  type Session,
} from "@fungi.computer/session-wire";
import type { ModelAcquisition } from "@fungi.computer/shiitake";
import type { CloudflareShiitakeTools } from "@fungi.computer/shiitake/cloudflare";
import { goalContract } from "../../src/goal/contract.js";
import { questions } from "./ask.js";

export type SetupRequestOptions = Readonly<{
  model: Pick<ModelAcquisition, "model" | "stream" | "retryable">;
  tools: CloudflareShiitakeTools;
}>;
export type SetupRequestHost = Readonly<{
  session: Pick<Session, "read" | "extension">;
  send: (text: string, requestId: string) => Promise<void>;
  drain: () => Promise<void>;
  close: () => Promise<void>;
}>;

/** One turn law for the shared owner and both production hosts; only their ports differ. */
export async function parkedSetupRequestLaw(
  explicitWait: boolean,
  open: (options: SetupRequestOptions) => Promise<SetupRequestHost>,
): Promise<void> {
  const calls: string[] = [];
  let taskPrompt = "";
  const faux = fauxModel([]);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("execute", { code: "park setup" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Setup is waiting on its card."),
    (context) => {
      taskPrompt = context.messages
        .filter((message) => message.role === "system")
        .map(getSystemMessageText)
        .join("\n");
      return fauxAssistantMessage(
        fauxToolCall("execute", { code: "make website" }),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("Your website is published at https://site.test"),
    fauxAssistantMessage(fauxToolCall("execute", { code: "finish setup" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Setup is complete."),
  ]);
  const host = await open({
    model: { model: faux.model, stream: faux.stream, retryable: () => false },
    tools: {
      modules: [],
      sources: [],
      sandbox: {
        execute: async ({ bindings, code }) => {
          calls.push(code);
          if (
            !bindings.goal?.create_goal ||
            !bindings.goal.update_goal ||
            !bindings.question?.ask
          )
            throw new Error("Missing setup tools");
          if (code === "park setup") {
            await bindings.goal.create_goal({
              objective: "Finish setup and its name offer",
            });
            const parked = await bindings.question.ask({
              questions,
              mode: "continue",
            });
            if (explicitWait) {
              if (!bindings.goal.wait)
                throw new Error("Missing goal wait tool");
              await bindings.goal.wait({
                reason: "The setup card is unanswered",
              });
            }
            return parked;
          }
          if (code === "make website")
            return { kind: "published", url: "https://site.test" };
          if (code === "finish setup")
            return bindings.goal.update_goal({
              status: "complete",
              reason: "The original setup card was answered",
            });
          throw new Error("Unexpected setup action");
        },
      },
    },
  });
  const { session } = host;
  const send = async (text: string, requestId: string) => {
    await host.send(text, requestId);
    await host.drain();
  };
  try {
    await send("Set me up", "start-setup");
    const parked = await session.read();
    expect(calls).toEqual(["park setup"]);
    const askId = parked.attention.find(({ kind }) => kind === "question")?.id;
    if (!askId) throw new Error("Missing setup card");
    await send("Make me a website", "new-task");
    const made = await session.read();
    expect(calls).toEqual(["park setup", "make website"]);
    expect(taskPrompt).toContain("Do the person's new request now");
    expect(taskPrompt).toContain("Do not use goal.wait to defer that request");
    expect(taskPrompt).not.toContain(
      "Continue working toward the current goal",
    );
    expect(
      bindSessionExtension(session, goalContract).view(made),
    ).toMatchObject({
      value: {
        goal: {
          objective: "Finish setup and its name offer",
          state: "active",
        },
      },
    });
    expect(made.attention).toContainEqual(
      expect.objectContaining({ id: askId }),
    );
    await session.extension("botanical-session-question").call("answer", {
      askId,
      requestId: "answer-setup",
      answers: { storage: { selected: ["SQLite"] } },
    });
    await host.drain();
    expect(calls).toEqual(["park setup", "make website", "finish setup"]);
    expect(
      bindSessionExtension(session, goalContract).view(await session.read()),
    ).toMatchObject({
      value: { goal: null, ended: [{ outcome: "achieved" }] },
    });
  } finally {
    await host.close();
  }
}
