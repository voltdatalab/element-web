#!/bin/bash
# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
# Run manually from this directory as root on the explicitly authorized lab host.
set -euo pipefail
[ "$(id -u)" = 0 ]
[ "$(uname -s)" = Linux ]
arch=$(uname -m)
spec=$(python3 lab_artifacts.py select "$arch")
read -r docker_platform release_sha256 kernel_key kernel_sha256 <<< "$spec"
[ -c /dev/kvm ]
if [ -e /opt/firecracker-lab/assets.sha256 ] || [ -e /var/lib/firecracker-lab/machines.sqlite ] ||
   [ -d /opt/clawdia-firecracker-lab ] || [ -d /var/lib/clawdia-fc-lab ]; then
    echo "Existing lab detected. Refusing to replace or split persistent VM assets and state." >&2
    exit 1
fi
build_dir=$(mktemp -d /var/tmp/firecracker-lab-build.XXXXXX)
container=
cleanup() {
    if [ -n "$container" ]; then docker rm "$container" >/dev/null; fi
    rm -rf "$build_dir"
}
trap cleanup EXIT
release=firecracker-v1.18.0-$arch.tgz
curl --fail --location --silent --show-error "https://github.com/firecracker-microvm/firecracker/releases/download/v1.18.0/$release" -o "$build_dir/$release"
(cd "$build_dir" && printf '%s  %s\n' "$release_sha256" "$release" | sha256sum --check -)
for binary in firecracker jailer; do
    tar -xOzf "$build_dir/$release" "release-v1.18.0-$arch/$binary-v1.18.0-$arch" > "$build_dir/$binary"
done
curl --fail --location --silent --show-error "https://s3.amazonaws.com/spec.ccfc.min/$kernel_key" -o "$build_dir/vmlinux"
(cd "$build_dir" && printf '%s  vmlinux\n' "$kernel_sha256" | sha256sum --check -)
docker build --platform "$docker_platform" --tag firecracker-lab-guest:lab --file Dockerfile.guest .
container=$(docker create --platform "$docker_platform" firecracker-lab-guest:lab)
mkdir "$build_dir/rootfs"
docker export "$container" | tar -xf - -C "$build_dir/rootfs"
python3 lab_artifacts.py verify "$arch" "$build_dir" "$build_dir/rootfs"
truncate -s 256M "$build_dir/rootfs.ext4"
mkfs.ext4 -q -F -d "$build_dir/rootfs" "$build_dir/rootfs.ext4"
install -d -m 0755 /opt/firecracker-lab
install -d -m 0700 /var/lib/firecracker-lab
install -d -m 0750 /run/firecracker-lab
install -d -m 0755 /sys/fs/cgroup/firecracker-lab
install -m 0755 "$build_dir/firecracker" "$build_dir/jailer" /opt/firecracker-lab/
install -m 0444 "$build_dir/vmlinux" "$build_dir/rootfs.ext4" /opt/firecracker-lab/
install -m 0644 worker.py /opt/firecracker-lab/worker.py
install -m 0644 firecracker-lab.service /etc/systemd/system/firecracker-lab.service
(cd /opt/firecracker-lab && sha256sum firecracker jailer vmlinux rootfs.ext4 > assets.sha256)
systemctl daemon-reload
systemctl enable --now firecracker-lab.service
/opt/firecracker-lab/firecracker --version
