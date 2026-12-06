#![forbid(unsafe_code)]
#![allow(clippy::must_use_candidate, clippy::struct_excessive_bools, clippy::cast_possible_truncation)]

use serde::Deserialize;
use serde::Serialize;

/// JSON in, JSON out. A bad payload blocks. This never panics.
pub fn decide_json(bytes: &[u8]) -> Vec<u8> {
    let response = match serde_json::from_slice::<Request>(bytes) {
        Ok(Request::Limits(facts)) => Response::Limits(limit_decision(&facts)),
        Ok(Request::Evaluate(input)) => Response::Evaluate(evaluate(&input)),
        Err(_) if asks_evaluate(bytes) => Response::Evaluate(out("no_data", None, None, None, None)),
        Err(_) => Response::Limits(LimitDecision { outcome: "BLOCK".to_owned(), reason: "INVALID_OR_UNSUPPORTED_ORDER".to_owned(), qty: 0 }),
    };
    serde_json::to_vec(&response).unwrap_or_else(|_| br#"{"Limits":{"outcome":"BLOCK","reason":"INVALID_OR_UNSUPPORTED_ORDER","qty":0}}"#.to_vec())
}

/// A malformed evaluation still gets an evaluation-shaped answer: no data, so nothing is sold.
fn asks_evaluate(bytes: &[u8]) -> bool {
    matches!(serde_json::from_slice::<serde_json::Value>(bytes), Ok(serde_json::Value::Object(map)) if map.contains_key("Evaluate"))
}

#[derive(Debug, Deserialize)]
enum Request {
    Limits(LimitFacts),
    Evaluate(EvalInput),
}

#[derive(Debug, Serialize)]
enum Response {
    Limits(LimitDecision),
    Evaluate(EvalOutput),
}

#[derive(Debug, Deserialize)]
pub struct LimitFacts {
    pub qty: i64,
    pub cap: i64,
    pub resize_down: bool,
    pub min_retained_pct: i64,
    pub loss_cents: i64,
    pub reported_loss_cents: i64,
    pub loss_cap_cents: i64,
    pub buying_cents: i64,
    pub order_cost_cents: i64,
    pub exposure_cents: i64,
    pub added_exposure_cents: i64,
    pub exposure_cap_cents: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct LimitDecision {
    pub outcome: String,
    pub reason: String,
    pub qty: i64,
}

pub fn limit_decision(facts: &LimitFacts) -> LimitDecision {
    if facts.qty < 1 {
        return block("BELOW_WHOLE_SHARE_MINIMUM");
    }
    let mut qty = facts.qty;
    if qty > facts.cap {
        if !facts.resize_down {
            return block("SIZE_OR_RISK_LIMIT");
        }
        // i128: cap * 100 cannot overflow, so this is the exact truncating percent TypeScript computes with BigInt.
        if facts.cap < 1 || i128::from(facts.cap) * 100 / i128::from(qty) < i128::from(facts.min_retained_pct) {
            return hold("RESIZE_REQUIRES_REVIEW");
        }
        qty = facts.cap;
    }
    if facts.loss_cents >= facts.loss_cap_cents || facts.reported_loss_cents >= facts.loss_cap_cents {
        return block("LOSS_LIMIT");
    }
    if facts.buying_cents < facts.order_cost_cents {
        return hold("BUYING_POWER");
    }
    if i128::from(facts.exposure_cents) + i128::from(facts.added_exposure_cents) > i128::from(facts.exposure_cap_cents) {
        return block("EXPOSURE_LIMIT");
    }
    LimitDecision { outcome: "ALLOW".to_owned(), reason: "ALLOW".to_owned(), qty }
}

fn block(reason: &str) -> LimitDecision {
    LimitDecision { outcome: "BLOCK".to_owned(), reason: reason.to_owned(), qty: 0 }
}

fn hold(reason: &str) -> LimitDecision {
    LimitDecision { outcome: "HOLD".to_owned(), reason: reason.to_owned(), qty: 0 }
}

#[derive(Debug, Deserialize)]
pub struct EvalInput {
    active: bool,
    has_mandate: bool,
    now: i64,
    expires_at: i64,
    session: String,
    sessions: Vec<String>,
    weekend_tradable: bool,
    hard_floor: f64,
    soft_line: f64,
    bid: f64,
    ask: f64,
    quote_t: f64,
    quote_present: bool,
    quote_symbol_matches: bool,
    freshness_ms: i64,
    hold_window_ms: i64,
    stock_hold_ms: i64,
    news_hold: bool,
    news_extra_ms: i64,
    index_confirms: bool,
    soft_breach_since: Option<i64>,
    selling: Option<String>,
    last_observed_defined: bool,
    last_observed_at: Option<i64>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct EvalOutput {
    kind: String,
    trigger: Option<String>,
    soft_breach_since: Option<i64>,
    selling: Option<String>,
    last_observed_at: Option<i64>,
}

pub fn evaluate(input: &EvalInput) -> EvalOutput {
    let mut soft = input.soft_breach_since;
    let selling = input.selling.clone();
    if !input.active || !input.has_mandate {
        return out("inactive", None, soft, selling, None);
    }
    if input.now >= input.expires_at {
        return out("expire", None, soft, selling, None);
    }
    if !input.sessions.iter().any(|session| session == &input.session) {
        return out("off_session", None, None, None, None);
    }
    let tradable = input.session == "regular" || match input.session.as_str() {
        "weekend" => input.weekend_tradable,
        "overnight" | "pre_market" | "after_hours" => true,
        _ => false,
    };
    if input.session != "regular" && !tradable {
        return out("off_session", None, None, None, None);
    }
    if selling.is_some() {
        return out("continue_selling", selling.clone(), soft, selling, None);
    }
    let Some(reference) = reference_price(input) else {
        return out("no_data", None, None, selling, None);
    };
    if !input.quote_symbol_matches {
        return out("no_data", None, None, selling, None);
    }
    let observed = Some(input.now);
    if input.last_observed_defined {
        let broken = match input.last_observed_at {
            None => true,
            Some(at) => input.now - at > input.freshness_ms || input.now < at,
        };
        if broken { soft = None; }
    }
    if reference <= input.hard_floor {
        return out("sell", Some("hard".to_owned()), soft, Some("hard".to_owned()), observed);
    }
    if reference < input.soft_line {
        if soft.is_none() { soft = Some(input.now); }
        let held = input.now - soft.unwrap_or(input.now);
        let confirmed = if input.news_hold {
            held >= input.stock_hold_ms.saturating_add(input.news_extra_ms)
        } else {
            input.index_confirms || held >= input.stock_hold_ms
        };
        if held >= input.hold_window_ms && confirmed {
            return out("sell", Some("soft".to_owned()), soft, Some("soft".to_owned()), observed);
        }
        return out("watch", None, soft, None, observed);
    }
    out("watch", None, None, None, observed)
}

#[allow(clippy::cast_precision_loss)]
fn reference_price(input: &EvalInput) -> Option<f64> {
    if !input.quote_present { return None; }
    if !input.quote_t.is_finite() || !input.bid.is_finite() || !input.ask.is_finite() || input.ask < 0.0 { return None; }
    let age = input.now as f64 - input.quote_t;
    let freshness = input.freshness_ms as f64;
    if age > freshness || age < -freshness { return None; }
    if input.bid <= 0.0 { return None; }
    if input.ask > 0.0 && input.ask < input.bid { return None; }
    Some(if input.ask > 0.0 { input.bid / 2.0 + input.ask / 2.0 } else { input.bid })
}

fn out(kind: &str, trigger: Option<String>, soft: Option<i64>, selling: Option<String>, observed: Option<i64>) -> EvalOutput {
    EvalOutput { kind: kind.to_owned(), trigger, soft_breach_since: soft, selling, last_observed_at: observed }
}

pub fn whole_share_qty(notional_cents: i64, limit_cents: i64) -> i64 {
    if limit_cents <= 0 { return 0; }
    notional_cents / limit_cents
}

pub fn quantity_cap(max_qty: i64, order_cents: i64, risk_cents: i64, limit_cents: i64, per_share_risk_cents: i64) -> i64 {
    if limit_cents <= 0 || per_share_risk_cents <= 0 { return 0; }
    max_qty.min(order_cents / limit_cents).min(risk_cents / per_share_risk_cents)
}

#[cfg(test)]
mod tests {
    use super::{limit_decision, whole_share_qty, quantity_cap, LimitFacts};

    #[test]
    fn notional_never_rounds_up() {
        assert_eq!(whole_share_qty(550, 100), 5);
        assert_eq!(whole_share_qty(99, 100), 0);
    }

    #[test]
    fn cap_truncates_toward_fewer_shares() {
        assert_eq!(quantity_cap(10, 1_000, 12, 100, 3), 4);
    }

    #[test]
    fn retained_percent_uses_truncating_division() {
        let decision = limit_decision(&LimitFacts {
            qty: 100, cap: 58, resize_down: true, min_retained_pct: 58,
            loss_cents: 0, reported_loss_cents: 0, loss_cap_cents: 1_000,
            buying_cents: 1_000_000, order_cost_cents: 100, exposure_cents: 0,
            added_exposure_cents: 100, exposure_cap_cents: 1_000_000,
        });
        assert_eq!(decision.outcome, "ALLOW");
        assert_eq!(decision.qty, 58);
    }

    #[test]
    fn fractional_quote_age_matches_subtraction_without_rounding() {
        let input = super::EvalInput {
            active: true, has_mandate: true, now: 10_000, expires_at: 20_000,
            session: "regular".to_owned(), sessions: vec!["regular".to_owned()],
            weekend_tradable: false, hard_floor: 90.0, soft_line: 95.0,
            bid: 100.0, ask: 100.02, quote_t: 4999.6, quote_present: true,
            quote_symbol_matches: true, freshness_ms: 5_000, hold_window_ms: 300_000,
            stock_hold_ms: 300_000, news_hold: false, news_extra_ms: 0,
            index_confirms: false, soft_breach_since: None, selling: None,
            last_observed_defined: false, last_observed_at: None,
        };
        let decision = super::evaluate(&input);
        assert_eq!(decision.kind, "no_data");
        assert_eq!(decision.last_observed_at, None);
    }

    #[test]
    fn exposure_sum_does_not_saturate() {
        let decision = limit_decision(&LimitFacts {
            qty: 1, cap: 10, resize_down: false, min_retained_pct: 25,
            loss_cents: 0, reported_loss_cents: 0, loss_cap_cents: 900,
            buying_cents: 10_000, order_cost_cents: 100, exposure_cents: i64::MAX,
            added_exposure_cents: 1, exposure_cap_cents: i64::MAX,
        });
        assert_eq!(decision.reason, "EXPOSURE_LIMIT");
    }

    #[test]
    fn retained_percent_does_not_saturate() {
        let decision = limit_decision(&LimitFacts {
            qty: i64::MAX, cap: i64::MAX / 2, resize_down: true, min_retained_pct: 50,
            loss_cents: 0, reported_loss_cents: 0, loss_cap_cents: 900,
            buying_cents: 10_000, order_cost_cents: 100, exposure_cents: 0,
            added_exposure_cents: 1, exposure_cap_cents: 10_000,
        });
        assert_eq!(decision.reason, "RESIZE_REQUIRES_REVIEW");
    }

    #[test]
    fn malformed_evaluate_is_no_data() {
        let answer = String::from_utf8(super::decide_json(br#"{"Evaluate":{"active":true}}"#)).unwrap_or_default();
        assert!(answer.starts_with(r#"{"Evaluate":{"kind":"no_data""#), "{answer}");
        let limits = String::from_utf8(super::decide_json(br#"{"Limits":{"qty":1.5}}"#)).unwrap_or_default();
        assert!(limits.contains("INVALID_OR_UNSUPPORTED_ORDER"), "{limits}");
    }

    #[test]
    fn exact_cent_loss_blocks() {
        let decision = limit_decision(&LimitFacts {
            qty: 1, cap: 10, resize_down: false, min_retained_pct: 25,
            loss_cents: 900, reported_loss_cents: 0, loss_cap_cents: 900,
            buying_cents: 10_000, order_cost_cents: 100, exposure_cents: 0,
            added_exposure_cents: 100, exposure_cap_cents: 10_000,
        });
        assert_eq!(decision.reason, "LOSS_LIMIT");
    }
}
