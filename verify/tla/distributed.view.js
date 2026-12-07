export const title = "A trade from the agent to the brokerage";
export const state = (v) => {
  if (v.forwardedStale) return "Sent after the permission changed";
  if (v.auditLost && !v.auditGapTold) return "Agent told a plain outcome, result record lost";
  if (v.auditLost) return "Result record lost, agent told EVIDENCE_NOT_RECORDED";
  if (v.refusalUnrecorded && !v.refusalGapTold) return "Refusal with no evidence, agent not told";
  if (v.refusalUnrecorded) return "Refusal not recorded, agent told EVIDENCE_NOT_RECORDED";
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
    FinishAuditLost: "the result record write failed and the agent is told EVIDENCE_NOT_RECORDED",
    RevokePastDeadline: "the revoke applies past the lock deadline while the send awaits",
    RefuseRollupLost: "a refusal past the cap is not recorded and the agent is told EVIDENCE_NOT_RECORDED",
    RefuseRecorded: "a refusal is recorded",
    RefuseDropped: "a refusal past the cap is counted in the minute rollup",
    GiveUp: "the client stops waiting",
    RetrySame: "the same request is sent again",
    SecondAgent: "a second agent sends while the first trade is open",
    LaterSubmit: "a new trade starts after the change",
    Drop: "the request never arrives",
  };
  return words[action] ?? null;
};
