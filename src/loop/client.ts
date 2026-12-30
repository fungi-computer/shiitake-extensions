import {
  defineClientEntry,
  type ClientContributionV1,
} from "@fungi.computer/shiitake/client-entry";
import type { RowV1 } from "@fungi.computer/gills";
import { loopContract, loopIntervalWords, type Loop } from "./contract.js";

/** One footer line: the full prompt stays in the row's detail. */
const summary = (text: string) => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= 60 ? line : `${line.slice(0, 59)}…`;
};
/** How the loop is paced, in words. */
const loopCadence = (loop: Loop) =>
  loop.mode === "self_paced"
    ? "self-paced"
    : loop.interval !== undefined
      ? loopIntervalWords(loop.interval.everyMs)
      : `${loop.cron?.expression ?? "fixed"} ${loop.cron?.timeZone ?? ""}`;
const tone = (loop: Loop): RowV1["tone"] =>
  loop.state === "failed"
    ? "error"
    : loop.state === "active"
      ? "running"
      : loop.state === "finished"
        ? "settled"
        : "muted";
const due = (at: number) =>
  new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(at);
/** Loop supplies its own absolute due copy and advertised stop intent. */
export default defineClientEntry(loopContract, {
  promptPresentation: "footer",
  contribute: (view): ClientContributionV1 => {
    if (view.status !== "running" || view.value === null)
      return {
        chips: [],
        panel: [],
        timeline: { cells: [], omitted: 0 },
        waiting: null,
      };
    const { loop } = view.value;
    const waiting = loop.state === "active" && loop.nextDueAt !== null;
    const stop = {
      id: "loop",
      label: "stop loop",
      input: { action: "stop-ask" },
    };
    if (loop.waitsForAnswer === true)
      return {
        chips: [],
        // Short enough to stay whole beside its controls on a phone.
        panel: [
          {
            id: "loop",
            title: "Loop waits for your message",
            // One line: the terminal's footer shows all of a detail. The /loop
            // menu has the full prompt.
            detail: `Type /loop stop to end it · ${summary(loop.prompt)}`,
            tone: "attention",
            actions: [
              {
                id: "loop",
                label: "Go on now",
                input: { action: "resume" },
              },
              { ...stop, label: "Stop loop" },
            ],
          },
        ],
        timeline: { cells: [], omitted: 0 },
        waiting: {
          summary: "Send a message to go on with the loop",
          cancel: stop,
        },
      };
    // The person stopped it, so there is no reason to repeat to them.
    if (loop.state === "cancelled")
      return {
        chips: [],
        panel: [
          {
            id: "loop",
            title: "Loop stopped",
            detail: loop.prompt.slice(0, 1024),
            tone: tone(loop),
          },
        ],
        timeline: { cells: [], omitted: 0 },
        waiting: null,
      };
    return {
      chips:
        loop.state !== "active" && loop.state !== "paused"
          ? []
          : [
              {
                id: "loop",
                order: 2,
                row: {
                  id: "loop",
                  title: `Loop ${loop.mode === "self_paced" ? "self-paced" : "fixed"}${waiting ? " (waiting)" : ""}`,
                  tone: tone(loop),
                },
              },
            ],
      panel: [
        {
          id: "loop",
          title: `Loop · ${loop.state} · ${loopCadence(loop)}${loop.nextDueAt === null ? "" : ` · Next ${due(loop.nextDueAt)}`} · ${summary(loop.prompt)}`,
          detail: [loop.reason, loop.prompt]
            .filter((part) => part !== null)
            .join("\n")
            .slice(0, 1024),
          tone: tone(loop),
          actions:
            loop.state === "paused"
              ? [{ id: "loop", label: "Resume", input: { action: "resume" } }]
              : [],
        },
        ...(loop.lastError === null
          ? []
          : [
              {
                id: "error",
                title: loop.lastError.slice(0, 4096),
                tone: "error" as const,
              },
            ]),
      ],
      timeline: { cells: [], omitted: 0 },
      waiting: waiting
        ? {
            summary: `Waiting until ${due(loop.nextDueAt)}`,
            cancel: stop,
          }
        : null,
    };
  },
});
