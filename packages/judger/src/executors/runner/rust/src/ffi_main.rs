//! Universal C-ABI function runner built on libffi.
//!
//! Used by the C executor: the user's source is compiled as a single shared
//! library, and this runner parses the JSON arguments plus the function
//! signature and calls the native function dynamically. No per-submission
//! code generation is involved.
//!
//! argv[1] = path of the user shared library (default `/box/libuser.so`)
//! argv[2] = FunctionSignature JSON (`{name, params, returnType}`)
//! stdin   = positional arguments JSON array
//! stdout  = only `START <microseconds>`
//! result  = written to `/box/__judger_result__`
//!
//! This runner is intentionally FFI-heavy: every libffi call and every
//! returned pointer read is unsafe by design inside a single sandboxed process.

#![allow(unsafe_op_in_unsafe_fn)]

use std::ffi::{CStr, CString, c_char, c_uint, c_void};
use std::io::{Read, Write};
use std::ptr;
use std::time::Instant;

use libloading::Library;
use serde_json::Value as Json;

// ---- libffi raw bindings -------------------------------------------------

#[repr(C)]
struct FfiType {
    size: usize,
    alignment: u16,
    type_: u16,
    elements: *mut *mut FfiType,
}

#[link(name = "ffishim")]
unsafe extern "C" {
    // Provided by ffi_shim.c, compiled by build.rs.
    fn oj_ffi_call(
        fn_addr: *const c_void,
        rvalue: *mut c_void,
        avalue: *mut *mut c_void,
        nargs: c_uint,
        rtype: *mut FfiType,
        atypes: *mut *mut FfiType,
    );

    // libffi exports its canonical ffi_type descriptors as data symbols.
    static ffi_type_sint32: FfiType;
    static ffi_type_sint64: FfiType;
    static ffi_type_double: FfiType;
    static ffi_type_uint8: FfiType;
    static ffi_type_pointer: FfiType;
}

macro_rules! ffi_type {
    ($name:ident) => {
        &raw const $name as *const FfiType as *mut FfiType
    };
}

// ---- signature model -----------------------------------------------------

#[derive(Clone, Debug)]
enum Ty {
    Int,
    Long,
    Double,
    Bool,
    String,
    Array(Box<Ty>),
}

fn parse_ty(j: &Json) -> Result<Ty, String> {
    match j {
        Json::String(s) => match s.as_str() {
            "int" => Ok(Ty::Int),
            "long" => Ok(Ty::Long),
            "double" => Ok(Ty::Double),
            "bool" => Ok(Ty::Bool),
            "string" => Ok(Ty::String),
            other => Err(format!("unknown scalar type `{other}`")),
        },
        Json::Object(o) if o.get("type").and_then(Json::as_str) == Some("array") => {
            let element = o.get("element").ok_or("array type missing `element`")?;
            let inner = parse_ty(element)?;
            if matches!(inner, Ty::Array(_)) {
                return Err("C does not support nested array types".into());
            }
            Ok(Ty::Array(Box::new(inner)))
        }
        _ => Err("invalid value type".into()),
    }
}

struct Signature {
    name: String,
    params: Vec<Ty>,
    ret: Ty,
}

fn parse_signature(j: &Json) -> Result<Signature, String> {
    let name = j
        .get("name")
        .and_then(Json::as_str)
        .ok_or("signature missing `name`")?
        .to_string();
    if !name
        .bytes()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        return Err(format!("invalid symbol name `{name}`"));
    }
    let params = j
        .get("params")
        .and_then(Json::as_array)
        .ok_or("signature missing `params`")?
        .iter()
        .map(|p| parse_ty(p.get("type").ok_or("param missing `type`")?))
        .collect::<Result<Vec<_>, _>>()?;
    let ret = parse_ty(j.get("returnType").ok_or("signature missing `returnType`")?)?;
    Ok(Signature { name, params, ret })
}

