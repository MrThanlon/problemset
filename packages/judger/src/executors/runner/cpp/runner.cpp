// C++ function runner.
//
// argv[1] = path of the user shared library (default /box/libuser.so)
// argv[2] = FunctionSignature JSON: {name, params:[{type}], returnType}
// stdin   = positional arguments JSON array
// stdout  = only `START <microseconds>`
// result  = written to /box/__judger_result__
//
// Design: no per-submission code generation. The runner itself is a C++
// program, so it can construct native `std::string` / `std::vector<T>`
// objects. It discovers the user function by reading the ELF dynamic symbol
// table and demangling names with `abi::__cxa_demangle`, matches the signature
// by name + parameter types, and calls the native function through libffi.
// Non-trivial types follow the Itanium C++ ABI: by-value parameters are passed
// by invisible reference (object address), and non-trivial returns use a
// hidden sret pointer as the first argument.

#include <ffi.h>
#include <elf.h>
#include <cxxabi.h>

#include <dlfcn.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <memory>
#include <string>
#include <vector>

#include "cJSON.h"

namespace {

[[noreturn]] void fail(const char *msg) {
  std::fprintf(stderr, "runner: %s\n", msg);
  std::exit(1);
}

// ---- signature model -----------------------------------------------------

struct Ty {
  enum Kind { Int, Long, Double, Bool, String, Array } kind;
  std::shared_ptr<Ty> elem;  // only for Array

