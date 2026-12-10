// Show Landlock's network rule granularity without sending traffic off-machine.
#define _GNU_SOURCE
#include <errno.h>
#include <linux/landlock.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <arpa/inet.h>
#include <unistd.h>
#include <sys/time.h>

static int ll_create(const struct landlock_ruleset_attr *a, size_t n, uint32_t flags) {
  return syscall(__NR_landlock_create_ruleset, a, n, flags);
}
static int ll_add(int fd, const struct landlock_net_port_attr *a) {
  return syscall(__NR_landlock_add_rule, fd, LANDLOCK_RULE_NET_PORT, a, 0);
}
static int connect4(const char *ip, int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = {.sin_family=AF_INET, .sin_port=htons(port)};
  inet_pton(AF_INET, ip, &a.sin_addr);
  int rc = connect(fd, (struct sockaddr *)&a, sizeof(a)); int saved = errno; close(fd); errno = saved; return rc;
}
int main(int argc, char **argv) {
  if (argc != 3) return 2;
  int allow_port = atoi(argv[1]), udp_port = atoi(argv[2]);
  int abi = ll_create(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 4) { printf("Landlock ABI: %d (network rules require ABI 4)\n", abi); return 0; }
  printf("Landlock ABI: %d\n", abi);
  struct landlock_ruleset_attr rules = {.handled_access_net=LANDLOCK_ACCESS_NET_CONNECT_TCP};
  int fd = ll_create(&rules, sizeof(rules), 0);
  if (fd < 0) { perror("landlock_create_ruleset"); return 1; }
  struct landlock_net_port_attr port = {.allowed_access=LANDLOCK_ACCESS_NET_CONNECT_TCP, .port=(uint64_t)allow_port};
  if (ll_add(fd, &port) || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || syscall(__NR_landlock_restrict_self, fd, 0)) { perror("install Landlock network rule"); return 1; }
  int ok = connect4("127.0.0.1", allow_port);
  printf("TCP 127.0.0.1:%d allowed port: %s\n", allow_port, ok == 0 ? "PASS connected" : strerror(errno));
  int denied = connect4("127.0.0.1", 5432); int denied_errno = errno;
  printf("TCP 127.0.0.1:5432 unallowed port: %s\n", denied == -1 && (denied_errno == EPERM || denied_errno == EACCES) ? "FAIL EACCES (expected)" : denied == 0 ? "UNEXPECTED connected" : strerror(denied_errno));
  int udp = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in dst = {.sin_family=AF_INET, .sin_port=htons(udp_port)}; inet_pton(AF_INET, "127.0.0.1", &dst.sin_addr);
  int urc = sendto(udp, "probe", 5, 0, (struct sockaddr *)&dst, sizeof(dst));
  struct timeval timeout = {.tv_sec=1}; setsockopt(udp, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
  char reply[32] = {0}; int got = recv(udp, reply, sizeof(reply), 0);
  printf("UDP 127.0.0.1:%d: %s\n", udp_port, got > 0 ? "PASS local reply (not covered by Landlock network rules)" : urc == 5 ? "sent, no reply" : strerror(errno));
  close(udp); close(fd);
  return ok == 0 && denied == -1 && (denied_errno == EPERM || denied_errno == EACCES) && urc == 5 && got > 0 ? 0 : 1;
}
