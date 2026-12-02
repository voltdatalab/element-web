#!/bin/sh
# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
set -eu
mount -t proc proc /proc
# The kernel may already mount devtmpfs before invoking init.
if ! grep -q ' /dev devtmpfs ' /proc/mounts; then
    mount -t devtmpfs devtmpfs /dev
fi
mount -t sysfs sysfs /sys
mount -t tmpfs -o size=32m,nosuid,nodev,noexec tmpfs /tmp
mount -t tmpfs -o size=16m,nosuid,nodev tmpfs /run
mount -t ext4 -o nodev,nosuid,noexec /dev/vdb /workspace
# Protocol 2 journal: its own disk, root only. Without it the guest does not start.
mount -t ext4 -o nodev,nosuid,noexec /dev/vdc /srv/journal
chown 0:0 /srv/journal
chmod 0700 /srv/journal
exec /usr/bin/python3 /guest.py