  static Ty scalar(Kind k) { return Ty{k, nullptr}; }
  static Ty array(Ty e) { return Ty{Array, std::make_shared<Ty>(e)}; }
};

Ty parseTy(cJSON *j) {
  if (cJSON_IsString(j)) {
    const char *s = j->valuestring;
    if (std::strcmp(s, "int") == 0) return Ty::scalar(Ty::Int);
    if (std::strcmp(s, "long") == 0) return Ty::scalar(Ty::Long);
    if (std::strcmp(s, "double") == 0) return Ty::scalar(Ty::Double);
    if (std::strcmp(s, "bool") == 0) return Ty::scalar(Ty::Bool);
    if (std::strcmp(s, "string") == 0) return Ty::scalar(Ty::String);
    fail("invalid scalar type");
  }
  if (cJSON_IsObject(j)) {
    cJSON *t = cJSON_GetObjectItemCaseSensitive(j, "type");
    if (cJSON_IsString(t) && std::strcmp(t->valuestring, "array") == 0) {
      cJSON *e = cJSON_GetObjectItemCaseSensitive(j, "element");
      if (!e) fail("array type missing element");
      return Ty::array(parseTy(e));
    }
  }
  fail("invalid value type");
}

struct Signature {
  std::string name;
  std::vector<Ty> params;
  Ty ret;
};

Signature parseSignature(cJSON *root) {
  cJSON *n = cJSON_GetObjectItemCaseSensitive(root, "name");
  if (!cJSON_IsString(n)) fail("signature missing name");
  Signature sig;
  sig.name = n->valuestring;
  if (sig.name.empty() ||
      !(std::isalpha((unsigned char)sig.name[0]) || sig.name[0] == '_')) {
    fail("invalid function name");
  }
  for (char c : sig.name) {
    if (!(std::isalnum((unsigned char)c) || c == '_')) fail("invalid function name");
  }
  cJSON *ps = cJSON_GetObjectItemCaseSensitive(root, "params");
  if (!cJSON_IsArray(ps)) fail("signature missing params");
  for (cJSON *p = ps->child; p; p = p->next) {
    cJSON *t = cJSON_GetObjectItemCaseSensitive(p, "type");
    if (!t) fail("param missing type");
    sig.params.push_back(parseTy(t));
  }
  cJSON *rt = cJSON_GetObjectItemCaseSensitive(root, "returnType");
  if (!rt) fail("signature missing returnType");
  sig.ret = parseTy(rt);
  return sig;
}

// Canonical spelling used to compare demangled parameter types.
std::string typeName(const Ty &t) {
  switch (t.kind) {
    case Ty::Int: return "int";
    case Ty::Long: return "long";
    case Ty::Double: return "double";
    case Ty::Bool: return "bool";
    case Ty::String: return "string";
    case Ty::Array: return "array<" + typeName(*t.elem) + ">";
  }
  return "?";
}

std::string trim(const std::string &s) {
  size_t a = s.find_first_not_of(" \t\n\r");
  if (a == std::string::npos) return "";
  size_t b = s.find_last_not_of(" \t\n\r");
  return s.substr(a, b - a + 1);
}

// Normalize a demangled C++ type spelling into the canonical form above.
std::string normalizeType(std::string s) {
  s = trim(s);
  while (s.rfind("const ", 0) == 0) s = trim(s.substr(6));
  while (s.rfind("volatile ", 0) == 0) s = trim(s.substr(9));
  while (!s.empty() && s.back() == '&') s = trim(s.substr(0, s.size() - 1));
  if (s.rfind("std::__cxx11::basic_string", 0) == 0 ||
      s.rfind("std::basic_string", 0) == 0) {
    return "string";
  }
  if (s.rfind("std::vector", 0) == 0) {
    size_t lt = s.find('<');
    if (lt != std::string::npos) {
      // Take only the FIRST template argument (the element type); ignore the
      // allocator argument that libstdc++ includes in demangled names.
      int depth = 0;
      size_t firstComma = std::string::npos;
      for (size_t i = lt + 1; i < s.size(); i++) {
        if (s[i] == '<') depth++;
        else if (s[i] == '>') {
          if (depth == 0) break;
          depth--;
        } else if (s[i] == ',' && depth == 0) {
          firstComma = i;
          break;
        }
      }
      size_t end = (firstComma != std::string::npos)
                       ? firstComma
                       : s.find_last_of('>');
      if (end != std::string::npos && end > lt + 1) {
        return "array<" + normalizeType(s.substr(lt + 1, end - lt - 1)) + ">";
      }
    }
  }
  if (s == "long long" || s == "long") return "long";
  if (s == "unsigned char") return "bool";
  return s;
}

// Split "f(int, std::vector<int>)" into ["int", "std::vector<int>"].
std::vector<std::string> splitParams(const std::string &inside) {
  std::vector<std::string> out;
  int angle = 0, paren = 0;
  size_t start = 0;
  for (size_t i = 0; i < inside.size(); i++) {
    char c = inside[i];
    if (c == '<') angle++;
    else if (c == '>') angle--;
    else if (c == '(') paren++;
    else if (c == ')') paren--;
    else if (c == ',' && angle == 0 && paren == 0) {
      out.push_back(trim(inside.substr(start, i - start)));
      start = i + 1;
    }
  }
  std::string last = trim(inside.substr(start));
  if (!last.empty()) out.push_back(last);
  return out;
}

// ---- ELF symbol discovery -------------------------------------------------

struct Symbol {
  std::string mangled;
  std::string demangled;
};

std::vector<Symbol> listSymbols(const char *path) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) fail("cannot open user library");
  struct stat st;
  if (fstat(fd, &st) != 0) fail("cannot stat user library");
  void *map = mmap(nullptr, st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
  if (map == MAP_FAILED) fail("cannot mmap user library");
  close(fd);

  auto *buf = static_cast<unsigned char *>(map);
  auto *eh = reinterpret_cast<Elf64_Ehdr *>(buf);
  if (std::memcmp(eh->e_ident, ELFMAG, SELFMAG) != 0 ||
      eh->e_ident[EI_CLASS] != ELFCLASS64) {
    fail("user library is not a 64-bit ELF");
  }
  auto *shdrs = reinterpret_cast<Elf64_Shdr *>(buf + eh->e_shoff);
  auto *shstr = &shdrs[eh->e_shstrndx];
  const char *shstrtab = reinterpret_cast<const char *>(buf + shstr->sh_offset);

  Elf64_Shdr *dynsym = nullptr, *dynstr = nullptr;
  for (int i = 0; i < eh->e_shnum; i++) {
    const char *name = shstrtab + shdrs[i].sh_name;
    if (std::strcmp(name, ".dynsym") == 0) dynsym = &shdrs[i];
  }
  if (!dynsym) fail("user library has no .dynsym");
  dynstr = &shdrs[dynsym->sh_link];
  const char *strtab = reinterpret_cast<const char *>(buf + dynstr->sh_offset);
  auto *syms = reinterpret_cast<Elf64_Sym *>(buf + dynsym->sh_offset);
  size_t n = dynsym->sh_size / sizeof(Elf64_Sym);

  std::vector<Symbol> symbols;
  for (size_t i = 0; i < n; i++) {
    Elf64_Sym &s = syms[i];
    if (ELF64_ST_TYPE(s.st_info) != STT_FUNC) continue;
    if (s.st_shndx == SHN_UNDEF) continue;
    const char *name = strtab + s.st_name;
    if (!name[0]) continue;
    Symbol sym;
    sym.mangled = name;
    int status = 0;
    char *dem = abi::__cxa_demangle(name, nullptr, nullptr, &status);
    sym.demangled = (status == 0 && dem) ? dem : name;
    std::free(dem);
    symbols.push_back(std::move(sym));
  }
  munmap(map, st.st_size);
  return symbols;
}

