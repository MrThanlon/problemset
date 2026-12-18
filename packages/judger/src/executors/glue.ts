import type { FunctionSignature, ScalarType, ValueType } from "../types";

function arrayDepth(type: ValueType): number {
  return typeof type === "string" ? 0 : 1 + arrayDepth(type.element);
}

function baseScalar(type: ValueType): ScalarType {
  return typeof type === "string" ? type : baseScalar(type.element);
}

function cScalar(type: ScalarType): string {
  switch (type) {
    case "int":
      return "int";
    case "long":
      return "long long";
    case "double":
      return "double";
    case "bool":
      return "bool";
    case "string":
      return "const char*";
  }
}

function cPointer(elem: ScalarType): string {
  return elem === "string" ? "const char**" : `${cScalar(elem)}*`;
}

function cExtractScalar(type: ScalarType, expr: string): string {
  switch (type) {
    case "int":
      return `__j_int(${expr})`;
    case "long":
      return `__j_long(${expr})`;
    case "double":
      return `__j_double(${expr})`;
    case "bool":
      return `__j_bool(${expr})`;
    case "string":
      return `__j_str(${expr})`;
  }
}

function cExtractArray(elem: ScalarType): string {
  switch (elem) {
    case "int":
      return "__j_int_arr";
    case "long":
      return "__j_long_arr";
    case "double":
      return "__j_double_arr";
    case "bool":
      return "__j_bool_arr";
    case "string":
      return "__j_str_arr";
  }
}

function cResultScalar(type: ScalarType, expr: string): string {
  switch (type) {
    case "int":
      return `cJSON_CreateNumber(${expr})`;
    case "long":
      return `__j_num_long(${expr})`;
    case "double":
      return `__j_num_double(${expr})`;
    case "bool":
      return `cJSON_CreateBool(${expr})`;
    case "string":
      return `__j_string(${expr})`;
  }
}

function cppType(type: ValueType): string {
  if (typeof type === "string") {
    switch (type) {
      case "int":
        return "int";
      case "long":
        return "long long";
      case "double":
        return "double";
      case "bool":
        return "bool";
      case "string":
        return "std::string";
    }
  }
  return `std::vector<${cppType(type.element)}>`;
}

/**
 * Generate the C entry source compiled into the user shared library.
 * All JSON handling lives in `src/executors/runner/c/glue.h`; this only adapts the signature.
 */
export function buildCEntry(signature: FunctionSignature, entry: string): string {
  const { params, returnType } = signature;
  if (typeof returnType !== "string" && arrayDepth(returnType) > 1) {
    throw new Error("C does not support nested array return types");
  }

  const protoParams: string[] = [];
  const decls: string[] = [];
  const callArgs: string[] = [];

  params.forEach((param, i) => {
    const name = `__arg${i}`;
    if (typeof param.type === "string") {
      protoParams.push(cScalar(param.type));
      decls.push(`  ${cScalar(param.type)} ${name} = ${cExtractScalar(param.type, `__j_arg(args, ${i})`)};`);
      callArgs.push(name);
      return;
    }
    if (arrayDepth(param.type) > 1) {
      throw new Error("C does not support nested array parameters");
    }
    const elem = baseScalar(param.type);
    protoParams.push(cPointer(elem), "int");
    decls.push(`  int ${name}Size = 0;`);
    decls.push(`  ${cPointer(elem)} ${name} = ${cExtractArray(elem)}(__j_arg(args, ${i}), &${name}Size);`);
    callArgs.push(`${name}, ${name}Size`);
  });

  let retType: string;
  let retDecl = "";
  let callExtra = "";
  let resultLines: string;

  if (typeof returnType === "string") {
    retType = cScalar(returnType);
    resultLines = `  cJSON *__result = ${cResultScalar(returnType, "__ret")};`;
  } else {
    const elem = baseScalar(returnType);
    retType = cPointer(elem);
    protoParams.push("int*");
    retDecl = "  int __retSize = 0;\n";
    callExtra = ", &__retSize";
    resultLines = [
      "  cJSON *__result = cJSON_CreateArray();",
      "  for (int __i = 0; __i < __retSize; __i++) {",
      `    cJSON_AddItemToArray(__result, ${cResultScalar(elem, "__ret[__i]")});`,
      "  }",
    ].join("\n");
  }

  const proto =
    protoParams.length > 0 ? protoParams.join(", ") : "void";

  return `#include "glue.h"

${retType} ${entry}(${proto});

char *judger_solve(const char *args_json, double *elapsed_sec) {
  cJSON *args = __j_parse_args(args_json, ${params.length});
${decls.join("\n")}
${retDecl}  __j_timer __timer;
  __j_timer_start(&__timer);
  ${retType} __ret = ${entry}(${callArgs.join(", ")}${callExtra});
  *elapsed_sec = __j_timer_stop(&__timer);
${resultLines}
  return __j_finish(args, __result);
}
`;
}

/**
 * Generate the C++ entry source compiled into the user shared library.
 * All JSON handling lives in `src/executors/runner/cpp/glue.hpp`; this only adapts the signature.
 */
export function buildCppEntry(signature: FunctionSignature, entry: string): string {
  const { params, returnType } = signature;
  const paramTypes = params.map((param) => cppType(param.type));
  const decls = params
    .map((param, i) => {
      const t = cppType(param.type);
      return `  ${t} __arg${i} = FromJson<${t}>::get(arg(args, ${i}));`;
    })
    .join("\n");
  const callArgs = params.map((_, i) => `__arg${i}`).join(", ");

  return `#include "glue.hpp"

${cppType(returnType)} ${entry}(${paramTypes.join(", ")});

extern "C" char *judger_solve(const char *args_json, double *elapsed_sec) {
  using namespace judger_glue;
  cJSON *args = parse_args(args_json, ${params.length});
${decls}
  Timer timer;
  timer.begin();
  auto __ret = ${entry}(${callArgs});
  *elapsed_sec = timer.end();
  cJSON *__result = to_json(__ret);
  return finish(args, __result);
}
`;
}
