export const title = "Rule check";
export const state = (v) => (v.selling === "hard" ? "Selling" : "Watching");
export const step = (action) => {
  if (action === "HardFloor") return "the price hits the hard floor";
  if (action === "OffSession") return "the market session ends";
  if (action === "ToggleNews") return "a headline arrives";
  return "the sale continues";
};
