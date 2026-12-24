import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { questionAskInput } from "../src/question/ask-input.js";
import { questionContract } from "../src/question/contract.js";
import { botanicalAgentExtensions } from "../src/roster.js";
import { questions } from "./fixtures/ask.js";
import { openAgent, sqliteOwner } from "./fixtures/host.js";

/**
 * Written at 841e2ce96e, the last commit whose questions could approve an App
 * write, by its own question commands: one approval still waiting, one ordinary
 * question still waiting, and one recorded yes nobody spent.
 */
const storeV1 = fileURLToPath(
  new URL("./fixtures/question-v1.agent.sqlite", import.meta.url),
);

async function upgraded() {
  const folder = await mkdtemp(join(tmpdir(), "question-v1-"));
  const file = join(folder, "agent.sqlite");
  await copyFile(storeV1, file);
  const store = sqliteOwner(file);
  const host = await openAgent(store.owner, botanicalAgentExtensions);
  onTestFinished(async () => {
    await host.close();
    store.close();
    await rm(folder, { recursive: true });
  });
  return {
    host,
    question: host.session("questions").extension(questionContract.id),
    rows: (statement: string) => store.owner.sql.exec(statement).toArray(),
  };
}

it("closes a stored approval question as expired, drops the unspent yes, and keeps the ordinary question", async () => {
  const f = await upgraded();
  await vi.waitFor(async () => {
    expect(await f.question.call("list", {})).toMatchObject({
      asks: [{ questions: [{ id: "storage" }], status: "parked" }],
      closed: [{ status: "expired", action: "stop" }, { status: "answered" }],
    });
  });
  expect(
    f.rows(
      "SELECT key FROM shiitake_extension_records WHERE collection = 'consents'",
    ),
  ).toEqual([]);
  expect(
    f.rows(
      "SELECT key FROM shiitake_extension_records WHERE value_json LIKE '%approves%' OR value_json LIKE '%\"approval\":%'",
    ),
  ).toEqual([]);
  // The Session waits on the ordinary question only.
  expect(
    f.rows(
      "SELECT json_extract(value_json, '$.summary') AS summary FROM session_attention",
    ),
  ).toEqual([{ summary: "Storage" }]);
  await f.host.drain();
  const { messages } = await f.host.session("questions").read();
  expect(JSON.stringify(messages)).toContain(
    "expired; do not proceed with this decision",
  );
});

it("no question can carry an approval, and no command records or spends one", async () => {
  const [question] = questions;
  const carrying = {
    questions: [
      {
        ...question,
        options: question?.options.map((option) => ({
          ...option,
          approves: { binding: "TOURTOIS", method: "layout.place", input: {} },
        })),
      },
    ],
  };
  expect(questionAskInput.safeParse({ questions }).success).toBe(true);
  expect(questionAskInput.safeParse(carrying).success).toBe(false);
  const f = await upgraded();
  for (const command of ["memberRespond", "consumeApproval"])
    await expect(f.question.call(command, {})).rejects.toThrow();
});
