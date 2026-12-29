#!/bin/sh
# Inside its own user+mount namespace: arm64 programs start through qemu, for child processes too.
mount -t binfmt_misc none /proc/sys/fs/binfmt_misc || exit 90
printf '%s' ':android-arm64:M::\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x03\x00\xb7\x00:\xff\xff\xff\xff\xff\xff\xff\x00\xff\xff\xff\xff\xff\xff\xff\xff\xfe\xff\xff\xff:/usr/bin/qemu-aarch64:F' > /proc/sys/fs/binfmt_misc/register || exit 91
exec "$@"
