#!/bin/bash
# Version 3: print Apple's own baseline profile (the one `import` pulled in) so Vajra's baseline can be written
# explicitly and narrower; and measure which Mach services the common tools need under deny-by-default.
set -u
echo "== macOS $(sw_vers -productVersion) $(uname -m)"
echo "== /System/Library/Sandbox/Profiles"
ls -la /System/Library/Sandbox/Profiles 2>&1 | head -30
echo "== bsd.sb"
cat /System/Library/Sandbox/Profiles/bsd.sb 2>&1
