/* Tiny bridge so the Rust runner does not have to mirror libffi's ffi_cif
 * layout or call convention. */
#include <ffi.h>

void oj_ffi_call(void *fn, void *rvalue, void **avalue,
                 unsigned nargs, ffi_type *rtype, ffi_type **atypes) {
  ffi_cif cif;
  ffi_prep_cif(&cif, FFI_DEFAULT_ABI, nargs, rtype, atypes);
  ffi_call(&cif, FFI_FN(fn), rvalue, avalue);
}
