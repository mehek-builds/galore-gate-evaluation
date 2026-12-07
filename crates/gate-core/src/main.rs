#![forbid(unsafe_code)]

use std::io::Read;

fn main() {
    let mut bytes = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut bytes);
    let output = gate_core::decide_json(&bytes);
    let _ = std::io::Write::write_all(&mut std::io::stdout(), &output);
}
