// Shared interface between the Rust runner and the generated user library.
//
// This file is `include!`d by both the runner (`src/main.rs`) and the generated
// `export.rs`, so both sides are compiled by the same rustc from the same
// source and the Rust ABI matches. It has no external crate dependency, so
// `export.rs` can be compiled with a plain `rustc`.
//
// NOTE: do not use `//!` inner doc comments at the top of this file: it is
// included inside a module via `include!`, where inner doc comments are illegal.

#[derive(Clone, Debug)]
pub enum Value {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    String(String),
    Array(Vec<Value>),
}

impl Value {
    #[allow(dead_code)]
    pub fn as_i32(&self) -> i32 {
        match self {
            Value::Int(n) => *n as i32,
            Value::Float(f) => *f as i32,
            _ => panic!("expected int"),
        }
    }

    #[allow(dead_code)]
    pub fn as_i64(&self) -> i64 {
        match self {
            Value::Int(n) => *n,
            Value::Float(f) => *f as i64,
            _ => panic!("expected long"),
        }
    }

    #[allow(dead_code)]
    pub fn as_f64(&self) -> f64 {
        match self {
            Value::Int(n) => *n as f64,
            Value::Float(f) => *f,
            _ => panic!("expected double"),
        }
    }

    #[allow(dead_code)]
    pub fn as_bool(&self) -> bool {
        match self {
            Value::Bool(b) => *b,
            _ => panic!("expected bool"),
        }
    }

    #[allow(dead_code)]
    pub fn as_string(&self) -> String {
        match self {
            Value::String(s) => s.clone(),
            _ => panic!("expected string"),
        }
    }

    #[allow(dead_code)]
    pub fn as_array(&self) -> &[Value] {
        match self {
            Value::Array(a) => a.as_slice(),
            _ => panic!("expected array"),
        }
    }
}
