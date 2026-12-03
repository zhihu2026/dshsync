#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_REQUEST 65536
#define MAX_FIELDS 9225
#define MAX_COMPONENT 255
#define MAX_DIRS 4096
#define MAX_DENY 1024

static void fail(const char *reason) {
  fprintf(stderr, "ERR reason=%s\n", reason);
  exit(2);
}

static void fail_counts(const char *reason, uint64_t entries, uint64_t bytes) {
  fprintf(stderr, "ERR reason=%s entries=%llu bytes=%llu\n",
          reason, (unsigned long long)entries, (unsigned long long)bytes);
  exit(2);
}

static int parse_u64(const char *text, uint64_t *value) {
  if (text == NULL || text[0] == '\0') return 0;
  if (text[0] == '0' && text[1] != '\0') return 0;
  uint64_t result = 0;
  for (const char *cursor = text; *cursor != '\0'; cursor++) {
    if (*cursor < '0' || *cursor > '9') return 0;
    uint64_t digit = (uint64_t)(*cursor - '0');
    if (result > (UINT64_MAX - digit) / 10) return 0;
    result = result * 10 + digit;
  }
  *value = result;
  return 1;
}

static int parse_id(const char *text, uint64_t *dev, uint64_t *ino) {
  if (text == NULL) return 0;
  const char *colon = strchr(text, ':');
  if (colon == NULL || colon == text || colon[1] == '\0' || strchr(colon + 1, ':') != NULL) return 0;
  char device[128];
  size_t length = (size_t)(colon - text);
  if (length >= sizeof(device)) return 0;
  memcpy(device, text, length);
  device[length] = '\0';
  return parse_u64(device, dev) && parse_u64(colon + 1, ino);
}

static int valid_component(const char *name) {
  if (name == NULL || name[0] == '\0') return 0;
  if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return 0;
  if (strchr(name, '/') != NULL) return 0;
  if (strlen(name) > MAX_COMPONENT) return 0;
  return 1;
}

static void require_directory(int fd, uint64_t dev, uint64_t ino) {
  struct stat st;
  if (fstat(fd, &st) != 0) fail("approved-directory-unavailable");
  if (!S_ISDIR(st.st_mode)) fail("approved-directory-changed");
  if ((uint64_t)st.st_dev != dev || (uint64_t)st.st_ino != ino) fail("approved-directory-changed");
}

static char *read_request(size_t *length) {
  char *buffer = malloc(MAX_REQUEST + 1);
  if (buffer == NULL) fail("unavailable");
  size_t total = 0;
  while (total < (size_t)MAX_REQUEST + 1) {
    ssize_t got = read(STDIN_FILENO, buffer + total, (size_t)MAX_REQUEST + 1 - total);
    if (got < 0) fail("unavailable");
    if (got == 0) break;
    total += (size_t)got;
  }
  if (total > (size_t)MAX_REQUEST) fail("unavailable");
  if (total == 0 || buffer[total - 1] != '\0') fail("unavailable");
  *length = total;
  return buffer;
}

/* Resolve the approved canonical root through no-follow directory components
 * from the process root. The final descriptor must match the identity captured
 * when the root was approved. */
