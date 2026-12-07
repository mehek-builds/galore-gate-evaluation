export const title = "Contract version";
export const state = (v) => {
  if (v.accepted && !v.versionOk) return "Request accepted with no version check";
  if (v.accepted && !v.presented) return "Request accepted with no version (transition default)";
  if (v.accepted) return "Request accepted with a checked version";
  if (v.opened) return "Evaluation directory opened";
  return "Not started";
};
const steps = {
  OpenDirectory: "the evaluation directory is opened",
  McpPostVersioned: "an agent calls a tool with a supported version",
  McpPostMissing: "an agent calls a tool with no version",
  McpReject: "an agent calls a tool with an unsupported version",
};
export const step = (action) => steps[action] ?? "an agent calls a tool";
