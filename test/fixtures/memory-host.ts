import { randomUUID } from "node:crypto";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { fauxModel } from "@fungi.computer/mule/testing";
import { fromTypedSandbox } from "@fungi.computer/mycelium/typed-sandbox";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import { expect } from "vitest";
import {
  homeExtension,
  homeGrant,
  type HomeComputer,
} from "../../src/home/host.js";
import { memoryContract } from "../../src/memory/contract.js";
import {
  memoryExtension,
  memoryGrant,
  type EverywhereMemoryHost,
} from "../../src/memory/host.js";
import type { ExtensionRosterV0 } from "@fungi.computer/shiitake/extensions";
import { openAgent, run, sqliteOwner } from "./host.js";

const marker = "[extension:botanical-memory.memory]";

/** Real Home/memory composition, accepting the host's actual captured Files port. */
export async function memoryFixture(
  computers: readonly HomeComputer[],
  databasePath?: string,
  options: {
    readIndex?: Parameters<typeof memoryExtension>[0];
    memoryFactory?: typeof memoryExtension;
    promptForRun?: ExtensionRosterV0["promptForRun"];
    everywhere?: Omit<EverywhereMemoryHost, "stamp"> &
      Partial<Pick<EverywhereMemoryHost, "stamp">>;
    execute?: Parameters<typeof fromTypedSandbox>[0]["execute"];
  } = {},
) {
  const store = sqliteOwner(databasePath);
  const faux = fauxModel([]);
  const prompts: string[] = [];
  const tools: string[][] = [];
  const logs: string[] = [];
  // Reopening committed storage must send a new message, not replay memory-1.
  const requestPrefix = "memory-" + randomUUID();
  let sequence = 0;
  const memory = (options.memoryFactory ?? memoryExtension)(
    options.readIndex,
    options.everywhere === undefined
      ? undefined
      : {
          ...options.everywhere,
          stamp:
            options.everywhere.stamp ??
            (() => Promise.resolve("fixture-stamp")),
        },
  );
  const host = await openAgent(
    store.owner,
    {
      roster: [
        homeExtension({
          computers: {
            outsider: (run) => options.everywhere?.audience(run) === "outside",
            offersFiles: (run) =>
              options.everywhere?.audience(run) !== "outside",
            read: () => computers,
            chosen: memory.chosen,
          },
        }),
        memory.extension,
      ],
      grants: [homeGrant, memoryGrant],
      promptForRun: (id, run) => options.promptForRun?.(id, run) ?? true,
    },
    {
      model: {
        acquire: () =>
          Effect.succeed({
            retryable: () => false,
            model: faux.model,
            stream: (model, context, options) => {
              const system = context.messages[0];
              if (system?.role !== "system")
                throw new Error("Missing system prompt");
              prompts.push(getSystemMessageText(system));
              tools.push(system.toolsAdded?.map(({ name }) => name) ?? []);
              return faux.stream(model, context, options);
            },
            release: Effect.void,
          }),
      },
      tools: {
        sources: [],
        modules: [],
        sandbox: fromTypedSandbox({
          execute: options.execute ?? (() => Promise.resolve(null)),
        }),
        access: { grants: { files: "write" } },
      },
    },
    Logger.make(({ message, fiber }) => {
      logs.push(
        JSON.stringify([
          message,
          fiber.getRef(References.CurrentLogAnnotations),
        ]),
      );
    }),
  );
  return {
    host,
    prompts,
    tools,
    logs,
    /** The memory section of the latest model request, or null. */
    section: () => {
      const prompt = prompts.at(-1) ?? "";
      const start = prompt.indexOf(marker);
      if (start < 0) return null;
      const next = prompt.indexOf("\n[extension:", start + marker.length);
      return prompt.slice(start + marker.length, next < 0 ? undefined : next);
    },
    start: async (responses = [fauxAssistantMessage("done")]) => {
      faux.setResponses(responses);
      await Effect.runPromise(
        host.agent.session("garden").send("Hello", {
          requestId: requestPrefix + "-" + String(++sequence),
          delivery: "followUp",
        }),
      );
    },
    settle: async () => {
      await host.drain();
      expect(
        (await host.session("garden").read()).terminals.at(-1)?.outcome,
      ).toBe("completed");
    },
    async run(responses = [fauxAssistantMessage("done")]) {
      await this.start(responses);
      await this.settle();
    },
    command: (
      setting?: string,
      caller?: { agentId: string; sessionId: string },
      source: "person" | "host" | "app" | "agent" = "person",
    ) =>
      run(
        host.agent
          .withMeta(undefined, source)
          .session("garden")
          .extension(memoryContract.id)
          .call("memory", setting === undefined ? {} : { setting }, caller),
      ),
    close: async () => {
      await host.close();
      store.close();
    },
  };
}
