#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_REQUEST 65536
#define MAX_FIELDS 8192
#define MAX_COMPONENT 255
#define MAX_DIRS 4096
#define MAX_DENY 1024

static void fail(const char *reason) {
  fprintf(stderr, "ERR reason=%s\n", reason);
  exit(2);
}

static int parse_id(const char *text, uint64_t *dev, uint64_t *ino) {
  if (text == NULL || text[0] == '\0') return 0;
  char copy[128];
  if (strlen(text) >= sizeof(copy)) return 0;
  strcpy(copy, text);
  char *colon = strchr(copy, ':');
  if (colon == NULL) return 0;
  *colon = '\0';
  char *end = NULL;
  *dev = strtoull(copy, &end, 10);
  if (end == NULL || *end != '\0') return 0;
  *ino = strtoull(colon + 1, &end, 10);
  return end != NULL && *end == '\0';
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
  while (total < MAX_REQUEST) {
    ssize_t got = read(STDIN_FILENO, buffer + total, MAX_REQUEST - total);
    if (got < 0) fail("unavailable");
    if (got == 0) break;
    total += (size_t)got;
  }
  if (total >= MAX_REQUEST) fail("unavailable");
  buffer[total] = '\0';
  *length = total;
  return buffer;
}

int main(void) {
  size_t length = 0;
  char *request = read_request(&length);
  const char *fields[MAX_FIELDS];
  int count = 0;
  const char *cursor = request;
  while ((size_t)(cursor - request) < length && count < MAX_FIELDS) {
    fields[count++] = cursor;
    cursor += strlen(cursor) + 1;
  }
  if (count < 4) fail("unavailable");

  int index = 0;
  const char *anchor = fields[index++];
  uint64_t anchor_dev = 0, anchor_ino = 0;
  if (!parse_id(fields[index++], &anchor_dev, &anchor_ino)) fail("unavailable");
  if (anchor[0] != '/') fail("unavailable");

  char *end = NULL;
  unsigned long dir_count = strtoul(fields[index++], &end, 10);
  if (end == NULL || *end != '\0' || dir_count > MAX_DIRS) fail("unavailable");
  if ((size_t)count < (size_t)index + dir_count * 2 + 4) fail("unavailable");

  const char *dir_names[MAX_DIRS];
  uint64_t dir_dev[MAX_DIRS], dir_ino[MAX_DIRS];
  for (unsigned long i = 0; i < dir_count; i++) {
    dir_names[i] = fields[index++];
    if (!parse_id(fields[index++], &dir_dev[i], &dir_ino[i])) fail("unavailable");
  }
  const char *leaf = fields[index++];
  uint64_t leaf_dev = 0, leaf_ino = 0;
  if (!parse_id(fields[index++], &leaf_dev, &leaf_ino)) fail("unavailable");
  uint64_t max_bytes = strtoull(fields[index++], &end, 10);
  if (end == NULL || *end != '\0' || max_bytes == 0) fail("unavailable");
  unsigned long deny_count = strtoul(fields[index++], &end, 10);
  if (end == NULL || *end != '\0' || deny_count > MAX_DENY) fail("unavailable");
  if ((size_t)count != (size_t)index + deny_count) fail("unavailable");
  uint64_t deny_dev[MAX_DENY], deny_ino[MAX_DENY];
  for (unsigned long i = 0; i < deny_count; i++) {
    if (!parse_id(fields[index++], &deny_dev[i], &deny_ino[i])) fail("unavailable");
  }

  int current = open(anchor, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (current < 0) fail("approved-directory-unavailable");
  require_directory(current, anchor_dev, anchor_ino);

  for (unsigned long i = 0; i < dir_count; i++) {
    if (!valid_component(dir_names[i])) fail("approved-directory-unavailable");
    int next = openat(current, dir_names[i], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (next < 0) fail("approved-directory-changed");
    require_directory(next, dir_dev[i], dir_ino[i]);
    close(current);
    current = next;
  }

  if (!valid_component(leaf)) fail("approved-object-mismatch");
  int file = openat(current, leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (file < 0) fail("approved-object-mismatch");
  struct stat st;
  if (fstat(file, &st) != 0) fail("approved-object-mismatch");
  if (!S_ISREG(st.st_mode)) fail("not-regular-file");
  if ((uint64_t)st.st_dev != leaf_dev || (uint64_t)st.st_ino != leaf_ino) fail("approved-object-mismatch");
  for (unsigned long i = 0; i < deny_count; i++) {
    if (deny_dev[i] == (uint64_t)st.st_dev && deny_ino[i] == (uint64_t)st.st_ino) fail("private-profile");
  }
  if (st.st_nlink > 1) fail("hardlink-unverified");
  if ((uint64_t)st.st_size > max_bytes) fail("file-too-large");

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
  fprintf(stderr, "OK mode=%o size=%llu\n", (unsigned)(st.st_mode & 07777), (unsigned long long)st.st_size);
  close(file);
  close(current);
  close(STDIN_FILENO);
  free(request);
  return 0;
}
