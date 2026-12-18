#ifndef JUDGER_CPP_GLUE_HPP
#define JUDGER_CPP_GLUE_HPP

/* Shared helpers for the generated C++ entry (compiled into the user library). */

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

#include "cJSON.h"

namespace judger_glue {

[[noreturn]] inline void fail(const char *msg) {
  std::fprintf(stderr, "runner: %s\n", msg);
  std::exit(1);
}

inline cJSON *parse_args(const char *json, int expected) {
  cJSON *args = cJSON_Parse(json);
  if (!args || !cJSON_IsArray(args)) fail("expected JSON array of arguments");
  if (cJSON_GetArraySize(args) != expected) fail("wrong number of arguments");
  return args;
}

inline cJSON *arg(cJSON *args, int idx) {
  cJSON *v = cJSON_GetArrayItem(args, idx);
  if (!v) fail("missing argument");
  return v;
}

/* JSON -> native */
template <typename T>
struct FromJson;

template <>
struct FromJson<int> {
  static int get(cJSON *v) {
    if (!cJSON_IsNumber(v)) fail("expected int");
    return v->valueint;
  }
};

template <>
struct FromJson<long long> {
  static long long get(cJSON *v) {
    if (!cJSON_IsNumber(v)) fail("expected long");
    return static_cast<long long>(v->valuedouble);
  }
};

template <>
struct FromJson<double> {
  static double get(cJSON *v) {
    if (!cJSON_IsNumber(v)) fail("expected double");
    return v->valuedouble;
  }
};

template <>
struct FromJson<bool> {
  static bool get(cJSON *v) {
    if (!cJSON_IsBool(v)) fail("expected bool");
    return cJSON_IsTrue(v);
  }
};

template <>
struct FromJson<std::string> {
  static std::string get(cJSON *v) {
    if (!cJSON_IsString(v)) fail("expected string");
    return v->valuestring ? v->valuestring : "";
  }
};

template <typename T>
struct FromJson<std::vector<T>> {
  static std::vector<T> get(cJSON *v) {
    if (!cJSON_IsArray(v)) fail("expected array");
    std::vector<T> out;
    int n = cJSON_GetArraySize(v);
    out.reserve(static_cast<size_t>(n));
    for (int i = 0; i < n; i++) {
      out.push_back(FromJson<T>::get(cJSON_GetArrayItem(v, i)));
    }
    return out;
  }
};

/* native -> JSON */
inline cJSON *to_json(int v) { return cJSON_CreateNumber(static_cast<double>(v)); }

inline cJSON *to_json(long long v) {
  char buf[32];
  std::snprintf(buf, sizeof(buf), "%lld", v);
  return cJSON_CreateRaw(buf);
}

inline cJSON *to_json(double v) {
  if (!std::isfinite(v)) return cJSON_CreateNull();
  return cJSON_CreateNumber(v);
}

inline cJSON *to_json(bool v) { return cJSON_CreateBool(v); }

inline cJSON *to_json(const std::string &v) { return cJSON_CreateString(v.c_str()); }

template <typename T>
cJSON *to_json(const std::vector<T> &v) {
  cJSON *arr = cJSON_CreateArray();
  for (const auto &e : v) {
    cJSON_AddItemToArray(arr, to_json(e));
  }
  return arr;
}

struct Timer {
  std::chrono::steady_clock::time_point start;
  void begin() { start = std::chrono::steady_clock::now(); }
  double end() const {
    return std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
  }
};

inline char *finish(cJSON *args, cJSON *result) {
  char *out = cJSON_PrintUnformatted(result);
  if (!out) fail("out of memory");
  cJSON_Delete(result);
  cJSON_Delete(args);
  return out;
}

}  // namespace judger_glue

#endif
