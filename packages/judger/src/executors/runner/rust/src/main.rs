//! Rust function runner: parse arguments with serde_json, load the user's
//! dynamic library with libloading, call `oj_entry`, write the result file.
//!
//! `Value` is shared with the user library via `include!` so the ABI matches.
//! The user library is built from a generated `export.rs` that also includes
//! this same `value.rs`.

include!("../value.rs");

use std::io::{Read, Write};
use std::time::Instant;

use libloading::{Library, Symbol};

/// Convert a serde_json value into the shared `Value` interface.
fn from_json(j: &serde_json::Value) -> Value {
    match j {
        serde_json::Value::Null => Value::Null,
        serde_json::Value::Bool(b) => Value::Bool(*b),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Value::Int(i)
            } else if let Some(u) = n.as_u64() {
                Value::Int(u as i64)
            } else {
                Value::Float(n.as_f64().unwrap_or(0.0))
            }
        }
        serde_json::Value::String(s) => Value::String(s.clone()),
        serde_json::Value::Array(a) => Value::Array(a.iter().map(from_json).collect()),
        serde_json::Value::Object(_) => Value::Null,
    }
}

/// Convert the shared `Value` interface back into a serde_json value.
fn to_json(v: &Value) -> serde_json::Value {
    match v {
        Value::Null => serde_json::Value::Null,
        Value::Bool(b) => serde_json::Value::Bool(*b),
        Value::Int(n) => serde_json::Value::Number((*n).into()),
        Value::Float(f) => serde_json::Number::from_f64(*f)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        Value::String(s) => serde_json::Value::String(s.clone()),
        Value::Array(a) => serde_json::Value::Array(a.iter().map(to_json).collect()),
    }
}

fn main() {
    let start = Instant::now();

    let lib_path = std::env::args().nth(1).unwrap_or_else(|| "/box/libuser.so".to_string());
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        eprintln!("runner: failed to read stdin");
        std::process::exit(1);
    }
    let parsed: serde_json::Value = match serde_json::from_str(&input) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("runner: invalid arguments JSON: {}", e);
            std::process::exit(1);
        }
    };
    let args = from_json(&parsed);

    let lib = unsafe { Library::new(&lib_path) }.unwrap_or_else(|e| {
        eprintln!("runner: cannot load library {}: {}", lib_path, e);
        std::process::exit(1);
    });
    let entry: Symbol<unsafe extern "Rust" fn(Value) -> Value> =
        unsafe { lib.get(b"oj_entry") }.unwrap_or_else(|e| {
            eprintln!("runner: cannot find oj_entry: {}", e);
            std::process::exit(1);
        });

    let prelude_us = start.elapsed().as_micros();
    println!("START {}", prelude_us);
    let _ = std::io::stdout().flush();

    let result = unsafe { entry(args) };
    let output = serde_json::to_string(&to_json(&result)).unwrap_or_else(|e| {
        eprintln!("runner: failed to serialize result: {}", e);
        std::process::exit(1);
    });
    if std::fs::write("/box/__judger_result__", output).is_err() {
        eprintln!("runner: cannot write result file");
        std::process::exit(1);
    }
}
