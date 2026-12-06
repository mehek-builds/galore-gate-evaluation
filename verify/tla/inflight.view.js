export const title = "Authority while a trade is open";
export const state = (v) => {
  if (v.outcome === "pass") return "Trade allowed";
  if (v.revoked) return "Permission revoked";
  if (v.binding === "changed") return "Broker changed";
  return "Signed for this broker";
};
export const step = (action) => {
  if (action === "SetBroker") return "the member connects a different broker";
  if (action === "Revoke") return "the member revokes";
  if (action === "Submit") return "the agent sends a trade";
  return null;
};
