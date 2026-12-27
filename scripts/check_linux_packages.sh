#!/usr/bin/env bash
# Install the built packages on clean systems, start the packaged background service, create a pairing code and open the
# window on a virtual screen (TD-176). Usage: scripts/check_linux_packages.sh [bundle dir] ; exit 0 only when all pass.
set -uo pipefail
B=$(cd "${1:-$(dirname "$0")/../src-tauri/target/deb12/release/bundle}" && pwd); O=$(mktemp -d)
cat > "$O/t.sh" <<'T'
if command -v apt-get >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive; apt-get update >/dev/null 2>&1
  apt-get install -y --no-install-recommends /b/deb/*.deb >/tmp/i 2>&1 || { tail -5 /tmp/i; echo "FAIL install"; exit 1; }
  command -v node nodejs && echo "note: a system node was installed"
  apt-get install -y --no-install-recommends xvfb xauth dbus x11-utils procps imagemagick >/dev/null 2>&1
else
  dnf install -y --setopt=install_weak_deps=False /b/rpm/*.rpm >/tmp/i 2>&1 || { tail -5 /tmp/i; echo "FAIL install"; exit 1; }
  command -v node && echo "note: a system node was installed"
  dnf install -y --setopt=install_weak_deps=False xorg-x11-server-Xvfb xauth dbus-daemon xwininfo procps-ng ImageMagick >/dev/null 2>&1
fi
echo "ok install"; N=/usr/lib/Tide/node; mkdir -p /tmp/d; echo "node $($N -v)"
(printf '{"id":1,"op":"ping","args":{}}\n{"id":2,"op":"pairing_offer","args":{}}\n'; sleep 4) | (cd /usr/lib/Tide && TIDE_SYNC_PORT=0 TIDE_DB_PATH=/tmp/d/t.db TIDE_DATA_DIR=/tmp/d timeout 15 $N dist/sidecar.mjs) >/tmp/o 2>/tmp/e
grep -q '"id":2,"ok":true' /tmp/o && echo "ok pairing code" || { tail -5 /tmp/e; echo "FAIL pairing code"; exit 1; }
useradd -m u; cat > /tmp/w.sh <<'W'
Xvfb :9 -screen 0 1200x800x24 >/dev/null 2>&1 & sleep 1; export DISPLAY=:9 GDK_BACKEND=x11 WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1
dbus-run-session -- sh -c 'tide >/tmp/tide.log 2>&1 & sleep 15; pgrep -a tide | head -1 >/tmp/p1; pgrep -af "lib/Tide/node .*sidecar.mjs" >/tmp/p2; xwininfo -root -tree | grep -iE "\"tide.* [0-9]{3,}x[0-9]{3,}\+" >/tmp/p3; import -window root /tmp/shot.png'
W
su u -c 'sh /tmp/w.sh' >/dev/null 2>&1; cp /tmp/shot.png /o/$1.png 2>/dev/null
[ -s /tmp/p1 ] && [ -s /tmp/p2 ] && [ -s /tmp/p3 ] && echo "ok window: $(sed 's/^ *//' /tmp/p3 | head -1)" || { tail -15 /tmp/tide.log; echo "FAIL window"; exit 1; }
echo PASS
T
for i in debian:bookworm debian:trixie ubuntu:24.04 fedora:44; do n=${i/:/-}
  podman run --rm --cpus=1 --security-opt label=disable --shm-size=512m -v "$B:/b:ro" -v "$O:/o" "docker.io/library/$i" bash /o/t.sh "$n" >"$O/$n.txt" 2>&1 &
done; wait; rc=0
for f in "$O"/*.txt; do echo "== $(basename "$f" .txt)"; cat "$f"; tail -1 "$f" | grep -qx PASS || rc=1; done
echo "screenshots: $O"; exit $rc
