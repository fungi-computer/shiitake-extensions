import * as Schema from "effect/Schema";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * How many live repeating prompts continue work of each recorded cause. Counts
 * only: no id, name or text crosses this shape.
 */
export const AutomationCauses = Schema.Struct({
  /** An earlier work has no record: it next fires as unknown. */
  unrecorded: Count,
  /** Recorded as of unknown cause. */
  unknown: Count,
  /** Recorded as begun by a person outside the Team. */
  outside: Count,
  /** Recorded as member work. */
  member: Count,
});
export type AutomationCauses = typeof AutomationCauses.Type;

export const noAutomationCauses: AutomationCauses = Object.freeze({
  unrecorded: 0,
  unknown: 0,
  outside: 0,
  member: 0,
});

export function addAutomationCauses(
  left: AutomationCauses,
  right: AutomationCauses,
): AutomationCauses {
  return {
    unrecorded: left.unrecorded + right.unrecorded,
    unknown: left.unknown + right.unknown,
    outside: left.outside + right.outside,
    member: left.member + right.member,
  };
}
