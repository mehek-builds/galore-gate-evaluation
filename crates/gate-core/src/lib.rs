#![forbid(unsafe_code)]
#![allow(clippy::must_use_candidate, clippy::struct_excessive_bools, clippy::cast_possible_truncation)]

use serde::Deserialize;
use serde::Serialize;

/// JSON in, JSON out. A bad payload blocks. This never panics.
pub fn decide_json(bytes: &[u8]) -> Vec<u8> {
    let response = match serde_json::from_slice::<Request>(bytes) {
        Ok(Request::Limits(facts)) => Response::Limits(limit_decision(&facts)),
        Ok(Request::Evaluate(input)) => Response::Evaluate(evaluate(&input)),
        Err(_) => Response::Limits(LimitDecision { outcome: "BLOCK".to_owned(), reason: "INVALID_OR_UNSUPPORTED_ORDER".to_owned(), qty: 0 }),
    };
    serde_json::to_vec(&response).unwrap_or_else(|_| br#"{"Limits":{"outcome":"BLOCK","reason":"INVALID_OR_UNSUPPORTED_ORDER","qty":0}}"#.to_vec())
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
        if facts.cap < 1 || facts.cap.saturating_mul(100) / qty < facts.min_retained_pct {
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
    if facts.exposure_cents.saturating_add(facts.added_exposure_cents) > facts.exposure_cap_cents {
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
}

pub fn evaluate(input: &EvalInput) -> EvalOutput {
    let mut soft = input.soft_breach_since;
    let selling = input.selling.clone();
    if !input.active || !input.has_mandate {
        return out("inactive", None, soft, selling);
    }
    if input.now >= input.expires_at {
        return out("expire", None, soft, selling);
    }
    if !input.sessions.iter().any(|session| session == &input.session) {
        return out("off_session", None, None, None);
    }
    let tradable = input.session == "regular" || match input.session.as_str() {
        "weekend" => input.weekend_tradable,
        "overnight" | "pre_market" | "after_hours" => true,
        _ => false,
    };
    if input.session != "regular" && !tradable {
        return out("off_session", None, None, None);
    }
    if selling.is_some() {
        return out("continue_selling", selling.clone(), soft, selling);
    }
    let Some(reference) = reference_price(input) else {
        return out("no_data", None, None, selling);
    };
    if !input.quote_symbol_matches {
        return out("no_data", None, None, selling);
    }
    if input.last_observed_defined {
        let broken = match input.last_observed_at {
            None => true,
            Some(at) => input.now - at > input.freshness_ms || input.now < at,
        };
        if broken { soft = None; }
    }
    if reference <= input.hard_floor {
        return out("sell", Some("hard".to_owned()), soft, Some("hard".to_owned()));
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
            return out("sell", Some("soft".to_owned()), soft, Some("soft".to_owned()));
        }
        return out("watch", None, soft, None);
    }
    out("watch", None, None, None)
}

fn reference_price(input: &EvalInput) -> Option<f64> {
    if !input.quote_present { return None; }
    if !input.quote_t.is_finite() || !input.bid.is_finite() || !input.ask.is_finite() || input.ask < 0.0 { return None; }
    let age = input.now - input.quote_t.round() as i64;
    if age > input.freshness_ms || age < -input.freshness_ms { return None; }
    if input.bid <= 0.0 { return None; }
    if input.ask > 0.0 && input.ask < input.bid { return None; }
    Some(if input.ask > 0.0 { input.bid / 2.0 + input.ask / 2.0 } else { input.bid })
}

fn out(kind: &str, trigger: Option<String>, soft: Option<i64>, selling: Option<String>) -> EvalOutput {
    EvalOutput { kind: kind.to_owned(), trigger, soft_breach_since: soft, selling }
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
