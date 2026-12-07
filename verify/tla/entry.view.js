export const title = "One trade";
export const state = (v) => (v.allocated ? "Order sent once" : "No order yet");
export const step = (action) => (action === "FirstSubmit" ? "the brokerage receives the order" : "the same order is sent again");
