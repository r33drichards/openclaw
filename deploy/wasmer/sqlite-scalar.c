#include "sqlite3.h"
#include <stdint.h>

__attribute__((import_module("openclaw"), import_name("scalar")))
extern int scalar(void *, sqlite3_context *, int, sqlite3_value **);
__attribute__((import_module("openclaw"), import_name("releaseScalar")))
extern void release_scalar(void *);

static void invoke(sqlite3_context *context, int argc, sqlite3_value **argv) {
  if (scalar(sqlite3_user_data(context), context, argc, argv)) {
    sqlite3_result_error(context, "JavaScript SQLite function failed", -1);
  }
}

int register_scalar(sqlite3 *db, const char *name, int arity, int deterministic,
                    int direct_only, int id) {
  int flags = SQLITE_UTF8;
  if (deterministic) flags |= SQLITE_DETERMINISTIC;
  if (direct_only) flags |= SQLITE_DIRECTONLY;
  // SQLite releases the callback on failure, replacement or connection close.
  return sqlite3_create_function_v2(db, name, arity, flags, (void *)(intptr_t)id,
                                    invoke, 0, 0, release_scalar);
}
