#!/usr/bin/env bash
# Runs INSIDE a disposable Fedora container (see README "Package validation").
# Mounts: /pkg (dist dir), /src (repo, read-only), /node (Node.js install, read-only). Network: host (for the k3s test cluster).
set -uo pipefail
RPM=${K8SC_RPM:-$(ls /pkg/k8sconsole-*.x86_64.rpm | sort -V | tail -1)}
echo "Validating $RPM"
PKG=k8sconsole
DIR=/opt/K8sConsole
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

dnf install -y -q xorg-x11-server-Xvfb xorg-x11-xauth desktop-file-utils which >/dev/null 2>&1

check "metadata: package name/arch" bash -c "test \"\$(rpm -qp --qf '%{NAME} %{ARCH}' '$RPM')\" = '$PKG x86_64'"
check "install with dnf (dependencies resolved)" dnf install -y -q "$RPM"
check "rpm reports installed" rpm -q $PKG
check "binary + launcher present" bash -c "test -x $DIR/$PKG && test \"\$(readlink -f /usr/bin/$PKG)\" = $DIR/$PKG"
check "app.asar present, no default app" bash -c "test -f $DIR/resources/app.asar && ! test -e $DIR/resources/default_app.asar"
check "shared libraries all resolve" bash -c "! ldd $DIR/$PKG | grep -q 'not found'"
check "desktop entry validates" bash -c "desktop-file-validate /usr/share/applications/$PKG.desktop"
check "icon installed" bash -c "ls /usr/share/icons/hicolor/*/apps/$PKG.png >/dev/null"
check "file ownership is root" bash -c "test -z \"\$(find $DIR ! -user root | head -1)\""
# chrome-sandbox may get the setuid bit after install on systems without user namespaces; nothing else may differ.
check "rpm verifies (checksums, modes)" bash -c "test -z \"\$(rpm -V $PKG | grep -v chrome-sandbox)\""
check "terminal: native PTY module shipped and loadable" bash -c "test -f $DIR/resources/node-pty/build/Release/pty.node && ! ldd $DIR/resources/node-pty/build/Release/pty.node | grep -q 'not found'"
check "license notices shipped" test -s $DIR/resources/THIRD_PARTY_NOTICES.txt

export PATH=/node/bin:$PATH
check "hardening: ELECTRON_RUN_AS_NODE is ignored (RunAsNode fuse off)" bash -c "! timeout 20 env ELECTRON_RUN_AS_NODE=1 $DIR/$PKG -e 'console.log(\"NODE_MODE_\"+process.versions.electron)' 2>/dev/null | grep -q NODE_MODE_"
if [ -n "${K8SC_TEST_KUBECONFIG:-}" ]; then
  check "startup + UI smoke against disposable cluster (installed binary)" bash -c "cd /tmp && xvfb-run -a -s '-screen 0 1440x900x24' node /src/tests/e2e/smoke.mjs --exe $DIR/$PKG"
  grep -E '✓|✗|E2E' /tmp/check.log || true
fi
check "Amazon ECS workspace against a local AWS stand-in (installed binary)" bash -c "cd /tmp && xvfb-run -a -s '-screen 0 1440x900x24' node /src/tests/e2e/ecs.mjs --exe $DIR/$PKG"
grep -E '✓|✗|ECS E2E' /tmp/check.log || true

check "uninstall" dnf remove -y -q $PKG
check "files removed after uninstall" bash -c "! test -e $DIR && ! test -e /usr/bin/$PKG && ! test -e /usr/share/applications/$PKG.desktop"

echo "---------------------------------"
echo "RPM validation: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
