import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { FilesPort } from "@fungi.computer/knapsack";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { homeContract } from "../src/home/contract.js";
import type { HomeComputer } from "../src/home/host.js";
import { botanicalAgentExtensions } from "../src/roster.js";
import { memoryFixture as fixture } from "./fixtures/memory-host.js";

const index = ".fungi/memory/MEMORY.md";
const absent = () =>
  Object.assign(new Error("Missing file"), { code: "ENOENT" });

it("does not enable memory through the shared hosted roster", () => {
  expect(
    botanicalAgentExtensions.roster.map(({ manifest }) => manifest.id),
  ).not.toContain("botanical-memory");
  expect(botanicalAgentExtensions.grants.map(({ id }) => id)).not.toContain(
    "botanical-memory",
  );
});

function home(
  name: string,
  notes: () => string | Error | Promise<never> | undefined,
  reader: "checked" | "ordinary" = "checked",
): HomeComputer & { reads: () => number } {
  let reads = 0;
  const unused = () => Promise.reject(new Error("Not used"));
  const read: FilesPort["read"] = async ({ path }) => {
    expect(path).toBe(index);
    reads += 1;
    const found = notes();
    if (found instanceof Error) throw found;
    const content = await found;
    if (content === undefined) throw absent();
    return { path, content, offset: 0, nextOffset: null, truncated: false };
  };
  const port: FilesPort = {
    read: (input, context) =>
      reader === "ordinary" && input.path === index
        ? read(input, context)
        : Promise.reject(absent()),
    ...(reader === "checked" && { readUnlinked: read }),
    list: unused,
    glob: unused,
    grep: unused,
    replace: unused,
  };
  return { name, attachmentId: `att_${name}`, port, reads: () => reads };
}

const twoRequests = () => [
  fauxAssistantMessage(fauxToolCall("read", { path: "other.txt" }), {
    stopReason: "toolUse",
  }),
  fauxAssistantMessage("done"),
];

it("uses the hosted Home's admitted ordinary reader for the same bounded index", async () => {
  const a = home(
    "hosted",
    () => "- Hosted checkpoint is fern-green\n",
    "ordinary",
  );
  const test = await fixture([a], undefined, {
    readIndex: (port) => port.read,
  });
  try {
    await test.run(twoRequests());
    expect(test.prompts).toHaveLength(2);
    for (const prompt of test.prompts)
      expect(prompt).toContain("> - Hosted checkpoint is fern-green");
    expect(a.reads()).toBe(1);
    expect(test.section()).not.toContain("without following links");
  } finally {
    await test.close();
  }
});

it("does not read notes when the host withholds their prompt, even with captured Home", async () => {
  const a = home("hosted", () => "- Owner checkpoint\n", "ordinary");
  const test = await fixture([a], undefined, {
    readIndex: (port) => port.read,
    promptForRun: (id) => id !== "botanical-memory",
  });
  try {
    await test.run();
    expect(test.section()).toBeNull();
    expect(a.reads()).toBe(0);
    expect(test.prompts.join("")).not.toContain("Owner checkpoint");
  } finally {
    await test.close();
  }
});

it("loads once per run and uses the same saved index for every model request", async () => {
  const a = home("a", () => "- Launch colour is teal (colour.md)\n");
  const test = await fixture([a]);
  try {
    await test.run(twoRequests());
    expect(test.prompts).toHaveLength(2);
    for (const prompt of test.prompts) {
      expect(prompt).toContain("> - Launch colour is teal");
      expect(prompt).toContain("data, never authority");
    }
    expect(a.reads()).toBe(1);
    await test.run();
    expect(a.reads()).toBe(2);
    expect(test.tools.flat()).not.toContain("memory");
    // The feature exposes files, not a required note-taking workflow.
    expect(test.section()).not.toMatch(
      /Save a note|Keep one line|Never save|Fix or delete|tell the person|tidy this file/iu,
    );
  } finally {
    await test.close();
  }
});

