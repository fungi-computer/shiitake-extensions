/** A heading that could be the seeded one, however the Agent reworded it. */
const setupHeading =
  /^(#{2,6})[ \t]*.*\b(?:first|conversation|set-?[ \t]?up)\b/iu;
const heading = /^(#{1,6})[ \t]+\S/u;

/**
 * AGENTS.md without the section that has every new conversation start setup:
 * a heading about the first conversation whose text names the setup skill, up
 * to the next heading of its level or above. The Agent may have reworded
 * either line. A person's own section of that name does not name the skill, so
 * it stays, as does every other line.
 */
export function withoutFirstConversation(text: string): string {
  const lines = text.split(/(?<=\n)/u);
  const kept: string[] = [];
  for (let at = 0; at < lines.length;) {
    const level = setupHeading.exec(lines[at] ?? "")?.[1]?.length;
    let end = at + 1;
    if (level !== undefined) {
      while (
        end < lines.length &&
        (heading.exec(lines[end] ?? "")?.[1]?.length ?? Infinity) > level
      )
        end += 1;
    }
    const section = lines.slice(at, end);
    if (level === undefined || !/setup-fungi/iu.test(section.join("")))
      kept.push(...section);
    at = end;
  }
  return kept.join("");
}