static int open_approved_anchor(const char *path, uint64_t dev, uint64_t ino) {
  if (path[0] != '/') fail("unavailable");
  int current = open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (current < 0) fail("approved-directory-unavailable");
  const char *cursor = path;
  while (*cursor == '/') cursor++;
  while (*cursor != '\0') {
    const char *slash = strchr(cursor, '/');
    size_t length = slash == NULL ? strlen(cursor) : (size_t)(slash - cursor);
    if (length == 0 || length > MAX_COMPONENT) {
      close(current);
      fail("unavailable");
    }
    char component[MAX_COMPONENT + 1];
    memcpy(component, cursor, length);
    component[length] = '\0';
    if (!valid_component(component)) {
      close(current);
      fail("unavailable");
    }
    int next = openat(current, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (next < 0) {
      close(current);
      fail("approved-directory-unavailable");
    }
    close(current);
    current = next;
    cursor = slash == NULL ? cursor + length : slash + 1;
    if (slash != NULL && *cursor == '\0') {
      close(current);
      fail("unavailable");
    }
  }
  require_directory(current, dev, ino);
  return current;
}

static int open_chain(const char *anchor, uint64_t anchor_dev, uint64_t anchor_ino,
                      const char **names, uint64_t *devs, uint64_t *inos, uint64_t count) {
  int current = open_approved_anchor(anchor, anchor_dev, anchor_ino);
  for (uint64_t i = 0; i < count; i++) {
    if (!valid_component(names[i])) fail("approved-directory-unavailable");
    int next = openat(current, names[i], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (next < 0) fail("approved-directory-changed");
    require_directory(next, devs[i], inos[i]);
    close(current);
    current = next;
  }
  return current;
}

static int trustworthy_mtime(int fd, const struct stat *before) {
  struct stat after;
  return fstat(fd, &after) == 0
    && before->st_size == after.st_size
    && before->st_mode == after.st_mode
    && before->st_nlink == after.st_nlink
    && before->st_mtimespec.tv_sec == after.st_mtimespec.tv_sec
    && before->st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec
    && before->st_ctimespec.tv_sec == after.st_ctimespec.tv_sec
    && before->st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec;
}

static int run_read(const char *fields[], int count, int include_mtime) {
  if (count < 8) fail("unavailable");
  int index = 0;
  const char *anchor = fields[index++];
  uint64_t anchor_dev = 0, anchor_ino = 0;
  if (!parse_id(fields[index++], &anchor_dev, &anchor_ino)) fail("unavailable");
  uint64_t dir_count = 0;
  if (!parse_u64(fields[index++], &dir_count) || dir_count > MAX_DIRS) fail("unavailable");
  uint64_t available = (uint64_t)(count - index);
  if (available < 5 || dir_count > (available - 5) / 2) fail("unavailable");
  const char *dir_names[MAX_DIRS];
  uint64_t dir_dev[MAX_DIRS], dir_ino[MAX_DIRS];
  for (uint64_t i = 0; i < dir_count; i++) {
    dir_names[i] = fields[index++];
    if (!parse_id(fields[index++], &dir_dev[i], &dir_ino[i])) fail("unavailable");
  }
  const char *leaf = fields[index++];
  uint64_t leaf_dev = 0, leaf_ino = 0;
  if (!parse_id(fields[index++], &leaf_dev, &leaf_ino)) fail("unavailable");
  uint64_t file_max = 0, total_max = 0;
  if (!parse_u64(fields[index++], &file_max)) fail("unavailable");
  if (!parse_u64(fields[index++], &total_max)) fail("unavailable");
  uint64_t deny_count = 0;
  if (!parse_u64(fields[index++], &deny_count) || deny_count > MAX_DENY) fail("unavailable");
  if (index > count || (uint64_t)(count - index) != deny_count) fail("unavailable");
  uint64_t deny_dev[MAX_DENY], deny_ino[MAX_DENY];
  for (uint64_t i = 0; i < deny_count; i++) {
    if (!parse_id(fields[index++], &deny_dev[i], &deny_ino[i])) fail("unavailable");
  }

  int current = open_chain(anchor, anchor_dev, anchor_ino, dir_names, dir_dev, dir_ino, dir_count);
  if (!valid_component(leaf)) fail("approved-object-mismatch");
  int file = openat(current, leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (file < 0) fail("approved-object-mismatch");
  struct stat st;
  if (fstat(file, &st) != 0) fail("approved-object-mismatch");
  if (!S_ISREG(st.st_mode)) fail("not-regular-file");
  if ((uint64_t)st.st_dev != leaf_dev || (uint64_t)st.st_ino != leaf_ino) fail("approved-object-mismatch");
  for (uint64_t i = 0; i < deny_count; i++) {
    if (deny_dev[i] == (uint64_t)st.st_dev && deny_ino[i] == (uint64_t)st.st_ino) fail("private-profile");
  }
  if (st.st_nlink > 1) fail("hardlink-unverified");
  if ((uint64_t)st.st_size > file_max) fail("file-too-large");
  if ((uint64_t)st.st_size > total_max) fail("total-too-large");

  if (st.st_size > 0) {
    unsigned char *payload = malloc((size_t)st.st_size);
    if (payload == NULL) fail("read-failed");
    uint64_t total = 0;
    while (total < (uint64_t)st.st_size) {
      ssize_t got = read(file, payload + total, (size_t)((uint64_t)st.st_size - total));
      if (got < 0) fail("read-failed");
      if (got == 0) break;
      total += (uint64_t)got;
    }
    if (total != (uint64_t)st.st_size) fail("read-failed");
    if (fwrite(payload, 1, (size_t)total, stdout) != (size_t)total) fail("read-failed");
    free(payload);
  }
  fflush(stdout);
  fprintf(stderr, "OK mode=%o size=%llu", (unsigned)(st.st_mode & 07777), (unsigned long long)st.st_size);
  if (include_mtime && trustworthy_mtime(file, &st)) {
    fprintf(stderr, " mtime_sec=%lld mtime_nsec=%ld",
            (long long)st.st_mtimespec.tv_sec, st.st_mtimespec.tv_nsec);
  }
  fputc('\n', stderr);
  close(file);
  close(current);
  return 0;
}

static int run_list(const char *fields[], int count) {
  if (count < 6) fail("unavailable");
  int index = 1;
  const char *anchor = fields[index++];
  uint64_t anchor_dev = 0, anchor_ino = 0;
  if (!parse_id(fields[index++], &anchor_dev, &anchor_ino)) fail("unavailable");
  uint64_t dir_count = 0;
  if (!parse_u64(fields[index++], &dir_count) || dir_count > MAX_DIRS) fail("unavailable");
  uint64_t available = (uint64_t)(count - index);
  if (available < 2 || dir_count > (available - 2) / 2) fail("unavailable");
  const char *dir_names[MAX_DIRS];
  uint64_t dir_dev[MAX_DIRS], dir_ino[MAX_DIRS];
  for (uint64_t i = 0; i < dir_count; i++) {
    dir_names[i] = fields[index++];
    if (!parse_id(fields[index++], &dir_dev[i], &dir_ino[i])) fail("unavailable");
  }
  uint64_t max_entries = 0, max_bytes = 0;
  if (!parse_u64(fields[index++], &max_entries)) fail("unavailable");
  if (!parse_u64(fields[index++], &max_bytes)) fail("unavailable");
  if (index != count) fail("unavailable");
  if (max_bytes > MAX_REQUEST) fail("unavailable");

  int current = open_chain(anchor, anchor_dev, anchor_ino, dir_names, dir_dev, dir_ino, dir_count);
  DIR *directory = fdopendir(current);
  if (directory == NULL) {
    close(current);
    fail("approved-directory-unavailable");
  }

  char *buffer = malloc(max_bytes + 1);
  if (buffer == NULL) {
    closedir(directory);
    fail("unavailable");
  }
  uint64_t entries = 0;
  uint64_t bytes = 0;
  while (1) {
    errno = 0;
    struct dirent *entry = readdir(directory);
    if (entry == NULL) {
      if (errno != 0) {
        closedir(directory);
        fail("approved-directory-unavailable");
      }
      break;
    }
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    size_t name_length = strlen(entry->d_name);
    if (entries >= max_entries) {
      closedir(directory);
      fail("work-limit");
    }
    if (bytes + name_length + 1 > max_bytes) {
      closedir(directory);
      fail_counts("name-bytes-limit", entries + 1, bytes);
    }
    memcpy(buffer + bytes, entry->d_name, name_length);
    bytes += name_length;
    buffer[bytes++] = '\0';
    entries++;
  }
  closedir(directory);
  if (entries > 0) fwrite(buffer, 1, (size_t)bytes, stdout);
  fflush(stdout);
  fprintf(stderr, "OK entries=%llu bytes=%llu\n", (unsigned long long)entries, (unsigned long long)bytes);
  free(buffer);
  return 0;
}

int main(void) {
  size_t length = 0;
  char *request = read_request(&length);
  const char *fields[MAX_FIELDS];
  int count = 0;
  size_t position = 0;
  while (position < length) {
    if (count >= MAX_FIELDS) fail("unavailable");
    const char *field = request + position;
    const char *nul = memchr(field, '\0', length - position);
    if (nul == NULL) fail("unavailable");
    fields[count++] = field;
    position += (size_t)(nul - field) + 1;
  }
  if (count == 0) fail("unavailable");
  int include_mtime = strcmp(fields[0], "read-mtime") == 0;
  int result = strcmp(fields[0], "list") == 0
    ? run_list(fields, count) : run_read(fields + include_mtime, count - include_mtime, include_mtime);
  free(request);
  return result;
}
