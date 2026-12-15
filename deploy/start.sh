#!/bin/bash
set -eu
umask 077
cd /run/teamproof
cat > freshclam.conf <<'CONF'
DatabaseDirectory /var/lib/clamav
DatabaseMirror database.clamav.net
DatabaseOwner node
Checks 12
Foreground yes
CONF
cat > clamd.conf <<'CONF'
DatabaseDirectory /var/lib/clamav
LocalSocket /run/teamproof/clamd.sock
LocalSocketMode 600
Foreground yes
StreamMaxLength 12M
MaxFileSize 12M
MaxScanSize 100M
AlertExceedsMax yes
FailIfCvdOlderThan 3
CONF
freshclam --config-file=/run/teamproof/freshclam.conf
freshclam --daemon --config-file=/run/teamproof/freshclam.conf &
clamd --config-file=/run/teamproof/clamd.conf &
node /app/apps/api/src/server.js &
wait -n
exit 1
