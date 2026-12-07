export const title = "Contract version";
export const state = (v) => {
  if (v.accepted && !v.versionOk) return "Request accepted with no version";
  if (v.opened) return "Evaluation directory opened";
  return "Not started";
};
export const step = (action) => (action === "OpenDirectory" ? "the evaluation directory is opened" : "an agent calls a tool");
