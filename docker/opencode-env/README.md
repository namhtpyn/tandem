# opencode environment image

A minimal **Tandem environment**: `sshd` + `bash` + `sftp-server` + the opencode CLI.
Tandem drives any ACP agent over SSH stdio; this image is what makes `opencode acp`
a drop-in replacement for `hermes acp` on a throwaway host.

```
docker build -t tandem-opencode-env docker/opencode-env
docker run -d --name tandem-opencode-env \
  -p 127.0.0.1:2222:22 \
  -v $PWD/authorized_keys:/root/.ssh/authorized_keys:ro \
  -v opencode-config:/root/.config/opencode \
  -v opencode-data:/root/.local/share/opencode \
  tandem-opencode-env
```

`authorized_keys` is the public half of the SSH key you put in Tandem's vault
(`chmod 644`, owned by root). Then in Tandem:

1. Vault → create an SSH_KEY secret with the private key.
2. Environments → create `host=127.0.0.1 port=2222 username=root`, that secret, usage SSH_KEY → Probe.
3. Employees → create an AI employee, environment = that one, **ACP executable = `opencode acp`**.
   Leave provider/model/api key empty: Tandem's env blob only carries Hermes-shaped
   variables (`CUSTOM_BASE_URL`, `CUSTOM_API_KEY`, `<VENDOR>_API_KEY`, `HERMES_MODEL`)
   and opencode ignores them.
4. Tasks → assign one to the employee; the dispatcher SSHes in, sources the env blob and
   runs `exec opencode acp`, then speaks ACP (`initialize` → `session/new {cwd:"/tmp"}` →
   `session/prompt`).

## What the image must carry (and why)

| piece | why |
| --- | --- |
| `openssh` + `openssh-sftp-server` | Tandem logs in with ssh2 and stages inputs / collects `~/.tandem/<taskId>/attachments/out` over SFTP |
| `bash` | Tandem's remote wrapper is `bash -c 'eval "$(head -c N)" && exec <executable>'` |
| `opencode` on `/usr/local/bin` | the env blob's PATH already includes `/usr/local/bin` |
| `libstdc++`, `libgcc` | the linux-x64-musl binary is dynamically linked against the C++ runtime |
| `ca-certificates` | model API calls |

## Model / auth

`opencode.json` in the image (also mounted as `opencode-config`) pins a free model:

```json
{ "$schema": "https://opencode.ai/config.json", "model": "opencode/big-pickle" }
```

OpenCode Zen's free models work inside opencode without a login (rotating, rate-limited).
For real work, `docker exec -it tandem-opencode-env opencode auth login` once and keep
the `/root/.config/opencode` volume — Tandem advertises no terminal-auth capability, so
opencode must already be signed in. Or add a custom provider block reading
`{env:CUSTOM_BASE_URL}` / `{env:CUSTOM_API_KEY}` to drive it from Tandem's provider
binding (`HERMES_MODEL` is not interpolated into config keys — wrap the executable if
you need the model name passed through).

## Gotchas

- **Version pinned** at 2.6.7 (`OPENCODE_MUSL_URL` build arg; bump to
  `https://opencode.ai/files/bin/<version>/opencode-linux-x64-musl.tar.gz`).
- **Host keys are baked at build time.** Tandem trusts on first contact and stores the
  fingerprint — a rebuilt image presents new host keys and the stored fingerprint
  refuses it. Keep the image, or mount `/etc/ssh/ssh_host_*`, or clear the fingerprint
  in Tandem when you rebuild.
- **Sessions** (`session/resume`) live in `/root/.local/share/opencode`; keep that
  volume or every turn starts a fresh session (Tandem falls back to the full brief).
- Tandem sends cwd `/tmp` for every session; opencode reads its global config, so the
  project-level config is not used.
- Tandem cleans `~/.tandem/<taskId>` after the task's last run settles — inputs are
  re-pushed per run, outputs are collected before cleanup.
- ACP capabilities advertised by opencode 2.6.7: `sessionCapabilities.resume`,
  `promptCapabilities.image` / `embeddedContext`, `mcpCapabilities.http`. Tandem's
  client is v1 and auto-allows opencode's permission requests.

## Verified

Smoke run 2026-12-23: Tandem (real runner, not `TANDEM_FAKE_RUNNER`) on a scratch
database → environment probe `SSH key auth works` → task assigned to an AI employee
with `executable='opencode acp'` → dispatcher claimed it, run settled `DONE` and the
task reached **Done**. The run transcript ended with a valid envelope:
`{"kind":"result","body":"Hello from OC Bot, Smoke Tester. Smoke test completed successfully."}`
(free `opencode/big-pickle`, no auth).