fn as_i32(j: &Json) -> Result<i32, String> {
    j.as_i64().map(|v| v as i32).ok_or_else(|| "expected int".into())
}
fn as_i64(j: &Json) -> Result<i64, String> {
    j.as_i64().ok_or_else(|| "expected long".into())
}
fn as_f64(j: &Json) -> Result<f64, String> {
    j.as_f64().ok_or_else(|| "expected double".into())
}
fn as_bool(j: &Json) -> Result<bool, String> {
    j.as_bool().ok_or_else(|| "expected bool".into())
}

// ---- argument storage ----------------------------------------------------

/// Keeps every heap allocation alive until after `ffi_call` returns.
struct Storage {
    keep: Vec<Box<dyn std::any::Any>>,
}

impl Storage {
    fn new() -> Self {
        Self { keep: Vec::new() }
    }

    /// Box a pointer variable; libffi's `avalue[i]` must point to the pointer
    /// value (not be the pointer value itself).
    fn pointer(&mut self, p: *const c_void) -> *mut c_void {
        let mut boxed = Box::new(p);
        let slot = &mut *boxed as *mut *const c_void as *mut c_void;
        self.keep.push(boxed);
        slot
    }

    fn i32(&mut self, v: i32) -> *mut c_void {
        let mut boxed = Box::new(v);
        let slot = &mut *boxed as *mut i32 as *mut c_void;
        self.keep.push(boxed);
        slot
    }

    fn i64(&mut self, v: i64) -> *mut c_void {
        let mut boxed = Box::new(v);
        let slot = &mut *boxed as *mut i64 as *mut c_void;
        self.keep.push(boxed);
        slot
    }

    fn f64(&mut self, v: f64) -> *mut c_void {
        let mut boxed = Box::new(v);
        let slot = &mut *boxed as *mut f64 as *mut c_void;
        self.keep.push(boxed);
        slot
    }

    fn u8(&mut self, v: u8) -> *mut c_void {
        let mut boxed = Box::new(v);
        let slot = &mut *boxed as *mut u8 as *mut c_void;
        self.keep.push(boxed);
        slot
    }

    fn cstring(&mut self, s: &str) -> Result<*mut c_void, String> {
        let cs = CString::new(s).map_err(|e| format!("invalid string argument: {e}"))?;
        let p = cs.as_ptr() as *const c_void;
        self.keep.push(Box::new(cs));
        Ok(self.pointer(p))
    }

    /// Lower a JSON array into a C array of the given scalar element type and
    /// return the libffi argument slot for its data pointer.
    fn array(&mut self, elem: &Ty, values: &[Json]) -> Result<*mut c_void, String> {
        match elem {
            Ty::Int => {
                let v: Vec<i32> = values.iter().map(as_i32).collect::<Result<_, _>>()?;
                let p = v.as_ptr() as *const c_void;
                self.keep.push(Box::new(v));
                Ok(self.pointer(p))
            }
            Ty::Long => {
                let v: Vec<i64> = values.iter().map(as_i64).collect::<Result<_, _>>()?;
                let p = v.as_ptr() as *const c_void;
                self.keep.push(Box::new(v));
                Ok(self.pointer(p))
            }
            Ty::Double => {
                let v: Vec<f64> = values.iter().map(as_f64).collect::<Result<_, _>>()?;
                let p = v.as_ptr() as *const c_void;
                self.keep.push(Box::new(v));
                Ok(self.pointer(p))
            }
            Ty::Bool => {
                let v: Vec<u8> = values
                    .iter()
                    .map(|j| as_bool(j).map(|b| if b { 1 } else { 0 }))
                    .collect::<Result<_, _>>()?;
                let p = v.as_ptr() as *const c_void;
                self.keep.push(Box::new(v));
                Ok(self.pointer(p))
            }
            Ty::String => {
                let v: Vec<CString> = values
                    .iter()
                    .map(|j| {
                        let s = j.as_str().ok_or("expected string")?;
                        CString::new(s).map_err(|e| format!("invalid string in array: {e}"))
                    })
                    .collect::<Result<_, _>>()?;
                let ptrs: Vec<*const c_char> = v.iter().map(|s| s.as_ptr()).collect();
                let p = ptrs.as_ptr() as *const c_void;
                self.keep.push(Box::new(ptrs));
                self.keep.push(Box::new(v));
                Ok(self.pointer(p))
            }
            Ty::Array(_) => Err("C does not support nested arrays".into()),
        }
    }
}

