import {
  bindSessionExtension,
  type Session,
} from "@fungi.computer/session-wire";
import { homeContract } from "./contract.js";

/** Select an attached Computer through Home's human command and typed reply. */
export async function selectHome(
  session: Pick<Session, "extension">,
  name: string,
): Promise<void> {
  const step = await bindSessionExtension(session, homeContract).call("home", {
    name,
  });
  if (step.type === "prompt") throw new Error(step.prompt.message);
}
