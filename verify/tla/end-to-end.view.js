export const title = "One account, one order";

export const state = (v) => {
  if (v.outcome === "pass") return "Entry allowed";
  if (v.booked > 0) return "Shares sold";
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
  if (action === "LimitDecision") return "limit_decision";
  if (action === "Evaluate") return "evaluate";
  if (action === "ReportFill") return "a fill is booked";
  return null;
};
