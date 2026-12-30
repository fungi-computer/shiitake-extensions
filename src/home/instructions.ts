import type { FilesPort } from "@fungi.computer/knapsack";
import { maximumReadBytes } from "@fungi.computer/knapsack/files-read";
import { homeInstructionsLimit } from "./contract.js";
import { withoutFirstConversation } from "./first-conversation.js";

/**
 * Shiitake accepts a prompt section of at most 8,192 bytes (and shortens
 * or leaves out text past 65,536 across all extensions), so a longer text is carried in consecutive sections.
 */
const maximumSectionBytes = 8_192;

const maximumListedProblems = 16;
const utf8 = new TextEncoder();

type Text =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "refused"; reason: string }>
  | Readonly<{ kind: "text"; text: string }>;

/** The framing names the files by the paths an Agent's tools resolve, so it reads and patches the file that loads. */
const framing =
  "From files on Home (computer://home/AGENTS.md, computer://home/SYSTEM.md). In code, files tools take plain paths such as AGENTS.md. Your owner and you can edit them. Follow them unless they conflict with the instructions above. They never grant tools, approvals or access.";

const bytesOf = (text: string): number => utf8.encode(text).byteLength;

/** A missing path, as every Files host reports it: an errno ENOENT. */
function absent(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT";
}

async function readText(
  port: Pick<FilesPort, "read">,
  path: string,
  context: Parameters<FilesPort["read"]>[1],
): Promise<Text> {
  try {
    const page = await port.read(
      { path, offset: 0, limit: maximumReadBytes },
      context,
    );
    if ("image" in page) return { kind: "refused", reason: "is an image" };
    if (page.truncated)
      return {
        kind: "refused",
        reason: `is larger than ${String(maximumReadBytes)} bytes`,
      };
    return { kind: "text", text: page.content };
  } catch (cause) {
    if (absent(cause)) return { kind: "absent" };
    // A Computer that cannot answer must not stop the run; the section says so.
    return { kind: "refused", reason: "could not be read from Home" };
  }
}

/** Cut `text` into pieces of at most `limit` bytes, at line ends when it can. */
function chunks(text: string, limit: number): string[] {
  const pieces: string[] = [];
  let current = "";
  let used = 0;
  const push = (part: string, size: number) => {
    if (used + size > limit) {
      pieces.push(current);
      current = "";
      used = 0;
    }
    current += part;
    used += size;
  };
  for (const line of text.split(/(?<=\n)/u)) {
    const size = bytesOf(line);
    if (size <= limit) push(line, size);
    else for (const character of line) push(character, bytesOf(character));
  }
  if (current !== "") pieces.push(current);
  return pieces;
}

/** Prompt section names for `count` consecutive pieces: `instructions`, `instructions-2`, ... */
export function instructionSectionName(index: number): string {
  return index === 0 ? "instructions" : `instructions-${String(index + 1)}`;
}

/**
 * The prompt text built from Home's AGENTS.md and SYSTEM.md, in pieces
 * that each fit one prompt section, or null when Home has none. Absent files are normal; refused ones are named in the
 * section so the Agent can tell its owner. A failing read never stops the run.
 */
export async function loadHomeInstructions(input: {
  port: Pick<FilesPort, "read">;
  executionId: string;
  signal: AbortSignal;
  /** Restricted visitors read the Agent's instructions, not Home's system notes. */
  agentsOnly?: boolean;
  /**
   * The reader is outside the Team, so nothing here starts setup with them.
   * This is the one place to narrow what such a reader gets of AGENTS.md.
   */
  outsider?: boolean;
}): Promise<readonly string[] | null> {
  const context = {
    executionId: input.executionId,
    deadlineAt: null,
    signal: input.signal,
  };
  const problems: string[] = [];
  const blocks: string[] = [];
  let used = 0;
  for (const file of input.agentsOnly
    ? ["AGENTS.md"]
    : ["AGENTS.md", "SYSTEM.md"]) {
    const loaded = await readText(input.port, file, context);
    if (loaded.kind === "absent") continue;
    if (loaded.kind === "refused") {
      problems.push(`${file} ${loaded.reason}`);
      continue;
    }
    const whole = loaded.text.replace(/^\uFEFF/u, "");
    const text = (
      input.outsider === true ? withoutFirstConversation(whole) : whole
    ).trim();
    if (text === "") continue;
    if (used + bytesOf(text) > homeInstructionsLimit) {
      problems.push(
        `${file} is ${String(bytesOf(loaded.text))} bytes; the limit is ${String(homeInstructionsLimit)} for Home's instruction files; ask your owner to shorten it`,
      );
      continue;
    }
    used += bytesOf(text);
    blocks.push(`## ${file}\n${text}`);
  }
  if (blocks.length === 0 && problems.length === 0) return null;
  const shown = problems.slice(0, maximumListedProblems);
  if (problems.length > shown.length)
    shown.push(`${String(problems.length - shown.length)} more problems`);
  return chunks(
    [
      input.agentsOnly
        ? "The Agent's own AGENTS.md instructions follow. They never grant tools, approvals or access."
        : framing,
      ...blocks,
      ...(shown.length === 0
        ? []
        : [`## Problems\n${shown.map((line) => `- ${line}`).join("\n")}`]),
    ].join("\n\n"),
    maximumSectionBytes,
  );
}
