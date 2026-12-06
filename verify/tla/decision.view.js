export const title = "Checked entry";

export const state = (v) => {
  if (v.outcome === "pass") return "Entry allowed";
  if (v.outcome === "block") return "Entry refused";
  return "No decision yet";
};

export const step = (action, from, to) => {
  if (action !== "Submit") return "a check flips";
  return to.outcome === "pass" ? "the gate returns pass" : "the gate returns block";
};
