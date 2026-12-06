export const title = "Entry permission";

export const colors = {
  Closed: "tan",
  Open: "teal",
  Stopped: "orange",
};

export const state = (v) => {
  if (v.phase === "unsigned") return "No permission";
  if (v.phase === "pending") return "Waiting for the member";
  if (v.phase === "revoked") return "Revoked";
  if (v.halted) return "Entries halted";
  if (v.authorized) return "Entry allowed";
  return "Signed, idle";
};

export const group = (v) => {
  if (v.phase === "revoked") return "Stopped";
  if (v.halted) return "Stopped";
  if (v.phase === "active") return "Open";
  return "Closed";
};

export const step = (action) => {
  if (action === "Draft") return "the agent drafts a card";
  if (action === "Sign") return "the member signs";
  if (action === "Revoke") return "the member revokes";
  if (action === "Halt") return "entries are halted";
  if (action === "Authorize") return "the gate considers an entry";
  return null;
};
