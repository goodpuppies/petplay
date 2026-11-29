#!/usr/bin/env bash
# Long-running watch on vrcompositor's transfer ring. Appends to monitor.log next to this script.
# Stop: kill the script (its trap removes the probes), or: echo 0 > /sys/kernel/tracing/instances/vrc-ring/tracing_on
#  bufent: entry of the buffer-upload function (every buffer upload; size=%cx)
#  buf:    a >64 KiB buffer upload about to take ring space (no wrap: the assert fires past 256 MiB)
#  imgent: entry of the image-upload function; img: an image upload committed (new ring offset)
set -uo pipefail
T=/sys/kernel/tracing; I=$T/instances/vrc-ring
BIN=$HOME/.local/share/Steam/steamapps/common/SteamVR/bin/linux64/vrcompositor
log="$(dirname "$0")/monitor.log"
cleanup() { echo 0 > $I/tracing_on; echo 0 > $I/events/vrcring/enable
  grep '^p:vrcring/' $T/uprobe_events | sed 's/^p:/-:/; s/ .*//' >> $T/uprobe_events; }
trap 'cleanup; exit 0' INT TERM
grep '^p:vrcring/' $T/uprobe_events | sed 's/^p:/-:/; s/ .*//' >> $T/uprobe_events 2>/dev/null
echo "p:vrcring/bufent $BIN:0x40ff80 size=%cx:u64" >> $T/uprobe_events
echo "p:vrcring/buf $BIN:0x410057 off=%di:u64 size=%r12:u64" >> $T/uprobe_events
echo "p:vrcring/imgent $BIN:0x411ac0" >> $T/uprobe_events
echo "p:vrcring/img $BIN:0x411be1 off=%di:u64" >> $T/uprobe_events
mkdir -p $I; echo 0 > $I/tracing_on; : > $I/trace; echo 4096 > $I/buffer_size_kb
echo 1 > $I/options/userstacktrace 2>/dev/null || echo "userstacktrace unavailable" >> "$log"
echo 1 > $I/events/vrcring/enable; echo 1 > $I/tracing_on
echo "=== monitor start $(date '+%F %T')" >> "$log"
while true; do
  # trace_pipe lines carry the kernel's monotonic timestamp; prefix wall time per line.
  while IFS= read -r line; do printf '%s %s\n' "$(date '+%T.%N' | cut -c1-12)" "$line"; done < $I/trace_pipe >> "$log"
done
