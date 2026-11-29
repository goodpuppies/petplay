#!/usr/bin/env bash
# Watch vrcompositor's Vulkan transfer ring (SteamVR 2.18.4 vrcompositor, text vaddr-0x1000 = file offset).
#  buf: buffer upload >64 KiB (no wrap -> the "ring buffer overflow" assert): offset=%di before, size=%r12
#  img: image upload committed: new offset=%di
# Usage: probe.sh [seconds]   -> writes trace.txt next to this script
set -euo pipefail
T=/sys/kernel/tracing; I=$T/instances/vrc-ring
BIN=$HOME/.local/share/Steam/steamapps/common/SteamVR/bin/linux64/vrcompositor
here=$(dirname "$0")
echo '-:vrcring/buf' >> $T/uprobe_events 2>/dev/null || true
echo '-:vrcring/img' >> $T/uprobe_events 2>/dev/null || true
echo "p:vrcring/buf $BIN:0x410057 off=%di:u64 size=%r12:u64" >> $T/uprobe_events
echo "p:vrcring/img $BIN:0x411be1 off=%di:u64" >> $T/uprobe_events
mkdir -p $I
echo 0 > $I/tracing_on; : > $I/trace; echo 16384 > $I/buffer_size_kb
echo 1 > $I/events/vrcring/enable
echo 1 > $I/tracing_on; sleep "${1:-10}"; echo 0 > $I/tracing_on
cp $I/trace "$here/trace.txt"; echo 0 > $I/events/vrcring/enable
echo '-:vrcring/buf' >> $T/uprobe_events; echo '-:vrcring/img' >> $T/uprobe_events
grep -c 'buf:' "$here/trace.txt" || true; grep -c 'img:' "$here/trace.txt" || true