// ---- return decoding -----------------------------------------------------

#[repr(C, align(16))]
struct RetBuf([u8; 16]);

unsafe fn read_scalar<T: Copy>(buf: &RetBuf) -> T {
    ptr::read_unaligned(buf.0.as_ptr() as *const T)
}

unsafe fn decode_return(ty: &Ty, buf: &RetBuf, ret_size: Option<*mut i32>) -> Result<Json, String> {
    match ty {
        Ty::Int => Ok(Json::from(read_scalar::<i32>(buf))),
        Ty::Long => Ok(Json::from(read_scalar::<i64>(buf))),
        Ty::Double => read_scalar::<f64>(buf)
            .pipe(serde_json::Number::from_f64)
            .map(Json::Number)
            .ok_or_else(|| "non-finite double result".into()),
        Ty::Bool => Ok(Json::Bool(read_scalar::<u8>(buf) != 0)),
        Ty::String => {
            let p = read_scalar::<*const c_char>(buf);
            if p.is_null() {
                return Ok(Json::Null);
            }
            Ok(Json::String(CStr::from_ptr(p).to_string_lossy().into_owned()))
        }
        Ty::Array(elem) => {
            let p = read_scalar::<*const c_void>(buf);
            let n = ret_size
                .map(|q| unsafe { *q } as usize)
                .unwrap_or(0);
            if p.is_null() || n == 0 {
                return Ok(Json::Array(Vec::new()));
            }
            let out: Vec<Json> = match **elem {
                Ty::Int => {
                    let s = std::slice::from_raw_parts(p as *const i32, n);
                    s.iter().map(|v| Json::from(*v)).collect()
                }
                Ty::Long => {
                    let s = std::slice::from_raw_parts(p as *const i64, n);
                    s.iter().map(|v| Json::from(*v)).collect()
                }
                Ty::Double => {
                    let s = std::slice::from_raw_parts(p as *const f64, n);
                    s.iter()
                        .map(|v| serde_json::Number::from_f64(*v).map(Json::Number).unwrap_or(Json::Null))
                        .collect()
                }
                Ty::Bool => {
                    let s = std::slice::from_raw_parts(p as *const u8, n);
                    s.iter().map(|v| Json::Bool(*v != 0)).collect()
                }
                Ty::String => {
                    let s = std::slice::from_raw_parts(p as *const *const c_char, n);
                    s.iter()
                        .map(|q| {
                            if q.is_null() {
                                Json::Null
                            } else {
                                Json::String(CStr::from_ptr(*q).to_string_lossy().into_owned())
                            }
                        })
                        .collect()
                }
                Ty::Array(_) => return Err("C does not support nested arrays".into()),
            };
            Ok(Json::Array(out))
        }
    }
}

trait Pipe: Sized {
    fn pipe<R>(self, f: impl FnOnce(Self) -> R) -> R {
        f(self)
    }
}
impl<T> Pipe for T {}

// ---- main ----------------------------------------------------------------

fn fail(msg: &str) -> ! {
    eprintln!("runner: {msg}");
    std::process::exit(1);
}

