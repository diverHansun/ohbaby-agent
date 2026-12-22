#!/usr/bin/env bash
# Only for a fresh Linux Actions runner. Both keys and the server are ephemeral.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${OHBABY_EXEC_PACKAGE_ROOT:?}"
if [[ ! -x /usr/sbin/sshd ]]; then
  sudo apt-get update -q
  sudo apt-get install -y -q openssh-server
fi
umask 077
dir=$(mktemp -d "$HOME/exec-ssh.XXXXXXXX")
cleanup() {
  if [[ -s "$dir/sshd.pid" ]]; then sudo kill "$(sudo cat "$dir/sshd.pid")" || true; fi
  rm -rf "$dir"
}
trap cleanup EXIT
ssh-keygen -q -t ed25519 -f "$dir/host" -N ''
ssh-keygen -q -t ed25519 -f "$dir/client" -N ''
cat > "$dir/sshd_config" <<EOF
ListenAddress 127.0.0.1
Port 32222
HostKey $dir/host
PidFile $dir/sshd.pid
AuthorizedKeysFile $dir/client.pub
AllowUsers $(id -un)
UsePAM yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
PermitTTY no
EOF
printf '[127.0.0.1]:32222 %s\n' "$(cat "$dir/host.pub")" > "$dir/known_hosts"
cat > "$dir/config" <<EOF
Host exec-loopback
  HostName 127.0.0.1
  Port 32222
  IdentityFile $dir/client
  IdentitiesOnly yes
  UserKnownHostsFile $dir/known_hosts
  StrictHostKeyChecking yes
EOF
printf '#!/bin/bash\nexec /usr/bin/ssh -F "%s/config" "$@"\n' "$dir" > "$dir/ssh"
chmod 700 "$dir/ssh"
sudo mkdir -p /run/sshd
sudo /usr/sbin/sshd -f "$dir/sshd_config"
export PATH="$dir:$PATH" OHBABY_SSH_EXEC_TEST_HOST=exec-loopback OHBABY_SSH_WRITE_FIXTURE=1
pnpm exec vitest run \
  packages/ohbaby-agent/src/execution/ssh/{delivery.integration,install.live.integration,deploy.integration,connections.unit}.test.ts \
  packages/ohbaby-agent/src/execution/remote/client.test.ts
