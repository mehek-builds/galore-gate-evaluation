export const title = "A trade from the agent to the brokerage";
export const state = (v) => {
  if (v.forwardedStale) return "Sent after the permission changed";
  if (v.auditLost) return "Agent told, no evidence for the order";
  if (v.refusalUnrecorded) return "Refusal with no evidence";
  if (v.toolAccepted && !v.versionOk) return "Tool call accepted, version not checked";
  if (v.phase === "done") return "Agent told";
  if (v.phase === "awaiting") return "Order at the brokerage";
  if (v.phase === "checked") return "Approved, not sent yet";
  if (v.gaveUp) return "Client stopped waiting";
  if (v.mandate === "revoked") return "Permission revoked";
  if (v.binding === "changed") return "Broker changed";
  return "Permission signed";
};
export const step = (action) => {
  const words = {
    McpToolCall: "the agent calls a tool and the version is checked",
    McpMismatch: "the agent sends a contract version this gate does not speak",
    OpenDirectory: "the evaluation directory is opened",
    SendCheck: "the rules then in force approve the trade",
    BrokerSend: "the order is sent to the brokerage",
    Revoke: "the member's revoke is acknowledged",
    SetBroker: "the member connects a different broker",
    FinishRecorded: "the evidence record is written and the agent is told",
    FinishAuditLost: "the agent is told and the evidence write failed",
    RefuseRecorded: "a refusal is recorded",
    RefuseDropped: "a refusal is returned with no evidence record",
    GiveUp: "the client stops waiting",
    RetrySame: "the same request is sent again",
    SecondAgent: "a second agent sends while the first trade is open",
    LaterSubmit: "a new trade starts after the change",
    Drop: "the request never arrives",
  };
  return words[action] ?? null;
};
