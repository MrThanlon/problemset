#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <string>

#include "cJSON.h"

using judger_solve_fn = char *(*)(const char *, double *);

static void fail(const char *msg) {
  std::fprintf(stderr, "runner: %s\n", msg);
  std::exit(1);
}

static std::string read_stdin() {
  std::string input;
  char buf[65536];
  size_t n;
  while ((n = std::fread(buf, 1, sizeof(buf), stdin)) > 0) {
    input.append(buf, n);
  }
  return input;
}

int main(int argc, char **argv) {
  if (argc < 2) fail("usage: runner <user-library>");

  std::string input = read_stdin();

  void *handle = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (!handle) fail(dlerror());

  auto solve = reinterpret_cast<judger_solve_fn>(dlsym(handle, "judger_solve"));
  if (!solve) fail(dlerror());

  double elapsed = 0;
  char *result_json = solve(input.c_str(), &elapsed);
  if (!result_json) fail("entry returned null");

  cJSON *result = cJSON_Parse(result_json);
  if (!result) fail("entry returned invalid JSON");

  cJSON *envelope = cJSON_CreateObject();
  if (!envelope) fail("out of memory");
  cJSON_AddItemToObject(envelope, "result", result);
  cJSON_AddNumberToObject(envelope, "time", elapsed);

  char *out = cJSON_PrintUnformatted(envelope);
  if (!out) fail("out of memory");
  std::fputs(out, stdout);
  std::fputc('\n', stdout);
  std::fflush(stdout);

  cJSON_free(out);
  cJSON_Delete(envelope);
  std::free(result_json);
  dlclose(handle);
  return 0;
}