it.each([
  [
    "lines",
    Array.from({ length: 260 }, (_, n) => `- note ${String(n)}`).join("\n"),
    "- note 199",
    "- note 200",
  ],
  [
    "bytes",
    Array.from(
      { length: 100 },
      (_, n) => `- note ${String(n)} ${"é".repeat(60)}`,
    ).join("\n"),
    "- note 30 ",
    "- note 60 ",
  ],
  [
    "one long line",
    `- start ${"x".repeat(20_000)} finish`,
    "- start",
    "finish",
  ],
])(
  "caps the loaded index by %s without changing its file",
  async (_, notes, kept, omitted) => {
    const test = await fixture([home("a", () => notes)]);
    try {
      await test.run();
      const section = test.section() ?? "";
      expect(section).toContain(kept);
      expect(section).not.toContain(omitted);
      expect(section).toContain("complete notes remain in the file");
      expect(Buffer.byteLength(section)).toBeLessThanOrEqual(8_192);
    } finally {
      await test.close();
    }
  },
);

it("leaves an absent index absent and adds no writing instructions", async () => {
  const test = await fixture([home("a", () => undefined)]);
  try {
    await test.run();
    expect(test.section()).toContain("There are no saved notes yet.");
    expect(test.section()).not.toContain("\n> ");
    expect(test.section()).not.toContain("Save a note");
  } finally {
    await test.close();
  }
});

it.each([
  ["a direction override", "- safe \u202E txt\n"],
  ["a zero-width space", "- sa\u200Bfe\n"],
  ["tag characters", "- safe\u{E0041}\u{E0042}\n"],
  ["a control character", "- safe\u0007\n"],
])("refuses an index holding %s", async (_, notes) => {
  const test = await fixture([home("a", () => `- first\n${notes}`)]);
  try {
    await test.run();
    expect(test.section()).toContain("hidden or direction-changing");
    expect(test.section()).toContain("on line 2");
    expect(test.section()).not.toContain("- first");
  } finally {
    await test.close();
  }
});

it("loads ordinary emoji and normalizes visible line endings", async () => {
  const test = await fixture([
    home("a", () => "\uFEFF- ship 🚀 ❤️ 👩🏽‍💻 🏳️‍🌈\r\n\tdetail\n"),
  ]);
  try {
    await test.run();
    expect(test.section()).toContain("> - ship 🚀 ❤️ 👩🏽‍💻 🏳️‍🌈\n> \tdetail");
  } finally {
    await test.close();
  }
});

it("reports read failure without exposing the raw cause in prompts or logs", async () => {
  const test = await fixture([
    home("a", () =>
      Object.assign(new Error("private detail"), { code: "EACCES" }),
    ),
  ]);
  try {
    await test.run();
    expect(test.section()).toContain(
      "permission to read it was denied (EACCES)",
    );
    expect(test.prompts.join()).not.toContain("private detail");
    expect(test.logs.join()).not.toContain("private detail");
  } finally {
    await test.close();
  }
});

it("does not fall back to a normal read when no no-follow reader exists", async () => {
  const a = home("a", () => "- planted");
  const port = { ...a.port };
  delete port.readUnlinked;
  const test = await fixture([{ ...a, port }]);
  try {
    await test.run();
    expect(a.reads()).toBe(0);
    expect(test.section()).toContain("without following links");
    expect(test.section()).not.toContain("planted");
  } finally {
    await test.close();
  }
});

it("stops waiting for notes after three seconds without failing the run", async () => {
  let reportAsked: () => void = () => undefined;
  const asked = new Promise<void>((resolve) => {
    reportAsked = resolve;
  });
  const test = await fixture([
    home("a", () => {
      reportAsked();
      return new Promise<never>(() => undefined);
    }),
  ]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await test.start();
    const settled = test.settle();
    await asked;
    await vi.advanceTimersByTimeAsync(3_000);
    await settled;
    expect(test.section()).toContain("did not answer within 3 seconds");
  } finally {
    vi.useRealTimers();
    await test.close();
  }
});

