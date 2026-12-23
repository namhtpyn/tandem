# A Tandem "environment": sshd + the opencode ACP agent, nothing else.
#
# Tandem reaches an environment over SSH and runs
#   bash -c 'eval "$(head -c N)" && exec <executable>'
# with stdio handed to the ACP process, and stages inputs / collects outputs over
# SFTP under ~/.tandem/<taskId>/attachments. So the image needs: sshd, bash, an
# sftp-server, opencode on /usr/local/bin. Everything else is optional.
#
#   docker build -t tandem-opencode-env docker/opencode-env
#   docker run -d --name tandem-opencode-env \
#     -p 127.0.0.1:2222:22 \
#     -v $PWD/authorized_keys:/root/.ssh/authorized_keys:ro \
#     -v opencode-config:/root/.config/opencode \
#     -v opencode-data:/root/.local/share/opencode \
#     tandem-opencode-env
#
# Employee ACP executable: `opencode acp`. See README.md for the wiring notes.
FROM alpine:3.22

# pin the version: bump the path (https://opencode.ai/files/bin/<version>/opencode-linux-x64-musl.tar.gz)
ARG OPENCODE_MUSL_URL=https://opencode.ai/files/bin/2.6.7/opencode-linux-x64-musl.tar.gz

RUN apk add --no-cache openssh openssh-sftp-server bash ca-certificates curl git libstdc++ libgcc \
 && ssh-keygen -A \
 && mkdir -p /root/.ssh /root/.config/opencode /root/.local/share/opencode /root/.tandem \
 && chmod 700 /root/.ssh \
 && curl -fsSL "$OPENCODE_MUSL_URL" | tar -xz -C /usr/local/bin \
 && chmod +x /usr/local/bin/opencode \
 && printf 'PermitRootLogin prohibit-password\nPasswordAuthentication no\nPubkeyAuthentication yes\n' > /etc/ssh/sshd_config.d/10-tandem.conf

COPY opencode.json /root/.config/opencode/opencode.json

EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
