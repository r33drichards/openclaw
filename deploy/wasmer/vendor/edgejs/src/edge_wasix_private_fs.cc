// Guest-only, single-owner permissions for a fresh, unmounted WASIX directory.
// WASIX filestat has no permission field. Never infer host permissions from a
// successful mkdir/chmod. Keep metadata only for nodes we created ourselves.
// This protects ordinary filesystem operations, not against guest code calling
// raw WASIX imports. Only use in an isolated instance with trusted guest code.
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <cerrno>
#include <cstdarg>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

extern "C" {
int __real_open(const char*, int, ...);
int __real_close(int);
int __real_mkdir(const char*, mode_t);
char* __real_mkdtemp(char*);
int __real_mkstemp(char*);
int __real_rename(const char*, const char*);
int __real_unlink(const char*);
int __real_rmdir(const char*);
int __real_remove(const char*);
int __real_stat(const char*, struct stat*);
int __real_lstat(const char*, struct stat*);
int __real_fstat(int, struct stat*);
int __real_chmod(const char*, mode_t);
int __real_fchmod(int, mode_t);
int __real_access(const char*, int);
int __real_link(const char*, const char*);
int __real_symlink(const char*, const char*);
int __real_fsync(int);
DIR* __real_opendir(const char*);
int __real_scandir(const char*, struct dirent***, int (*)(const struct dirent*),
                   int (*)(const struct dirent**, const struct dirent**));
}

namespace {
constexpr char kRoot[] = "/edge-private";
// A descriptor continues to refer to its node across rename, unlink and name
// reuse. Wasmer can reuse the same inode number when a path is recreated.
struct GuestInode {
  mode_t mode;
  ino_t number;
};
using Node = std::shared_ptr<GuestInode>;
struct State {
  std::recursive_mutex lock;
  std::map<std::string, Node> entries;
  std::map<int, Node> descriptors;
  ino_t next_inode = 1;

  Node Allocate(mode_t mode) {
    return std::make_shared<GuestInode>(GuestInode{mode & 0700u, next_inode++});
  }
};
State* state = nullptr;

int Fail(int code) {
  errno = code;
  return -1;
}

bool Private(const std::string& path) {
  return path == kRoot || path.starts_with("/edge-private/");
}

// Resolve relative paths and dot components without following symbolic links.
// The guest namespace cannot contain symlinks. Never let a path containing
// ".." leave it, or skip the search check on a parent.
struct Path {
  std::string name;
  bool owned = false;
  Node node;
  Node parent;
  int error = 0;

  explicit Path(const char* path) {
    if (!path || !*path) return;
    std::string raw;
    if (*path != '/') {
      char cwd[PATH_MAX];
      if (!getcwd(cwd, sizeof cwd)) {
        error = errno;
        return;
      }
      raw = cwd;
      raw += '/';
    }
    raw += path;
    size_t pos = 0;
    while ((pos = raw.find_first_not_of('/', pos)) != std::string::npos) {
      const auto end = raw.find('/', pos);
      const auto part = raw.substr(pos, end - pos);
      pos = end;
      if (owned) {
        if (!node || !(node->mode & S_IXUSR)) {
          error = node ? EACCES : ENOENT;
          return;
        }
        if (part == "..") {
          error = EACCES;
          return;
        }
      }
      if (part == ".") continue;
      if (part == "..") {
        if (!name.empty()) name.erase(name.rfind('/'));
        continue;
      }
      name += "/";
      name += part;
      owned = Private(name);
      if (owned) {
        parent = node;
        auto it = state->entries.find(name);
        node = it == state->entries.end() ? nullptr : it->second;
      }
    }
  }

  int Check(mode_t need = 0) const {
    if (error) return Fail(error);
    if (!owned) return 0;
    if (!node) return Fail(ENOENT);
    return (node->mode & need) == need ? 0 : Fail(EACCES);
  }

  int ModifyParent() const {
    if (error) return Fail(error);
    if (!owned) return 0;
    if (!parent) return Fail(EBUSY);
    return parent->mode & S_IWUSR ? 0 : Fail(EACCES);
  }

