#define _POSIX_C_SOURCE 200809L
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"

typedef char *(*judger_solve_fn)(const char *args_json, double *elapsed_sec);

static void fail(const char *msg) {
  fprintf(stderr, "runner: %s\n", msg);
  exit(1);
}

static char *read_stdin(void) {
  size_t cap = 65536, len = 0;
  char *buf = malloc(cap);
  if (!buf) fail("out of memory");
  for (;;) {
    if (len + 1 >= cap) {
      cap *= 2;
      buf = realloc(buf, cap);
      if (!buf) fail("out of memory");
    }
    size_t r = fread(buf + len, 1, cap - len - 1, stdin);
    if (r == 0) break;
    len += r;
  }
  buf[len] = '\0';
  return buf;
}

int main(int argc, char **argv) {
  if (argc < 2) fail("usage: runner <user-library>");

  char *input = read_stdin();

  void *handle = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (!handle) fail(dlerror());

  judger_solve_fn solve = (judger_solve_fn)dlsym(handle, "judger_solve");
  if (!solve) fail(dlerror());

  double elapsed = 0;
  char *result_json = solve(input, &elapsed);
  if (!result_json) fail("entry returned null");

  cJSON *result = cJSON_Parse(result_json);
  if (!result) fail("entry returned invalid JSON");

  cJSON *envelope = cJSON_CreateObject();
  if (!envelope) fail("out of memory");
  cJSON_AddItemToObject(envelope, "result", result);
  cJSON_AddNumberToObject(envelope, "time", elapsed);

  char *out = cJSON_PrintUnformatted(envelope);
  if (!out) fail("out of memory");
  fputs(out, stdout);
  fputc('\n', stdout);
  fflush(stdout);

  cJSON_free(out);
  cJSON_Delete(envelope);
  free(result_json);
  dlclose(handle);
  free(input);
  return 0;
}
