#define _GNU_SOURCE
#include <dlfcn.h>
#include <execinfo.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <ucontext.h>
#include <unistd.h>

static void write_str(const char *s) {
  if (!s) return;
  ssize_t ignored = write(STDERR_FILENO, s, strlen(s));
  (void)ignored;
}

static void print_frame(const char *tag, int idx, void *addr) {
  char buf[256];
  Dl_info dli;
  int n;
  if (dladdr(addr, &dli) && dli.dli_fname) {
    uintptr_t off = (uintptr_t)addr - (uintptr_t)dli.dli_fbase;
    uintptr_t sym_off = dli.dli_saddr
        ? ((uintptr_t)addr - (uintptr_t)dli.dli_saddr)
        : 0;
    n = snprintf(
        buf, sizeof(buf), "  %s#%02d %p %s(+0x%lx) [%s+0x%lx]\n",
        tag, idx, addr, dli.dli_fname, (unsigned long)off,
        dli.dli_sname ? dli.dli_sname : "?", (unsigned long)sym_off);
  } else {
    n = snprintf(buf, sizeof(buf), "  %s#%02d %p\n", tag, idx, addr);
  }
  if (n > 0) {
    ssize_t ignored = write(STDERR_FILENO, buf, (size_t)n);
    (void)ignored;
  }
}

static void dump_map_for_addr(uintptr_t target) {
  int fd = open("/proc/self/maps", O_RDONLY);
  if (fd < 0) return;
  char chunk[4096];
  char line[512];
  size_t line_len = 0;
  ssize_t r;
  while ((r = read(fd, chunk, sizeof(chunk))) > 0) {
    for (ssize_t i = 0; i < r; i++) {
      char c = chunk[i];
      if (c == '\n' || line_len + 1 >= sizeof(line)) {
        line[line_len] = '\0';
        unsigned long start = 0, end = 0;
        if (sscanf(line, "%lx-%lx", &start, &end) == 2 &&
            target >= (uintptr_t)start && target < (uintptr_t)end) {
          write_str("  map: ");
          write_str(line);
          write_str("\n");
          close(fd);
          return;
        }
        line_len = 0;
      } else {
        line[line_len++] = c;
      }
    }
  }
  close(fd);
}

static void crash_handler(int sig, siginfo_t *info, void *uctx) {
  char tname[32] = {0};
  prctl(PR_GET_NAME, (unsigned long)tname, 0, 0, 0);

  char buf[256];
  uintptr_t fault_addr = info ? (uintptr_t)info->si_addr : 0;
  int n = snprintf(
      buf, sizeof(buf),
      "\n[crash_trace] FATAL signal %d at addr=0x%lx (si_code=%d, pid=%d, thread=%s)\n",
      sig, (unsigned long)fault_addr, info ? info->si_code : 0, (int)getpid(), tname);
  if (n > 0) {
    ssize_t ignored = write(STDERR_FILENO, buf, (size_t)n);
    (void)ignored;
  }
  if (fault_addr != 0) dump_map_for_addr(fault_addr);

#if defined(__aarch64__)
  if (uctx) {
    ucontext_t *uc = (ucontext_t *)uctx;
    print_frame("pc ", 0, (void *)(uintptr_t)uc->uc_mcontext.pc);
    print_frame("lr ", 0, (void *)(uintptr_t)uc->uc_mcontext.regs[30]);
    uintptr_t fp = (uintptr_t)uc->uc_mcontext.regs[29];
    for (int i = 0; i < 16 && fp && (fp & 7) == 0 && fp >= 0x10000; i++) {
      uintptr_t *pair = (uintptr_t *)fp;
      uintptr_t next_fp = pair[0];
      uintptr_t ret_pc = pair[1];
      if (!ret_pc) break;
      print_frame("fp ", i, (void *)ret_pc);
      if (next_fp <= fp) break;
      fp = next_fp;
    }
  }
#else
  (void)uctx;
#endif

  void *frames[32];
  int count = backtrace(frames, 32);
  for (int i = 0; i < count; i++) {
    print_frame("bt ", i, frames[i]);
  }
  write_str("[crash_trace] end\n");

  signal(sig, SIG_DFL);
  raise(sig);
}

void droidframe_install_crash_trace(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_sigaction = crash_handler;
  sa.sa_flags = SA_SIGINFO | SA_RESETHAND;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGSEGV, &sa, NULL);
  sigaction(SIGBUS, &sa, NULL);
  sigaction(SIGABRT, &sa, NULL);
  sigaction(SIGILL, &sa, NULL);
}

__attribute__((constructor))
static void install_on_load(void) {
  droidframe_install_crash_trace();
}