  Node Create(mode_t mode) const {
    // Creation defaults never grant any access to other users.
    auto value = state->Allocate(mode);
    state->entries[name] = value;
    return value;
  }
};

int SetMode(const Node& node, mode_t mode) {
  if (!node || (mode & 07000)) return Fail(ENOTSUP);
  // Single-owner guest. Preserve an explicit mode (e.g. executable shims
  // use 0755), but the caller always falls into the owner permission class.
  node->mode = mode & 0777;
  return 0;
}

void SetStat(struct stat* st, const Node& node) {
  st->st_mode = (st->st_mode & S_IFMT) | node->mode;
  // A private mount has its own identities. Wasmer's path-derived ino can
  // otherwise identify two live files after rename followed by name reuse.
  st->st_dev = 1;
  st->st_ino = node->number;
}

// On Wasmer 7.6 a rename over an open destination can report success while
// the destination still reads the old bytes. Serialize the replacement with
// all other private operations. Keep the old file until the new name exists.
int ReplaceFile(const char* from, const char* to) {
  struct stat src, dst;
  if (__real_lstat(from, &src) || __real_lstat(to, &dst)) return -1;
  if (!S_ISREG(src.st_mode) || !S_ISREG(dst.st_mode)) return Fail(ENOTSUP);
  char scratch[] = "/edge-private/.replace-XXXXXX";
  if (!__real_mkdtemp(scratch)) return -1;
  // libc's mkdtemp can call our wrapped mkdir. The temporary directory
  // belongs to the replacement operation, never to the guest namespace.
  state->entries.erase(scratch);
  std::string previous = std::string(scratch) + "/previous";
  if (__real_rename(to, previous.c_str())) {
    const int error = errno;
    __real_rmdir(scratch);
    return Fail(error);
  }
  if (__real_rename(from, to)) {
    const int error = errno;
    if (__real_rename(previous.c_str(), to)) return Fail(EIO);
    __real_rmdir(scratch);
    return Fail(error);
  }
  __real_unlink(previous.c_str());
  __real_rmdir(scratch);
  return 0;
}
}  // namespace

bool EdgeInitPrivateFs() {
  const char* option = getenv("EDGE_WASIX_PRIVATE_FS");
  if (option && strcmp(option, "child") == 0) {
    // A new process has its own handle table. It must neither recreate
    // nor adopt another process's /edge-private entries. An empty registry
    // makes the parent's tree unavailable to ordinary filesystem calls.
    state = new State();
    return true;
  }
  if (!option || strcmp(option, "1") != 0) return true;
  // Refuse to adopt any existing directory, including a preopened volume.
  if (__real_mkdir(kRoot, 0700) != 0) return false;
  // Wrappers can run during process teardown, including after static destructors.
  state = new State();
  state->entries.emplace(kRoot, state->Allocate(0700));
  return true;
}