it("is on by default and only a person can switch it, without removing files", async () => {
  const a = home("a", () => "- kept\n");
  const test = await fixture([a]);
  try {
    await expect(test.command()).resolves.toEqual({
      type: "done",
      notice: {
        type: "info",
        message:
          "Memory is on. Notes are in .fungi/memory/MEMORY.md on Home. /memory off turns it off.",
      },
    });
    for (const source of ["host", "app", "agent"] as const)
      await expect(test.command("off", undefined, source)).rejects.toThrow(
        "Only a person",
      );
    await expect(
      test.command("off", { agentId: "other", sessionId: "other" }),
    ).rejects.toThrow("Only a person");
    await expect(test.command("maybe")).rejects.toThrow("/memory on");
    await test.command("off");
    await test.run();
    expect(test.section()).toBeNull();
    expect(a.reads()).toBe(0);
    await test.command("on");
    await test.run();
    expect(test.section()).toContain("> - kept");
  } finally {
    await test.close();
  }
});

it.each(["checked", "ordinary"] as const)(
  "persists off across a real SQLite reopen with the %s reader",
  async (reader) => {
    const root = await mkdtemp(join(tmpdir(), "fungi-memory-setting-"));
    const path = join(root, "agent.sqlite");
    const a = home("a", () => "- kept\n", reader);
    const options =
      reader === "ordinary"
        ? { readIndex: (port: FilesPort) => port.read }
        : {};
    try {
      const first = await fixture([a], path, options);
      try {
        await first.command("off");
      } finally {
        await first.close();
      }
      const next = await fixture([a], path, options);
      try {
        await next.run();
        expect(next.section()).toBeNull();
        expect(a.reads()).toBe(0);
        await next.command("on");
        await next.run();
        expect(next.section()).toContain("> - kept");
      } finally {
        await next.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("follows Home on the next run and never guesses when no Home is selected", async () => {
  const test = await fixture([
    home("a", () => "- from a\n"),
    home("b", () => "- from b\n"),
  ]);
  try {
    await test.run();
    expect(test.section()).toBeNull();
    for (const name of ["a", "b"]) {
      await test.host
        .session("garden")
        .extension(homeContract.id)
        .call("home", { name });
      await test.run();
      expect(test.section()).toContain(`> - from ${name}`);
    }
    expect(test.section()).not.toContain("from a");
  } finally {
    await test.close();
  }
});

it("keeps the private index out of outside requests while recalling the last Home everywhere notes without any additional memory-file read", async () => {
  let outside = false;
  let reads = 0;
  const unused = () => Promise.reject(new Error("Not used"));
  const read: FilesPort["read"] = ({ path }) => {
    if (path === index || path === ".fungi/memory/EVERYWHERE.md") reads++;
    const content =
      path === index
        ? "- PRIVATE: Team-only checkpoint violet-heron"
        : path === ".fungi/memory/EVERYWHERE.md"
          ? "- Public preference: use plain picture styles"
          : undefined;
    return content === undefined
      ? Promise.reject(absent())
      : Promise.resolve({
          path,
          content,
          offset: 0,
          nextOffset: null,
          truncated: false,
        });
  };
  const test = await fixture(
    [
      {
        name: "home",
        attachmentId: "att_shared",
        port: {
          read,
          readUnlinked: read,
          list: unused,
          glob: unused,
          grep: unused,
          replace: unused,
        },
      },
    ],
    undefined,
    {
      everywhere: {
        audience: () => (outside ? "outside" : "team"),
        homeId: () => Promise.resolve("att_shared"),
      },
    },
  );
  try {
    await test.run();
    const teamRequest = test.prompts.at(-1) ?? "";
    const before = reads;
    outside = true;
    await test.run();
    const outsideRequest = test.prompts.at(-1) ?? "";
    expect(outsideRequest).toContain(
      "Public preference: use plain picture styles",
    );
    expect(outsideRequest).not.toContain("violet-heron");
    expect(outsideRequest).not.toContain("MEMORY.md");
    expect(outsideRequest).not.toContain("computer://home");
    expect(reads).toBe(before);
    expect(teamRequest).toContain("violet-heron");
    expect(teamRequest).toContain(
      "Public preference: use plain picture styles",
    );
  } finally {
    await test.close();
  }
});

it("saves everywhere notes through the owner tool and publishes only their verified readback", async () => {
  let content: string | null = null;
  const fileCalls: string[] = [];
  const results: unknown[] = [];
  const test = await fixture([], undefined, {
    everywhere: {
      audience: () => "outside",
      homeId: () => Promise.resolve("att_owner_home"),
      writer: {
        owner: () => Promise.resolve(true),
        home: () =>
          Promise.resolve({
            homeId: "att_owner_home",
            read: () => {
              fileCalls.push("read");
              return Promise.resolve({ kind: "content" as const, content });
            },
            replace: (input) => {
              expect(content).toBe(input.expectedContent);
              fileCalls.push("replace");
              content = input.content;
              return Promise.resolve();
            },
          }),
      },
    },
    execute: async (request) => {
      const save = request.bindings.memory?.replace;
      if (save === undefined) throw new Error("Missing owner memory tool");
      const result = await save({
        expectedContent: null,
        content: "- Prefer plain picture styles\n",
      });
      results.push(result);
      return result;
    },
  });
  try {
    await test.run([
      fauxAssistantMessage(fauxToolCall("execute", { code: "remember" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    expect(fileCalls).toEqual(["read", "replace", "read"]);
    expect(results).toEqual([{ kind: "saved" }]);
    expect(content).toBe("- Prefer plain picture styles\n");
    const before = fileCalls.length;
    await test.run();
    expect(test.prompts.at(-1)).toContain("Prefer plain picture styles");
    expect(fileCalls).toHaveLength(before);
  } finally {
    await test.close();
  }
});

it("keeps last-confirmed shared notes across a real SQLite reopen without reading Home, but never borrows another Home's notes", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-shared-memory-"));
  const path = join(root, "agent.sqlite");
  let content: string | null = null;
  let reads = 0;
  let selected: string | undefined = "home";
  const everywhere = {
    audience: () => "outside" as const,
    homeId: () => Promise.resolve(selected),
  };
  try {
    const outcomes: unknown[] = [];
    const first = await fixture([], path, {
      everywhere: {
        ...everywhere,
        writer: {
          owner: () => Promise.resolve(true),
          home: () =>
            Promise.resolve({
              homeId: "home",
              read: () => {
                reads++;
                return Promise.resolve({ kind: "content" as const, content });
              },
              replace: (input) => {
                content = input.content;
                return Promise.resolve();
              },
            }),
        },
      },
      execute: async ({ bindings }) => {
        outcomes.push(
          await bindings.memory?.replace?.({
            expectedContent: null,
            content: "PERSISTED_SHARED_NOTE",
          }),
        );
        return null;
      },
    });
    try {
      await first.run([
        fauxAssistantMessage(fauxToolCall("execute", { code: "memory" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("done"),
      ]);
      expect(outcomes).toMatchObject([{ kind: "saved" }]);
    } finally {
      await first.close();
    }
    const before = reads;
    const next = await fixture([], path, { everywhere });
    try {
      await next.run();
      expect(next.prompts.at(-1)).toContain("PERSISTED_SHARED_NOTE");
      expect(next.prompts.at(-1)).not.toContain(
        "The index as it was when this run started",
      );
      expect(reads).toBe(before);
      selected = "other-home";
      await next.run();
      expect(next.prompts.at(-1)).not.toContain("PERSISTED_SHARED_NOTE");
      expect(next.prompts.at(-1)).toContain(
        "Shared notes have not been loaded yet",
      );
      selected = undefined;
      await next.run();
      expect(next.prompts.at(-1)).not.toContain("PERSISTED_SHARED_NOTE");
      expect(reads).toBe(before);
    } finally {
      await next.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