// Try to match a demangled symbol against the signature. Unmangled
// (extern "C") symbols are accepted only by exact name.
bool matches(const Symbol &sym, const Signature &sig) {
  if (sym.demangled == sym.mangled) {
    return sym.mangled == sig.name;
  }
  std::string d = sym.demangled;
  // Strip qualifiers some compilers append (e.g. "[abi:cxx11]").
  size_t abi = d.find('[');
  if (abi != std::string::npos) d = d.substr(0, abi);
  size_t lp = d.find('(');
  if (lp == std::string::npos) return false;
  size_t rp = d.rfind(')');
  if (rp == std::string::npos || rp < lp) return false;
  std::string fname = trim(d.substr(0, lp));
  size_t scope = fname.rfind("::");
  if (scope != std::string::npos) fname = fname.substr(scope + 2);
  if (fname != sig.name) return false;
  auto params = splitParams(d.substr(lp + 1, rp - lp - 1));
  if (params.size() != sig.params.size()) return false;
  for (size_t i = 0; i < params.size(); i++) {
    if (normalizeType(params[i]) != typeName(sig.params[i])) return false;
  }
  return true;
}

// ---- JSON <-> C++ ---------------------------------------------------------

int jsonInt(cJSON *j) {
  if (!cJSON_IsNumber(j)) fail("expected int argument");
  return (int)j->valuedouble;
}
long long jsonLong(cJSON *j) {
  if (!cJSON_IsNumber(j)) fail("expected long argument");
  return (long long)j->valuedouble;
}
double jsonDouble(cJSON *j) {
  if (!cJSON_IsNumber(j)) fail("expected double argument");
  return j->valuedouble;
}
unsigned char jsonBool(cJSON *j) {
  if (!cJSON_IsBool(j)) fail("expected bool argument");
  return cJSON_IsTrue(j) ? 1 : 0;
}
std::string jsonString(cJSON *j) {
  if (!cJSON_IsString(j)) fail("expected string argument");
  return j->valuestring;
}

template <typename E, typename Conv>
std::shared_ptr<std::vector<E>> makeVector(cJSON *arr, Conv conv) {
  auto v = std::make_shared<std::vector<E>>();
  int n = cJSON_GetArraySize(arr);
  for (int i = 0; i < n; i++) v->push_back(conv(cJSON_GetArrayItem(arr, i)));
  return v;
}