extern "C" {
int __wrap_open(const char* path, int flags, ...) {
  mode_t mode = 0;
  if (flags & O_CREAT) {
    va_list args;
    va_start(args, flags);
    mode = va_arg(args, mode_t);
    va_end(args);
  }
  if (!state) return __real_open(path, flags, mode);
  std::lock_guard guard(state->lock);
  const Path p(path);
  if (p.error) return Fail(p.error);
  if (!p.owned) return __real_open(path, flags, mode);
  if (p.node && (flags & O_CREAT) && (flags & O_EXCL)) return Fail(EEXIST);
  if (!p.node && (flags & O_CREAT)) {
    if (p.ModifyParent()) return -1;
    // Never adopt an untracked object even when O_EXCL was not requested.
    flags |= O_EXCL;
  } else {
    const int access = flags & O_ACCMODE;
    mode_t need = (access == O_RDONLY || access == O_RDWR) ? S_IRUSR : 0;
    if (access == O_WRONLY || access == O_RDWR || (flags & O_TRUNC)) need |= S_IWUSR;
    if (p.Check(need)) return -1;
  }
  int fd = __real_open(path, flags | O_NOFOLLOW, mode);
  if (fd >= 0) state->descriptors[fd] = p.node ? p.node : p.Create(mode);
  return fd;
}

int __wrap_close(int fd) {
  if (!state) return __real_close(fd);
  std::lock_guard guard(state->lock);
  state->descriptors.erase(fd);
  return __real_close(fd);
}

int __wrap_mkdir(const char* path, mode_t mode) {
  if (!state) return __real_mkdir(path, mode);
  std::lock_guard guard(state->lock);
  const Path p(path);
  if (p.error) return Fail(p.error);
  if (p.node) return Fail(EEXIST);
  if (p.ModifyParent()) return -1;
  int r = __real_mkdir(path, mode);
  if (!r && p.owned) p.Create(mode);
  return r;
}

char* __wrap_mkdtemp(char* path) {
  if (!state) return __real_mkdtemp(path);
  std::lock_guard guard(state->lock);
  const Path p(path);
  if (p.ModifyParent()) return nullptr;
  auto* result = __real_mkdtemp(path);
  if (result && p.owned) Path(result).Create(0700);
  return result;
}

int __wrap_mkstemp(char* path) {
  if (!state) return __real_mkstemp(path);
  std::lock_guard guard(state->lock);
  const Path p(path);
  if (p.ModifyParent()) return -1;
  int fd = __real_mkstemp(path);
  if (fd >= 0 && p.owned) state->descriptors[fd] = Path(path).Create(0600);
  return fd;
}

int __wrap_rename(const char* from, const char* to) {
  if (!state) return __real_rename(from, to);
  std::lock_guard guard(state->lock);
  const Path a(from), b(to);
  if (a.Check() || a.ModifyParent() || b.ModifyParent()) return -1;
  if (a.owned != b.owned) return Fail(EXDEV);
  if (!a.owned) return __real_rename(from, to);
  if (a.name == b.name) return 0;
  if (b.name.starts_with(a.name + "/")) return Fail(EINVAL);
  if (b.node ? ReplaceFile(from, to) : __real_rename(from, to)) return -1;
  std::vector<std::pair<std::string, Node>> moved;
  const auto prefix = a.name + "/";
  for (auto it = state->entries.lower_bound(prefix);
       it != state->entries.end() && it->first.starts_with(prefix);) {
    moved.emplace_back(b.name + it->first.substr(a.name.size()), it->second);
    it = state->entries.erase(it);
  }
  state->entries.erase(a.name);
  state->entries[b.name] = a.node;
  for (auto& item : moved) state->entries.insert(std::move(item));
  return 0;
}

static int Remove(const char* path, int (*fn)(const char*)) {
  if (!state) return fn(path);
  std::lock_guard guard(state->lock);
  const Path p(path);
  if (p.Check() || p.ModifyParent()) return -1;
  int r = fn(path);
  if (!r && p.owned) state->entries.erase(p.name);
  return r;
}

int __wrap_rmdir(const char* path) { return Remove(path, __real_rmdir); }
int __wrap_unlink(const char* path) { return Remove(path, __real_unlink); }
int __wrap_remove(const char* path) { return Remove(path, __real_remove); }

static int Stat(const char* path, struct stat* st, int (*fn)(const char*, struct stat*)) {
  if (!state) return fn(path, st);
  std::lock_guard guard(state->lock);
  const Path p(path);
  if (p.Check()) return -1;
  int r = fn(path, st);
  if (!r && p.owned) SetStat(st, p.node);
  return r;
}

int __wrap_stat(const char* path, struct stat* st) { return Stat(path, st, __real_stat); }
int __wrap_lstat(const char* path, struct stat* st) { return Stat(path, st, __real_lstat); }

int __wrap_fstat(int fd, struct stat* st) {
  if (!state) return __real_fstat(fd, st);
  std::lock_guard guard(state->lock);
  int r = __real_fstat(fd, st);
  auto it = state->descriptors.find(fd);
  if (!r && it != state->descriptors.end()) SetStat(st, it->second);
  return r;
}

int __wrap_chmod(const char* path, mode_t mode) {
  if (!state) return __real_chmod(path, mode);
  std::lock_guard guard(state->lock);
  const Path p(path);
  if (p.Check()) return -1;
  return SetMode(p.node, mode);
}

int __wrap_fchmod(int fd, mode_t mode) {
  if (!state) return __real_fchmod(fd, mode);
  std::lock_guard guard(state->lock);
  auto it = state->descriptors.find(fd);
  return it == state->descriptors.end() ? Fail(ENOTSUP) : SetMode(it->second, mode);
}

int __wrap_access(const char* path, int mode) {
  if (!state) return __real_access(path, mode);
  std::lock_guard guard(state->lock);
  const Path p(path);
  if (p.Check((mode & 7) << 6)) return -1;
  return p.owned ? 0 : __real_access(path, mode);
}

int __wrap_link(const char* from, const char* to) {
  // Wasmer's link creates inconsistent descriptor and path link counts.
  return state ? Fail(ENOTSUP) : __real_link(from, to);
}

int __wrap_symlink(const char* from, const char* to) {
  return state ? Fail(ENOTSUP) : __real_symlink(from, to);
}

int __wrap_fsync(int fd) {
  int rc = __real_fsync(fd);
  if (state && rc && errno == EISDIR) return Fail(ENOTSUP);
  return rc;
}

DIR* __wrap_opendir(const char* path) {
  if (!state) return __real_opendir(path);
  std::lock_guard guard(state->lock);
  if (Path(path).Check(S_IRUSR)) return nullptr;
  return __real_opendir(path);
}

int __wrap_scandir(const char* path, struct dirent*** entries,
                   int (*filter)(const struct dirent*),
                   int (*sort)(const struct dirent**, const struct dirent**)) {
  if (!state) return __real_scandir(path, entries, filter, sort);
  std::lock_guard guard(state->lock);
  if (Path(path).Check(S_IRUSR)) return -1;
  return __real_scandir(path, entries, filter, sort);
}
}  // extern "C"
