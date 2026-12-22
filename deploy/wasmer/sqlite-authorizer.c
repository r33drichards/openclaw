#include "sqlite3.h"

__attribute__((import_module("openclaw"), import_name("authorize")))
extern int authorize(void *, int, const char *, const char *, const char *,
                     const char *);

int set_authorizer(sqlite3 *db, int enabled) {
  return sqlite3_set_authorizer(db, enabled ? authorize : 0, db);
}
