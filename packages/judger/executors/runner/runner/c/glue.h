#ifndef JUDGER_C_GLUE_H
#define JUDGER_C_GLUE_H

/* Shared helpers for the generated C entry (compiled into the user library). */

#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#include <math.h>
#include <time.h>

#include "cJSON.h"

static void __j_fail(const char *msg) {
  fprintf(stderr, "runner: %s\n", msg);
  exit(1);
}

static cJSON *__j_parse_args(const char *json, int expected) {
  cJSON *args = cJSON_Parse(json);
  if (!args || !cJSON_IsArray(args)) __j_fail("expected JSON array of arguments");
  if (cJSON_GetArraySize(args) != expected) __j_fail("wrong number of arguments");
  return args;
}

static cJSON *__j_arg(cJSON *args, int idx) {
  cJSON *v = cJSON_GetArrayItem(args, idx);
  if (!v) __j_fail("missing argument");
  return v;
}

static int __j_int(cJSON *v) {
  if (!cJSON_IsNumber(v)) __j_fail("expected int");
  return v->valueint;
}

static long long __j_long(cJSON *v) {
  if (!cJSON_IsNumber(v)) __j_fail("expected long");
  return (long long)v->valuedouble;
}

static double __j_double(cJSON *v) {
  if (!cJSON_IsNumber(v)) __j_fail("expected double");
  return v->valuedouble;
}

static bool __j_bool(cJSON *v) {
  if (!cJSON_IsBool(v)) __j_fail("expected bool");
  return cJSON_IsTrue(v);
}

static const char *__j_str(cJSON *v) {
  if (!cJSON_IsString(v)) __j_fail("expected string");
  return v->valuestring ? v->valuestring : "";
}

static int *__j_int_arr(cJSON *v, int *size) {
  if (!cJSON_IsArray(v)) __j_fail("expected int[]");
  int n = cJSON_GetArraySize(v);
  int *r = (int *)malloc((size_t)(n ? n : 1) * sizeof(int));
  if (!r) __j_fail("out of memory");
  for (int i = 0; i < n; i++) r[i] = __j_int(cJSON_GetArrayItem(v, i));
  *size = n;
  return r;
}

static long long *__j_long_arr(cJSON *v, int *size) {
  if (!cJSON_IsArray(v)) __j_fail("expected long[]");
  int n = cJSON_GetArraySize(v);
  long long *r = (long long *)malloc((size_t)(n ? n : 1) * sizeof(long long));
  if (!r) __j_fail("out of memory");
  for (int i = 0; i < n; i++) r[i] = __j_long(cJSON_GetArrayItem(v, i));
  *size = n;
  return r;
}

static double *__j_double_arr(cJSON *v, int *size) {
  if (!cJSON_IsArray(v)) __j_fail("expected double[]");
  int n = cJSON_GetArraySize(v);
  double *r = (double *)malloc((size_t)(n ? n : 1) * sizeof(double));
  if (!r) __j_fail("out of memory");
  for (int i = 0; i < n; i++) r[i] = __j_double(cJSON_GetArrayItem(v, i));
  *size = n;
  return r;
}

static bool *__j_bool_arr(cJSON *v, int *size) {
  if (!cJSON_IsArray(v)) __j_fail("expected bool[]");
  int n = cJSON_GetArraySize(v);
  bool *r = (bool *)malloc((size_t)(n ? n : 1) * sizeof(bool));
  if (!r) __j_fail("out of memory");
  for (int i = 0; i < n; i++) r[i] = __j_bool(cJSON_GetArrayItem(v, i));
  *size = n;
  return r;
}

static const char **__j_str_arr(cJSON *v, int *size) {
  if (!cJSON_IsArray(v)) __j_fail("expected string[]");
  int n = cJSON_GetArraySize(v);
  const char **r = (const char **)malloc((size_t)(n ? n : 1) * sizeof(const char *));
  if (!r) __j_fail("out of memory");
  for (int i = 0; i < n; i++) r[i] = __j_str(cJSON_GetArrayItem(v, i));
  *size = n;
  return r;
}

typedef struct {
  struct timespec start;
} __j_timer;

static void __j_timer_start(__j_timer *t) {
  clock_gettime(CLOCK_MONOTONIC, &t->start);
}

static double __j_timer_stop(__j_timer *t) {
  struct timespec end;
  clock_gettime(CLOCK_MONOTONIC, &end);
  return (double)(end.tv_sec - t->start.tv_sec) + (double)(end.tv_nsec - t->start.tv_nsec) / 1e9;
}

static cJSON *__j_num_long(long long v) {
  char buf[32];
  snprintf(buf, sizeof(buf), "%lld", v);
  return cJSON_CreateRaw(buf);
}

static cJSON *__j_num_double(double v) {
  if (!isfinite(v)) return cJSON_CreateNull();
  return cJSON_CreateNumber(v);
}

static cJSON *__j_string(const char *s) {
  if (!s) return cJSON_CreateNull();
  return cJSON_CreateString(s);
}

static char *__j_finish(cJSON *args, cJSON *result) {
  char *out = cJSON_PrintUnformatted(result);
  if (!out) __j_fail("out of memory");
  cJSON_Delete(result);
  cJSON_Delete(args);
  return out;
}

#endif
