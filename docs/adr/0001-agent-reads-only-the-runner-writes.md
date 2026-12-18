# The agent's credential is read-only; only the runner holds a write credential

The agent runs tool calls that a model chooses while reading text it did not write, so a credential that can write would leave owner approval as a rule in our code instead of a limit Atlas enforces. We give the agent an MCP configuration with read-only roles, and the runner alone holds a second configuration that may write, used only to run a proposal the owner approved. There is no shared mode.

## Considered options

- One credential for both: less setup, but the agent's own sandbox then holds a credential that can write. Rejected.

## Consequences

- An install needs two MCP configurations to run approved writes; with only the agent's, proposals are recorded and an approved one fails without running.
- The runner takes the write variables out of the environment its child processes inherit and redacts them in its log.
- The runner cannot read a configuration's roles. It reads the agent's client id (never its secret) as `ATLAS_MCP_CLIENT_ID`, and when that equals the write client id, or the id is missing, it turns writes off and says why in its log at start and on the chat page. It only warned until 2026-12-16; a warning let an install run with the approval protecting nothing. Differing ids do not prove the agent's roles are read-only.
