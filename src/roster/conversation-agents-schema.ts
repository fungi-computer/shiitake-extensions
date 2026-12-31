/** SQL owned here; execution order and conditions stay with the caller. */
export const conversationAgentsSchema = {
  createOysterDelegatedCommands:
    "CREATE TABLE IF NOT EXISTS oyster_delegated_commands (parent_session_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL, command_id TEXT NOT NULL PRIMARY KEY, at INTEGER NOT NULL) STRICT",
};