fn main() {
    let start = Instant::now();

    let lib_path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "/box/libuser.so".to_string());
    let signature_json = std::env::args()
        .nth(2)
        .unwrap_or_else(|| fail("missing FunctionSignature argument"));

    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        fail("failed to read stdin");
    }

    let (signature, args) = {
        let sig: Json = serde_json::from_str(&signature_json)
            .unwrap_or_else(|e| fail(&format!("invalid signature JSON: {e}")));
        let argv: Json = serde_json::from_str(&input)
            .unwrap_or_else(|e| fail(&format!("invalid arguments JSON: {e}")));
        let signature = parse_signature(&sig).unwrap_or_else(|e| fail(&e));
        let args = argv
            .as_array()
            .unwrap_or_else(|| fail("arguments must be a JSON array"))
            .clone();
        (signature, args)
    };

    if args.len() != signature.params.len() {
        fail(&format!(
            "argument count mismatch: got {}, expected {}",
            args.len(),
            signature.params.len()
        ));
    }

    let lib = unsafe { Library::new(&lib_path) }
        .unwrap_or_else(|e| fail(&format!("cannot load library {lib_path}: {e}")));
    let symbol_name = signature.name.as_bytes();
    let fn_addr: *const c_void = unsafe {
        let sym: libloading::Symbol<unsafe extern "C" fn()> = lib
            .get(symbol_name)
            .unwrap_or_else(|e| fail(&format!("cannot find symbol `{}`: {e}", signature.name)));
        *sym as *const c_void
    };

    let mut storage = Storage::new();
    let mut atypes: Vec<*mut FfiType> = Vec::new();
    let mut avalues: Vec<*mut c_void> = Vec::new();

    for (ty, arg) in signature.params.iter().zip(args.iter()) {
        match ty {
            Ty::Int => {
                atypes.push(ffi_type!(ffi_type_sint32));
                avalues.push(storage.i32(as_i32(arg).unwrap_or_else(|e| fail(&e))));
            }
            Ty::Long => {
                atypes.push(ffi_type!(ffi_type_sint64));
                avalues.push(storage.i64(as_i64(arg).unwrap_or_else(|e| fail(&e))));
            }
            Ty::Double => {
                atypes.push(ffi_type!(ffi_type_double));
                avalues.push(storage.f64(as_f64(arg).unwrap_or_else(|e| fail(&e))));
            }
            Ty::Bool => {
                atypes.push(ffi_type!(ffi_type_uint8));
                let b = as_bool(arg).unwrap_or_else(|e| fail(&e));
                avalues.push(storage.u8(if b { 1 } else { 0 }));
            }
            Ty::String => {
                atypes.push(ffi_type!(ffi_type_pointer));
                let s = arg.as_str().unwrap_or_else(|| fail("expected string"));
                avalues.push(storage.cstring(s).unwrap_or_else(|e| fail(&e)));
            }
            Ty::Array(elem) => {
                let values = arg.as_array().unwrap_or_else(|| fail("expected array"));
                // C convention: array parameter lowers to `T* data, int size`.
                atypes.push(ffi_type!(ffi_type_pointer));
                avalues.push(storage.array(elem, values).unwrap_or_else(|e| fail(&e)));
                atypes.push(ffi_type!(ffi_type_sint32));
                avalues.push(storage.i32(values.len() as i32));
            }
        }
    }

    // C convention: array return type adds a trailing `int* returnSize`.
    let ret_size_ptr: Option<*mut i32> = if matches!(signature.ret, Ty::Array(_)) {
        atypes.push(ffi_type!(ffi_type_pointer));
        let p = Box::into_raw(Box::new(0i32));
        // libffi reads the pointer VALUE from the slot: the slot must hold a
        // pointer variable, not the address itself.
        let slot = Box::into_raw(Box::new(p as *const c_void));
        avalues.push(slot as *mut c_void);
        Some(p)
    } else {
        None
    };

    let rtype: *mut FfiType = match signature.ret {
        Ty::Int => ffi_type!(ffi_type_sint32),
        Ty::Long => ffi_type!(ffi_type_sint64),
        Ty::Double => ffi_type!(ffi_type_double),
        Ty::Bool => ffi_type!(ffi_type_uint8),
        Ty::String | Ty::Array(_) => ffi_type!(ffi_type_pointer),
    };

    let mut rvalue = [0u8; 16];
    let prelude_us = start.elapsed().as_micros();
    println!("START {prelude_us}");
    let _ = std::io::stdout().flush();

    unsafe {
        oj_ffi_call(
            fn_addr,
            rvalue.as_mut_ptr() as *mut c_void,
            avalues.as_mut_ptr(),
            atypes.len() as c_uint,
            rtype,
            atypes.as_mut_ptr(),
        );
    }

    let retbuf = RetBuf(rvalue);
    let output = unsafe { decode_return(&signature.ret, &retbuf, ret_size_ptr) }
        .unwrap_or_else(|e| fail(&e));
    let serialized = serde_json::to_string(&output).unwrap_or_else(|e| fail(&format!("serialize: {e}")));
    if std::fs::write("/box/__judger_result__", serialized).is_err() {
        fail("cannot write result file");
    }
}
