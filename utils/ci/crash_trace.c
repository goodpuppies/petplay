#define _GNU_SOURCE
#include <dlfcn.h>
#include <execinfo.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void write_str(const char *s) {
  if (!s) return;
  ssize_t ignored = write(STDERR_FILENO, s, strlen(s));
  (void)ignored;
}

static void crash_handler(int sig, siginfo_t *info, void *uctx) {
  (void)uctx;
  char buf[256];
  int n = snprintf(
      buf, sizeof(buf),
      "\n[crash_trace] FATAL signal %d at addr=%p (si_code=%d, pid=%d)\n",
      sig, info ? info->si_addr : NULL, info ? info->si_code : 0, (int)getpid());
  if (n > 0) {
    ssize_t ignored = write(STDERR_FILENO, buf, (size_t)n);
    (void)ignored;
  }

  void *frames[64];
  int count = backtrace(frames, 64);
  for (int i = 0; i < count; i++) {
    Dl_info dli;
    if (dladdr(frames[i], &dli) && dli.dli_fname) {
      uintptr_t off = (uintptr_t)frames[i] - (uintptr_t)dli.dli_fbase;
      uintptr_t sym_off = dli.dli_saddr
          ? ((uintptr_t)frames[i] - (uintptr_t)dli.dli_saddr)
          : 0;
      n = snprintf(
          buf, sizeof(buf), "  #%02d %p %s(+0x%lx) [%s+0x%lx]\n",
          i, frames[i], dli.dli_fname, (unsigned long)off,
          dli.dli_sname ? dli.dli_sname : "?", (unsigned long)sym_off);
    } else {
      n = snprintf(buf, sizeof(buf), "  #%02d %p\n", i, frames[i]);
    }
    if (n > 0) {
      ssize_t ignored = write(STDERR_FILENO, buf, (size_t)n);
      (void)ignored;
    }
  }
  write_str("[crash_trace] end\n");

  // Re-raise with default disposition so exit code / signal stays unchanged.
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
