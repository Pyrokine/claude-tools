# MCP-SSH

English | [中文](README_zh.md)

SSH MCP Server for AI assistants (Claude, Cursor, Windsurf, etc.)

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026%2B-green.svg)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-compatible-purple.svg)](https://modelcontextprotocol.io/)

![Linux](https://img.shields.io/badge/Linux-tested-success)
![macOS](https://img.shields.io/badge/macOS-untested-yellow)
[![Windows](https://img.shields.io/badge/Windows-native%20regressions-success)](TESTING.md)

## Migrating to 3.0

`maxOutputSize` now limits each exec stdout/stderr response by UTF-8 bytes instead of JavaScript string length.
Recalculate budgets for non-ASCII output and check `stdoutTruncated` / `stderrTruncated`; `maxOutputSize=3` can return
one Chinese character, not three. Text responses end at a complete character boundary.

PTY `bufferSize` and list-result `bufferSize` , together with `unreadRawBytes` and `rawBufferLimit` in read/list
results,
now count raw bytes. A raw read with `clear=true` returns the counts and `rawBufferTruncated` state before clearing;
the
next read reflects the cleared buffer. Use `dataBase64` for exact ANSI or binary output and `data` for a UTF-8
preview.

File reads accept `encoding` (`auto`, `utf8`, `utf16le`, `utf16be`, `gbk`) and lossless `binary=true`. Keep offsets in
bytes and continue with `next_offset` ; `auto` detects encoding at the file start, including for later pages. A U+FEFF
at
a nonzero offset remains content. A budget too small for the next complete text character returns an error instead of
an
empty page; malformed encoding at EOF also fails. Binary reads advance byte by byte. `lineRange` metadata describes
only
the returned prefix, including whether its last line ends with a newline.

Windows connections require `remotePlatform="windows"`; local Windows does not change the remote default. Set
`commandShell` and `remotePathStyle` for the host, and an explicit `rsyncProfile` when using rsync with Windows. The
Windows behavior and examples below remain available. Local permission, boot-identity, and filename checks ignore
inherited `PSModulePath`, allowing MCP to start under PowerShell 7 while using Windows PowerShell 5.1. Remote commands
and user scripts retain their configured environment.

## Host key trust

The default ssh2 backend checks the server key before user authentication, including each bastion, forwarded target,
and
reconnect. It also verifies every rekey with a fresh verification budget, while the initial handshake retains its
original connection deadline. It reads `~/.ssh/known_hosts`, `~/.ssh/known_hosts2`, and standard system
`ssh_known_hosts` files. An unknown host uses trust on first use (TOFU): its key is saved to `~/.ssh/known_hosts`
before
authentication proceeds. Connection results include the target's `hostKey.status` (`added` or `known`) and SHA-256
fingerprint; `hostKeys` lists the verified host, port, status, and fingerprint for every hop. Preload a verified key
to
authenticate the first connection independently of the network path.

Existing trusted keys automatically take priority during host-key algorithm negotiation. A saved ECDSA key remains
usable
when the server also offers Ed25519; an RSA pin also covers RSA SHA2 signatures. This applies to every hop and
reconnect,
with the negotiated key still checked against the saved key bytes before authentication.

Changed, revoked, or damaged matching keys stop the connection before authentication or during rekey.
Key mismatch errors include `details.hostKey`: the negotiated algorithm, presented key type and SHA-256 fingerprint,
and matching saved fingerprints with their `known_hosts` file and line. Existing trust records remain unchanged.
A rekey trust failure cancels automatic reconnect for that client and its dependent targets. A target failure
preserves
the shared bastion and unrelated aliases. Explicit connect or reconnect verifies trust again; ordinary network loss
retains automatic reconnect. Hashed hostnames, host/port pairs, IPv6, multiple names, wildcard patterns, and negated
patterns are supported. Matching CA or host-certificate entries require the OpenSSH backend. Concurrent first-use
writes
use an exclusive owner-directory lock with a bounded, cancellable wait. Preparation and permission checks share the
connection deadline; the five-second lock-contention budget starts after preparation and stays within that deadline.
A complete owner record is published before writing trust. A confirmed exited owner is recovered automatically within the same verified local process domain:
Linux uses the `/proc` boot ID and PID namespace, macOS uses `kern.bootsessionuuid`, and Windows queries the kernel's
`SystemBootEnvironmentInformation.BootIdentifier` through the built-in PowerShell. Live or reused PIDs, denied
liveness
checks, and unavailable or mismatched boot/domain identities retain the lock until the wait expires or is canceled.
Legacy
empty `.mcp-lock` files have no owner record and remain in place; remove one only after establishing that no older
writer is still using it.

Trust writes append to the existing file, preserving its records, comments, permissions, and Windows DACLs. If
writing,
flushing, closing, cancellation, or the deadline fails after append starts, the connection fails before authentication
and reports an unknown, possibly partial append. Existing bytes are retained without truncation or rollback, including
records another writer has already saved; inspect the reported partial state before retrying. Trust files may be
publicly readable, but untrusted writers are rejected. A known read-only record remains usable, while an unknown host
fails when trust cannot be saved.

`ProxyJump none` disables the configured jump. An explicit or template `jumpHost` overrides `ProxyJump` before its
configuration is validated. OpenSSH master trust remains independent, as described below.

## Reusing an existing OpenSSH master

The default `backend="ssh2"` retains password/key authentication, bastion connections, SFTP, PTY, and forwarding.
Choose
`backend="openssh"` to reuse a master already opened by your terminal:

```text
ssh_connect(backend="openssh", configHost="myserver", alias="shared")
ssh_exec(alias="shared", command="pwd", cwd="/tmp", env={TASK: "inspect"})
ssh_sync(alias="shared", localPath="/local/data", remotePath="/remote/data", direction="upload", verify={sha256: true})
```

`ssh -G` resolves the effective host, user, port, and `ControlPath`; an explicit `controlPath` overrides the socket
path. Custom `configPath` files retain the existing path and size checks. OpenSSH evaluates its normal `Host` ,
`Match` ,
`Include`, and `ProxyJump` configuration, including user-configured `Match exec` commands. Execution then uses the
resolved target and socket without rereading that configuration.

This backend only reuses existing connections. A missing, replaced, or disconnected master returns an error; actual
command and rsync channels use a failing proxy if multiplexing fails, so they cannot start another SSH connection or
switch to ssh2/SFTP. Do not pass password, key, agent, or `jumpHost` authentication parameters in this mode.

Connection results include `backend` , `masterReused` , `masterPid` , `identityStatus="master_trusted"` , and observed
login
metadata. Trust belongs to the user-selected master, as in native OpenSSH multiplexing. Socket ownership,
configuration
conflicts, and login-user mismatches are checked; the response does not claim independent host identity authentication
from `ssh -G` or `ssh -O check`.

Commands, tracked operations, file metadata, and rsync synchronization work on local and remote POSIX systems. Sync
requires local/remote rsync and remote GNU `find` , `stat` , `head` , and `realpath` ; missing capabilities fail
explicitly.
The error's `details` preserves `code`, `backend`, `reason`, and `retryable`, such as
`reason="local_rsync_unavailable"`.
Bounded directory manifests and streamed SHA-256 checks use the same master and do not require a session using ssh2 or
a
remote Python installation. Separate SFTP tools, temporary script uploads, PTY, forwarding, and Windows combinations
return `unsupported_backend`.

Each command uses an independent shell. `runAs`, `cwd`, and `env` remain explicit; a terminal's `su` or exported
variables do not carry over. Canceling an operation only targets its verified process. Disconnecting an alias closes
its own channels. MCP shutdown cancels pending connection setup and stops accepting transfers. It waits for accepted uploads,
downloads, and syncs to finish publication or clean up temporary files before closing their connections. The user's
master and terminal connections remain open. Interrupted
operations retain `unknown` when their remote exit cannot be verified.
`ssh_reconnect` binds the alias to the existing configured master again and never creates a replacement master.

## Features

- **Multiple Authentication**: Password, SSH key
- **SSH Config Support**: Read `~/.ssh/config` with Host aliases, `Host *` inheritance, ProxyJump (`user@host:port`)
- **Connection Management**: Connection pooling, keepalive, auto-reconnect
- **Session Persistence**: Sessions info saved for reconnection
- **Command Execution**:
    - Basic exec with timeout
    - PTY mode (for interactive commands like `top`, `htop`)
    - `sudo` execution
    - `su` (switch user) execution - _run commands as different user_
    - Batch execution
    - Parallel execution on multiple hosts
- **Persistent PTY Sessions**: For long-running interactive commands (top, htop, tmux, vim, etc.)
    - Output buffering with polling read
    - Send keystrokes and commands
    - Window resize support
- **File Operations**: Upload, download, read, write, list directory (via SFTP)
- **Smart Sync**: File and directory synchronization; default ssh2 can use SFTP when rsync is unavailable, while the
  OpenSSH backend requires rsync
- **Environment Configuration**: LANG, LC_ALL, custom env vars
- **Bastion Support**: Connect through jump hosts

## Compatible Clients

| Client                    | Status |
| ------------------------- | ------ |
| Claude Code               | ✅     |
| Claude Desktop            | ✅     |
| Cursor                    | ✅     |
| Windsurf                  | ✅     |
| Continue.dev              | ✅     |
| Cline                     | ✅     |
| Any MCP-compatible client | ✅     |

## Installation

Supports Node.js 22 (22.22.2 or newer), 24 (24.15.0 or newer), and 26 or newer.

### npm (Recommended)

```bash
npm install -g @pyrokine/mcp-ssh
claude mcp add ssh -- mcp-ssh
```

### From Source

```bash
git clone https://github.com/Pyrokine/claude-tools.git
cd claude-tools/mcp-ssh
npm install
npm run build
claude mcp add ssh -- node "$PWD/dist/index.js"
```

## Configuration

### Claude Code

```bash
# npm installation
claude mcp add ssh -- mcp-ssh

# source build
claude mcp add ssh -- node /path/to/mcp-ssh/dist/index.js
```

### Claude Desktop / Other Clients

Add to your MCP settings (e.g., `~/.claude/settings.json` or client-specific config):

```json
{
    "mcpServers": {
        "ssh": {
            "command": "node",
            "args": ["/path/to/mcp-ssh/dist/index.js"]
        }
    }
}
```

## Available Tools (35 tools)

### Connection Management

| Tool                | Description                                          |
| ------------------- | ---------------------------------------------------- |
| `ssh_connect`       | Establish SSH connection (supports ~/.ssh/config)    |
| `ssh_disconnect`    | Close connection                                     |
| `ssh_list_sessions` | List brief sessions; optional detail/field selection |
| `ssh_reconnect`     | Reconnect a disconnected session                     |
| `ssh_config_list`   | List hosts from ~/.ssh/config                        |

`ssh_list_sessions()` returns `backend` , `alias` , canonical `identity` , `runAs` , `connected` , and `lastUsedAt` ;
OpenSSH
entries also include `masterReused` and `identityStatus` . Use `detail=true` for connection details or `fields=[...]`
to
select fields. Neither mode returns `keyPath`. For ssh2, `connected` checks the underlying socket's writable/open
state, so dead transport is reported disconnected before a delayed close event arrives. An implicit bastion alias
that conflicts with another live connection uses a target-scoped alias; compatible bastions are still shared, and
an explicitly chosen conflicting alias returns an error.

ssh2 connections enable TCP_NODELAY to reduce waiting between interactive commands and small-file SFTP requests.
Direct,
jump-host, and replacement connections share this behavior without an additional option.

`ssh_reconnect` invalidates operations, PTYs, forwards, and cached transfer capability bound to the old client before
the replacement connection is published. Automatic reconnect timers are bound to the session and client that scheduled
them, so an old timer cannot disconnect a newer session with the same alias. A delayed `close` from the old client
cannot leave stale resources attached to the alias. If a target connection is canceled while a jump-host `forwardOut`
is
pending, a channel returned by the delayed callback is destroyed before the connection attempt fails.

### Command Execution

| Tool                | Description                                   |
| ------------------- | --------------------------------------------- |
| `ssh_exec`          | Execute command (supports PTY mode)           |
| `ssh_exec_as_user`  | Execute as different user (via `su`)          |
| `ssh_exec_sudo`     | Execute with `sudo`                           |
| `ssh_exec_batch`    | Execute multiple commands sequentially        |
| `ssh_exec_parallel` | Execute command on multiple hosts in parallel |
| `ssh_quick_exec`    | One-shot: connect, execute, disconnect        |
| `ssh_exec_script`   | Upload and run a temporary remote script      |

After `ssh_exec` times out, the remote state of the original command is unknown (`details.remoteProcessKnown=false`).
Check that state before deciding whether to run the command again. Start a new long-running command that needs
neither a PTY nor stdin with [`ssh_operation_start`](#tracked-operations) to get an `operationId` from the outset.

`ssh_exec_script.interpreter` is an executable name or path. Pass flags separately as `interpreterArgs`, such as
`interpreter="python3", interpreterArgs=["-I"]`. Each array entry is one escaped argument; omitting the array
preserves the default empty argument list. POSIX defaults to bash; Windows defaults to the connection shell and
retains its cmd or PowerShell script invocation. Pass `stdin` for input the script reads from standard input. The
execution channel sends it as UTF-8 followed by EOF, separately from the uploaded script, interpreter arguments, and
command text. The script controls whether its output includes that input.

For a Windows remote, `ssh_exec_script` saves PowerShell scripts as UTF-8 with BOM so Windows PowerShell reads Unicode
correctly. CMD scripts switch to code page 65001 before running UTF-8 commands; an unavailable code page stops
execution. Both Windows connection shells support script paths with spaces and return the selected interpreter's
exit code. POSIX scripts retain their original content.

Host cancellation stops subsequent batch commands and queued parallel work, including batches with `stopOnError=false`.
It also stops later script upload, permission preparation, interpreter dispatch, and password input to a late sudo
channel.
The script stays on the connection selected at the start of the request. If the alias is rebound, later stages stop and
cleanup reports that the original temporary file could not be removed. Cleanup uses a separate timeout of at most
30000 ms for opening SFTP and waiting for the deletion reply; a reply timeout leaves the deletion result unknown.
Set `remoteTempDir` to an existing absolute remote directory to stage the script there; `cwd` controls where it runs.
The selected directory must be trusted by the SSH login account. POSIX keeps `/tmp` as the default; Windows keeps
its standard temporary directory and verifies the selected directory's ACL before upload.
`keepScript=true` retains a script once execution has started; an upload or preparation failure still attempts cleanup.
If SFTP upload fails, the script is not executed. The error reports `failureStage`, `acknowledgedBytes`, and the
numeric `sftpStatusCode` when the server supplies it. A generic `Failure` reply (`sftpStatusCode=4`) leaves the
specific cause unknown.
Canceling a request closes its own channels and leaves other requests and any reused OpenSSH master available.

### Tracked operations

| Tool                   | Description                                          |
| ---------------------- | ---------------------------------------------------- |
| `ssh_operation_start`  | Start a tracked long-running remote command          |
| `ssh_operation_status` | Read status immediately or wait for a terminal state |
| `ssh_operation_read`   | Read bounded output by byte offset                   |
| `ssh_operation_cancel` | Request cancellation                                 |
| `ssh_operation_list`   | List unexpired operations, optionally by alias       |

### File Operations

| Tool             | Description                              |
| ---------------- | ---------------------------------------- |
| `ssh_upload`     | Upload local file to remote server       |
| `ssh_download`   | Download remote file to local            |
| `ssh_read_file`  | Read remote file content                 |
| `ssh_write_file` | Write content to remote file             |
| `ssh_list_dir`   | List remote directory contents           |
| `ssh_file_info`  | Get file/directory metadata              |
| `ssh_mkdir`      | Create remote directory                  |
| `ssh_sync`       | Smart sync with rsync (fallback to SFTP) |

`ssh_read_file` accepts regular files, including empty files. A directory is rejected before opening a read stream
with guidance to use `ssh_list_dir`; other non-regular targets return a type error. The `timeout` applies to each
SFTP operation. A timeout reports `failureStage`: `sftp_acquisition` while opening a channel, `stat` while reading
file metadata, or `read` while reading file data (including the encoding probe and `lineRange`).

Use the previous `next_offset` to continue a byte read. An offset that cannot start a text page returns
`details.code="invalid_text_offset"`. When the bytes fail to decode, the tool returns
`details.code="invalid_text_encoding"` and the encoding used, including on the first read. Set `encoding` to the
file's encoding or use `binary=true` to read the original bytes.

### PTY Sessions (Persistent Interactive Terminal)

| Tool             | Description                                                          |
| ---------------- | -------------------------------------------------------------------- |
| `ssh_pty_start`  | Start persistent PTY session (for top, htop, tmux, etc.)             |
| `ssh_pty_write`  | Send data to PTY (keystrokes, commands)                              |
| `ssh_pty_read`   | Read PTY output (screen mode: current screen, raw mode: ANSI stream) |
| `ssh_pty_resize` | Resize PTY window                                                    |
| `ssh_pty_close`  | Close PTY session                                                    |
| `ssh_pty_list`   | List all PTY sessions                                                |

### Port Forwarding

| Tool                 | Description                                            |
| -------------------- | ------------------------------------------------------ |
| `ssh_forward_local`  | Local port forwarding (ssh -L): access remote services |
| `ssh_forward_remote` | Remote port forwarding (ssh -R): expose local services |
| `ssh_forward_close`  | Close port forwarding                                  |
| `ssh_forward_list`   | List all port forwards                                 |

## Windows and cross-platform SSH

Set `remotePlatform="windows"` on connections to a Windows host. The default is `posix` , regardless of the client's
OS.
Use `commandShell="powershell"` (default on Windows) or `"cmd"`, and set `remotePathStyle="win32"` (default) or
`"sftp-posix"` if the server exposes `/C:/...` paths. `cwd` and `env` are applied before the complete command in the
selected shell. Cmd preserves closing parentheses in ordinary text, explicit command groups and exit codes.
Without a configured `cwd` or connection/request environment values, cmd commands require only `cmd.exe`; with
those settings, Windows PowerShell applies the values before invoking cmd. `ssh_quick_exec` also accepts
`remotePlatform`, `commandShell`, and `agent`. Windows `runAs`, `ssh_exec_as_user`, and `ssh_exec_sudo` return
`unsupported_remote_platform` before issuing a remote command.

```text
ssh_connect(
  host="example.com",
  user="tester",
  agent="\\\\.\\pipe\\openssh-ssh-agent",
  remotePlatform="windows",
  commandShell="powershell",
  remotePathStyle="win32",
  rsyncProfile="native-win32"
)
ssh_exec(alias="tester@example.com:22", command="Get-Location", cwd="C:\\Test Data", env={REGION:"test"})
ssh_read_file(
  alias="tester@example.com:22",
  remotePath="C:\\Test Data\\report.txt",
  lineRange="1-20",
  encoding="utf16le"
)
```

`ssh_connect(agent="...")` supports agent sockets and OpenSSH named pipes. On Windows,
`agent="pageant"` authenticates through the running Pageant window and requires local Windows PowerShell
with `Add-Type` available. Pageant requests share the connection deadline and stop when the connection is canceled.
Pass Pageant's OpenSSH named pipe as its actual pipe path to use that transport.
SSH config `IdentityAgent` supplies a socket when there is no explicit agent or private key.
`IdentityAgent none` (or `agent="none"` ) disables agent authentication and environment socket fallback, including
with a
private key and on ProxyJump hosts; password and key authentication remain available. An explicit argument or template
`agent` takes precedence over SSH config. Reconnect preserves this choice, and external OpenSSH/rsync also disables
the
environment agent when `none` is selected. The connection result reports `remotePlatform`, `commandShell`,
`remotePathStyle`, and `keyAclStatus` for Windows private keys. Existing private keys are checked but never modified:
`key_acl_insecure` and `key_acl_unverified` reject authentication. Windows session files and temporary downloads
receive
and verify private DACLs before they contain data. Windows scripts and atomic uploads create an empty temporary file
through SFTP, verify its DACL, then write content; cleanup uses SFTP. Script preparation, ACL checks, and directory
name checks work with the default Windows OpenSSH `cmd` shell. The checks require PowerShell on the remote host and
send large name lists separately from the command line. If Windows PowerShell cannot compile the filename checker in
its temporary directory, the name check fails before transfer.

PowerShell commands and tracked operations preserve the exit code of the final native command. Windows tracked
operations report the PID and creation time. Cancellation checks the process marker and creation time before
`taskkill /T /F`. If the identity check fails, `cancellationStatus` is `unknown` or `unsupported`. The task continues
to report its own result when it exits. A closed SSH channel alone does not confirm cancellation.

`ssh_read_file` reads `lineRange` through SFTP and supports CRLF and UTF-8, UTF-16LE/BE, or GBK. With `encoding="auto"`,
the tool checks for a UTF-16 BOM at the start of the file and uses UTF-8 when there is no UTF-16 BOM. Specify the
encoding for UTF-16 files without a BOM. `binary=true` returns the original bytes as base64 in `content` and
`content_base64`. Offsets count bytes in the remote file. For GBK, use `lineRange` or `binary=true`.

`maxOutputSize` for exec caps each stdout/stderr text body by UTF-8 bytes; `stdoutTruncated` and `stderrTruncated`
signal truncation separately. PTY raw reads include `dataBase64` containing the unmodified buffered bytes; `data`
remains a text preview.

Directory verification traverses SFTP with entry, depth, file-size, and total-hash budgets; POSIX `verify.owner` and
`verify.mode` are rejected on Windows. For a Windows directory, `verify.aclSddl` compares the expected DACL SDDL of
the
remote root separately. `ssh_upload(atomic=true)` checks the SFTP `posix-rename@openssh.com` capability before
transferring data to replace an existing target; unsupported or unverified replacement leaves that target untouched.
`ssh_sync` uses `rsyncProfile` (`posix`, `native-win32`, `msys2`, `cygwin`) and optional `rsyncExecutable` on the
remote. A Windows local client or remote host requires an explicit profile for rsync; unavailable probes use SFTP with
`selectedTransport` and `decisionReason` reported. Transfer errors after rsync starts do not imply the remote state is
known. `rsyncExecutable` accepts drive, UNC, and relative paths with spaces or Unicode. With `commandShell="cmd"`,
explicit paths are inspected as literal paths through Windows PowerShell; an unqualified command name keeps cmd's
PATH lookup. Windows MSYS2 and Cygwin transfers use Windows PowerShell 5.1 to start rsync, preserving drive,
relative, and UNC program paths, argument boundaries, binary output, and the program's exit code. With
`rsyncProfile="native-win32"` and `commandShell="powershell"`, rsync runs in PowerShell even when the SSH server
defaults to cmd. Bare program names, including the default `rsync`, use PowerShell's PATH lookup.
The native SSH preflight verifies the same startup command before starting a transfer. Cancellation and the requested operation
deadline apply throughout the transfer. On a Windows client, stopping an MSYS2 or Cygwin transfer also ends its
local rsync and SSH descendants. A successful rsync exit observed before stopping remains completed. Startup
preparation failures report that no transfer was dispatched; an unconfirmed transfer keeps its unknown state.

With nuket/rsync-windows 3.5.0-gdeeda96f, use drive paths for the remote rsync endpoint: its server mode fails to open
remote UNC sources and destinations. Local UNC paths remain usable. For remote UNC files, use the SFTP tools
`ssh_upload` or `ssh_download`. For directory sync, use a Windows connection without `rsyncProfile` so `ssh_sync`
selects SFTP before transfer.

Before either upload transport starts, Windows directory sync checks source names after `exclude` and `followSymlinks`
are applied. Potential collisions are compared using Windows ordinal case rules. Distinct names can be uploaded to
UNC shares without querying a directory flag. Names that match when case is ignored require the existing destination
parent directory's case-sensitive flag. A confirmed collision returns `windows_filename_collision`; a missing parent,
unavailable shell, timeout, or incomplete query returns `case_semantics_unverified` before any upload or directory
creation, including in dry-run mode. Already-existing case-sensitive directories can keep case-distinct names. The
check
does not infer rules for new directories from their ancestors. No candidate means no additional PowerShell or exec
requirement, so SFTP-only uploads remain supported; POSIX uploads retain their name semantics.

When downloading a directory to Windows over SFTP, `ssh_sync` compares incoming and existing names using Windows
ordinal rules. If all distinct names remain different when case is ignored, the download works even on UNC shares
that cannot report the directory's case-sensitive flag. If a pair differs only by case and Windows cannot verify the
flag, the check returns `case_semantics_unverified` before writing to that directory. Cancelling the check also stops
the download before writing. Directory previews reject a non-regular target for a regular file, just as downloads do.

## Usage Examples

### Using SSH Config (Recommended)

If you have hosts configured in `~/.ssh/config`:

```
# List available hosts
ssh_config_list()

# Connect using config host name
ssh_connect(configHost="myserver")
ssh_exec(alias="myserver", command="uptime")

# Use custom config file path
ssh_connect(configHost="myserver", configPath="/custom/path/config")
```

Supported SSH config features:

- `Host` with multiple aliases (e.g., `Host a b c`)
- `Host *` global defaults inheritance (first `Host *` block only)
- `HostName`, `User`, `Port`, `IdentityFile`
- `ProxyJump` with `user@host:port` format (first hop only)
- Explicit parameters override config values (e.g., `ssh_connect(configHost="x", user="override")`)

**Not supported** (skipped):

- `Include` directive
- `Match` blocks (entire block skipped until next `Host`)
- Wildcard patterns (e.g., `Host *.example.com`)

**Behavior notes**:

- Multiple `Host *` blocks: only first is used
- Duplicate Host definitions: `ssh_config_list` shows all, `ssh_connect` uses first
- IPv6 in ProxyJump: use bracket notation `[2001:db8::1]:22`

### Parallel Execution on Multiple Hosts

Execute the same command on multiple connected hosts:

```
1. ssh_connect(configHost="server1")
2. ssh_connect(configHost="server2")
3. ssh_connect(configHost="server3")
4. ssh_exec_parallel(aliases=["server1", "server2", "server3"], command="uptime")
```

Each host result keeps the same execution metadata as `ssh_exec`, including `failureKind`, `effectiveUser`, `cwd`,
truncation fields, and diagnostic suggestions. `ssh_exec_parallel` limits one call to 32 aliases, runs up to 4 hosts
at
a time by default (configurable with `maxConcurrency` , max 8), and accepts `maxOutputSize` to cap each host result.
Both
parallel and batch calls share a 16 MiB request budget for stdout/stderr and head/tail previews. `outputBytes`,
`maxOutputBytes` , and `outputTruncated` describe that budget; each command retains its byte counts and truncation
flags.
Exhausting the budget truncates text while preserving every command's actual success, exit status, and batch
`executed`
count. A later disconnect or failed diagnostic preserves results already returned by completed commands.

A channel closed without an exit status returns `exitCode=null`, `failureKind="ssh_transport"`,
`operationStatus="unknown"` , and `retryable=false` , with any captured output. Inspect the remote state before
repeating
that command. A reported exit signal is retained as `exitSignal` and classified as a known remote command failure.

### Basic: Connect and Execute

```
ssh_connect(host="<server-host>", user="root", keyPath="~/.ssh/id_rsa", alias="myserver")
ssh_exec(alias="myserver", command="ls -la /home")
ssh_disconnect(alias="myserver")
```

### Connection Templates and runAs

Templates can be provided through `SSH_MCP_TEMPLATES` or `~/.mcp-ssh/templates.json`. Explicit tool arguments override
template values. Each selected template is validated before connection. SSH ports must be integers from 1 through
65535;
an invalid template error identifies its name and field without returning its authentication values. Invalid JSON
errors
report only the source and available numeric position or line/column, never source-text excerpts.

```json
{
    "app-dev": {
        "host": "<server-host>",
        "port": 22,
        "user": "root",
        "runAs": "appuser",
        "defaultEnv": {
            "APP_ENV": "dev"
        }
    }
}
```

```
ssh_connect(template="app-dev", alias="app-dev")
ssh_exec(alias="app-dev", command="whoami && echo $APP_ENV")
ssh_exec(alias="app-dev", command="whoami", useLoginUser=true)
```

`ssh_connect` returns `identity`, `loginUser`, `runAs`, `reused`, `defaultEnvKeys`, `envKeys`, and `reusableSessions`
from the session that was actually published. Concurrent calls reuse an alias only when the complete session
configuration matches, including endpoint, authentication, `runAs`, environment, jump host, keepalive, and timeout
settings. A conflicting pending or active connection is rejected even when its `user@host:port` identity is unchanged.
Conflict errors include `details.differingFields` with configuration field names only. OpenSSH configuration preparation
registers the requested alias, `configHost`, or initial endpoint. Disconnect cancels its owned `ssh -G` process and
prevents a later connection, including the preparation-to-connect handoff. A later connection can reuse the resolved
alias when `ssh -G` changes the hostname, user, or port.

Missing templates include available template names when they can be loaded. Missing `configHost` returns SSH config
candidates and suggests `ssh_config_list`.

### Bastion connections (jump hosts)

Connect to internal server via jump host:

```
ssh_connect(
  host="<internal-host>",
  user="root",
  keyPath="~/.ssh/id_rsa",
  alias="internal",
  jumpHost={
    host: "bastion.example.com",
    user: "admin",
    keyPath: "~/.ssh/bastion_key"
  }
)
```

### Switch User Execution (su)

Perfect for scenarios where you SSH as root but need to run commands as another user:

```
1. ssh_connect(host="<server-host>", user="root", keyPath="~/.ssh/id_rsa", alias="server")
2. ssh_exec_as_user(alias="server", command="whoami", targetUser="appuser")
   // Output: appuser
```

By default, the shell profile is loaded so environment variables are available. Non-interactive `su -c` sessions do
not
execute rc files automatically. Bash (`.bashrc`), zsh (`.zshrc`), and other shells (`.profile`) are supported. Disable
this behavior with `loadProfile=false`.

`ssh_exec` , `ssh_exec_as_user` , and `ssh_exec_sudo` use the same identity precedence: `useLoginUser=true` uses the
login
user; otherwise a per-call `runAs` overrides the session `runAs`; otherwise the session `runAs` applies.

`ssh_exec` and `ssh_exec_as_user` return execution metadata: `loginUser`, `effectiveUser`, `identity`, `cwd`,
`resolvedCwd` , `shell` , `profileLoaded` , `envInjectedKeys` , `failureKind` , `stdoutBytes` , `stderrBytes` , and
truncation
hints. Large output returns `stdoutHead`, `stdoutTail`, `stderrHead`, `stderrTail`, and `recommendedReadCommand`.
Timeout errors include the same head/tail fields from output produced before the timeout. Stdout and stderr are
decoded
incrementally, so a UTF-8 character split across SSH data chunks is returned intact. `commandRisk` reports
shell-specific destructive, privilege, credential-argument, process-control, and resource-use signals; read-only
searches containing a credential word and ordinary Python/Node commands are not flagged solely for those words.

`commandRisk` is diagnostic metadata and does not change command execution or its result.
Search risk uses the execution timeout, including the default 30 seconds. Searches with timeouts at most five minutes
and `find` commands with a numeric `-maxdepth` are treated as bounded; separate unbounded searches and continuous
commands such as `tail -f` retain their risk signals. POSIX classification treats
here-doc bodies as input, supports quoted and partially quoted delimiters, backslash quoting, `<<-`, and multiple
here-docs, and resumes after an exact, case-sensitive delimiter. Unquoted here-docs and double-quoted arguments still
expose active command substitutions. A Shell background `&` at EOF is reported; `&&` , redirections, escaped
ampersands,
and quoted input are not background operators.

### Tracked long-running commands

Use tracked operations when a command must continue beyond one synchronous tool call:

```
ssh_operation_start(alias="server", command="long-running-job", maxOutputBytes=1048576, startTimeoutMs=30000)
ssh_operation_status(operationId="op_xxx", waitMs=5000)
ssh_operation_read(operationId="op_xxx", stdoutOffset=0, stderrOffset=0, maxBytes=65536)
ssh_operation_cancel(operationId="op_xxx")
```

The start call returns an unpredictable `operationId` . The server creates the record before requesting the SSH
channel,
keeps bounded stdout and stderr buffers, records the remote PID after verifying a per-operation marker, and expires
terminal records after `retentionMs`. `startTimeoutMs` bounds channel setup, defaults to 30 seconds, and accepts up to
10 minutes. A timeout returns the `operationId` in error details, keeps a queryable `unknown` record, and blocks
another
pending start on that alias until the original channel request settles or the alias is disconnected. `maxOutputBytes`
defaults to 1 MiB and accepts up to 8 MiB. `retentionMs` defaults to 1 hour and accepts up to 24 hours.
If `ssh_operation_read`, `ssh_operation_status`, or `ssh_operation_cancel` cannot find a record, the tool returns
`details.code="operation_not_tracked"`, `operationStatus="unknown"`, and `remoteProcessKnown=false` in `details`.
Check `ssh_operation_list` on the current instance. If no record matches, check the original instance and the remote
process.
`ssh_operation_status` returns immediately unless `waitMs` is set (1 to 30,000 ms). If the wait expires,
`waitTimedOut=true` accompanies the current status. Canceling the status request leaves the operation running.
`ssh_operation_read.maxBytes` defaults to 64 KiB and accepts up to 1 MiB. Command cancellation is refused until the marker and
PID are verified. Stderr written by a shell profile before the marker is retained as operation output, including an
unterminated preamble immediately followed by the marker. A line that uses the operation marker prefix with the wrong
token or invalid process metadata ends the record as `failed`, closes its channel, and starts the configured retention
period. Delayed exec, sudo, SFTP, PTY-start, and operation-start callbacks from a disconnected or replaced SSH session
are rejected and their channels are destroyed. A sudo callback that arrives after timeout is also closed before any
password is written. Operation listeners are installed inside the SSH exec callback before it returns, so a short
command that emits its marker and closes immediately still enters a terminal state with `finishedAt` and `expiresAt`
set. If the SSH session disconnects while a tracked command is active, its status becomes `unknown` ; the server does
not
claim that the remote process stopped. A channel that closes without an exit status or signal also becomes `unknown`,
with `exitCode=null` and retained output, marker, PID and retention metadata. Inspect the remote command before
repeating
it. Known exit codes, signals and confirmed cancellation keep their respective terminal states. `ssh_exec` keeps its
existing synchronous timeout behavior.

Tracked POSIX commands use `setsid -w` when available to wait for the command, including when `setsid` forks. Nonzero
command exits produce `failed`; a zero exit can still have stderr output. Commands execute under `sh`, so Bash-only
options such as `pipefail` require an explicit `bash -lc` command. Without `setsid`, `processGroup` is false and
cancellation targets the PID. POSIX cancellation validates the marker before sending TERM with signal syntax supported
by `sh` and Bash. System diagnostics produced during termination are retained as stderr output.

### Interactive Commands (PTY mode)

For commands that need a terminal:

```
ssh_exec(alias="server", command="top -b -n 1", pty=true)
```

### Temporary Script Execution and Log Query Recipe

```
ssh_exec_script(alias="server", script="set -e\nwhoami\npwd", cwd="/tmp", runAs="appuser")
```

Use `ssh_exec_script` for log discovery and filtering, then use `ssh_read_file` to read large result files in chunks:

```bash
find /var/log/app -maxdepth 1 -type f -printf '%T@ %p\\n' \
  | sort -nr | head -20 > /tmp/mcp-log-files.txt
grep -n -I -F 'ERROR' /var/log/app/*.log \
  | head -100 > /tmp/mcp-log-errors.txt
```

Run the script above, then read the result:

```
ssh_exec_script(alias="server", script=<script-above>, timeout=30000)
ssh_read_file(alias="server", remotePath="/tmp/mcp-log-errors.txt", maxBytes=65536)
```

Log querying uses the general command and file tools. `ssh_exec_script.timeout` independently limits temporary script
upload, permission preparation, and execution. Explicit values use positive integer milliseconds, up to 3600000. Cleanup
has its own timeout: the smaller of the requested value and 30000 ms, or 30000 ms when omitted. Without an explicit
timeout, commands retain their 30000 ms default and SFTP retains 600000 ms. Host request deadlines apply separately.
A synchronous script timeout or loss of the execution channel can leave `operationStatus="unknown"` and
`remoteProcessKnown=false`. Inspect the existing run before repeating it. To track a future long script run, stage
an input-independent script at an authorized remote path, then use `ssh_operation_start` to invoke it with its
interpreter. Read its output and terminal status with `ssh_operation_read` and `ssh_operation_status`.

### With Environment Variables

```
ssh_connect(
  host="<server-host>",
  user="root",
  keyPath="~/.ssh/id_rsa",
  env={"LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8"}
)
```

### Quick One-shot Execution

No need to manage connections for single commands. `ssh_quick_exec` creates a unique temporary alias for each call.
`readyTimeout` applies only while connecting; `timeout` applies only while the remote command runs.

```
ssh_quick_exec(
  host="<server-host>",
  user="root",
  keyPath="~/.ssh/id_rsa",
  command="uptime"
)
```

### File Operations

```
// Upload
ssh_upload(alias="server", localPath="/tmp/config.json", remotePath="/etc/app/config.json")
ssh_upload(
  alias="server",
  localPath="/tmp/config.json",
  remotePath="/etc/app/config.json",
  atomic=true,
  verifySize=true,
  verifyMd5=true,
  verifyMode="0644"
)
// Directories return UPLOAD_PATH_IS_DIRECTORY. Large files complete with a suggestion and recommended ssh_sync call.

// Download
ssh_download(alias="server", remotePath="/var/log/app.log", localPath="/tmp/app.log")

// Read file content
ssh_read_file(alias="server", remotePath="/etc/hosts")
ssh_read_file(alias="server", remotePath="/var/log/app.log", tail=true, maxBytes=65536)
ssh_read_file(alias="server", remotePath="/var/log/app.log", offset=1048576, maxBytes=65536)
ssh_read_file(alias="server", remotePath="/var/log/app.log", lineRange="120-180")
```

`ssh_upload` returns local path policy diagnostics, remote parent probing, remote target metadata, and optional
verification. Use `verifySize`, `verifyMd5`, `verifyMode`, `verifyOwner`, or `verifyMtime` to request checks. With
`atomic=true`, the tool exclusively creates a randomly named temporary file in the destination directory, reports its
path in `diagnostics.tempRemotePath`, and renames it after all requested checks pass. `finalRemotePath` names the
destination. `verifiedRemotePath`, `verifiedTempRemotePath` (atomic only), and `verification.actual.remotePath` still
identify the path that was checked, even after the rename.

The tool replaces an existing target using `posix-rename@openssh.com` and uses standard SFTP rename for a new target.
If rename never starts or the server refuses it, the tool attempts to remove the temporary file and reports
`operationStatus="failed"`, `targetReplaced=false`, and `targetReplacementStatus="not_replaced"`. If a sent rename has
no confirmed reply, it reports `operationStatus="unknown"`, `targetReplaced=null`, and
`targetReplacementStatus="unknown"`. Cleanup skips this temporary path while the rename outcome is unknown. Inspect the
destination and temporary path before retrying.

Parent and target probes, recursive directory creation, file hashing, rename, and temporary file cleanup use SFTP. The
standard upload path works on SFTP-only servers without GNU `stat`, `md5sum`, `sha256sum`, `mkdir`, `mv`, or `rm`.
Directory manifest verification also reads the remote tree through SFTP.

`ssh_download` writes to a same-directory temporary file with mode `0600` , then renames it over the requested local
path
after the SFTP stream closes and the transferred byte count matches the size reported by SFTP `stat` . A new target
keeps
mode `0600`. Replacing a regular file preserves its `rwx` bits but does not copy setuid, setgid, or sticky bits. A
symlink, directory, or other non-regular target is rejected before the remote read starts. A failed, truncated, or
aborted download removes the temporary file and leaves an existing local target unchanged. SFTP directory listings
reject empty names, `.` and `..`, NUL bytes, and path separators before constructing child paths.

Command execution results include `emptyOutputFailure=true` when the remote command exits non-zero without
stdout/stderr, with the effective user, cwd, and a suggested follow-up read command when available. `ssh_read_file`
defaults to 1 MiB and rejects `maxBytes` above 16 MiB before remote transfer. It returns `total_size`, `read_offset`,
`requested_offset`, `read_bytes`, `read_end`, `next_offset`, `remaining_bytes`, `sample_kind`, and `truncated` so
callers can distinguish a full read, head, tail, byte-range, or line-range sample. Text reads never split a UTF-8
character. Use `next_offset` for the next range request. `lineRange` scans via SFTP without running remote shell
tools.

`ssh_upload`, `ssh_download`, `ssh_read_file`, `ssh_write_file`, `ssh_list_dir`, `ssh_file_info`, and `ssh_mkdir`
accept `timeout`, which defaults to 10 minutes and accepts up to one hour. Downloads and failure diagnostics share one
deadline. A timeout or host cancellation stops remote probing and preserves the original error and local diagnostics.
Download errors report `failed` and distinguish temporary transfer from `local_rename`; an existing target remains intact.

Host cancellation stops new probes, transfer requests, verification, and rename for `ssh_upload`. An acknowledged
upload still reports `transferSuccess=true` if cancellation interrupts verification. A read-only upload preflight
failure reports `operationStatus="failed"`, `failureStage="preflight"`, and zero acknowledged bytes. Uploads and writes
report `operationStatus="unknown"` when an OPEN, WRITE, or CLOSE request has no confirmed reply and `failed` if the
server explicitly refuses it. `failureStage`, the affected path, and `acknowledgedBytes` identify the confirmed
progress. `retryable=false` tells the caller to inspect the target before retrying. Atomic upload errors identify the
temporary path separately from `finalRemotePath`; a failed temporary upload leaves the destination unchanged. When the
MCP client reports cancellation without an `ssh_upload` or `ssh_mkdir` result, use `ssh_file_info` to check the affected
path before retrying.

`ssh_list_dir` and `ssh_file_info` return `mode` as the numeric `07777` permission mask and `permissions` as display
text. The text uses `s`/`S` for setuid and setgid and `t`/`T` for sticky. `verifyMode` accepts four-digit octal values
such as `4755` and permission text such as `-rwsr-xr-x`; checks compare the numeric mask rather than reconstructing it
from the display text.

### Directory filters and pages

`ssh_list_dir` returns the complete `{success, path, count, files}` result when all six parameters below are omitted.
Entries retain directory-first, name-based ordering, and `showHidden=false` excludes dot-prefixed names. Supplying any
filter or pagination parameter enables bounded responses, with defaults of 100 entries and 64 KiB per page.

| Parameter        | Type                   | Default                 |
| ---------------- | ---------------------- | ----------------------- |
| `namePattern`    | string                 | None                    |
| `modifiedAfter`  | ISO 8601 with timezone | None                    |
| `modifiedBefore` | ISO 8601 with timezone | None                    |
| `offset`         | Nonnegative integer    | `0`                     |
| `limit`          | Positive integer       | `100` in bounded mode   |
| `maxBytes`       | Positive integer       | `65536` in bounded mode |

`namePattern` is case-sensitive and uses sync exclusions' `*` and `?`; other characters match literally.
`modifiedAfter` is inclusive, for example `2026-01-01T00:00:00Z` . `modifiedBefore` is exclusive and must be at or
after
`modifiedAfter`. `offset` selects the position in the filtered, sorted entries; `limit` bounds the returned count.
`maxBytes` counts emitted UTF-8 JSON, including metadata and formatting.

Name, time, and hidden-file conditions are combined with AND. The time interval is `[modifiedAfter, modifiedBefore)`;
equal bounds return an empty result. Bounded results include `count` for this page, `total_count` for all matching
entries, `offset`, `has_more`, and `next_offset`. Continue with `next_offset` and the same conditions until
`has_more=false`. An offset at or beyond the end returns an empty page and retains that offset.

```text
ssh_list_dir(
  alias="server", remotePath="/var/log/app", namePattern="*.log",
  modifiedAfter="2026-01-01T00:00:00Z", modifiedBefore="2026-01-02T00:00:00Z",
  offset=0, limit=100, maxBytes=65536
)
```

The byte budget covers successful JSON text, not the MCP protocol envelope. If page metadata or the next complete
entry
cannot fit, the tool returns `LIST_DIR_MAX_BYTES_TOO_SMALL`, `requiredBytes`, and an unchanged `offset`/`next_offset`;
raise `maxBytes` and retry that offset. Error diagnostics can exceed the requested budget. Entries are never split or
silently skipped to fit a page.

Each call performs a complete SFTP `readdir` before filtering and paging the response. This is response pagination,
not
incremental remote enumeration or a frozen snapshot; directory changes between calls can shift offsets. Internal
listing, recursive downloads, sync, and directory verification retain their existing enumeration contracts. The
default
ssh2/SFTP backend is unchanged; OpenSSH master mode still rejects standalone SFTP directory listing.

### Directory sync with rsync or SFTP

With the default ssh2 backend, smart sync selects rsync for a direct connection with a validated key path or usable
SSH
agent. Password, inline-key, jump-host, and other routes that cannot be passed safely to a separate OpenSSH process
use
SFTP directly. The OpenSSH master backend always uses its selected master and requires rsync:

```
// Sync local directory to remote (upload)
ssh_sync(
  alias="server",
  localPath="/local/project",
  remotePath="/remote/project",
  direction="upload"
)
// Returns selectedTransport, decisionReason, stage durations, and transfer counters

// Sync with exclude patterns
ssh_sync(
  alias="server",
  localPath="/local/project",
  remotePath="/remote/project",
  direction="upload",
  exclude=["*.log", "node_modules", ".git"]
)

// Download from remote
ssh_sync(
  alias="server",
  localPath="/local/backup",
  remotePath="/remote/data",
  direction="download"
)

// Dry run (preview without actual transfer)
ssh_sync(..., dryRun=true)

// Upload one file and verify remote owner/mode after transfer
ssh_sync(..., direction="upload", verifyOwner="appuser", verifyMode="0644")

// Verify one file after upload or download, including a directory destination
ssh_sync(..., verify={sha256: true, owner: true, mode: true, maxFileBytes: 268435456})

// Verify a directory with bounded manifests
ssh_sync(
  ...,
  verify={count: true, sha256: true, owner: true, mode: true, staleFiles: true}
)

// Verify that entries present before --delete were removed
ssh_sync(..., delete=true, verify={deletions: true})
```

A directory source always means “copy the source directory contents into the destination root” in both rsync and SFTP
mode. Directory sources reject `recursive=false`. Relative exclude patterns are evaluated against the path below the
source root; patterns without `/` match each basename. A trailing `/` restricts a pattern to directories:
`provider/` skips directories with that basename and their contents while retaining regular files named `provider`.

`dryRun=true` performs no transfer or deletion. In SFTP mode, `preview` reports the number of matching regular
files, their estimated payload bytes, up to 100 relative file paths and sizes within a 16 KiB entry budget, and counts
of skipped symlinks and unsupported entries. `preview.truncated` refers to the displayed file list. A single-file
preview resolves the same destination as a transfer, so `wouldOverwrite` refers to the file even when the requested
destination is a directory. An upload preview also checks existing destination directories: a file at a path where
SFTP would need a directory causes the preview to fail.

Recursive SFTP sync and its preview use the same service limits: `SSH_MCP_SFTP_MAX_FILES` (default 10,000) and
`SSH_MCP_SFTP_MAX_BYTES` (default 10 GiB) for matching files. A successful preview reports the estimated bytes and
`preview.maxFiles` and `preview.maxBytes`. During upload or download, concurrent files and subdirectories share the
byte budget, and SFTP stops any chunk that would put the destination streams over the limit. The result reports
`SFTP_SYNC_FILE_LIMIT` with `maxFiles` or `SFTP_SYNC_BYTE_LIMIT` with `maxBytes` when a limit is exceeded.
`filesTransferred` and `bytesTransferred` count completed files and their measured sizes, even if the sync stops
partway through. A failed upload can leave an incomplete file; a failed download keeps any previous local file.
`verify.maxEntries`, `verify.maxFileBytes`, and `verify.maxTotalBytes` apply to verification separately. Use `dryRun`
to plan smaller batches.

A single-file upload requires an existing remote parent directory. A known missing parent or a parent that is a
file fails before upload with `failureStage="remote_prepare"` and `REMOTE_PARENT_NOT_FOUND` or
`REMOTE_PARENT_NOT_DIRECTORY`; use `ssh_mkdir` for a missing parent. Directory sync retains its recursive creation
behavior. Downloads create missing local parents; a failure during rsync parent preparation returns
`failureStage="local_prepare"` before the transfer process starts.

Clients requesting `_meta.progressToken` receive `notifications/progress` from SFTP and rsync transfers, including
recursive sync, at most once per second while transfer bytes advance. `progress` is an increasing notification
sequence; `message` reports the current file's bytes and percentage, with its total when known. Calls without a
token keep the same transfer result. Cancellation stops later notifications. Notification errors produce a warning,
with `progressWarning` when available, while the transfer retains its own outcome. The operation deadline and the
client's absolute request deadline remain separate from progress-driven idle-timeout resets. Rsync progress lines
are omitted from the final `output`, which retains itemization and statistics within its output budget. The latest
parsed update is available as `lastProgress`.

For long transfers, set `ssh_sync(..., background=true)` to receive an `operationId` before the transfer. Use
`ssh_operation_status` for the current state and `lastProgress`, then read the sync result as JSON in `stdout`
through `ssh_operation_read`. If the sync stopped before it started, check the status for `error`. The result has a
1 MiB storage limit; check `stdoutTruncated` before parsing. Finished
records expire after one hour. Use `ssh_operation_cancel` to request a stop, then check the final status. Cancellation
or alias disconnection before dispatch, including while queued or reading the deletion baseline, ends the task as
`cancelled`. A baseline timeout ends it as
`failed` with `timedOut=true`; other baseline errors report `failed` with the cause. If a requested check is
cancelled after transfer, the task ends as `cancelled` and the result keeps `transferSuccess=true` and the
completed file and byte counts. Sync uses the same
connection for transfer and verification. If the alias is rebound, an unfinished check reports the connection change
and keeps any confirmed transfer result. If the transfer result is `unknown`, check for writes, directory creation,
or deletions already sent. Only one background sync can be active on an alias at a time.

For a regular file, `verify.sha256`, `verify.owner`, `verify.mode`, and Windows `verify.aclSddl` apply to the actual
transferred file in either direction. The result uses `kind="single_file"` and includes the file digest, not a
directory
root hash. Set `verify.sha256=true` to compute and compare digests; omitting it or setting it to `false` skips both
local and remote hashing, including the SFTP transport check. `verify.count`, `verify.deletions`, and
`verify.staleFiles`
require a directory source and are rejected before transfer for a file. A known source file larger than the requested
hash budget is also rejected before transfer.

Directory verification builds bounded local and remote manifests. It can compare entry count, a SHA-256 root
manifest,
owner, all four octal mode digits (including setuid, setgid, and sticky), stale entries, and deletion results.
`verify.deletions=true` requires `delete=true` ; it records the destination before transfer and only checks whether
those
deletion candidates disappeared. `staleFiles` independently checks every extra destination entry. The response
contains
summaries and at most 20 mismatch samples, not the full manifest. The default limits are 10,000 entries, 256 MiB per
hashed file, and 1 GiB total hashed bytes. Set `verify.maxEntries` , `verify.maxFileBytes` , and
`verify.maxTotalBytes` to
raise them, up to 50,000 entries, 4 GiB per file, and 16 GiB total. Symlinks or unsupported filesystem entries that
were
skipped make verification explicitly `skipped` instead of reporting a partial match.

If verification is requested, a mismatch, skipped check, or verification error sets top-level `success=false` while
`transferSuccess` still reports whether transfer completed. `verificationStatus`, `verificationSuccess`, and
`failedChecks` describe the verification outcome. SFTP single-file transfers also include local and remote size, mode
or
permissions, mtime, and owner/group, plus a streamed SFTP SHA-256 comparison when `verify.sha256=true`.
`verifyOwner` and `verifyMode` apply to upload
single-file sync; directory, download, or dry-run requests using these scalar fields are rejected before transfer.
Use `verify.owner` and `verify.mode` for files and directory manifests. Verification does not run
`chown` or `chmod`. New SFTP directories use destination-side default permissions, and new SFTP downloads use `0600`;
replacing an existing local regular file preserves its `rwx` bits. These permissions can differ from the source even
when content and owner match, so a requested mode check can fail after a completed transfer. Rsync preserves
source owner and group by default where the receiving account has permission. Set `preserveOwnerGroup=false` to
use destination-side ownership rules. For Cygwin downloads on a Windows client, rsync sets the owner to the local
executing account and leaves group selection to the destination. This also applies to directories and files whose
contents are unchanged. The tool derives the account's UID with the same local rsync executable, within the shared
preflight budget. A failed or timed-out identity check reports `rsync_receiver_identity_unavailable` or
`rsync_receiver_identity_timeout` when using SFTP on the current session. `verify.owner` continues to compare the
source and destination owners.

For direct ssh2 sessions with a validated key path or usable SSH agent, rsync uses the live connection’s peer address
and verified host key. OpenSSH uses a private configuration for that identity and skips the local SSH configuration.
If the tool cannot establish the same endpoint, it uses SFTP on the current session and reports
`rsync_session_identity_unavailable`. Password, inline-key, and jump-host sessions use SFTP. OpenSSH master sessions
reuse their existing connection without SFTP fallback. On a Windows client, the key path ACL check runs only when
the route and `rsyncProfile` permit rsync.

`preflightTimeout` gives the local and remote capability checks one 10-second budget by default. This includes the
connection needed for a second Windows rsync probe. An exhausted budget reports `phaseStatus.capabilityPreflight="failed"`;
an ineligible session reports `rsyncProbe.status="skipped"`. If that connection times out, `fallbackReason` is
`rsync_connect_timeout`, and any SFTP fallback uses the original session and remaining operation time. If the
filename check for a Windows directory upload times out, sync stops before any transfer and reports
`failureStage="preflight"`, `timedOut=true`, `timeout`, and the elapsed `phaseDurations.capabilityPreflight`.
If a local or remote rsync capability check times out on an OpenSSH master session, sync stops before any transfer and
reports `failureStage="preflight"`, `timedOut=true`, `timeout`, and `phaseDurations.capabilityPreflight`.
A Windows SFTP directory download that times out reading source metadata, opening the root channel, or checking
filenames before dispatch reports `operationStatus="failed"` and `failureStage="preflight"`.

`phaseDurations` reports each measured stage in milliseconds. `capabilityPreflight` includes the local and remote
checks. The Windows path includes both the connection check and the second rsync probe in that duration; `connect`
also reports the connection check on its own.
`operation` measures the selected transfer or preview. `postTransferMetadata` measures the size, permissions, and
other metadata reads after a single-file SFTP transfer. `verification` measures the checks requested by the caller.
`connectTimeout` and `operationTimeout` default to 30 seconds and 10 minutes, respectively. The sync deadline also covers parent metadata probes, SFTP acquisition, per-file transfer, and verification;
parent probes outside sync retain their 10-second default. Canceling or exhausting the deadline blocks subsequent
OPEN,
MKDIR, and rename requests. Requests already sent can remain `unknown`. Local and remote directory traversal, content
hashing, deletion baselines and post-transfer ACL checks share that absolute deadline. Verification timeout closes
owned
hash streams and stops later checks, while preserving completed file and byte counters and `transferSuccess` ; the
result
has `success=false` and a timed-out verification outcome. Use `phaseStatus.operation` to check transfer completion,
`phaseStatus.verification` and `phaseDurations.verification` for the requested checks, and `verification.failureStage`
to distinguish a timeout from cancellation. The verification phase uses the remaining `operationTimeout`.

`bandwidthLimitKiBps` optionally limits aggregate transfer payload to KiB/s (1 KiB = 1024 bytes), for rsync and
SFTP, in either direction. Omit it for the existing unrestricted speed. Concurrent and recursive SFTP file
transfers share one limit; metadata and explicitly requested verification reads have separate costs. For example,
`ssh_sync(..., bandwidthLimitKiBps=1024)` requests 1 MiB/s.

Canceling a running rsync request terminates and waits for its own local process group, retaining reported
itemization/deletion counts and `lastProgress`. If no exit result is confirmed, the response reports `cancelled=true`
and `operationStatus="unknown"`; check any remote writes or deletions already dispatched. If rsync already exited
with code 0, the transfer stays `completed` even if cancellation stops collection of the remaining output and sets
`outputTruncated=true`. The alias, other requests, and the reused OpenSSH master remain available. A process that never started reports
`operationStatus="failed"` before transfer dispatch.
For background sync, the stored JSON body's `status` matches the status query. `operationStatus` separately describes
whether the transfer itself completed, so a later verification failure can preserve a completed transfer.

Directory `checks` uses `null` for unrequested checks, `true` for an executed match, and `false` for a mismatch.
Top-level `verificationStatus` distinguishes unrequested, skipped, matched, mismatched, and error outcomes.
Explicit single-file SHA-256 verification reports a `size` mismatch without rereading files of different sizes.
When the sizes match, it reads each endpoint once and shares the digests with `transportVerification`; byte limits and
metadata stability checks still apply. For a large file on POSIX, use `verify: { sha256: true, sha256Method: "remote" }`
with an absolute path shared by SFTP and the login shell. The tool uses `head -c` and `sha256sum` on the server and
returns only the digest over SSH. If either digest read fails, the tool stops the other read and reports the verification
error separately from the completed transfer. Omit `sha256Method` for SFTP-only hosts.

Use `ssh_write_file(..., mode="0600")` to create a new regular file with explicit POSIX permissions. Accepted values
are octal strings from `0000` through `0777` (a leading zero is optional). The tool rejects existing targets and
`append=true` when `mode` is set. It checks the mode on the opened file before sending content. If the server applies
a different mode or permissions cannot be read, the response reports failure and an acknowledged empty file may
remain. On success, the response includes the verified `mode` and `permissions`. Omit `mode` to keep the existing
write and append behavior. Windows uses its own ACLs and rejects this option.

`ssh_mkdir` uses the SFTP login identity, independently of command `runAs`. Its response includes `loginUser`,
`runAs`, `creationIdentity="sftp_login"`, and actual numeric `owner`, `group`, `mode`, and `permissions`. Directory
access follows those returned permissions. Host cancellation stops further directory creation and metadata requests;
directories already created remain. Once creation is acknowledged, cancellation or a failed metadata read returns
`success=true`, `operationStatus="completed"`, `retryable=false`, and `metadataStatus="unavailable"` when metadata
is missing. `metadataError` contains the cause, including any timeout details. Use `ssh_file_info` to read the
omitted `owner`, `group`, `mode`, and `permissions`. If an MKDIR request is sent without a confirmed outcome, the response reports
`operationStatus="unknown"`, `failureStage="mkdir"`, and the affected `mkdirPath`. Check that path before repeating
creation. A directory sync in this state still reports files and bytes already transferred.

Directory root digests sort paths by their UTF-8 bytes, independent of enumeration order or locale. Case-distinct and
Unicode NFC/NFD-distinct names remain separate entries; file names are not normalized.

For the full OpenSSH host-certificate and configuration policy, reuse an existing OpenSSH master. SFTP does not support
`delete=true`; such a request fails explicitly instead of claiming deletion. Rsync statistics count complete itemized
lines from the entire stdout stream in both directions, independently of the bounded output preview; `outputTruncated`
indicates an omitted preview suffix.

Downloads of an explicitly named symbolic link use its file or directory target. A directory download skips links
inside the directory, even when the source directory is itself a link. If those entries make verification incomplete,
exclude them and repeat the sync and verification. `followSymlinks` controls uploads only.
Directory transfer failures retain known successful
file/byte counts and failure counters. Single-file transfers register their file and byte counts as soon as upload
finishes or an atomic download is published, before hash verification. A verification timeout retains those counts and
reports verification as `unknown`; completed bytes do not establish a hash match. A timeout can leave remote state
`unknown` even when some files completed.

SFTP counts an upload only after all WRITE replies and the server CLOSE reply succeed. A WRITE failure or an early
close fails the
transfer, including when no error event is emitted. Concurrent directory uploads settle requests already issued before
returning the partial file, byte, and failure counters.

Recursive downloads check the real local destination against the allow-list before each directory side effect,
including
existing symlink ancestors. Symlinks resolving inside the allowed range remain usable. On Windows, each sibling-name
check uses the target directory's native case flag and ordinal comparison, preserves exact-name updates, and reports
an
error when native name semantics cannot be queried.

`ssh_upload(timeout=...)` applies that timeout to each metadata, digest, transfer, verification, and rename operation.
Temporary file cleanup uses a separate deadline and runs only for a confirmed temporary file on the same session.
Cleanup started after cancellation has at most 30 seconds. An unconfirmed OPEN or rename is left for inspection;
cleanup failures are reported separately. Tracked output ending with an incomplete UTF-8 character returns an
explicit encoding error once the operation is terminal; pending partial characters can still complete while running.

### Persistent PTY Sessions (top, tmux, etc.)

For interactive commands that continuously refresh or require ongoing interaction:

```
// 1. Start a PTY session with top
ssh_pty_start(alias="server", command="top", rows=24, cols=80)
// Returns: { "ptyId": "pty_1_1234567890" }

// 2. Read current output (polling)
ssh_pty_read(ptyId="pty_1_1234567890")
// Returns: { "data": "top - 10:30:15 up 5 days...", "active": true, "unreadRawBytes": 123, "foregroundProcess": "top" }

// 3. Send commands (e.g., quit top)
ssh_pty_write(ptyId="pty_1_1234567890", data="q")

// 4. Close when done
ssh_pty_close(ptyId="pty_1_1234567890")
```

tmux session example:

```
// Start tmux
ssh_pty_start(alias="server", command="tmux new -s work")

// Send commands in tmux
ssh_pty_write(ptyId="pty_1_xxx", data="ls -la\r")

// Read output
ssh_pty_read(ptyId="pty_1_xxx")

// Detach tmux (Ctrl+B, D)
ssh_pty_write(ptyId="pty_1_xxx", data="\x02d")
```

`ssh_pty_read` and `ssh_pty_list` expose `lastInputAt`, `lastOutputAt`, `lastReadAt`, `unreadRawBytes`,
`rawBufferLimit`, `rawBufferTruncated`, and `foregroundProcess`. List entries also expose `bufferSize`. These size
fields count bytes. PTY screen output is decoded incrementally. Raw output preserves the original bytes in
`dataBase64` ,
including invalid or partial UTF-8; `data` is a text preview. `rawBufferTruncated=true` means older raw output since
the
last clear was discarded at the byte limit. A raw read uses `clear=true` by default: its response reports the
pre-clear
byte count and truncation flag, then resets the raw buffer and flag. Screen reads do not clear raw state. When a
finite
command exits naturally, its final screen remains readable with `active=false` until explicit close or the
closed-session retention expires (5 minutes by default, configurable with `SSH_MCP_PTY_CLOSED_RETENTION_MS`).
`ssh_pty_write` returns `accepted=true` when the local stream accepts data. `backpressured=true` only reports a full
buffer and does not mean the input was discarded. `ssh_pty_close` reports `closed` , `not_found` , `failed` , or
`unknown` ;
retryable close failures keep the PTY state for a later retry. Screen reads wait until previously queued xterm writes
have been parsed, including the final output before `active=false`. The output channel pauses at 1,048,576 unparsed
UTF-16 code units and resumes at 262,144 units; this parser backpressure is separate from the raw byte limit and
input-side `backpressured` flag. Parser failures close the output channel and return `parserError` alongside retained
raw output.

Common control sequences:

- Enter: `\r` or `\n`
- Ctrl+C: `\x03`
- Ctrl+D: `\x04`
- Ctrl+Z: `\x1a`
- Arrow Up: `\x1b[A`
- Arrow Down: `\x1b[B`

### Port Forwarding

Access remote internal services or expose local services:

```
// Local forward: access remote MySQL (<service-host>:3306) via localhost:13306
ssh_forward_local(alias="server", localPort=13306, remoteHost="<service-host>", remotePort=3306)

// Remote forward: expose local dev server (3000) to remote port 8080
ssh_forward_remote(alias="server", remotePort=8080, localHost="127.0.0.1", localPort=3000)

// Ask the SSH server to allocate a remote port; use remotePort from the result
ssh_forward_remote(alias="server", remotePort=0, localHost="127.0.0.1", localPort=3000)

// List all forwards
ssh_forward_list()

// Close after the listener is released
ssh_forward_close(forwardId="fwd_1_xxx", mode="graceful", timeoutMs=5000)

// Destroy active connections, then release the listener
ssh_forward_close(forwardId="fwd_1_xxx", mode="force", timeoutMs=5000)
```

A successful close means the local `server.close` or remote `unforwardIn` callback completed. The result includes
`listenerReleased`, `remoteUnforwarded`, `activeConnections`, `closeMode`, and `retryable`. `ssh_forward_list` exposes
`lifecycle` and `acceptingConnections` ; a `closing` forward remains retryable but no longer accepts traffic. Timeout
or
callback failure keeps the forward in `ssh_forward_list`, so the same `forwardId` can be retried. After a successful
local close, the port can be rebound immediately. `remotePort=0` returns the actual allocated port and uses that port
for incoming connection routing and `unforwardIn`.

Forward creation is tracked before `listen` or `forwardIn` completes. Disconnect cancels pending creation, closes a
local listener if it appears later, and removes a remotely allocated listener returned by a delayed callback. A
forward
stops accepting new local or remote connections as soon as close begins. Delayed `forwardOut`, close, and unforward
callbacks check the same lifecycle record before changing state, so a closed forward cannot reappear in
`ssh_forward_list`. Each local connection tracks both the local socket and the SSH `forwardOut` channel. Closing or
failing either side destroys the other, and force close returns only after both sides are destroyed and
`activeConnections` reaches zero. Remote force close uses the same drain rule after `unforwardIn`; close and error
events from both ends of one connection decrement the count only once. Pending `forwardOut` requests are limited to 32
per alias, and a close waits for every callback. If the SSH server never answers a channel-open request, close times
out, keeps the forward retryable, and rejects another local forward on the same alias so pending ssh2 channels cannot
accumulate. Disconnect the alias to release a channel request that never completes.

## Configuration Options

### Connection Options

| Option                  | Type   | Default         | Description                              |
| ----------------------- | ------ | --------------- | ---------------------------------------- |
| `backend`               | string | `ssh2`          | `ssh2` or existing-master-only `openssh` |
| `controlPath`           | string | `ssh -G` value  | Existing OpenSSH control socket          |
| `host`                  | string | _required_      | Server address                           |
| `user`                  | string | _required_      | Username                                 |
| `password`              | string | -               | Password authentication                  |
| `keyPath`               | string | -               | Path to SSH private key                  |
| `port`                  | number | 22              | SSH port                                 |
| `alias`                 | string | auto-generated  | Connection alias for reference           |
| `template`              | string | -               | Template name                            |
| `env`                   | object | -               | Environment variables                    |
| `defaultEnv`            | object | -               | Default env for this session             |
| `runAs`                 | string | -               | Default execution user                   |
| `keepaliveInterval`     | number | 30000           | Keepalive interval in ms                 |
| `readyTimeout`          | number | 30000           | Wait for SSH ready in ms, max 600000     |
| `jumpHost.readyTimeout` | number | top-level value | Jump-host ready timeout, max 600000      |

Connection failures return `failureStage` , `retryable` , and a bounded suggestion. `failureStage` is one of
`preflight` ,
`authentication` , `ready_timeout` , `transport_or_handshake` , `host_key` , or `unknown` ; multi-hop failures may
also include
`connectionStep` as `key_read`, `jump_connect`, `jump_forward`, or `target_connect`.

### Exec Options

`ssh_exec(..., stdin="text")` sends UTF-8 input followed by EOF through ssh2 or the reused OpenSSH channel. Empty
input sends EOF; omitting `stdin` retains existing behavior. Input stays out of the command string and
input-delivery errors. Cancellation or timeout discards input that is still waiting for channel window credit
and closes that request's channel. The remote process state remains unknown; the alias, master and other channels
remain available. Commands that intentionally print their input still control their own output.

| Option          | Type    | Default       | Description                                |
| --------------- | ------- | ------------- | ------------------------------------------ |
| `timeout`       | number  | 30000         | Command timeout in ms                      |
| `cwd`           | string  | -             | Working directory                          |
| `env`           | object  | -             | Additional environment variables           |
| `pty`           | boolean | false         | Enable PTY mode for interactive commands   |
| `maxOutputSize` | number  | 10 MiB bytes  | UTF-8 byte limit for each output stream    |
| `runAs`         | string  | session runAs | Per-command execution user                 |
| `useLoginUser`  | boolean | false         | Skip session-level runAs                   |
| `loadProfile`   | boolean | true          | Load target user's shell profile for runAs |

When `cwd` or `env` is set, the generated shell command chains `cd` and each validated `export` with `&&` , then runs
the
entire requested command as one escaped `eval` argument in the active login shell. A failed directory change or export
prevents every part of the requested command from running, including text after `;`, newlines, or `||`, while Bash/Zsh
syntax keeps the same interpreter semantics as a direct SSH command.

## Security

### Path Whitelist for Key/Config Files

`keyPath` (private key) and `configPath` (SSH config) must reside under one of the following directories:

- `~/.ssh/` — user SSH directory
- `/etc/ssh/` — system-wide SSH directory

To allow additional directories, set the `SSH_MCP_ALLOWED_KEY_DIRS` environment variable, separated by `:` on
Linux/macOS or `;` on Windows:

```bash
export SSH_MCP_ALLOWED_KEY_DIRS=/opt/secrets:/var/lib/keys
```

Trusted root directories are resolved through filesystem aliases, including macOS system paths. Both the requested
path and its resolved file must remain under an allowed root; descendant links outside allowed roots are rejected.
Files outside the whitelist are rejected with `Invalid private key path: ...` or `Invalid config path: ...`.

### Optional File-Ops Path Whitelist

`ssh_upload`, `ssh_download`, `ssh_sync` accept arbitrary local paths by default. To restrict them to specific
directories (recommended for shared environments), set `SSH_MCP_FILE_OPS_ALLOW_DIRS` (paths separated by Node's
`path.delimiter` — `:` on POSIX, `;` on Windows):

```bash
export SSH_MCP_FILE_OPS_ALLOW_DIRS=/tmp:/home/me/work
```

When set, any local path outside the whitelist is rejected and symlinks are resolved via `realpath`.
`ssh_sync(direction="upload", followSymlinks=true)` is rejected before transport selection while the whitelist is
active. A symlink can change between validation and transfer, and rsync cannot bind the validated target to the later
`-L` read. Keep `followSymlinks=false`, or copy regular files into an allowed directory before syncing.

### File Size Limits

- Private key files: max 64 KB
- SSH config files: max 1 MB

Files exceeding these limits are rejected before being read.

### Symlink Handling in `ssh_sync`

`ssh_sync(direction="upload", ...)` handles local symlinks differently depending on the underlying transport:

| `followSymlinks`  | SFTP path                            | rsync path                        |
| ----------------- | ------------------------------------ | --------------------------------- |
| `false` (default) | Skip and report in `skippedSymlinks` | Skip with `--no-links`            |
| `true`            | Upload the link target contents      | Follow with `-L` / `--copy-links` |

Both transports skip device and special filesystem entries. SFTP returns `skippedUnsupported` and up to 10 sample
paths;
rsync uses `--no-devices --no-specials`. Directory verification also reports skipped symlinks and unsupported entries
and does not treat an incomplete manifest as a match.

## Project Structure

```
mcp-ssh/
├── src/
│   ├── index.ts           # MCP Server entry, tool definitions
│   ├── session-manager.ts # Connection pool, exec, keepalive
│   ├── file-ops.ts        # SFTP file operations
│   └── types.ts           # TypeScript type definitions
├── dist/                  # Compiled JavaScript
├── package.json
├── tsconfig.json
└── README.md
```

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## License

MIT License - see [LICENSE](LICENSE) for details.

## Related Projects

- [Model Context Protocol](https://modelcontextprotocol.io/) - The MCP specification
- [MCP Servers](https://github.com/modelcontextprotocol/servers) - Official MCP server implementations
