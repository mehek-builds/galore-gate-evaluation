use gate_core::{limit_decision, LimitFacts};

fn main() {
    let facts = LimitFacts {
        qty: 5,
        cap: 10,
        resize_down: false,
        min_retained_pct: 25,
        loss_cents: 0,
        reported_loss_cents: 0,
        loss_cap_cents: 5_000_000,
        buying_cents: 10_000_000,
        order_cost_cents: 50_000,
        exposure_cents: 0,
        added_exposure_cents: 50_000,
        exposure_cap_cents: 100_000_000,
    };
    let n = 1_000_000u32;
    let start = std::time::Instant::now();
    let mut sink = 0i64;
    for _ in 0..n {
        sink = sink.wrapping_add(limit_decision(&facts).qty);
    }
    let elapsed = start.elapsed();
    let nanos = elapsed.as_nanos() / u128::from(n);
    println!("{{\"calls\":{n},\"nanosPerCall\":{nanos},\"sink\":{sink}}}");
}
