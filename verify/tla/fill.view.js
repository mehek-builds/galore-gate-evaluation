export const title = "Booked sell";

export const state = (v) => `Booked ${v.booked}`;

export const step = (action, from, to) => {
  if (to.short && to.booked < to.reported) return "a short filled report was not booked";
  if (to.short) return "a short filled report is booked";
  if (to.booked > from.booked) return "a larger fill is booked";
  if (to.reported < from.booked) return "an older fill is ignored";
  return "the same fill is reported again";
};
