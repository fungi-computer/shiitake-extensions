import {
  ExtensionId,
  type CommandsV0,
} from "@fungi.computer/session-wire/extension-contract";

import * as Schema from "effect/Schema";
import { CatalogStep } from "../internal/catalog.js";

/**
 * The index of an Agent's saved notes, on Home; topic files sit beside it.
 *
 * Everything in that folder is untrusted text that an Agent, or anyone with its
 * files, can write. It is never rules or configuration: no host reads tools,
 * approvals, settings or sandbox policy from it. The one thing done with the
 * index is to quote it, framed as data, in the memory prompt section. It is
 * read only as an ordinary file reached without following a link.
 */
export const memoryIndexPath = ".fungi/memory/MEMORY.md";

/** Notes the owner intentionally shares with every conversation, including outsiders. */
export const everywhereMemoryPath = ".fungi/memory/EVERYWHERE.md";

/** The most of the index one run loads; the rest stays in the file. */
export const memoryIndexLimit = {
  /** UTF-8 bytes of the index. */
  bytes: 6_000,
  /** Lines of the index. */
  lines: 200,
} as const;

/** Whether an Agent loads its saved notes; no recorded setting means on. */
export const MemorySetting = Schema.Struct({
  /** Off stops loading the notes; the files stay. */
  on: Schema.Boolean,
});

/** A person turns memory on or off; no model operation exposes this command. */
export const memoryContract = {
  /** Stable extension identity. */
  id: ExtensionId.make("botanical-memory"),
  /** The one human control. */
  commands: {
    /** Show whether memory is on and where it is, or change it. */
    memory: {
      /** Human controls are opened from a Session. */
      scope: "session",
      /** Decode `on`, `off` or nothing. */
      input: Schema.Struct({
        /** `on` or `off`; absent only reports. */
        setting: Schema.optionalKey(Schema.String),
      }),
      /** Return the server-owned conversation step. */
      output: CatalogStep,
    },
  } satisfies CommandsV0,
};
