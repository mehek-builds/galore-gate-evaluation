export const title = "Permission";
export const state = (v) => {
  if (v.outcome === "pass") return "Trade allowed";
  if (v.phase === "revoked") return "Revoked";
  if (v.halted) return "Entries halted";
  if (v.phase === "active") return "Signed";
  if (v.phase === "pending") return "Waiting for the member";
  return "No permission";
};
export const step = (action) => {
  if (action === "Draft") return "the agent drafts a card";
  if (action === "Sign") return "the member signs";
  if (action === "Revoke") return "the member revokes";
  if (action === "Halt") return "entries are halted";
  if (action === "Submit") return "the agent sends a trade";
  return null;
};
