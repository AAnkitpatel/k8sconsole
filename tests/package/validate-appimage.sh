#!/usr/bin/env bash
# Runs INSIDE a disposable Ubuntu container (see README "Package validation").
# Mounts: /pkg (dist dir), /src (repo, read-only), /node (Node.js install, read-only). Network: host (for the k3s test cluster).
# Containers have no FUSE, so the AppImage is unpacked with --appimage-extract; the same files run when it is mounted.
set -uo pipefail
IMG=${K8SC_APPIMAGE:-$(ls /pkg/K8sConsole-*-linux-x86_64.AppImage | sort -V | tail -1)}
echo "Validating $IMG"
PASS=0
FAIL=0
check() {
  local name="$1"
  shift
  if "$@" >/tmp/check.log 2>&1; then
    echo "PASS  $name"
    PASS=$((PASS + 1))
  else
    echo "FAIL  $name"
    sed 's/^/      /' /tmp/check.log | tail -20
    FAIL=$((FAIL + 1))
  fi
}

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
# Runtime libraries an Ubuntu desktop already has (a server image does not).
apt-get install -y -qq xvfb xauth desktop-file-utils libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libxss1 libxtst6 xdg-utils >/dev/null 2>&1

cp "$IMG" /tmp/app.AppImage && chmod +x /tmp/app.AppImage
check "AppImage is an ELF executable with an embedded squashfs" bash -c "head -c 4 /tmp/app.AppImage | grep -q ELF && /tmp/app.AppImage --appimage-offset >/dev/null"
check "unpacks" bash -c "cd /tmp && ./app.AppImage --appimage-extract >/dev/null && test -x squashfs-root/AppRun && test -x squashfs-root/k8sconsole"
R=/tmp/squashfs-root
check "desktop entry validates" bash -c "desktop-file-validate $R/k8sconsole.desktop"
check "app.asar present, no default app" bash -c "test -f $R/resources/app.asar && ! test -e $R/resources/default_app.asar"
check "shared libraries all resolve" bash -c "! ldd $R/k8sconsole | grep -q 'not found'"
check "terminal: native PTY module shipped and loadable" bash -c "test -f $R/resources/node-pty/build/Release/pty.node && ! ldd $R/resources/node-pty/build/Release/pty.node | grep -q 'not found'"

export PATH=/node/bin:$PATH
check "hardening: ELECTRON_RUN_AS_NODE is ignored (RunAsNode fuse off)" bash -c "! timeout 20 env ELECTRON_RUN_AS_NODE=1 $R/k8sconsole -e 'console.log(\"NODE_MODE_\"+process.versions.electron)' 2>/dev/null | grep -q NODE_MODE_"
if [ -n "${K8SC_TEST_KUBECONFIG:-}" ]; then
  check "startup + UI smoke against disposable cluster (AppImage contents)" bash -c "cd /tmp && xvfb-run -a -s '-screen 0 1440x900x24' node /src/tests/e2e/smoke.mjs --exe $R/k8sconsole"
  grep -E '✓|✗|E2E' /tmp/check.log || true
fi
check "Amazon ECS workspace against a local AWS stand-in (AppImage contents)" bash -c "cd /tmp && xvfb-run -a -s '-screen 0 1440x900x24' node /src/tests/e2e/ecs.mjs --exe $R/k8sconsole"
grep -E '✓|✗|ECS E2E' /tmp/check.log || true

echo "---------------------------------"
echo "AppImage validation: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