// Build a concrete std::vector object for an array type. Up to two dimensions
// of nesting are supported (matching the documented C++ use cases).
std::shared_ptr<void> buildArray(cJSON *arr, const Ty &ty) {
  if (!cJSON_IsArray(arr)) fail("expected array argument");
  const Ty &elem = *ty.elem;
  if (elem.kind == Ty::Array) {
    const Ty &inner = *elem.elem;
    switch (inner.kind) {
      case Ty::Int:
        return makeVector<std::vector<int>>(arr, [&](cJSON *j) {
          return *makeVector<int>(j, jsonInt);
        });
      case Ty::Long:
        return makeVector<std::vector<long long>>(arr, [&](cJSON *j) {
          return *makeVector<long long>(j, jsonLong);
        });
      case Ty::Double:
        return makeVector<std::vector<double>>(arr, [&](cJSON *j) {
          return *makeVector<double>(j, jsonDouble);
        });
      case Ty::Bool:
        return makeVector<std::vector<unsigned char>>(arr, [&](cJSON *j) {
          return *makeVector<unsigned char>(j, jsonBool);
        });
      case Ty::String:
        return makeVector<std::vector<std::string>>(arr, [&](cJSON *j) {
          return *makeVector<std::string>(j, jsonString);
        });
      case Ty::Array:
        fail("C++ runner supports at most 2 array dimensions");
    }
  }
  switch (elem.kind) {
    case Ty::Int: return makeVector<int>(arr, jsonInt);
    case Ty::Long: return makeVector<long long>(arr, jsonLong);
    case Ty::Double: return makeVector<double>(arr, jsonDouble);
    case Ty::Bool: return makeVector<unsigned char>(arr, jsonBool);
    case Ty::String: return makeVector<std::string>(arr, jsonString);
    case Ty::Array: fail("unreachable");
  }
  fail("unreachable");
}

// ---- return conversion ----------------------------------------------------

cJSON *scalarToJson(const Ty &t, const void *p) {
  switch (t.kind) {
    case Ty::Int: return cJSON_CreateNumber(*(const int *)p);
    case Ty::Long: return cJSON_CreateNumber((double)*(const long long *)p);
    case Ty::Double: return cJSON_CreateNumber(*(const double *)p);
    case Ty::Bool: return cJSON_CreateBool(*(const unsigned char *)p != 0);
    case Ty::String: return cJSON_CreateString(((const std::string *)p)->c_str());
    case Ty::Array: break;
  }
  fail("bad scalar return");
}

cJSON *arrayToJson(const Ty &t, const void *p) {
  const Ty &elem = *t.elem;
  cJSON *out = cJSON_CreateArray();
  if (elem.kind == Ty::Array) {
    const Ty &inner = *elem.elem;
    switch (inner.kind) {
      case Ty::Int: {
        auto &v = *(const std::vector<std::vector<int>> *)p;
        for (auto &row : v) {
          cJSON *a = cJSON_CreateArray();
          for (int x : row) cJSON_AddItemToArray(a, cJSON_CreateNumber(x));
          cJSON_AddItemToArray(out, a);
        }
        return out;
      }
      case Ty::Long: {
        auto &v = *(const std::vector<std::vector<long long>> *)p;
        for (auto &row : v) {
          cJSON *a = cJSON_CreateArray();
          for (long long x : row) cJSON_AddItemToArray(a, cJSON_CreateNumber((double)x));
          cJSON_AddItemToArray(out, a);
        }
        return out;
      }
      case Ty::Double: {
        auto &v = *(const std::vector<std::vector<double>> *)p;
        for (auto &row : v) {
          cJSON *a = cJSON_CreateArray();
          for (double x : row) cJSON_AddItemToArray(a, cJSON_CreateNumber(x));
          cJSON_AddItemToArray(out, a);
        }
        return out;
      }
      case Ty::Bool: {
        auto &v = *(const std::vector<std::vector<unsigned char>> *)p;
        for (auto &row : v) {
          cJSON *a = cJSON_CreateArray();
          for (unsigned char x : row) cJSON_AddItemToArray(a, cJSON_CreateBool(x != 0));
          cJSON_AddItemToArray(out, a);
        }
        return out;
      }
      case Ty::String: {
        auto &v = *(const std::vector<std::vector<std::string>> *)p;
        for (auto &row : v) {
          cJSON *a = cJSON_CreateArray();
          for (auto &x : row) cJSON_AddItemToArray(a, cJSON_CreateString(x.c_str()));
          cJSON_AddItemToArray(out, a);
        }
        return out;
      }
      case Ty::Array: fail("C++ runner supports at most 2 array dimensions");
    }
  }
  switch (elem.kind) {
    case Ty::Int: {
      auto &v = *(const std::vector<int> *)p;
      for (int x : v) cJSON_AddItemToArray(out, cJSON_CreateNumber(x));
      return out;
    }
    case Ty::Long: {
      auto &v = *(const std::vector<long long> *)p;
      for (long long x : v) cJSON_AddItemToArray(out, cJSON_CreateNumber((double)x));
      return out;
    }
    case Ty::Double: {
      auto &v = *(const std::vector<double> *)p;
      for (double x : v) cJSON_AddItemToArray(out, cJSON_CreateNumber(x));
      return out;
    }
    case Ty::Bool: {
      auto &v = *(const std::vector<unsigned char> *)p;
      for (unsigned char x : v) cJSON_AddItemToArray(out, cJSON_CreateBool(x != 0));
      return out;
    }
    case Ty::String: {
      auto &v = *(const std::vector<std::string> *)p;
      for (auto &x : v) cJSON_AddItemToArray(out, cJSON_CreateString(x.c_str()));
      return out;
    }
    case Ty::Array: break;
  }
  fail("unreachable");
}

