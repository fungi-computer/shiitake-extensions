import type {
  CollectionV0,
  ExtensionRead,
  ExtensionStateError,
  WorkCauseV0,
} from "@fungi.computer/shiitake/extensions";
import * as Effect from "effect/Effect";
import {
  addAutomationCauses,
  noAutomationCauses,
  type AutomationCauses,
} from "./automation-causes.js";

const pageSize = 64;

/** Walk the live rows of one collection and count the cause of each. */
export function countAutomationCauses<Row>(
  rows: CollectionV0<Row>,
  input: Readonly<{
    key: (row: Row) => string;
    cause: (
      row: Row,
    ) => Effect.Effect<WorkCauseV0, ExtensionStateError, ExtensionRead>;
  }>,
): Effect.Effect<AutomationCauses, ExtensionStateError, ExtensionRead> {
  return Effect.gen(function* () {
    let counts = noAutomationCauses;
    for (const index of ["active", "paused"]) {
      let after: string | undefined;
      for (;;) {
        const page: readonly Row[] = yield* rows.page({
          index,
          after,
          limit: pageSize,
        });
        for (const row of page) {
          const cause = yield* input.cause(row);
          counts = addAutomationCauses(counts, {
            ...noAutomationCauses,
            [cause]: 1,
          });
        }
        const last = page.at(-1);
        if (page.length < pageSize || last === undefined) break;
        after = input.key(last);
      }
    }
    return counts;
  });
}