void destroyReturn(const Ty &t, void *p) {
  switch (t.kind) {
    case Ty::String: ((std::string *)p)->~basic_string(); return;
    case Ty::Array: {
      const Ty &elem = *t.elem;
      if (elem.kind == Ty::Array) {
        const Ty &inner = *elem.elem;
        switch (inner.kind) {
          case Ty::Int: ((std::vector<std::vector<int>> *)p)->~vector(); return;
          case Ty::Long: ((std::vector<std::vector<long long>> *)p)->~vector(); return;
          case Ty::Double: ((std::vector<std::vector<double>> *)p)->~vector(); return;
          case Ty::Bool: ((std::vector<std::vector<unsigned char>> *)p)->~vector(); return;
          case Ty::String: ((std::vector<std::vector<std::string>> *)p)->~vector(); return;
          case Ty::Array: break;
        }
      }
      switch (elem.kind) {
        case Ty::Int: ((std::vector<int> *)p)->~vector(); return;
        case Ty::Long: ((std::vector<long long> *)p)->~vector(); return;
        case Ty::Double: ((std::vector<double> *)p)->~vector(); return;
        case Ty::Bool: ((std::vector<unsigned char> *)p)->~vector(); return;
        case Ty::String: ((std::vector<std::string> *)p)->~vector(); return;
        case Ty::Array: break;
      }
      break;
    }
    default: return;
  }
  fail("unsupported return type");
}

long long nowMicros() {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000000LL + ts.tv_nsec / 1000;
}

}  // namespace

int main(int argc, char **argv) {
  long long started = nowMicros();
  if (argc < 3) fail("usage: runner <lib.so> <signature-json>");

  std::string libPath = argv[1];
  std::string stdinData;
  char buffer[4096];
  size_t got;
  while ((got = std::fread(buffer, 1, sizeof(buffer), stdin)) > 0) {
    stdinData.append(buffer, got);
  }

  cJSON *sigRoot = cJSON_Parse(argv[2]);
  if (!sigRoot) fail("invalid signature JSON");
  cJSON *argsRoot = cJSON_Parse(stdinData.c_str());
  if (!argsRoot || !cJSON_IsArray(argsRoot)) fail("invalid arguments JSON");
  Signature sig = parseSignature(sigRoot);
  int argCount = cJSON_GetArraySize(argsRoot);
  if (argCount != (int)sig.params.size()) fail("argument count mismatch");

  // Discover the native symbol without generating any per-submission code.
  auto symbols = listSymbols(libPath.c_str());
  std::string target;
  for (auto &sym : symbols) {
    if (matches(sym, sig)) { target = sym.mangled; break; }
  }
  if (target.empty()) fail("no matching C++ function symbol found");

  void *handle = dlopen(libPath.c_str(), RTLD_NOW | RTLD_LOCAL);
  if (!handle) fail("cannot load user library");
  void *fn = dlsym(handle, target.c_str());
  if (!fn) fail("cannot resolve user function");

  // Build ffi argument descriptors. All C++ objects are kept alive by shared
  // pointers until after the call; `slots` holds stable pointer variables for
  // by-value non-trivial parameters.
  std::vector<std::shared_ptr<void>> keep;
  std::vector<void *> slots(sig.params.size() + 1, nullptr);
  std::vector<ffi_type *> atypes;
  std::vector<void *> avalues;
  size_t slotIndex = 0;

  for (size_t i = 0; i < sig.params.size(); i++) {
    cJSON *arg = cJSON_GetArrayItem(argsRoot, (int)i);
    const Ty &ty = sig.params[i];
    switch (ty.kind) {
      case Ty::Int: {
        auto p = std::make_shared<int>(jsonInt(arg));
        keep.push_back(p);
        atypes.push_back(&ffi_type_sint32);
        avalues.push_back(p.get());
        break;
      }
      case Ty::Long: {
        auto p = std::make_shared<long long>(jsonLong(arg));
        keep.push_back(p);
        atypes.push_back(&ffi_type_sint64);
        avalues.push_back(p.get());
        break;
      }
      case Ty::Double: {
        auto p = std::make_shared<double>(jsonDouble(arg));
        keep.push_back(p);
        atypes.push_back(&ffi_type_double);
        avalues.push_back(p.get());
        break;
      }
      case Ty::Bool: {
        auto p = std::make_shared<unsigned char>(jsonBool(arg));
        keep.push_back(p);
        atypes.push_back(&ffi_type_uint8);
        avalues.push_back(p.get());
        break;
      }
      case Ty::String: {
        auto p = std::make_shared<std::string>(jsonString(arg));
        keep.push_back(p);
        slots[slotIndex] = p.get();
        avalues.push_back(&slots[slotIndex++]);
        atypes.push_back(&ffi_type_pointer);
        break;
      }
      case Ty::Array: {
        auto p = buildArray(arg, ty);
        keep.push_back(p);
        slots[slotIndex] = p.get();
        avalues.push_back(&slots[slotIndex++]);
        atypes.push_back(&ffi_type_pointer);
        break;
      }
    }
  }

  bool nonTrivialReturn = (sig.ret.kind == Ty::String || sig.ret.kind == Ty::Array);
  alignas(16) unsigned char sret[64] = {};
  if (nonTrivialReturn) {
    // sret pointer is the FIRST argument by Itanium ABI.
    atypes.insert(atypes.begin(), &ffi_type_pointer);
    slots[slotIndex] = sret;
    avalues.insert(avalues.begin(), &slots[slotIndex++]);
  }

  ffi_type *rtype = &ffi_type_void;
  switch (sig.ret.kind) {
    case Ty::Int: rtype = &ffi_type_sint32; break;
    case Ty::Long: rtype = &ffi_type_sint64; break;
    case Ty::Double: rtype = &ffi_type_double; break;
    case Ty::Bool: rtype = &ffi_type_uint8; break;
    case Ty::String:
    case Ty::Array: rtype = &ffi_type_pointer; break;
  }

  ffi_cif cif;
  if (ffi_prep_cif(&cif, FFI_DEFAULT_ABI, (unsigned)atypes.size(), rtype, atypes.data()) != FFI_OK) {
    fail("ffi_prep_cif failed");
  }

  alignas(16) unsigned char rbuf[16] = {};
  std::fprintf(stdout, "START %lld\n", nowMicros() - started);
  std::fflush(stdout);
  ffi_call(&cif, FFI_FN(fn), rbuf, avalues.data());

  cJSON *result = nullptr;
  if (nonTrivialReturn) {
    void *obj = *(void **)rbuf;
    if (!obj) fail("null non-trivial return");
    result = (sig.ret.kind == Ty::String) ? scalarToJson(sig.ret, obj) : arrayToJson(sig.ret, obj);
    destroyReturn(sig.ret, obj);
  } else {
    result = scalarToJson(sig.ret, rbuf);
  }
  char *text = cJSON_PrintUnformatted(result);
  FILE *out = std::fopen("/box/__judger_result__", "w");
  if (!out) fail("cannot write result file");
  std::fwrite(text, 1, std::strlen(text), out);
  std::fclose(out);
  std::free(text);
  cJSON_Delete(result);
  cJSON_Delete(sigRoot);
  cJSON_Delete(argsRoot);
  dlclose(handle);
  return 0;
}
