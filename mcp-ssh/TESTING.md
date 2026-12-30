# mcp-ssh 回归测试用例

每次发版前，agent 按本文件的执行层级完成自动回归、公开 MCP 调用与适用原生用例，逐项记录 PASS、条件 SKIP、KNOWN-LIMIT 或未完成状态；必验项目完成后，再按仓库发布流程准备候选

本文件只维护可复用的测试指导、用例定义、验收标准和长期限制，不记录单次执行结果、日期化回归记录或发版日志

**前置条件**：

- 本地有可用的 SSH 配置（建议 ~/.ssh/config 至少含一个 Host，或一个支持 password/keyPath 的目标主机）
- 测试账号需要可执行 ls/whoami/echo 等基本命令
- 有可写测试目录（远端 /tmp，本地 /tmp/mcp-ssh-test/）
- 使用系统 OpenSSH／rsync 的用例，将整个 MCP 进程置于自有隔离容器，或为每次系统 `ssh` 调用显式指定私有 `-F` 配置、`UserKnownHostsFile` 和 `GlobalKnownHostsFile`，所有配置与信任记录指向本次自有目录
- POSIX OpenSSH 按登录账户的 passwd home 解析默认用户配置与 `~` 路径，测试同时隔离这些路径，私有 HOME／USERPROFILE 继续用于 MCP 自身状态
- 本文的 HOME、`~/.ssh/config`、临时路径和账户均指本次隔离环境；构建副本的 `dist` 为本次独占目录，依赖与构建输出按对应平台要求隔离

**记号约定**：

- `<alias>`：测试用别名（建议 `mcp-test`）
- `<host>`：测试主机
- `<targetUser>`：可切换的目标用户

---

## 本地隔离回归

从仓库根目录使用[共用自动验收入口](../.github/scripts/README_zh.md)，工具链与 profile 由 `.github/validation.json` 维护
Linux 常规与最低组合分别安装依赖、构建和执行，源码、HOME、node_modules、Cargo target 与结果目录独立；原生 OpenSSH、rsync 和 strace 使用自有非 root 账户及其 passwd home
Windows 从 PowerShell 7 启动共用入口，保留 Git Bash、Node 与 Windows PowerShell 5.1 实际继承的 `PSModulePath`，同时执行既有受控模块路径冲突回归

预算类回归先确认目标阶段已经开始，再注入超时或关闭；Nagle 用例等待真实 TCP 连接，SFTP OPEN 故障等待当前会话持久化完成，锁竞争分别断言准备和锁阶段的期限
自动入口记录源码快照及每步结果，随后继续完成本清单的公开 MCP 调用与适用原生场景

`test/run-tests.mjs`
为测试进程创建私有 HOME/USERPROFILE，清除继承的 agent、模板和路径策略变量；测试中的 config、密钥、信任记录与持久化文件均使用合成数据，连接替身先调用实际
hostVerifier，再发送 ready
真实 SFTP 测试通过 `npm test` 或 `node test/run-tests.mjs` 执行，保留实际持久化
runner 在导入 singleton 前设置私有 HOME/USERPROFILE 与 `SSH_MCP_TEST_HOME`，连接前核对 marker 和实际 persistPath
验证正在使用的构建时，将模块源码和测试复制到自有目录，链接既有依赖，在副本构建和执行测试，保留实际源码路径与命令结果 Linux
OpenSSH 夹具只建立本次测试自己的 loopback sshd 和 master，退出时关闭自身进程；较长 TMPDIR 可通过
`SSH_MCP_TEST_SOCKET_DIR` 指定本次测试的短 socket 目录，保持该目录位于获准范围

### 执行层级与结果依据

| 层级           | 执行范围                                                                                         | 完成依据                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| 每次发版必验   | 共用入口的 Linux 常规、最低工具链和 Windows 原生组合；本文件未声明条件的公开用例                 | 实际候选身份、命令、自动报告及公开响应；同一输入、参数、工具链和环境的有效结果可复用                 |
| 满足前提时验收 | 两个真实 UID、Windows agent、NTFS、各 rsync runtime／UNC、大小写敏感目录及其他标有前置条件的子项 | 先在自有环境取得前提，再执行对应原生链路；前提确实缺失时，记录具体子项和缺少的条件，其余子项继续执行 |
| 故障调查       | 原生命令对照、供应者源码调查、旧构建反向对照、继承管道与自然 PID／CIM 条件调查                   | 仅在对应失败、变更或证据缺项时执行，保留原失败及后继结果；历史调查批次不作为每次发版的重复步骤       |

自动入口中的 mock、真实协议 peer、原生进程和公开 stdio 结果分别记录，Windows 分支模拟与真实 NTFS／PowerShell 的结果分别判断
每个原生项目至少保存：候选源码与 `dist/index.js` 身份、`initialize` 返回的 name/version、`tools/list` schema、实际 Node／SSH／rsync 路径与版本、调用参数、响应、独立文件／进程观察及清理结果
执行结果写入仓外结果目录，原 FAIL、未派发、观察缺项与后续完成结果分别保留

在已准备的独立仓库副本根目录，按共用入口执行同一候选；`linux-minimum` 使用另一份源码、HOME、依赖和结果目录

```bash
SHA=$(git rev-parse HEAD)
RESULT_DIR=$(mktemp -d)
npm run validate -- --profile linux-current --expected-commit "$SHA" \
  --allow-dirty --phase setup --output "$RESULT_DIR/setup.json"
# 在已准备且关闭外部网络的环境执行 verify
CARGO_NET_OFFLINE=true npm run validate -- --profile linux-current --expected-commit "$SHA" \
  --allow-dirty --phase verify --output "$RESULT_DIR/verify.json"
```

已提交的 clean 候选省略 `--allow-dirty`，工具版本读取 `.github/validation.json`；verify 报告要求 `complete=true`、`status="passed"`，每个必需步骤的实际状态继续逐项核对，setup 报告单独保留
`npm test` 已包含本模块全部注册测试；定向命令用于检查受影响行为，不替代应执行的完整组合

### 公开 MCP 独立客户端

原生验收使用独立 stdio MCP，入口为候选副本的 `mcp-ssh/dist/index.js`，日用 MCP 保持原状态
需要脚本驱动时，将以下内容保存到自有可读驱动目录的 `mcp-call.mjs`，沿用仓内 `test/openssh.test.mjs` 的 SDK Client 与 StdioClientTransport，不安装额外框架
第一个参数是候选模块绝对路径，后面是 MCP 启动命令及参数；stdin 每行是一条 `{ "name": "ssh_exec", "arguments": {...} }`，响应保留 MCP 原始 content，EOF 关闭本次客户端

```javascript
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { createInterface } from 'node:readline'
const [moduleRoot, command, ...args] = process.argv.slice(2)
const require = createRequire(path.join(moduleRoot, 'package.json'))
const { Client } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client')))
const { StdioClientTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/stdio.js')))
const client = new Client({ name: 'ssh-native-acceptance', version: '1' })
const transport = new StdioClientTransport({ command, args, env: process.env, stderr: 'pipe' })
transport.stderr.on('data', bytes => process.stderr.write(bytes))
try {
    await client.connect(transport)
    console.log(JSON.stringify({ pid: transport.pid, node: process.execPath, nodeVersion: process.version,
        initialize: client.getServerVersion(), tools: await client.listTools() }))
    for await (const line of createInterface({ input: process.stdin })) {
        if (!line.trim()) continue
        const request = JSON.parse(line)
        const response = await client.callTool(request, undefined, { timeout: 120000 })
        console.log(JSON.stringify({ name: request.name, response }))
    }
} finally {
    await client.close()
}
```

先设置私有 HOME／USERPROFILE 和测试路径策略，再启动客户端；保持 stdin 打开，以便复用会话并查询 operation
工具名和参数取当次 `tools/list`，下文 `ssh_connect(...)` 等记法转换为相应的 name／arguments
`ssh_sync(background=true)` 的最终业务 JSON 位于 `ssh_operation_read` 返回的 stdout 中，外层查询成功和内层传输成功分别判断

### Linux 两账户原生准备

对应 `connect-02`、`exec-script-01`、`operation-lifecycle-01`、`openssh-reuse-only-01` 和 `openssh-lifecycle-01`
使用自有离线容器，包含已准备的源码／构建、Node、OpenSSH client/server、rsync、strace、setpriv 与账户管理工具；容器的 passwd、root HOME 和两个测试 HOME 均与宿主隔离，网络仅保留 loopback
共用镜像的依赖准备见 `.github/scripts/Dockerfile.validation`，镜像工具版本仍按当前 profile 选择

以下命令只在该容器内的准备账户执行，两个名称和 UID 须尚未占用；`MODULE` 为候选模块副本，`DRIVER` 为上面的可读驱动文件，均须能由两个测试 UID 读取

```bash
set -euo pipefail
umask 077
T=$(mktemp -d /tmp/mcp-ssh-native.XXXXXX)
PORT=$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
for item in mcpa:2101 mcpb:2102; do
  u=${item%:*}; uid=${item#*:}
  if getent passwd "$u" >/dev/null || getent passwd "$uid" >/dev/null; then
    printf '%s\n' 'Fixture account or UID already exists' >&2
    exit 1
  fi
  useradd --uid "$uid" --create-home --home-dir "/home/$u" --shell /bin/bash "$u"
  passwd --delete "$u"
  chmod 700 "/home/$u"
  install -d -m 700 -o "$u" -g "$u" "/home/$u/.ssh" "/home/$u/scripts"
  setpriv --reuid="$uid" --regid="$uid" --clear-groups \
    ssh-keygen -q -t ed25519 -N '' -f "/home/$u/.ssh/identity"
  install -m 600 -o "$u" -g "$u" "/home/$u/.ssh/identity.pub" "/home/$u/.ssh/authorized_keys"
done
ssh-keygen -q -t ed25519 -N '' -f "$T/host-key"
install -d -m 755 /run/sshd
printf '%s\n' "Port $PORT" 'ListenAddress 127.0.0.1' "HostKey $T/host-key" \
  "PidFile $T/sshd.pid" 'AuthorizedKeysFile .ssh/authorized_keys' 'AllowUsers mcpa mcpb' \
  'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'PermitEmptyPasswords no' \
  'UsePAM no' 'StrictModes yes' 'LogLevel VERBOSE' 'Subsystem sftp internal-sftp' > "$T/sshd_config"
/usr/sbin/sshd -t -f "$T/sshd_config"
/usr/sbin/sshd -D -e -f "$T/sshd_config" > "$T/sshd.log" 2>&1 &
SSHD_PID=$!
read -r key_type key_blob ignored < "$T/host-key.pub"
for u in mcpa mcpb; do
  printf '[127.0.0.1]:%s %s %s\n' "$PORT" "$key_type" "$key_blob" > "/home/$u/.ssh/known_hosts"
  chown "$u:$u" "/home/$u/.ssh/known_hosts"
  chmod 600 "/home/$u/.ssh/known_hosts"
done
```

等待该 PID 仍存活且日志出现 `Server listening` 后，再建立客户端
分别以 UID 2101 和 2102 启动两个长期存活的客户端；下例为 A，B 同时替换 UID、HOME 和用户名

```bash
setpriv --reuid=2101 --regid=2101 --clear-groups env -i \
  PATH="$PATH" HOME=/home/mcpa USERPROFILE=/home/mcpa USER=mcpa LOGNAME=mcpa LC_ALL=C.UTF-8 \
  node "$DRIVER" "$MODULE" node "$MODULE/dist/index.js"
```

从 `/proc/<MCP-pid>/status` 核对实际 Node 的 real/effective/saved/fs UID 均为所属 UID，passwd home 与 MCP 的 HOME 同时核对
需要 `strace` 的主连接拒绝子项时，在 MCP 启动命令前加入 `strace -f -qq -e trace=connect,unlink,unlinkat -o <本账户trace>`，输出与私有 HOME 同属该 UID

### Linux 两账户调用与断言

1. A、B 各自调用 `ssh_connect(host="127.0.0.1", port=<PORT>, user=<本账户>, keyPath="/home/<本账户>/.ssh/identity", agent="none", alias=<本账户>)`，再执行 `ssh_exec(command='id -u; id -un; printf "%s\\n" "$HOME" "$SSH_CONNECTION"', loadProfile=false)`；UID、用户名、HOME 和两端 loopback／端口与实际账户一致，sshd 日志出现各自的 `Accepted publickey`
2. 等 A 的 `/home/mcpa/.ssh-mcp-pro/sessions.json` 实际含当前 alias 后，记录目录 0700、文件 0600、UID、inode、摘要；以 B 的 Node 直接 read／unlink 应返回 EACCES，以 B UID 配置 A 的 HOME／USERPROFILE 启动第三个 MCP 应在初始化失败且无新增认证；A 的原字节、inode、mode 和后继 exec 保持
3. 各自调用 `ssh_exec_script(remoteTempDir="/home/<本账户>/scripts", script='id -u; printf "%s\\n" "$0"; stat -c "%u:%a" "$0"')`，省略和显式 `keepScript=true` 分别执行；默认文件删除且响应省略 remotePath，保留分支返回实际路径，执行 UID／owner 为本账户、mode 为 0700
4. B 对 A 保留的脚本依次调用 `ssh_read_file`、`ssh_write_file` 和 `ssh_exec(command="rm -- <A脚本>")`，再把 A 的私有 scripts 目录作为 B 的 remoteTempDir；全部拒绝，后者为 `failureStage="remote_prepare"`、`actionExecuted=false`，目录项及 A 文件的摘要、UID、mode、inode 保持；B 用自己的 key 登录 A、读取 A 的 keyPath 也分别拒绝，B 后继 exec 继续成功
5. B 以普通非 root 登录调用 `ssh_exec_script(runAs="mcpa", remoteTempDir="/home/mcpb/scripts", script="<向自有marker写入的脚本>")`；chown／权限失败后 `actionExecuted=false`，marker 不存在，本次空临时文件清理，B 原目录项保持
6. 跨 runAs 成功分支单独准备：在容器内生成专用合成 key，仅加入该容器 root 的 authorized_keys；私有 sshd 配置追加 root 到 AllowUsers，设置 `PermitRootLogin prohibit-password`，重启本次 sshd 并重新确认监听；本地 MCP 仍以 A UID 启动，远端专用 root 登录分别设置连接级 runAs=A、参数 runAs=B，暂存目录使用容器内 root 所有的 0755 目录；重复默认删除与显式保留，实际执行及脚本 owner 为目标非 root UID、mode 为 0700；root 身份通过 `useLoginUser=true` 单独确认
7. A 启动 `ssh_operation_start(command="printf RUNNING; sleep 60; <写入自有marker>")`，等待 status 为 running、markerVerified=true 且已有实际输出；B 使用 A 的 operationId 取消，返回 `operation_not_tracked`、remoteProcessKnown=false，A 仍 running；A 自己取消后为 cancelled，后继 marker 不存在
8. 为各账户的 `.ssh/config` 写入自己的 Host native、IdentityFile、`IdentityAgent none`、端口、私有 UserKnownHostsFile、私有空 GlobalKnownHostsFile、`StrictHostKeyChecking yes`、ControlPath；A 的 socket 放在容器内新建的 1777 sticky 目录，B 的放在自己的 `.ssh`，以所属 UID 执行 `ssh -F <config> -M -N -S <socket> native`，再以同 UID 执行 `ssh -F <config> -S <socket> -O check native` 确认 master 与 socket owner
9. 两个 MCP 各自用 `ssh_connect(backend="openssh", configHost="native", alias=<自有master别名>)`，检查 masterReused 与远端 UID；B 用 A 的 controlPath 请求 foreign-master，返回 `invalid_control_socket`，B 无法 exec 该 alias、断开 A alias 或删除 A socket；strace 中该次无新增 AF_INET／AF_INET6 connect，sshd 无新增成功认证，两个自有 master 后继 exec 正常
10. 两个 MCP 断开所属 alias、关闭 stdio 后，以各自 UID 再执行 `-O check`，自有 master 仍存活；随后由 fixture 对各自明确的 config／socket 执行 `-O exit`，停止本次 sshd；核对两个 UID 无剩余进程、端口可重新 bind、known_hosts 摘要及保留脚本未变化，再清理本次容器和合成密钥

### SSH-01 主机身份

自动入口：`test/host-key.test.mjs`

验收：真实 ssh2 握手覆盖直连、跳板、目标和重连；首次信任先持久写入；变化、撤销、损坏与不支持 CA 记录均在 authentication 前拒绝；结果保留各跳指纹

### SSH-01 算法协商

自动入口：`test/host-key.test.mjs`

验收：仅预置 ECDSA pin，服务器同时提供 ECDSA 与 Ed25519，直连、跳板、目标和重连自动使用已有信任；RSA pin 支持 SHA2；双 pin 可用，可信算法缺失、同类型换 key、撤销、CA
和损坏记录在认证前失败；既有文件内容和权限保持原值

### G073 主机密钥冲突诊断

自动入口：`test/host-key.test.mjs`，名称包含 `G073`

验收：使用合成 Ed25519 和 RSA pin 与真实 loopback ssh2 握手，换 key 在 authentication 前拒绝，`details.hostKey.algorithm` 为实际协商结果，
RSA SHA2 算法与 `ssh-rsa` key type 分别保留
当前与已存 SHA-256 指纹准确，用户文件和第二信任文件中的冲突行号均返回，原字节、权限与 inode 保持不变

### SSH-01 rekey

自动入口：`test/host-key.test.mjs`

验收：原连接期限经过后，同密钥的真实 rekey 仍成功；服务器在后续 rekey 更换为未信任密钥时拒绝并关闭连接；初次验证超期仍在 authentication 前失败

### SSH-01 信任存储

自动入口：`test/host-key.test.mjs`

验收：哈希、host/port、IPv6、多名称、否定与通配均匹配；跨进程不同首次密钥只有一个成功；取消释放自有锁；已知只读记录可用

预算回归使用受控时钟让准备阶段经过六秒，显式三十秒期限与默认期限均应继续取得空闲锁并保存信任；显式短期限到期或准备被取消时，固定锁尚未检查、信任尚未写入、自有准备目录已清理
已知密钥读取与算法排序在同步元数据返回后重新检查调用方期限，到期后在认证前拒绝；锁竞争仍在自身预算内结束，旧锁文件的错误保留 `legacy` 与 `retained` 原因

### QL-SSH-01 目录锁恢复

自动入口：`test/host-key.test.mjs` 本地进程域用例

验收：真实子进程在准备、完整 owner 写入、发布、追加与释放阶段崩溃后，新请求继续首次信任；双恢复者交错时保留新 owner；活 PID、复用 PID、EPERM、身份不明和旧空文件保持互斥；取消等待发布结果后仅释放自有锁

### QL-SSH-02 共享追加保全

自动入口：`test/host-key.test.mjs`

验收：独立 writer 完成 append、sync、close 后，当前 sync、close、取消和期限失败均保留原记录、当前实际字节及外部记录；替换文件与旧 inode 均不截断；部分 EIO 保留实际尾部、权限与
DACL；真实握手在认证前失败，公开错误说明结果未知且未回滚

### SSH-01 Windows DACL

自动入口：`test/host-key.test.mjs` 原生 Windows 用例

验收：公开读取可用，信任验证不改写已有 DACL，非可信写入者导致拒绝

在 PowerShell 7 → Git Bash → Node → Windows PowerShell 5.1 的原生链路中保留父进程 `PSModulePath`，权限、启动身份与本机文件名检查均完成，父环境及用户脚本环境保持原值
受控 Windows 子进程回归核对实际传入的剩余期限、大小写不敏感的模块路径隔离、其他环境变量保留，以及期限到期后零子进程派发

### SSH-02 SFTP 取消

自动入口：`test/finding-regressions.test.mjs`

验收：SFTP 或 stat 迟到后不再发送 OPEN/MKDIR；释放本次资源，已经发送的请求保持真实未知状态

### SSH-03 目录允许范围

自动入口：`test/finding-regressions.test.mjs`

验收：递归下载按真实目录检查，范围外 symlink 不产生目录；范围内 symlink 仍能下载

### SSH-04 迟到转发

自动入口：`test/forward-manager.test.mjs`

验收：只关闭一个本地 socket、保留整个 forward，迟到 channel 被销毁，连接集合与计数均归零

### SSH-05 缓冲区复制

自动入口：`test/finding-regressions.test.mjs`

验收：输出达到上限后保留同一已存 Buffer，继续累计收到字节数与截断状态

### SSH-06 完成结果

自动入口：`test/finding-regressions.test.mjs`、`test/ssh-regressions.test.mjs`

验收：诊断消费结果的 shell；后续断开保留已完成单条、batch results 与 executed；缺少 shell 的失败不伪造诊断

### R-07～R-12 SSH 端点与传输状态

自动入口：`test/openssh.test.mjs`、`test/finding-regressions.test.mjs`、`test/operation-manager.test.mjs`

验收：Linux 本地 loopback sshd 分别以合成密钥路径和独立 SSH agent 连入，双向 rsync 文件与 SHA-256 校验均成功，信任记录保持原样；缺少同一远端的身份信息时使用当前 SFTP 会话并报告原因

独立下载停在等待本地写句柄关闭时，上传停在清理已确认的远端临时文件时，关停等待两项完成再退出；连接代次变化后，旧请求不在新连接设置 ACL 或清理临时文件

远端探测消耗部分预检预算后，本机探测只能用剩余预算；Windows 密钥 ACL 检查区分超时和不适用，目录名称检查在受管进程中可取消，取消后不创建正在检查的目录

下载预览和执行均拒绝被目录占用的普通文件路径，排除该路径时预览继续；排队或读取删除基线期间断开返回 `cancelled`，派发后仍未确认的结果保留 `unknown`

### SSH-08 rsync 统计

自动入口：`test/finding-regressions.test.mjs`

验收：上传和下载各 12000 条、跨 chunk 半行与删除记录全部计数；超过 200000 字符预览后统计仍完整，展示截断明确返回

### SSH-10 模板错误

自动入口：`test/finding-regressions.test.mjs`

验收：合成秘密靠近无效 JSON 时，公开 ssh_connect 错误仅含安全来源和数字位置，不含原文或凭据片段

### SSH-11 ProxyJump

自动入口：`test/finding-regressions.test.mjs`

验收：none 禁用跳板，显式 jumpHost 在无效配置跳板校验前生效

### SSH-12 UTF-8 分页

自动入口：`test/finding-regressions.test.mjs`、`test/operation-manager.test.mjs`

验收：stdout=abc、stderr=中、maxBytes=4 首先返回 abc，stderr offset 保留，下一页读取中；整页无法推进仍报告预算错误

### SSH-13、SSH-17 PTY

自动入口：`test/finding-regressions.test.mjs`、`test/pty-manager.test.mjs`

验收：最后输出与 close 同周期到达时，首个 screen 读取包含尾部；真实 xterm write callback 控制 pause/resume，raw 字节限制独立；解析失败有明确错误并保留 raw

### SSH-14 退出状态

自动入口：`test/finding-regressions.test.mjs`

验收：普通 exec 和密码 sudo 的无状态 close 返回 null/unknown/ssh_transport，保留输出；明确 exit signal 返回 remote_command；数字退出码语义保留

### SSH-15 单文件进度

自动入口：`test/finding-regressions.test.mjs`

验收：双向传输完成后阻塞哈希，超时仍返回已完成的 1 个文件和 4 字节，校验状态单列 unknown

### SSH-16 同步期限

自动入口：`test/finding-regressions.test.mjs`

验收：公开 ssh_sync 的短总期限限制父目录探测；获取 SFTP 与 stat 消费同一剩余预算，超时后不启动传输

### SSH-18 Windows 名称

自动入口：`test/windows-compatibility.test.mjs` 原生 NTFS 用例

验收：NFC/NFD 与 σ/ς 名称分别保留；大小写不敏感目录中的 a.txt/A.txt 在写入前拒绝，记录原生目录标志和碰撞名称；大小写敏感目录允许 A/a；精确同名更新保留原内容，查询失败明确报错

### SSH-REQUEST-BUDGET

自动入口：`test/finding-regressions.test.mjs`

验收：parallel 和 batch 的累计返回输出不超过 16 MiB，保留各命令真实状态、截断字段、UTF-8 边界与 executed，预算耗尽不省略后续执行结果

### R29-SSH-01 rekey 信任失败

自动入口：`test/host-key.test.mjs`，名称包含 `R29-SSH-01`

直连、目标和共享跳板分别注入真实 changed/revoked rekey，等待超过默认 5 秒，连接数与认证数保持不变，timer 清空
公开操作保留 host_key 与 retryable=false；目标失败保留跳板，跳板失败停止全部依赖目标，无关 alias 保持可用
对照同 key rekey、普通断网自动重连及显式 reconnect，旧 client 的迟到回调保留新 session

### R29-SSH-02 SFTP 完成应答

自动入口：`test/ssh-regressions.test.mjs`，名称包含 `R29-SSH-02`

本地真实 SFTP 服务分别在 OPEN、WRITE、CLOSE、rename 执行后丢失应答，并与明确拒绝及成功应答对照
Windows 先等待本测试真实会话持久化完成，并核对当前 alias 与端口记录，再开始 SFTP 故障期限，保留原生权限检查与原 1000 ms 传输期限
通过公开 upload、write、sync、atomic 与脚本写入入口检查 failed/unknown/completed、阶段、受影响路径与已 ACK 字节
OPEN 创建与截断属于副作用；临时上传未知与最终 rename 未知分别报告，写入不自动重放
目录混合结果保留已确认文件数与字节数；下载失败区分临时路径与本地发布，保留已有目标
消费层用例 `R29-SSH: stdio MCP` 使用 SDK Client 经 stdio 完成 tools/list、连接、CLOSE 丢应答上传与目录同步
同一连接再触发 changed-key rekey，等待超过默认重连延迟，核对公开断连状态、host_key 错误及连接/认证计数
Server 在导入前设置私有 HOME 与 marker，使用合成 known_hosts，实际 schema、序列化与 MCP 返回值均参与验收
同一入口用未登记的 ID 调用 `ssh_operation_read`、`ssh_operation_status` 和 `ssh_operation_cancel`，应返回 `details.code="operation_not_tracked"`、`operationStatus="unknown"` 和 `remoteProcessKnown=false`，当前实例的 `ssh_operation_list` 无匹配记录

锁恢复依赖可核实的同一本地进程域，Linux 使用 `/proc` 启动标识与 PID 命名空间，macOS 使用
`/usr/sbin/sysctl -n kern.bootsessionuuid`，Windows 通过系统自带 PowerShell 调用 `NtQuerySystemInformation(90)` 取得
`SYSTEM_BOOT_ENVIRONMENT_INFORMATION.BootIdentifier`
Linux 平台替身覆盖 macOS/Windows 的有效、无效、空 UUID 和查询失败，验证同域死 PID 自动恢复，活 PID、EPERM 和异域保持互斥；原生
macOS/Windows 用例使用真实发布锁后终止的子进程，验证启动身份与自动恢复，替身结果不代表原生 API 验证
释放锁的定向交错覆盖 `rmdir EPERM → readdir ENOENT`、新 owner、空目录真实 EPERM 和目录读取拒绝，分别断言成功释放、保留新
owner 或返回真实错误
旧格式空锁文件无法区分活跃旧 writer 与退出遗留，测试须断言文件保持原样且有明确错误，旧空文件保持手动清理合同
准备目录缺少完整 owner 时保留，但不阻塞固定锁；只有身份可核实且进程明确退出的准备目录才自动回收

原生 Windows 用例在非 Windows 主机按前置条件跳过，Linux 平台替身不替代 DACL、NTFS 或 ordinal 验收
临时 fixture 创建后解析真实根路径，故障注入匹配与生产校验相同的路径，覆盖 macOS 系统临时目录别名
私钥和配置校验另用真实根目录链接验证允许根别名、普通文件、目录外链接与目录前缀相似路径，Windows 使用自有 junction
大小写敏感源目录在各平台实际检查名称能否同时存在，Windows 另要求自有 NTFS 目录支持
`fsutil file setCaseSensitiveInfo`，缺少前置时仅跳过依赖不同大小写源名称的子用例，并保留具体原因

### I005 解释器参数

自动入口：`test/ssh-regressions.test.mjs`、`test/windows-compatibility.test.mjs`

验收：通过公开注册 handler 执行原调用、`python3` 配合 `interpreterArgs=["-I"]` 和含空格、引号、shell 元字符的独立参数，实际 POSIX 子进程收到原参数且无额外命令
Windows 的 cmd／PowerShell 控制核对所选解释器、独立参数、私有临时脚本与 SFTP 清理；原生 Windows 另验证实际执行，受控命令生成结果单列

### I009／I019 同步父目录

自动入口：`test/finding-regressions.test.mjs`、`test/ssh-regressions.test.mjs`

验收：下载到多级缺失本地父目录时创建目录并完成传输；父路径为文件时保留原文件，返回 local_prepare 且零次 rsync 业务启动
单文件上传的远端父目录缺失或为文件时返回 remote_prepare 与具体错误码，零上传；目录同步继续使用原递归创建规则

### I046 读取目标类型

自动入口：`test/ssh-regressions.test.mjs`

验收：目录和非普通目标在创建读取流前拒绝，目录提示 ssh_list_dir，SFTP 会话完成关闭；合法空文件成功返回空内容

### I051 同步进度与取消

自动入口：`test/ssh-regressions.test.mjs`、`test/finding-regressions.test.mjs`

验收：真实 SDK Client／McpServer 接入生产同步与受控 SFTP peer，双向单文件和递归目录收到 progress 通知；token=0 有效，无 token 调用成功
通知序号递增且每秒最多一次，消息反映实际字节，rsync 的 CR／LF 与跨 chunk 半行正确解析，原统计保持
通知失败产生可见 warning，传输结果独立；metadata stat 期间取消后零传输，迟到 stat 不继续动作，取消后停止后续通知
宿主验收另使用支持 progressToken 的真实客户端，分别记录空闲期限重置与绝对请求期限，确认长传输消费通知的实际行为

### I065／I066 连接存活与跳板别名

自动入口：`test/session-manager-operation.test.mjs`

验收：真实 ssh2.Client 的底层 socket 不可写、已销毁或读取结束时，即使 close 事件尚未到达也报告 disconnected
隐式跳板别名与活跃或在途的不同配置冲突时使用目标专属别名，原会话保持；配置兼容时共享，显式冲突返回原错误

## 1. 配置读取（config_list）

### config-list-01

**目的**：能正确解析 ~/.ssh/config 中的 Host 列表

**步骤**：

1. 调用 `ssh_config_list`（默认参数）

**预期**：

- 返回 `hosts` 数组，每项含 `host` 及已配置的 `hostName`、`user`、`port`、`identityFile` 等字段
- Host 多别名（`Host a b c`）一次返回多条
- 全局默认 `Host *` 字段被合并到具体 host
- 错误格式（缺 HostName）不导致整个 list 崩溃

---

## 2. 连接管理（connect / disconnect / reconnect / list_sessions）

### connect-01: 通过 configHost

**步骤**：

1. `ssh_connect(configHost="<config-alias>")`
2. `ssh_list_sessions`
3. `ssh_disconnect(alias=<config-alias>)`

**预期**：connect 返回 success，list_sessions 含该 alias，disconnect 后再 list 不含

### connect-02: 显式 host/user/keyPath

**步骤**：

1. `ssh_connect(host=<ip>, user=<user>, keyPath=<path>, alias="<alias>")`
2. `ssh_exec(alias="<alias>", command="whoami")`

**预期**：whoami 返回 user 与 connect 时一致

### connect-03: 错误密钥路径

**步骤**：`ssh_connect(host=..., user=..., keyPath="~/.ssh/mcp-nonexistent-key")`

**预期**：白名单内不存在的路径返回明确的 `ENOENT`/`no such file` 错误，不挂死，错误中的 `connectionStep="key_read"`
；白名单外路径单独返回安全校验错误，不要求回显原始路径

### connect-agent-none-01

**步骤**：使用本次测试创建的 SSH config，分别在目标 Host 和 `Host *` 设置
`IdentityAgent none`；覆盖密码、私钥、ProxyJump 私钥，以及显式参数和模板提供 agent 的情况；在 mock
ssh2 中设置一个环境 socket，连接后重连，再用可用密钥执行隔离的 rsync fixture

**预期**：`none` 不作为 socket 预检，不传给 ssh2，也不使用
`SSH_AUTH_SOCK`；密码和私钥连接可完成；目标与跳板机配置即使含私钥也保留 `none`；显式 agent 优先于模板，模板优先于 SSH
config；重连和配置 fingerprint 保留禁用语义；外部 ssh/rsync 不继承环境 socket，ssh 参数含
`IdentityAgent=none`，密钥仍可使用 rsync；其他不存在的显式 socket 仍拒绝连接

### connect-no-delay-01

**步骤**：执行持久回归，在直连和跳板底层 socket 创建后记录客户端 `setNoDelay` 调用；受控服务器接受 TCP 后主动关闭连接，使用默认连接期限完成真实信任读取与 Windows 权限准备，再校验握手前断开和 pending 清理
使用自有 known_hosts 文件覆盖 Windows 真实权限查询，随后按 `sync-parallel-01` 用自有原生 sshd 测量小文件同步，检查大文件校验和重连

**预期**：受控服务器实际接受两次 TCP 连接，每次请求因握手前连接中断而失败；每个新客户端在调用 `connect` 后启用
`setNoDelay(true)`，连接失败不残留 pending 状态；跳板与重连使用同一设置，SFTP-only、内容校验和超时语义保持，不使用诊断
preload 代替当前代码验收

### connect-ready-timeout-01

**步骤**：连接一个可建立 TCP 但不完成 SSH ready 的受控目标，设置 `readyTimeout=1000`

**预期**：在有界时间内失败，返回 `failureStage="ready_timeout"`、`connectionStep="target_connect"` 和提高 `readyTimeout`
的 suggestion；jumpHost 未单独设置 `readyTimeout` 时继承顶层值

### reconnect-01

**步骤**：

1. connect 成功
2. 模拟服务端 close（`ssh_exec` 一个长时间命令然后服务端 timeout）
3. `ssh_reconnect(alias=...)`

**预期**：重连成功，原 alias 可继续 exec；调用旧 client `end()` 前，绑定旧连接的 operation 进入
`unknown`，PTY 和 forward 被关闭，rsync capability cache 被清除；新 client ready 后旧 client 才触发 `close`
也不会遗留旧资源或阻止新 remote
forward 注册 dispatcher；旧 session 安排的自动重连 timer 在同 alias 已发布新 session 后不得调用 reconnect 或断开新 client

### connect-mutex-01: per-alias mutex（C.8 验证）

**步骤**：并发 2 次完整配置相同的
`ssh_connect(configHost="<alias>")`；在第一条连接仍为 pending 时，再使用同一 alias 分别改变 host、认证、`runAs`、环境变量或
jump
host 发起连接

**预期**：配置相同的两次调用都返回 success，但底层只建一个连接，第二次复用 pending
Promise；任一连接语义不同的调用立即拒绝，不得复用 pending Promise

### connect-template-01: template + runAs

**步骤**：设置 `SSH_MCP_TEMPLATES`，包含 host/user/port/runAs/defaultEnv；
`ssh_connect(template="<template>", alias="<alias>")`；`ssh_exec(alias="<alias>", command="whoami && echo $TEST_ENV")`

**预期**：whoami 返回 runAs 用户，环境变量来自 defaultEnv；`ssh_exec(..., useLoginUser=true)` 返回登录用户；connect 返回
`identity`、`loginUser`、`runAs`、`reused`、`defaultEnvKeys`；`ssh_list_sessions` 返回 canonical `identity`

### connect-template-validation-01: template 字段校验

**步骤**：在 `SSH_MCP_TEMPLATES` 或 `~/.mcp-ssh/templates.json` 中定义一个端口为 `0`、小数、超过 `65535`
或 jumpHost 缺少 `user` 的模板，再调用 `ssh_connect(template=<template>)`

**预期**：连接请求不会发出，错误包含模板名和无效字段路径，不包含密码、私钥内容、keyPath 或完整模板配置

### connect-reusable-sessions-01: 同 identity alias 候选

**步骤**：

1. `ssh_connect(host=<host>, user=<user>, keyPath=<path>, alias="mcp-test-a")`
2. `ssh_connect(host=<host>, user=<user>, keyPath=<path>, alias="mcp-test-b")`

**预期**：第二次 connect 返回 `identity`，`reusableSessions` 含 `mcp-test-a`，并给出可直接复用已有 alias 的 suggestion

### connect-alias-conflict-01: alias 配置冲突

**步骤**：

1. `ssh_connect(host=<host-a>, user=<user>, keyPath=<path>, alias="mcp-conflict", runAs="app", env={REGION:"one"})`
2. 使用同一 alias 分别改变 host、认证、`runAs`、环境变量或 jump host 再调用 `ssh_connect`

**预期**：每个配置冲突的 connect 都被拒绝，包括 identity 相同但会话语义不同的情况；错误包含 existing identity、requested
identity 和更换 alias 或先 disconnect 的 suggestion；成功响应中的 identity、loginUser、runAs 和 env
keys 来自实际发布的 session

---

## 3. 命令执行（exec / exec_as_user / exec_batch / exec_parallel / exec_sudo）

### exec-01: 基本

**步骤**：`ssh_exec(alias=..., command="echo hello && whoami")`

**预期**：stdout 含 "hello"，exitCode=0；返回 `loginUser`、`effectiveUser`、`identity`、`envInjectedKeys`

### exec-02: 工作目录 + 环境变量

**步骤**：`ssh_exec(alias=..., command="pwd && echo $TESTVAR", cwd="/tmp", env={TESTVAR: "abc"})`

**预期**：stdout 第一行 "/tmp"，第二行 "abc"

### exec-03: ~ 路径展开

**步骤**：`ssh_exec(alias=..., command="echo ~/")`

**预期**：返回展开后的 home 路径（如 /home/<user>/），不是字面 ~

### exec-as-user-01: with loadProfile

**步骤**：`ssh_exec_as_user(alias=..., command="whoami && echo $PATH", targetUser="<targetUser>", loadProfile=true)`

**预期**：whoami=<targetUser>，PATH 含 .bashrc/.zshrc 中定义的路径

### exec-as-user-02: without loadProfile

**步骤**：`ssh_exec_as_user(alias=..., command="echo $PATH", targetUser="<targetUser>", loadProfile=false)`

**预期**：返回，但 PATH 不含 .bashrc 中定义的路径（仅 /etc/profile 默认）

### exec-batch-01

**步骤**：`ssh_exec_batch(alias=..., commands=["echo a", "echo b"])`

**预期**：两条都执行，按顺序返回 stdout

### exec-parallel-01

**步骤**：先 connect 两个 alias（可指向同 host 不同 alias），再
`ssh_exec_parallel(aliases=[a1, a2], command="hostname")`

**预期**：两个 alias 都返回 hostname

### exec-sudo-identity-01

**步骤**：建立含连接级 `runAs` 的会话，分别以默认参数、显式 `runAs` 和 `useLoginUser=true` 调用
`ssh_exec_sudo`，密码和无密码分支都覆盖

**预期**：两条分支与 `ssh_exec` 使用相同身份优先级。返回的 `effectiveUser` 依次反映连接级用户、参数用户或登录用户

### quick-exec-timeout-01

**步骤**：并发执行两个 `ssh_quick_exec`，分别设置短 `readyTimeout` 和独立命令 `timeout`

**预期**：每次调用使用独立临时连接，不互相 disconnect。连接阶段只受 `readyTimeout` 限制，连接成功后的命令只受 `timeout`
限制

### exec-timeout-01

**步骤**：`ssh_exec(alias=..., command="sleep 5", timeout=2000)`

**预期**：timeout 错误明确，不挂死；返回 `failureKind="timeout"`、`timedOut=true`、
`stdoutHead/stdoutTail/stderrHead/stderrTail`、`stdoutBytes/stderrBytes`、`recommendedReadCommand`；`loadProfile=true`
时 suggestions 含 `loadProfile=false` 或提高 timeout

### exec-max-output-01

**步骤**：`ssh_exec(alias=..., command="yes x | head -1000", maxOutputSize=100)`

**预期**：返回 `stdoutTruncated=true`、`stdoutBytes`、`stderrBytes`、`stdoutHead`、`stdoutTail`、`maxOutputSize` 和
`recommendedReadCommand`

### exec-utf8-chunks-01

**步骤**：故障注入把中文 BMP 字符和四字节 emoji 分散到多个 stdout/stderr data
chunk，在普通 exec 和带密码的 sudo 分支分别执行；最后一个 chunk 后触发 close

**预期**：stdout/stderr 与原文一致，不含替换字符；`stdoutBytes`/`stderrBytes`
等于原始 Buffer 字节数；close 时处理增量解码器残余，重复终态事件不追加输出

### exec-command-risk-01

**步骤**：只在 mock handler 中输入下列命令检查 `ssh_exec`
风险分类，不在真实主机执行：`grep -R secret /tmp`、`python app.py`、`tail -f /tmp/x`、`kill 1`、`systemctl restart x`、
`echo secret-marker`、`su - appuser -c whoami`、`curl --token=xxx`，另用 cmd 的
`taskkill /F /PID 1` 和 PowerShell 的 `Remove-Item -Recurse C:\\Test` 测试

**预期**：只读搜索、普通解释器和敏感词输出不误报；破坏性、提权、凭据参数、进程控制和资源使用分别返回对应的
`commandRisk.categories` 与 `signals`

### G091 有界搜索分类

自动入口：`test/ssh-regressions.test.mjs`，名称包含 `G091`

验收：公开 `ssh_exec` 和 `ssh_exec_batch` 省略 timeout 时按实际默认 30000 ms 分类；显式 300000 ms 为有界，600000 ms 下无界 find 与递归 grep 返回
`unbounded_search`
数字 `-maxdepth` 限定的 find 不报告无界；同请求中另一个无界搜索、破坏性命令和 `tail -f` 继续分别返回风险，执行次数与结果保持

### exec-command-risk-heredoc-01

**步骤**：仅调用分类函数和 mock `ssh_exec`/`ssh_exec_batch` handler，不在真实主机执行覆盖
`python3 -I - <<'PY'\nprint(oct(0o100600 & 0o777))\nPY`，以及引用、未引用、部分引用、反斜杠引用、空 delimiter、`<<-`
和同一命令的多个 here-doc，正文包含普通 `rm`、Python 位运算、`it's`、引号与
`&`，delimiter 后追加命令对照大小写不同、尾部多字、空格缩进和续行的 delimiter，以及 here-string 和引用或转义的 `<<` 文本

**预期**：正文普通文本不产生 Shell 风险，delimiter 精确匹配后恢复检查，`<<-`
只移除行首 tab 引用及部分引用 delimiter 关闭正文展开；未引用正文中的
`$()`、反引号和嵌套命令替换仍报告对应风险双引号参数内有效命令替换会报告，单引号和转义后的替换文本不报告 mock
handler 收到原始命令，分类不改变执行次数、`success`、退出码或输出，执行失败仍按原结果返回

### exec-command-risk-background-01

**步骤**：仅调用分类函数和 mock handler，以 `sleep 1 &` 分别在 EOF、空格、tab 和换行结尾测试覆盖 here-doc
delimiter 后、引用或转义参数后、重定向后，以及命令替换内的后台操作对照 `&&`、`2>&1`、`3<&0`、`&>`、引用内的 `&`、转义
`\\&` 和 Python `-c` 位运算

**预期**：后台操作返回 `level="high"`、`categories=["process-control"]`、`signals=["background_task"]`
逻辑连接、重定向、引用和转义文本不被当作后台操作，cmd 和 PowerShell 既有分类回归保持通过 Linux 上的 mock 与分类回归不代表
Windows 原生验证

### exec-script-01

**步骤**：`ssh_exec_script(alias=..., script="set -e\nwhoami\npwd", cwd="/tmp")`

**预期**：脚本执行成功，默认不返回 remotePath；连接级 `runAs` 或参数 `runAs`
生效时脚本仍保持 700 私有权限并能由目标用户执行； `keepScript=true` 时返回 remotePath 且远端文件存在

### exec-script-upload-timeout-01

**步骤**：故障注入让 `mktemp` 成功，但 SFTP write stream 不完成；调用
`ssh_exec_script(alias=..., script="printf never", timeout=25)`

**预期**：上传阶段在请求的 timeout 内失败，错误说明 SFTP 状态未知；不进入 chmod 或脚本执行阶段；默认清理开启时仍尝试删除远端临时文件

### log-query-recipe-01

**步骤**：写入 `/tmp/mcp-log-test/app.log`，用 `ssh_exec_script` 执行只读脚本，把
`grep -n -I -F "ERROR" /tmp/mcp-log-test/*.log | head -100` 写到 `/tmp/mcp-log-test/errors.txt`，再用
`ssh_read_file(alias=..., remotePath="/tmp/mcp-log-test/errors.txt", maxBytes=65536)` 读取

**预期**：`ssh_exec_script` 成功，`ssh_read_file` 返回内容包含 ERROR 行，并带
`read_offset`、`read_bytes`、`sample_kind`、 `remaining_bytes` 元数据

### exec-cwd-env-failure-01

**步骤**：调用 `ssh_exec(alias=..., cwd="/tmp/mcp-cwd-does-not-exist", env={"MCP_TEST":"1"})`，用户命令分别包含
`printf ignored; touch /tmp/mcp-cwd-env-executed`、换行后 `touch`、`false || touch`；在 `runAs + loadProfile`
路径重复故障注入

**预期**：均返回非零退出，目标文件不存在；`cd` 失败后不得执行 `export` 或完整用户命令中的任何部分；在 Bash 下执行
`set -o pipefail`、数组和 `[[ ... ]]` 时仍使用 Bash 语义，不得强制改用 `/bin/sh`

### operation-lifecycle-01

**步骤**：

1. `ssh_operation_start(alias=..., command="printf start; sleep 30; printf done")`
2. `ssh_operation_status(operationId=...)`
3. `ssh_operation_read(operationId=..., maxBytes=65536)`
4. `ssh_operation_cancel(operationId=...)`
5. 再次读取 status 和 output

**预期**：start 返回不可预测的 `operationId`，状态从 `starting/running` 进入
`cancelled`；status 返回已校验的 PID 和 marker 状态；read 返回字节偏移及有上限的 stdout/stderr；cancel 只在 marker 校验后执行

### operation-exit-code-01

**前置条件**：自有 Linux/POSIX Shell 环境；普通进程和会话首进程场景需要支持等待退出的 `setsid`

**步骤**：使用公开 `ssh_operation_start/status/read`，分别启动零退出、非零退出、带诊断 stderr 的零退出、`sh` 执行
`set -euo pipefail` 以及显式 `bash -lc` 对照；先以同一用户和同一路径的 `sh` 直接执行相同命令，记录原生 stdout、stderr 和退出码
`sh` 支持 `pipefail` 时按正常结果对照，不支持时核对实际非零退出；错误分支在具备该外壳的独立环境执行，记录具体条件
在自有 SSH fixture 中，让原 wrapper 分别从普通进程和会话首进程启动，再限制自有 PATH 使 `setsid` 不可见，重复零/非零退出

**预期**：status/read 的终态和退出码与实际命令一致，非零退出为 `failed`，零退出为
`completed`，stderr 非空不单独表示失败；marker、stdout/stderr 与 retention 元数据保留，不能将 `setsid`
派生时外层的提前退出当作业务完成；无 `setsid` 时
`processGroup=false`，仍保留真实退出码；持久回归必须执行实际 wrapper，不手工发射期望的退出码

### operation-missing-exit-metadata-01

**步骤**：使用自有本机 ssh2 Server，让 channel 输出合法 marker 和正文，分别不发送退出元数据、发送 exit 0、发送 exit 7，再关闭
channel；数字退出状态在 EOF 前发送
通道替身另覆盖 null/undefined 退出码、空信号、有效 TERM 和取消/关闭竞态

**预期**：无退出码和信号时为 `unknown`、`exitCode=null`，序列化后字段仍存在，输出、marker、PID、finishedAt 和 expiresAt 保留
exit 0 为 completed，exit 7 或有效信号为 failed，已确认取消仍为 cancelled，关闭 channel 不等于已确认远端失败

### operation-cancel-shell-01

**前置条件**：自有 Linux 进程、可读取自身 `/proc/<pid>/environ`，本地 `sh` 和 Bash 可用

**步骤**：在两种 Shell 中分别为本次创建的单 PID 和进程组执行取消；故障注入使用错误 marker，确认拒绝且原进程继续存在，随后使用合法身份取消；公开
MCP 在普通进程和会话首进程中验证 marker/running、
cancel、status/read 的完整链路

**预期**：错误身份不发送信号；合法身份成功发送 TERM，公开记录进入
`cancelled`，后续命令未执行，输出和系统终止诊断原样保留；清理阶段终止自有进程不计产品取消成功，不终止其他进程，不放宽
marker/PID 校验

### operation-marker-preamble-01

**步骤**：使用会向 stderr 写入 profile
warning 的账号启动 operation，warning 后再输出合法 marker；另用故障注入测试发送 warning、错误 token marker 和超长 marker

**预期**：合法 marker 前的 warning 保留在 operation stderr，状态进入 `running`；warning 未换行且 marker 紧随其后、marker
prefix 跨两个 data
chunk 时仍识别 marker，并只把 warning 保存到 stderr；使用 marker 前缀但 token、长度或进程元数据错误时状态进入 `failed`
终态，`finishedAt`/`expiresAt` 已设置且 channel 被销毁；marker 本身仍受 512 字节限制

### operation-early-close-01

**步骤**：故障注入让 `client.exec` callback 内的 channel 在 callback 返回前依次输出合法 marker 并触发 close

**预期**：operation listener 在 exec callback 返回前已经安装，start 返回 `completed` 终态，`markerVerified=true`，
`finishedAt` 非空且 `expiresAt=finishedAt+retentionMs`，不得永久停留在 `starting` 或 `running`

### operation-start-stale-session-01

**步骤**：故障注入延迟 `client.exec` callback，在 callback 返回前 disconnect；另一次在同 alias
reconnect 到新 client 后再释放旧 callback

**预期**：两种情况都拒绝 operation start，旧 callback 返回的 stream 被销毁，已创建的 operation
record 进入终态并按 retention 过期

### operation-start-timeout-01

**步骤**：故障注入让 SSH 服务端保持连接但不回应 operation 的 channel-open/exec request，设置
`startTimeoutMs=1000`；等待期间调用 list，并对同 alias 再启动一次 operation；超时后释放原 callback

**预期**：等待期间 list 可见 `starting` record，第二次 start 被拒绝并返回已有
`operationId`；首个 start 在 1 秒后返回 timeout，details 含同一 `operationId`，record 为 `unknown` 且设置
`finishedAt`/`expiresAt`；迟到 stream 被销毁，原 callback 返回或 alias 断开前不允许累积同 alias pending start

### session-callback-stale-01

**步骤**：分别延迟普通 exec、SFTP 和 PTY start
callback，在 callback 返回前 disconnect 并用同 alias 放入新 client，再释放旧 callback；另让 sudo exec
callback 在 timeout 后返回

**预期**：旧 session 的 exec、SFTP 和 PTY 资源都被销毁并拒绝发布，`ssh_pty_list` 不出现旧 PTY；sudo
stream 被关闭且不写入密码；目标连接在 jump host `forwardOut` pending 阶段被取消后，延迟返回的 jump
channel 同时执行 destroy 和 close

### operation-utf8-read-01

**步骤**：启动分块输出多字节 UTF-8 字符的 operation，多次调用 `ssh_operation_read`，让 `maxBytes`
落在字符中间，再使用 continuation byte 作为 offset 调用一次

**预期**：正常读取不会返回替换字符，`nextStdoutOffset` 停在完整字符边界；过小 `maxBytes` 或 continuation-byte
offset 返回明确 UTF-8 boundary 错误

### operation-disconnect-01

**步骤**：启动 `sleep 60` operation 后调用 `ssh_disconnect(alias=...)`，再查询 operation status

**预期**：状态为 `unknown`，结果明确说明远端进程状态无法确认，不报告任务已经停止

### operation-output-limit-01

**步骤**：启动持续输出命令，设置 `maxOutputBytes=1024`，完成后分块调用 `ssh_operation_read`

**预期**：实际输出计数继续增长，保存输出不超过 1024 字节，返回 truncation 字段；单次 read 受 `maxBytes` 限制

---

## 4. PTY 会话（pty_*）

### pty-01: 启动 + 读取 + 写入 + 关闭

**步骤**：

1. `ssh_pty_start(alias=..., command="bash")` → ptyId
2. `ssh_pty_write(ptyId=..., data="echo pty_test\r")`
3. 等 100ms
4. `ssh_pty_read(ptyId=..., mode="screen")`
5. `ssh_pty_close(ptyId=...)`

**预期**：read 输出含 "pty_test"，返回 `lastInputAt`、`lastOutputAt`、`lastReadAt`、
`unreadRawBytes`、`rawBufferLimit`、`rawBufferTruncated`、`foregroundProcess`；list 项另含
`bufferSize`，close 后 ptyId 失效

### pty-02: top 全屏刷新

**步骤**：

1. `ssh_pty_start(alias=..., command='top -b -n 1 -p "$$"')` → ptyId，仅观察本次测试 shell 的 PID
2. 1s 后 `ssh_pty_read(ptyId=..., mode="screen")`
3. close

**预期**：命令自然结束后仍可读取最终 screen viewport（不含历史滚屏），含 PID/CPU 列头，返回
`active=false`；显式 close 后 ptyId 失效

### pty-03: raw 模式

**步骤**：`ssh_pty_read(ptyId=..., mode="raw")`

**预期**：包含 ANSI 转义序列原文

### pty-utf8-byte-limit-01

**步骤**：使用 4 到 7 字节的 `bufferSize`，把中文字符和 emoji 跨多个 data
chunk 写入 PTY，使总输出超过限制；依次执行 screen 读取、`raw clear=false`、默认 raw clear 和 list

**预期**：screen 正常解码；raw 的 `dataBase64`
解码后与保留的原始字节完全相同，包括边界处不完整 UTF-8 序列。`bufferSize`、`unreadRawBytes`、`rawBufferLimit`
按字节计数；溢出后 `rawBufferTruncated=true`。默认 raw
clear 的响应返回清理前计数和标志，随后 list 返回 0/false；screen 读取不清理 raw 状态

### pty-list-observability-01

**步骤**：创建 pty 后调用 `ssh_pty_list`

**预期**：会话项含 `lastInputAt`、`lastOutputAt`、`lastReadAt`、`bufferSize`、`unreadRawBytes`、
`rawBufferLimit`、`rawBufferTruncated`、`foregroundProcess`，三个 size 字段均按原始字节计数

### pty-write-backpressure-01

**步骤**：让 PTY 的输出读取端暂不消费，连续调用 `ssh_pty_write` 直到返回 `backpressured=true`

**预期**：响应仍为 `success=true` 和
`accepted=true`。backpressured 仅表示本地 buffer 达到高水位，不能报告输入未发送或已丢失

### pty-close-retry-01

**步骤**：故障注入 stream.close 或 terminal.dispose 失败后调用 `ssh_pty_close`，再移除故障重试

**预期**：首次返回 `failed` 或 `unknown`、`retryable=true`，`ssh_pty_list` 仍包含该会话。重试成功后才从列表移除

### pty-idle-timeout-01: idle-timeout 主动回收（C.7 验证）

**步骤**：

1. 在独立测试 MCP 进程启动前设置 `SSH_MCP_PTY_IDLE_TIMEOUT_MS=30000`，再创建持续输出的 PTY
2. 保持不读取 PTY，等待原有每 5 分钟执行一次的清理周期，设置 30 秒阈值仍须等待该周期
3. 检查 `ssh_pty_list`、测试 SSH channel 的关闭事件及 server stderr

**预期**：超时的 pty 自动 close 并产生 console.warn（非静默）

---

## 5. 端口转发（forward_*）

### forward-local-01

**步骤**：

1. 远端启动 HTTP server：`ssh_exec(... command="cd /tmp && python3 -m http.server 9999 &")`
2. `ssh_forward_local(alias=..., localPort=18888, remoteHost="127.0.0.1", remotePort=9999)`
3. 本地 `curl http://127.0.0.1:18888/` 验证内容
4. `ssh_forward_close(forwardId=...)`

**预期**：curl 返回远端 server 内容；close 后 curl 失败

### forward-loopback-only-01: localHost loopback enum（C.3 验证）

**步骤**：`ssh_forward_local(alias=..., localPort=0, localHost="0.0.0.0", remoteHost=..., remotePort=...)`

**预期**：schema 拒绝（不接受 0.0.0.0）

### forward-localPort-zero-01

**步骤**：`ssh_forward_local(alias=..., localPort=0, remoteHost=..., remotePort=...)`

**预期**：返回中 localPort 字段是实际分配端口（非 0）

### forward-remotePort-zero-01

**步骤**：`ssh_forward_remote(alias=..., remotePort=0, localHost="127.0.0.1", localPort=3000)`，记录返回的 `remotePort`
，通过该端口访问本地服务，再关闭 forward

**预期**：返回的 `remotePort` 为服务器实际分配的非零端口，list 使用同一端口，关闭时 `unforwardIn` 也使用该端口

### forward-pending-disconnect-01

**步骤**：故障注入延迟 local `listen`、remote `forwardIn` 和 local `forwardOut` callback，在 callback 完成前执行
`ssh_disconnect` 或 close，再释放 callback

**预期**：pending creation 立即失败且不会进入 list；延迟出现的本地 listener 被关闭，延迟分配的远端 listener 被
`unforwardIn`；同 alias 最多发出 32 个 pending `forwardOut`，后续本地连接直接关闭；local forward 的 `forwardOut`
callback 尚未返回时，force close 在 timeout 后返回 `success=false`、`retryable=true` 并保留状态，同 alias 新建 local
forward 被拒绝；callback 返回后 stream 被销毁，再用原 forwardId close 成功，已关闭状态不会被 callback 重新发布

### forward-list-01

**步骤**：建 2 个转发后 `ssh_forward_list`

**预期**：返回数组含两条记录。每条有 `lifecycle` 和 `acceptingConnections`，active 时为 `active`/`true`

### forward-list-closing-01

**步骤**：创建有活跃连接的 local forward，使用很短 timeout 调用 graceful close 后立即调用 `ssh_forward_list`

**预期**：转发仍在列表中，`lifecycle="closing"`、`acceptingConnections=false`。使用同一 forwardId force
close 后，列表项消失

### forward-close-graceful-01

**步骤**：创建 local forward，记录实际端口，调用
`ssh_forward_close(forwardId=..., mode="graceful", timeoutMs=5000)`，返回后立即在本地 bind 同一端口

**预期**：返回
`success=true`、`listenerReleased=true`、`closeMode="graceful"`，同一端口可立即 bind，forward 已从 list 删除

### forward-close-force-01

**步骤**：创建 local forward 并保持一个活跃连接，先用极短 timeout 执行 graceful close，再用同一 forwardId 执行
`ssh_forward_close(..., mode="force")`

**预期**：graceful timeout 返回 `success=false`、`retryable=true`，forward 仍在 list；force 同时销毁本地 socket 和 SSH
`forwardOut` channel，返回 `activeConnections=0`，等待 listener 释放后才删除状态

### forward-close-remote-failure-01

**步骤**：创建 remote forward，模拟 `unforwardIn` callback 失败或超时，再调用 list；另在 callback pending 期间触发新的
`tcp connection`

**预期**：失败返回
`remoteUnforwarded=false`、`retryable=true`，forward 状态保留，可使用同一 ID 重试；closing 期间的新连接被 reject，不会增加
`activeConnections` 或遗留 stream/socket；callback 完成后重试成功

### forward-close-remote-force-01

**步骤**：创建 remote forward，接收一条指向本地测试服务的活跃连接，再调用
`ssh_forward_close(forwardId=..., mode="force", timeoutMs=1000)`；让 stream 和 socket 的 close/error 都能到达

**预期**：首次 close 返回
`success=true`、`remoteUnforwarded=true`、`activeConnections=0`，不需要重试；同一连接两端事件只计数一次，forward 从 list 删除

### forward-idle-timeout-01: idle-timeout 主动回收（C.7 验证）

**步骤**：在独立测试 MCP 进程启动前设置 `SSH_MCP_FORWARD_IDLE_TIMEOUT_MS=30000`，创建自有 loopback forward
并验证一次流量；关闭该连接后保持无活动，等待原有每 5 分钟执行一次的清理周期，再检查 `ssh_forward_list`、监听端口和 server
stderr

**预期**：forward 从列表移除，监听端口已关闭，并产生 console.warn；正式进程的默认 1 小时阈值保持不变

---

## 6. 文件操作（upload / download / sync / read / write / file_info / list_dir / mkdir）

### file-write-read-01

**步骤**：

1. `ssh_write_file(alias=..., remotePath="/tmp/mcp-test-write", content="hello\n")`
2. `ssh_read_file(alias=..., remotePath="/tmp/mcp-test-write")`

**预期**：read 返回 "hello\n"，并包含
`total_size`、`read_offset`、`read_bytes`、`remaining_bytes`、`sample_kind`、`truncated`

### file-append-01

**步骤**：`ssh_write_file(alias=..., remotePath=..., content="more\n", append=true)` 后 `ssh_read_file`

**预期**：返回 `hello`、换行、`more`、换行

### file-read-range-01

**步骤**：写入 200 行测试文件后分别调用 `ssh_read_file(..., tail=true, maxBytes=64)`、
`ssh_read_file(..., offset=128, maxBytes=64)`、`ssh_read_file(..., lineRange="120-130")`

**预期**：返回内容符合尾部、字节范围和行范围；`sample_kind` 分别为 `tail`、`range`、`line_range`

### file-read-utf8-range-01

**步骤**：写入含多字节 UTF-8 字符的文件，让 `maxBytes` 落在字符中间，使用响应中的 `next_offset`
发起下一次读取；另传入字符中间的显式 `offset`

**预期**：每次 `content` 只含完整字符，并返回 `requested_offset`、实际 `read_offset`、`read_end` 和
`next_offset`。中间偏移返回 `details.code="invalid_text_offset"`，包含请求偏移和实际使用的编码

### file-read-encoding-boundary-01

**步骤**：通过公开 `ssh_read_file` handler 读取 UTF-16LE/BE 的普通字符、代理对、BOM 和 EOF 无效编码；将 `maxBytes`
分别设为 1、2、3 和能容纳完整字符的值，使用 `next_offset` 继续；把 code unit 和代理对分散到不同 SFTP chunk；另用
`binary=true` 每次读取一个字节；真实 SFTP fixture 另测试首次 UTF-8 解码失败、UTF-16 代理对中间偏移和远端拒绝打开文件

**预期**：预算不足时返回 `maxBytes is too small`，包括 `auto` 模式下 `maxBytes=1` 的 UTF-16 BOM；EOF 处奇数字节、孤立代理和无效编码返回 `details.code="invalid_text_encoding"`，显式偏移指向字符中间时返回 `details.code="invalid_text_offset"`
SFTP 打开失败保留服务端错误；BOM 字节计入 `next_offset`，正文读取遵守 `maxBytes`；binary 原样返回字节并按实际长度前移

### file-read-line-metadata-01

**步骤**：对 UTF-8、UTF-16LE/BE 和 binary，以公开 handler 读取 `hello\r\nworld\r\n` 的
`lineRange="1-2"`；预算覆盖第一行内部、完整第一行、第二行内部和完整两行；再用非 ASCII 字符验证解码丢弃末尾不完整字符的情况，改变
chunk 边界并覆盖 UTF-16 奇数字节预算

**预期**：`line_start`、`line_end` 和 `final_line_terminated` 只描述 `read_bytes`
对应的返回前缀；第一行截断仍有行号，完整第一行后没有返回第二行字节时不能计入第二行；CRLF 和 UTF-16 换行宽度正确；binary 部分
code
unit 原样返回；metadata 不发起额外远端读取

### file-sftp-timeout-01

**步骤**：传入短 `timeout`，分别在只读查询、上传前预检、写入和原子改名阶段确认请求已发出，再延迟对应的 SFTP 应答至超时

**预期**：按实际阶段检查响应顶层字段

- `ssh_file_info` 的 stat、`ssh_list_dir` 的 readdir 或 `ssh_read_file` 的读取超时：`operationStatus="unknown"`、`retryable=true`
- `ssh_upload` 在上传前等待 stat 超时：尚未开始写入，`operationStatus="failed"`、`failureStage="preflight"`、`acknowledgedBytes=0`、`retryable=true`；`diagnostics.remoteProbe.operationStatus="unknown"`，保留探测超时信息
- 上传或写入已派发 OPEN、WRITE、CLOSE，或原子上传已派发 rename，未收到应答：`operationStatus="unknown"`、`retryable=false`，保留失败阶段和已确认字节数；rename 结果未知时 `targetReplaced=null`

超时后再返回应答，确认迟到的回调不会把失败改为成功；重试前检查实际远端或本地状态

### file-read-limit-01

**步骤**：`ssh_read_file(alias=..., remotePath="/tmp/mcp-test-write", maxBytes=16777217)`

**预期**：schema 层拒绝请求，不发起远端传输；文档说明默认 1 MiB，最大 16 MiB

### file-info-01

**步骤**：`ssh_file_info(alias=..., remotePath="/tmp/mcp-test-write")`

**预期**：含 size、mtime、数值 `mode` 和 `permissions`；对 4755、2644、1755 等权限分别返回完整特殊位及对应的 `s/S/t/T`
展示

### list-dir-01

**步骤**：在自有测试目录准备超过 100 个条目，调用
`ssh_list_dir(alias=..., remotePath=<test-dir>, showHidden=false)`，不传名称、时间或分页参数，再用 `showHidden=true`
重复

**预期**：响应保持 `{success, path, count, files}`，`files`
含全部可见条目，目录优先并按名称排序，不附加分页字段；`showHidden=true` 包含点开头名称，单独传 `timeout` 仍保持完整响应

### list-dir-filter-01

**步骤**：为自有文件设置连续秒级 mtime，以 `namePattern="*.log"`、带时区的 `modifiedAfter` 和 `modifiedBefore`
联合查询；覆盖起点、终点、等价时区、亚毫秒边界、相等起止、隐藏文件、空匹配、区分大小写、字面
`+`/`[]`、换行和多字节名称，再输入无时区时间、无效日期和起点晚于终点的区间

**预期**：名称、时间和隐藏文件条件取交集，包含区间下界、排除上界，相等起止返回空结果；名称通配复用同步 exclude 的
`*`/`?` 语义；非法参数在 SFTP 读取前拒绝

### list-dir-page-01

**步骤**：在稳定的自有目录以 `namePattern="*"` 查询，未指定条数或字节预算；再以较小 `limit` 和 `maxBytes` 反复使用
`next_offset` 续查，覆盖末页、空目录、超过末尾的偏移，以及负数、小数或超出安全整数范围的参数

**预期**：有界模式默认最多 100 条、65536 UTF-8 字节；`count` 为本页条数，`total_count`
为匹配总数，`next_offset=offset+count`，`has_more`
准确；稳定目录所有分页的并集与完整列表一致，无重复或遗漏，末尾空页保留请求偏移；非法数值在远端读取前拒绝

### list-dir-byte-01

**步骤**：准备含中文、四字节字符、引号和换行的条目，按实际响应 `content[0].text`
计算 UTF-8 字节数，分别使用恰好可容纳与少一个字节的
`maxBytes`；覆盖分页元数据也无法容纳、首项超预算、已有前缀可返回但下一项超预算，以及偏移位数变化

**预期**：成功 JSON 文本连同元数据和格式空白不超预算，不按字符串字符数或仅条目正文计费；条目无法完整返回时使用
`LIST_DIR_MAX_BYTES_TOO_SMALL` 与 `requiredBytes` 报错，错误响应保留
`offset`/`next_offset`，不返回无进度成功页，不跳过超预算条目；错误诊断不受成功响应预算约束

### list-dir-internal-01

**步骤**：公开目录调用返回有界页后，直接内部 `listDir`
读取超过 100 项的同一目录；通过 SFTP 递归下载并请求 count、SHA-256 和 staleFiles 校验，覆盖隐藏文件、子目录及排序靠后的文件；另让被筛选或分页排除的条目含非法名称

**预期**：内部列表完整，递归下载和目录校验不受公开分页默认值影响；传输和校验结果匹配完整自有目录，非法名称仍在构造子路径前拒绝；完整
`readdir` 后的响应分页不代表远端增量或快照一致性

### list-dir-stdio-01

**前置条件**：Linux、ssh 和 sshd 可用，测试账号可创建 loopback SSH/SFTP 服务；只使用临时 HOME、临时密钥和自有 master

**步骤**：执行 `test/openssh.test.mjs` 中的公开 stdio SFTP 目录用例，核对 initialize 的 server name/version，检查
`tools/list` 六个新字段，再经 `tools/call` 完成名称／时间交集、续页、字节错误及完整下载校验；用显式 OpenSSH master
alias 请求有界目录列表

**预期**：独立 stdio 进程的注册与实际 SFTP 结果一致，默认后端仍为 ssh2，OpenSSH alias 返回现有
`unsupported_backend`，不转用 ssh2/SFTP 或新增认证，关闭测试 MCP 后自有 master 仍存活；该结果只证明被测试的独立进程，当前用户
Host 加载身份单独核验

### mkdir-01

**步骤**：`ssh_mkdir(alias=..., remotePath="/tmp/mcp-test-dir/sub", recursive=true)` 后
`ssh_list_dir(/tmp/mcp-test-dir)`

**预期**：含 sub 子目录

### mkdir-02-metadata-outcome

**前置条件**：已构建的源码、已安装的 MCP SDK 和 ssh2，进程启动前使用临时 HOME/TMP；SFTP 协议在内存通道中传递，SDK 使用 InMemoryTransport

**步骤**：执行 `test/finding-regressions.test.mjs` 中的 `MKDIR-METADATA` 用例，经注册的 `ssh_mkdir` 执行非递归创建，使用真实 ssh2 SFTP 协议类确认 MKDIR 成功应答，再分别制造后续 SFTP 获取超时／拒绝、STAT 无应答超时和 STATUS permission denied；对照正常 STAT、主 MKDIR permission denied，以及目录已创建但主 MKDIR 未返回应答时的超时或通道关闭

**预期**：已确认创建时保持 `success=true`、`operationStatus="completed"`、`retryable=false`，元信息故障使用 `metadataStatus="unavailable"` 和独立 `metadataError`，后者保留原错误或超时详情；缺失的属主、组和权限字段省略，目录仍存在，单次调用仅派发一次 MKDIR，迟到的元信息 SFTP 资源关闭且不派发 STAT；主创建被拒绝时保留服务端错误，已派发但应答不可用时返回 `operationStatus="unknown"`、`failureStage="mkdir"` 及 `mkdirPath`，两种情况均停止元信息请求，所有自有 SFTP wrapper 关闭

**验证范围**：实际 SDK 注册及调用、ssh2 SFTP 编解码和本地临时目录；真实 SSH 传输、远端 sshd 和现场账号权限使用独立环境验收

### upload-01

**步骤**：本地 `echo "abc" > /tmp/mcp-up.txt`；
`ssh_upload(alias=..., localPath="/tmp/mcp-up.txt", remotePath="/tmp/mcp-up-r.txt")`；`ssh_read_file(.../mcp-up-r.txt)`

**预期**：返回 "abc\n"；默认 upload 响应含 `diagnostics.local`、`diagnostics.remoteParent`，省略 `verification`

**校验对照**：使用相同路径并显式传入 `verifySize=true`、`verifyMd5=true` 后再次上传，响应包含 `verification`，所请求的 size
和 md5 校验一致

### upload-02-directory-reject

**步骤**：`ssh_upload(alias=..., localPath="/tmp", remotePath="/tmp/mcp-up-dir")`

**预期**：返回 `success=false`、`code="UPLOAD_PATH_IS_DIRECTORY"`，suggestion 指向 `ssh_sync`

### upload-03-large-file-suggestion

**步骤**：上传超过 100MB 的单文件

**预期**：上传成功时返回 `suggestion` 和 `recommendedSync`，提示大文件优先使用 `ssh_sync`

### upload-04-atomic-verify

**步骤**：本地 `echo "abc" > /tmp/mcp-up-verify.txt`，再调用：

```text
ssh_upload(
    alias=...,
    localPath="/tmp/mcp-up-verify.txt",
    remotePath="/tmp/mcp-up-verify-r.txt",
    atomic=true,
    verifySize=true,
    verifyMd5=true,
    verifyMode="0644"
)
```

**预期**：返回 `atomic=true`；`diagnostics.tempRemotePath` 包含不可预测随机段，临时文件使用 SFTP `wx` 独占创建；
`finalRemotePath` 为最终目标，`verifiedRemotePath` 与 `verifiedTempRemotePath` 指向临时校验路径，
`verification.actual.remotePath` 与该临时路径相同；校验通过后才 rename，目标文件内容为 "abc\n"，临时路径不再存在，
`targetReplaced=true`

### upload-special-mode-verify-01

**步骤**：让 SFTP stat 返回 mode 4755，分别以 `verifyMode="0755"`、`verifyMode="4755"` 和 `verifyMode="-rwsr-xr-x"`
执行单文件 upload 校验

**预期**：0755 校验失败，4755 和权限文本校验成功；实际结果保留数值 mode 和
`-rwsr-xr-x`，判断不依赖 permissions 文本反向转换；创建新内容时仍只使用 0777 范围内的权限位

### upload-atomic-verification-failure-01

**步骤**：远端目标先写入 `original`，执行 `atomic=true` 上传并故障注入 size、MD5、mode、owner 或 mtime 任一校验失败

**预期**：返回 `success=false`、`transferSuccess=true`、`targetReplaced=false`，远端目标仍为
`original`，临时文件已删除且未调用rename

### upload-atomic-rename-01

**步骤**：分别对已有目标和不存在的目标执行 `atomic=true` 上传，校验通过后模拟 rename API 同步抛错、服务端明确拒绝、改名已完成但回执丢失，以及超时后才返回成功；记录改名和删除请求，检查目标及临时路径的实际内容

**预期**：已有目标使用 OpenSSH `posix-rename@openssh.com` 扩展，不存在的目标使用标准 SFTP rename

以下失败均返回 `transferSuccess=true`、`failureStage="rename"`、`retryable=false`，已确认字节数等于上传文件大小

- 请求未发出或服务端明确拒绝：`operationStatus="failed"`、`targetReplaced=false`、`targetReplacementStatus="not_replaced"`，目标保持原状，工具尝试删除本次上传的临时文件
- 请求已发出，回执丢失或超时：`operationStatus="unknown"`、`targetReplaced=null`、`targetReplacementStatus="unknown"`，工具跳过删除并返回 `cleanupWarning`；迟到的成功回调不改变已返回的结果，重试前检查目标和临时路径

### download-01

**步骤**：`ssh_write_file(... remotePath="/tmp/mcp-dn-r.txt", content="xyz\n")`；
`ssh_download(alias=..., remotePath="/tmp/mcp-dn-r.txt", localPath="/tmp/mcp-dn.txt")`；本地 cat

**预期**：本地 mcp-dn.txt 含 "xyz\n"，响应含 `atomic=true`，目标目录不残留 `.mcp-tmp-*` 文件

### download-mode-01

**步骤**：分别下载到不存在的目标，以及 mode 为 0600、0750、4755 的既有普通文件；传输暂停在临时文件已创建、尚未完成的阶段检查临时
mode

**预期**：传输中的临时文件为 0600；新目标最终为 0600；0600 和 0750 目标保留原 `rwx`
位；4755 目标最终为 0755，不复制 setuid/setgid/sticky；内容均在完整传输后原子替换

### download-nonregular-target-01

**步骤**：把本地目标分别设为 symlink、目录和 FIFO，再调用 `ssh_download`

**预期**：三类目标都在 SFTP stat/read stream 创建前被拒绝；symlink 指向的文件保持不变，同目录不产生临时文件

### download-atomic-failure-01

**步骤**：本地目标先写入 `original`，分别故障注入 SFTP read stream 在写入部分数据后报错，以及无错误但在 `stat.size`
之前提前EOF

**预期**：两种情况都返回失败，本地目标仍为 `original`，同目录临时文件已删除

### sftp-only-upload-01

**步骤**：使用仅开放 SFTP、拒绝 exec 的账号执行普通 `ssh_upload`、`ssh_download`、`ssh_mkdir(recursive=true)`
和带 MD5/size/mode 校验的单文件上传；在 BSD 主机重复普通上传

**预期**：父目录和目标探测、递归建目录、哈希、rename 与清理均通过 SFTP 完成，不调用 GNU
`stat`、`md5sum`、`sha256sum`、`mkdir`、 `mv` 或 `rm`；显式目录 manifest 校验不属于此用例

### list-dir-hostile-name-01

**步骤**：故障注入 SFTP `readdir`，分别返回空名称、`../escape`、绝对路径、含 `/`、含 `\\`、`.`、`..` 和 NUL 的 filename

**预期**：每个输入都在构造本地或远端子路径前被拒绝，不创建白名单外文件

### sync-upload-01

**步骤**：本地建目录树 /tmp/mcp-sync/{a.txt,b/c.txt}；
`ssh_sync(alias=..., localPath="/tmp/mcp-sync", remotePath="/tmp/mcp-sync-r", direction="upload", recursive=true)`
；远端验证树形结构

**预期**：

- 远端文件全部存在；sync 优先用 rsync（如可用），否则回退 SFTP
- 返回 `transport`、`duration`、`dryRun`、`stats`、`diagnostics.localBefore`、`diagnostics.localAfter` 和
  `diagnostics.remoteParent`；stats 含 added/updated/deleted/skipped/failed
- SFTP 单文件同步的底层 size、mode/permissions 和 mtime 位于 `transportVerification`
- 只有 `verify.sha256=true` 才计算 SHA-256，省略或设为 `false` 时，两端哈希调用均为零；upload、download 均保留文件内容与传输字节统计
- 显式哈希校验的摘要与对比结果位于 `transportVerification` 和顶层 `verification`，超期时保留已完成字节数并返回 `unknown`
- 用户请求的 `verifyOwner`、`verifyMode` 或目录 `verify` 结果位于顶层 `verification`

### sync-sftp-preview-01

自动入口：`test/finding-regressions.test.mjs` 中的 `R-SSH-04`、`N122` 和 `N153`

**步骤**：预览单文件上传、下载以及目录同步，单文件使用已有目录或以分隔符结尾的目标路径，比较目标文件存在与缺失时的 `wouldOverwrite`，用合成 SFTP 元数据触发目录字节上限和文件上限

**预期**：单文件按实际目标判断覆盖，预览只读元数据，目录预览与实际传输共用遍历上限，达到上限时停止后续内容传输，已传文件数和字节数仍可查询

### sync-sftp-background-outcome-01

自动入口：`test/finding-regressions.test.mjs` 中的 `R-SSH-01` 至 `R-SSH-03`

**步骤**：确认首个文件已传输、子目录 MKDIR 已派发后取消，分别在单文件下载完成后的元信息读取和请求的哈希校验期间断开 alias 或取消任务，再读取终态与结果

**预期**：MKDIR 应答未知时，终态为 `unknown`，结果保留已传文件数和字节数，迟到应答不启动后续上传；断开时保留已确认下载结果；显式取消传输后的校验时，终态为 `cancelled`，哈希流关闭，结果保留 `transferSuccess=true`

### sync-exclude-01

**步骤**：建立 `sub/cache/ignored.log` 和 `other/cache/kept.log`，调用 `ssh_sync(..., exclude=["sub/cache/**"])`

**预期**：排除模式按源目录下相对路径解释，`sub/cache/ignored.log` 不传输，`other/cache/kept.log` 保留；不含 `/`
的模式继续按 basename 匹配

### G060 目录排除尾斜杠

自动入口：`test/ssh-regressions.test.mjs`，名称包含 `G060`

验收：`provider/` 排除任意层级的 provider 目录和子树，保留普通文件 provider；`nested/provider/` 仅匹配对应相对目录
SFTP 上传、下载和本地／远端／OpenSSH manifest 使用相同的目录类型，默认跳过 symlink 与显式 followSymlinks 的行为保持

### G086 同步校验参数预检

自动入口：`test/ssh-regressions.test.mjs`，名称包含 `G086`

验收：目录上传、download 或 dryRun 请求使用 `verifyOwner`／`verifyMode` 时，在任何传输和远端探测前返回 `UNSUPPORTED_SYNC_VERIFICATION`、
`transferSuccess=false`
单文件 upload 继续执行所请求校验，目录使用 `verify.owner`／`verify.mode`

源读取失败或路径策略拒绝时，`error` 保留原错误信息，`diagnostics.localBefore` 提供本地源路径的检查结果，工具在远端探测和传输前停止

- 源文件不存在：`diagnostics.localBefore.exists=false`
- 源文件存在但不在允许的目录内：`diagnostics.localBefore.allowList` 中 `configured=true`、`matched=false`

### sync-follow-symlink-allowlist-01

**步骤**：设置 `SSH_MCP_FILE_OPS_ALLOW_DIRS=/tmp/mcp-allowed`，对允许目录内的普通源目录调用
`ssh_sync(..., followSymlinks=true)`，分别让 rsync 和 SFTP 成为候选 transport

**预期**：请求在 transport 选择前被拒绝，错误说明 `followSymlinks=true` 不能与 `SSH_MCP_FILE_OPS_ALLOW_DIRS`
组合使用，SFTP channel、rsync capability probe 和文件传输均未启动；改用 `followSymlinks=false`
后，允许目录内的普通文件可以同步

### sync-directory-root-01

**步骤**：分别触发 rsync 和 SFTP，把本地目录 `/tmp/mcp-sync` 同步到目标 `/tmp/mcp-sync-r`

**预期**：两种 transport 都把源目录内容放到目标根目录，不额外生成 `/tmp/mcp-sync-r/mcp-sync`；目录源传 `recursive=false`
时明确拒绝

### sync-directory-verify-01

**步骤**：对含子目录和文件的目录调用
`ssh_sync(..., verify={count:true, sha256:true, owner:true, mode:true, staleFiles:true})`

**预期**：传输完成且所有已请求校验项一致时返回 `transferSuccess=true`、`verificationStatus="matched"`
和目录 summary；owner 或 mode 不一致时返回 `success=false`、`transferSuccess=true`、`verificationStatus="mismatched"`
及对应的 `checks.owner=false` 或
`checks.mode=false`，不自动 chown/chmod，完整 manifest 不进入响应，mismatch 样本不超过 20 个

SFTP 新目录使用目标端默认权限，新下载文件使用 0600，覆盖既有普通文件保留其 rwx 正例应准备 owner 和 mode 均匹配的目标；负例保留目录
mode 不同或新下载文件 mode 不同的场景，
确认校验失败没有被传输成功掩盖显式修改自有目标权限后重复同步，确认所有请求项匹配时成功，工具不代替调用方修改权限

### sync-directory-deadline-01

**步骤**：通过公开 ssh_sync callback 在 upload/download 中执行正常对照、阻塞本地哈希、阻塞目录元数据；传输完成后耗尽同一
operationTimeout
下载删除基线在传输前耗尽预算，OpenSSH manifest 替身依次消耗 capture/stat/consume/hash 的剩余预算；owner 与 ACL 路径检查实时剩余期限

**预期**：后置校验超期保留完成的文件数、字节数和 transferSuccess，整体 success=false，校验
failureStage=verification_timeout、status=unknown、timedOut=true
本次哈希流关闭，迟到元数据不触发后续遍历或 ACL；删除基线超期时传输不启动，OpenSSH 每阶段的预算递减；未显式请求 sha256 的原行为保持

### sync-directory-root-order-01

**步骤**：在自有目录放入 ASCII、大小写不同、NFC/NFD 不同与非 ASCII 文件名，使用正序、逆序和排列后的远端条目生成
manifest，再改变一个文件内容

**预期**：内容一致时根摘要不受枚举顺序影响，名称按原始 UTF-8 字节比较，未合并文件身份；内容不同仍报告 mismatch
文件系统无法同时保存这些不同名称时，仅该条件用例注明实际文件系统限制

### sync-directory-special-mode-01

**步骤**：在源目录中创建 setuid、setgid 和 sticky
mode 条目，生成本地与远端 manifest；再分别清除目标 manifest 中的特殊位并比较 `verify.mode`

**预期**：manifest 使用四位八进制 mode；特殊位一致时匹配，任一特殊位不同都返回 `checks.mode=false` 和 mode mismatch 样本

### sync-directory-delete-verify-01

**步骤**：使用 direct key path 或 SSH agent 的 rsync eligible session，目标目录先放入源目录没有的 `stale.txt`，调用
`ssh_sync(..., delete=true, verify={deletions:true})`；另用 password/SFTP session 验证拒绝路径

**预期**：rsync 路径在传输前采集目标 baseline，传输后 `checks.deletions=true`、`summary.deletionCandidates=1`、
`summary.deletedEntries=1`；SFTP 路径明确返回不支持 `delete=true`；只传 `verify.deletions=true` 而未传 `delete=true`
时返回 `DELETION_VERIFICATION_REQUIRES_DELETE`

### sync-directory-skipped-verify-01

**步骤**：目录中放入 symlink 和 FIFO，使用默认 `followSymlinks=false` 调用带 `verify` 的 `ssh_sync`

**预期**：传输返回 symlink/unsupported 的 skipped 数量和限量样本；校验返回 `skipped`，顶层 `success=false`，同时保留实际
`transferSuccess`

### sync-transport-selection-01

**步骤**：分别使用 direct key path、SSH agent、password、inline key 和 jumpHost session 调用 `ssh_sync`

**预期**：direct 已校验 key path 或可用 agent 可选择 rsync；password、inline key、jumpHost 选择 SFTP；响应包含
`selectedTransport`、`decisionReason`、`rsyncProbe` 和阶段耗时，未进入 rsync 探测时 `rsyncProbe.status="skipped"`
并返回reason，probe timeout/transport error 不缓存为“rsync 不存在”

### sync-shared-sftp-01: listDir sharedSftp 复用（D.1 验证）

**步骤**：在浅目录和至少 5 层的嵌套目录中放入相同文件，分别执行 SFTP 上传和下载，记录每个子会话打开与关闭，区分元信息准备和递归传输

**预期**：每次同步同时打开的 SFTP 子会话不超过 2 个，递归遍历和传输复用子会话；元信息准备单独计数，累计打开次数不随目录深度线性增长

### sync-parallel-01: SFTP 并发上传（D.7 验证）

**步骤**：sync 一个含 100 个小文件的目录，记录耗时

**预期**：耗时显著低于纯串行（1000 个 10KB 文件应 < 5s 而非 10s）

### path-whitelist-01: SSH_MCP_FILE_OPS_ALLOW_DIRS（C.10 验证）

**步骤**：

1. 设 `SSH_MCP_FILE_OPS_ALLOW_DIRS=/tmp:/home`
2. 重启 server
3. `ssh_upload(localPath="/etc/passwd", remotePath="/tmp/x")` 应被拒绝
4. `ssh_upload(localPath="/tmp/foo", remotePath="/tmp/x")` 应通过

**预期**：白名单生效，未设环境变量时不限制；本地白名单拒绝时，`diagnostics.local.allowList` 包含 `configured=true` 和 `matched=false`，远端目标保持原状；进入远端预检后的上传失败返回 `local` 和 `remoteParent` 诊断

---

## 7. 安全验证

### security-rsync-stderr-01: rsync 失败警告（C.9 验证）

**步骤**：用 mock 分别让远端 rsync 探测失败，以及在 rsync 已开始传输后返回非零退出码

**预期**：远端探测阶段失败时 `selectedTransport` 和 `decisionReason` 表明使用 SFTP，`rsyncProbe` 保留探测状态；传输开始后失败时返回
`operationStatus="unknown"`，不再发起第二次 SFTP 传输

### security-ssh-config-hostname-01: ssh-config hostname 字符白名单（C.5 验证）

**步骤**：编辑 `~/.ssh/config` 加入恶意 host：

```
Host evil
  HostName "1.2.3.4 -oProxyCommand=/bin/sh"
```

然后 `ssh_connect(configHost="evil")`

**预期**：解析时拒绝（包含 -o / 引号 / 空格的 hostname 不应被接受）

---

## 8. npm 发布包

### package-clean-build-01

**步骤**：先在 `dist/__stale-package-probe__.js` 写入测试内容，再执行 `npm pack --dry-run --json`

**预期**：发包生命周期重新构建 server，输出文件清单不含测试文件或其他已从 `src` 删除的构建产物；包内不含
`TESTING.md`、仓库外绝对路径或本机用户目录

**清理**：构建失败时删除测试文件；构建成功后测试文件应已被自动删除

---

## 9. Windows 与跨平台兼容性（S1-S14）

本节的 mock/fixture 回归运行
`npm test`，覆盖公开工具注册、SessionManager、SFTP 和 shell 构造；Windows 原生验收必须在隔离的 Windows runner 或 Windows
OpenSSH 测试端执行；Linux 上通过模拟分支不能标为原生 PASS

### Windows 原生准备与注册入口

1. 使用独立 Windows 源码、物理依赖副本、构建和结果目录，记录实际入口摘要及 initialize 版本；预先记录测试账户 SID、sshd／ssh-agent 服务状态、OpenSSH DefaultShell、机器 PATH、系统 sshd_config 摘要和原有 agent 注册表项
2. 从 PowerShell 7 启动 Git Bash，再进入 Node；Node 派发 Windows PowerShell 5.1 权限／进程控制检查，公开原生驱动也从该 Node 派发的 Windows PowerShell 5.1 启动；逐层记录 PID、ParentProcessId、程序路径和版本，保留继承的 `PSModulePath`，生产检查由 `getWindowsPowerShellEnv` 处理模块隔离
3. 在当前测试子进程设置私有 HOME、USERPROFILE、APPDATA、LOCALAPPDATA、TEMP、TMP 和 TMPDIR，创建相应目录；清除继承的 SSH_AUTH_SOCK、SSH_AGENT_PID、SSH_ASKPASS、模板和路径策略，再设置本次需要的值；经过 Git Bash 时使用 `MSYS2_ENV_CONV_EXCL=PSModulePath` 保留原父环境值，Windows 原生子进程环境移除本次 Git Bash 继承的 `*_POSIX_FD_STATE`，其他系统环境保留
4. 使用自有 loopback sshd、合成 host key、合成授权 key、独立端口和配置，核对 `sshd -t -f <私有配置>`，以 `sshd.exe -D -e -f <私有配置>` 启动并记录 PID／创建时间；系统 sshd 与其默认 cmd 保持原配置
5. 按共用入口执行 windows-native 的 setup，再 verify；需要定向检查 S2／S3／S7／S8 时，在已构建的模块副本及上述私有环境执行下面的连续测试，确保后继 S3 也参与同一阶段

```powershell
# 当前目录为独立仓库副本，Node、Git Bash 路径来自本次工具链记录
$sha = (git rev-parse HEAD).Trim()
$env:MSYS2_ENV_CONV_EXCL = 'PSModulePath'
& $GitBash --noprofile --norc -c 'exec "$@"' validation $Node.Replace('\', '/') `
  .github/scripts/validate.mjs --profile windows-native --expected-commit $sha `
  --allow-dirty --phase setup --output $SetupJson
if ($LASTEXITCODE -ne 0) { throw 'Windows setup failed' }
& $GitBash --noprofile --norc -c 'exec "$@"' validation $Node.Replace('\', '/') `
  .github/scripts/validate.mjs --profile windows-native --expected-commit $sha `
  --allow-dirty --phase verify --output $VerifyJson
if ($LASTEXITCODE -ne 0) { throw 'Windows verify failed' }
# 定向复验在模块目录执行，复用相同构建和私有 HOME
Push-Location mcp-ssh
try {
    & $Node --test '--test-name-pattern=S2|S3|S7|S8' test/windows-compatibility.test.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Windows continuous compatibility stage failed' }
} finally {
    Pop-Location
}
```

`$SetupJson`、`$VerifyJson` 为仓外绝对路径
原生 S8 的 `remote cmd`、`local Job Object`、`PowerShell PATH` 三个子项均须实际执行，核对复杂 argv、131072 字节 stdin／stdout、stderr marker、exit 17 和明确未启动；POSIX executable fixture 在 Windows 的条件 SKIP 单独保留

公开调用也保留完整父链：将以下两段分别保存为自有驱动目录中的 `windows-parent.mjs`、`start-public.ps1`，复用上文 `mcp-call.mjs`

```javascript
import { spawnSync } from 'node:child_process'
import path from 'node:path'
const env = { ...process.env }
for (const name of Object.keys(env)) {
    if (name.endsWith('_POSIX_FD_STATE')) delete env[name]
}
const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-File', ...process.argv.slice(2)], { env, stdio: 'inherit', windowsHide: true })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
```

```powershell
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Expected Windows PowerShell 5.1 parent' }
& $env:MCP_NODE $env:MCP_DRIVER $env:MCP_MODULE $env:MCP_NODE @args (Join-Path $env:MCP_MODULE 'dist/index.js')
exit $LASTEXITCODE
```

在已设置私有环境的 PowerShell 7 中，将 `MCP_NODE`、`MCP_DRIVER`、`MCP_MODULE` 分别设为本次 Node、mcp-call.mjs 和候选模块绝对路径，然后执行

```powershell
& $GitBash --noprofile --norc -c 'exec "$@"' validation $Node.Replace('\', '/') `
  (Join-Path $DriverRoot 'windows-parent.mjs') (Join-Path $DriverRoot 'start-public.ps1')
```

stdin 继续接受逐行公开调用；需要 SFTP／spawn 观察时，设置下文观察器的三个测试环境变量，并用所选 Node 将观察器绝对路径转换为 file URL，作为 `--import` 的单个参数传入，原候选入口保持

```powershell
$ObserverUrl = & $Node --input-type=module -e 'import { pathToFileURL } from "node:url"; console.log(pathToFileURL(process.argv[1]).href)' (Join-Path $DriverRoot 'observer.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Observer file URL conversion failed' }
$ObserverUrl = $ObserverUrl.Trim()
& $GitBash --noprofile --norc -c 'exec "$@"' validation $Node.Replace('\', '/') `
  (Join-Path $DriverRoot 'windows-parent.mjs') (Join-Path $DriverRoot 'start-public.ps1') `
  --import $ObserverUrl
```

准备 worker 的权限拒绝子项使用下述受限 token 启动自己的父链，普通矩阵沿原身份执行

私有 Windows sshd 配置至少包含以下项目，替换端口、测试账户和文件路径，均位于本次 fixture；路径中的反斜杠在 sshd 配置中改为正斜杠

```text
AddressFamily inet
ListenAddress 127.0.0.1
Port <private-port>
HostKey <fixture>/host_ed25519
PidFile <fixture>/sshd.pid
AuthorizedKeysFile <fixture>/authorized_keys
AllowUsers <test-user>
PubkeyAuthentication yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
LogLevel VERBOSE
Subsystem sftp internal-sftp
SetEnv "TEMP=<fixture>/remote-temp" "TMP=<fixture>/remote-temp"
```

`known_hosts` 由该 host key 的公钥生成 `[127.0.0.1]:<port> <type> <base64>`，写入本次 HOME 的 `.ssh` 并设置私有 DACL
对 fixture 根、密钥、known_hosts 和私有目录，owner 为测试账户 SID，关闭继承，只允许该 SID、SYSTEM、Administrators；ACL 拒绝子项仅对其自有子目录增加下文指定规则
私有 keyPath 位于本次允许根，`ssh_connect` 显式设置 host、port、user、remotePlatform=windows、remotePathStyle=win32 和 commandShell；`commandShell="cmd"` 与 `"powershell"` 使用不同 alias

### Windows agent 的实际认证链路

Pageant 窗口 API 需要本机 Windows PowerShell 可执行 `Add-Type`；保持 Windows PowerShell 5.1 的模块搜索环境，Pageant 请求与连接建立共用 `readyTimeout`

对应 `win-connect-shell-01`，每种 agent 均执行完整链路：独立 provider 就绪 → 公开 `ssh_connect(agent=...)` → sshd 实际公钥认证 → `ssh_exec(command="echo synthetic-agent-authenticated")` → `ssh_sync` SFTP 上传 → 独立读取目标内容 → disconnect
agent 子项不设置 rsyncProfile，预期 `method="sftp"`；连接成功、进程存在或 named pipe 存在均须继续取得命令和传输结果

| Agent                   | 准备与公开参数                                                                                                                                                                                       | 观测与清理                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Git／MSYS／Cygwin agent | 在自有环境用对应 runtime 的 ssh-agent 和 ssh-add，仅载入合成 key；agent 参数使用实际 socket                                                                                                          | 核对 provider、实际认证与内容，关闭本次 provider，原有 agent 保持                                                     |
| Pageant 窗口 API        | 使用签名及官方摘要核验的 Pageant、同版 PuTTYgen 创建的合成 PPK，先确认没有现有 Pageant 窗口；以 `pageant.exe -restrict-acl --openssh-config <私有配置> <合成PPK>` 启动，公开参数为 `agent="pageant"` | 等官方配置生成且 provider 存活，再完成全链路；最后按本次 PID／创建时间关闭 provider                                   |
| Pageant OpenSSH pipe    | 读取上一步生成的 IdentityAgent，按其引用规则取得完整值，将 `/` 归一为 `\`，显式传入实际 `\\.\pipe\pageant...`                                                                                        | 使用另一个 alias 重复全链路，生成的 pipe 名单次有效，原样保存到本次结果                                               |
| Microsoft OpenSSH pipe  | 在没有既有 `\\.\pipe\openssh-ssh-agent`、没有用户 agent key store 的独立环境，使用系统 OpenSSH 的自有 `ssh-agent.exe -d` 实例，公开参数为该真实 named pipe                                           | 当前受测版本的 debug 实例处理一次连接后退出，加载、取 identities、签名与清理分别准备自有实例；系统 SCM 服务保持原状态 |

微软独立 agent 的顺序：启动 loader 并等 pipe → 系统 `ssh-add.exe <本次私钥>` → 等 loader 结束 → 准备取 identities／签名所需的独立 debug 实例 → 公开连接、exec、sync → 另备实例执行 `ssh-add.exe -d <本次公钥>` → 等或关闭所有自有实例
使用前后核对 `HKCU:\Software\OpenSSH\Agent\Keys` 等原有状态，只删除本次创建且已空的项；`HKLM:\SOFTWARE\OpenSSH\Agent` 的 ProcessID 仅在等于本次 provider PID 时清理，其他注册表项保留
provider 的单连接合同按实际版本的微软源码 `con_accept`／`agent_start` 核对，版本行为变化时重新检查；共用 pipe 或既有 key store 被占用时，保留该具体条件状态并继续其他 agent 子项

窗口 API、named pipe 及 `jumpHost.agent="pageant"` 分别使用独立 alias，均取得实际公钥认证、命令输出和独立文件内容
关闭本次 provider 后，以新 alias 再次请求 `agent="pageant"`，预期连接失败且不产生成功会话；原 alias 的密码、key、`agent="none"` 和普通 pipe 选择继续按原合同验收

### ssh2 agent 与输入背压回归

在本次候选模块目录和私有 HOME 中执行，Windows 继续使用上文的 PowerShell 7 → Git Bash → Node 父环境

```bash
node --test --test-name-pattern=SSH-DEP-001 test/windows-compatibility.test.mjs
node --test --test-name-pattern=SSH-DEP-002 test/finding-regressions.test.mjs
```

`SSH-DEP-001` 检查实装 ssh2 工厂与自定义 agent，覆盖目标、跳板、环境选择、RSA-SHA2 签名、请求上限、取消和期限；Windows 原生认证继续执行上文 provider 全链路
`SSH-DEP-002` 使用实装 Channel 的 4 字节发送窗口及自有 loopback SSH Server，公开 SDK 在输入背压已出现后取消请求或等原请求期限结束，再发送迟到的 `WINDOW_ADJUST`
验收要求：服务端仅收到停止前的 4 字节、本次通道完成关闭、待发送缓冲释放、失败回执保留未知远端状态，同连接的另一条命令成功；正常请求恢复窗口后完整发送并取得成功结果
强制 forward、PTY 关闭和 operation 失败清理覆盖相同实装 Channel，正常转发的 graceful 行为继续按原 forward 用例执行

### NTFS 自身权限拒绝

对应 `win-connect-shell-01` 的 key ACL 与 `win-script-operation-01` 的脚本准备拒绝
将「Get-Acl 不可读」「DACL 可读但文件内容不可读」「Set-Acl 被真实 NTFS 拒绝」分别记录
密钥的 Get-Acl 或内容不可读时，保留 key_acl_unverified、原文件和 DACL；脚本项按下面的真实拒绝条件执行，保留注册测试对受控失败的覆盖

**密钥 ACL 拒绝**：

每种状态使用独立合成私钥副本，保存原字节和 DACL；安全副本完成正常连接对照，Everyone 可读时要求 key_acl_insecure，显式拒绝当前身份 ReadData 时要求 key_acl_unverified
Get-Acl 不可读子项复用下述独立 worker 方法，仅在该 worker 的 PrivilegesToDelete 中移除 `SeBackupPrivilege`、`SeRestorePrivilege` 和 `SeTakeOwnershipPrivilege`，保留原 TokenUser 和组 SID；对自有副本的 OWNER_RIGHTS 与当前用户加入 ReadPermissions Deny
先由该 worker 直接执行 Get-Acl，取得实际拒绝，再通过其公开客户端执行 `ssh_connect`，要求 key_acl_unverified、failureStage=preflight、connectionStep=key_read，随后 `ssh_list_sessions` 为空
清理由保留管理权限的父进程执行：等待自有 worker、sshd 与 MCP 结束，核对副本仍保留本次拒绝规则，恢复副本原权限，确认原字节相同后删除副本；分别记录公开拒绝和清理结果

**脚本临时文件拒绝**：

1. 在自有 Windows 环境创建独立 worker，使用 `OpenProcessToken` 取得父 token，`LookupPrivilegeValue` 取得 `SeRestorePrivilege` 和 `SeTakeOwnershipPrivilege` 两个 LUID，调用 `CreateRestrictedToken`，仅通过 PrivilegesToDelete 删除这两个权限，DisableSidCount 和 RestrictedSidCount 均为 0，再用 `CreateProcessAsUser` 启动自己的 PowerShell 7 worker；保留原 TokenUser、组 SID 和环境，原账户、系统服务与其他进程的 token 保持
2. worker 及其派生的私有 sshd、Node、Windows PowerShell 5.1 必须继承该 token；先记录 `whoami /user`、`whoami /groups`、`whoami /priv`，确认 SID 未变、两个恢复权限已移除；`whoami /priv` 仍列出权限时停止该子项，disabled 权限仍须按原生行为判断
3. worker 在私有根下创建 `denied-acl-temp`，先应用与其他 fixture 相同的私有 DACL，再加入以下仅对子文件继承的规则，并创建一个零字节普通 probe；保留管理父进程对自有根的清理能力

```powershell
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$acl = Get-Acl -LiteralPath $DeniedDirectory
$ownerRights = [Security.Principal.SecurityIdentifier]::new('S-1-3-4')
foreach ($sid in @($ownerRights, $identity.User)) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $sid, 'ChangePermissions', 'ObjectInherit', 'InheritOnly', 'Deny'))
}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $ownerRights, 'ReadPermissions', 'ObjectInherit', 'InheritOnly', 'Allow'))
Set-Acl -LiteralPath $DeniedDirectory -AclObject $acl
[IO.File]::WriteAllBytes((Join-Path $DeniedDirectory 'native-acl-probe.txt'), [byte[]]::new(0))
```

4. 由候选 `dist/windows-acl.js` 导出的 `windowsAclScript(probe, true)` 生成真实控制脚本，交给该 worker 的 Windows PowerShell 5.1 执行；要求原生 Set-Acl 返回 UnauthorizedAccessException／PermissionDenied，probe 的 SDDL 与长度保持；此阶段仅改变本次 probe 的访问条件
5. 用该 worker 的公开客户端连接私有 sshd，cmd／PowerShell 各调用一次 `ssh_exec_script(interpreter=<shell>, remoteTempDir=<DeniedDirectory>, timeout=12000, script=<写入自有marker>)`；预期 privacy_not_enforced_on_windows、actionExecuted=false、marker 不存在；实际 SFTP OPEN 创建空文件、正文 WRITE 为 0、本次空文件 unlink，目录项恢复原集合
6. 清理父进程等 worker、sshd 与 MCP 终态，删除明确属于本次的 probe／空文件／目录，核对原账户、服务、DefaultShell、机器 PATH、系统 sshd_config 和原有 agent 状态保持；fixture 清理与产品拒绝分别记录

上述 token API 的参数与句柄生命周期按微软 [CreateRestrictedToken](https://learn.microsoft.com/en-us/windows/win32/api/securitybaseapi/nf-securitybaseapi-createrestrictedtoken) 和 [CreateProcessAsUserW](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessasuserw) 执行，测试 worker 结束后关闭其 process／thread／token 句柄
只有自有 worker 无法取得该 API 前提时，记录 NTFS 真实自身拒绝子项未验证；现有源码 fixture 的通过结果保持其实际层次

### rsync profile、程序与接收账户矩阵

对应 `win-file-sync-01`、`win-path-permission-risk-01` 和 S8，先正常传输，再执行停止控制
每个 profile 保留自己的完整 runtime 和原始可执行文件位置，MSYS2 的 rsync／SSH 使用同一 MSYS2 runtime，Cygwin 使用同一 Cygwin runtime；native-win32 核对实际选择的原生 rsync 与 Microsoft SSH
在本次 Node 的 PATH 中选择本地 rsync 和 SSH，分别保存 `where.exe rsync`、`where.exe ssh`、`rsync --version`、`ssh -V` 以及实际程序摘要；`rsyncExecutable` 是远端程序参数，本地程序继续由 PATH 选择

| 组合                                        | 公开连接与输入                                                                                                          | 实传与结果                                                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| native-win32／cmd、native-win32／PowerShell | Windows 服务默认 cmd 保持，连接分别设置 commandShell、rsyncProfile=native-win32，先指定真实远端盘符程序                 | 新目标上传、独立既有源下载、dryRun；method／selectedTransport 为 rsync，内容一致，dryRun 目标仍缺失或原字节保持                       |
| MSYS2、Cygwin，各自 cmd／PowerShell         | 独立 runtime、rsyncProfile 及原程序路径，源名称含空格、中文、单引号、方括号                                             | 双向盘符、本机 UNC、远端 UNC、UNC 程序及 dryRun；传输路径按 profile 映射，Windows SFTP 路径规则单独核对                               |
| 显式相对路径／UNC 程序                      | rsyncExecutable 分别为存在的 `.\...\rsync.exe` 和 `\\<自有主机>\<自有共享>\...\rsync.exe`                               | --version 预检和 --rsync-path 使用同一可执行程序，预检通过后继续真实双向传输；缺失程序或目录在业务派发前拒绝                          |
| 裸程序名／省略程序名                        | 先通过所选远端 shell 查询实际 PATH：PowerShell 用 `Get-Command -ErrorAction Stop -Name rsync.exe`，cmd 用 `where rsync` | 查询确认程序可见后，省略 rsyncExecutable 与显式裸名分别重复上传、下载、dryRun；仅客户端 PATH 可见时，该公开矩阵记录缺少远端 PATH 条件 |

每次准备新的本地与远端目标，先用 `ssh_file_info` 和独立内容检查确认远端下载源存在
本机 UNC、远端盘符、远端 UNC、UNC 程序四个维度分别记录；共享使用自有 loopback 共享，权限不足时仅对应 UNC 条件未取得
供应者的远端 UNC 失败时，用同一成品、SSH、参数和路径做独立原生对照，再按附录 A 判定；独立调用与 MCP 的失败、派发状态和目标内容分别保留
native-win32 公开默认程序尚缺远端 PATH 可见性时，S8 的正常 PowerShell PATH 子项继续执行，并分别记录两个层次的结果

Cygwin 的 `preserveOwnerGroup=false` 下载另执行以下接收归属步骤，保留默认／true、其他 profile 和上传对照

1. 使用本次选中的同一个本地 Cygwin rsync 和原 runtime，创建空普通文件，独立读取 owner SID 并与当前 TokenUser 比较；以该文件为源，对不存在的目标执行 `--dry-run --numeric-ids --owner --out-format=%U`，只接受单条完整合法 UID，目标始终不创建
2. 用省略 `--owner` 的命令作默认零对照，实际探测 UID 为 0 仍有效；记录两条真实输出，避免将默认零当作本机账户映射
3. 在初态相同的新盘符／UNC 目标，分别下载新文件、覆盖已有文件、目录和内容未变化条目；核对 owner 为本机执行账户，并以普通文件读取和写回相同内容验证可用性，源的内容和属性保持
4. `dryRun=true` 保留原目标内容与 owner；默认／显式 true、其他 profile 和上传保持原合同，公开 verify.owner 继续比较真实源目标归属
5. 无效、截断、失败、超时和取消的探测由注册 `WRSYNC-008` 回归验证：业务派发前结束，消耗原共用预检期限；合法 SFTP 回退带具体原因，取消后零传输，临时 probe 清理

### Windows 真实派发后的期限、取消与进程终态

对应 `win-file-sync-01`、S8 与 `SSH-R8`，期限固定 `operationTimeout=45000`，保留默认 `preflightTimeout=10000` 和原宿主请求期限
正常传输使用完整 runtime，停止用例按实际 profile 与命令链执行；资源耗尽、自然 PID 重用和全机权限变更仅用于明确问题调查，身份不符等注册故障注入继续覆盖原合同

**准备与阶段确认**：

1. 启动独立 MCP 与自己的 sshd，建立传输 alias 和另一个 keep alias；再启动一个独立于 MCP／rsync 进程树的自有 sentinel，记录 PID、创建时间，等待 ready marker
2. 单文件准备 8 MiB 随机源和含 `original` 的既有目标，记录两者 SHA-256；目录源另使用新目录、独立目标，保持同样期限，记录完整目录初态
3. 开启下节的只观察记录，先执行一次自有 `ssh_write_file` 正向对照，确认观察器真实记录到 SFTP WRITE；随后单独标记每个停止用例，正向对照的写入不计入停止用例
4. 用以下公开调用启动，每个子项使用新的 source／target 和 operationId

```text
ssh_connect(host="127.0.0.1", port=<private-port>, user=<test-user>, keyPath=<synthetic-key>,
  agent="none", alias=<transfer-alias>, remotePlatform="windows", remotePathStyle="win32",
  commandShell="powershell", rsyncProfile="native-win32", rsyncExecutable=<remote-rsync>)
ssh_sync(alias=<transfer-alias>, localPath=<source>, remotePath=<target>, direction="upload",
  background=true, operationTimeout=45000, bandwidthLimitKiBps=64, preserveOwnerGroup=false)
ssh_operation_status(operationId=<returned-id>, waitMs=1000)
```

5. 循环观察原期限内的真实数据阶段：本地 rsync 与 SSH 传输进程已启动，并按下节的方法验证父子关系，远端命令含 `--server` 且非 `--version` 的真实 rsync 存活，远端 PowerShell 父进程已取得，目标旁临时普通文件长度大于 0；每个进程保存正 PID、ParentProcessId、创建时间、程序路径和命令，临时文件保存路径和长度
6. 期限分支在上述阶段已成立后，等待同一次请求原 45000 ms 自然到期；取消分支在同样阶段成立后，调用 `ssh_operation_cancel(operationId=...)`，要求 cancellationStatus=requested，再查询终态；start 响应、running 状态或单纯程序启动均须继续等真实 server 和非零 partial
7. 若直到自然期限仍无数据派发证据，保留「准备阶段／未派发」及实际结果，停止子项未完成；目录取消未派发与单文件取消已派发分别记录，可按既有共用停止链采用单文件控制证据，目录特有名称预检继续独立验证

**结算与观察**：

1. `ssh_operation_status(waitMs=6000)` 等终态，用 `ssh_operation_read` 读取完整 stdout 并解析内层 JSON；预期 `method=selectedTransport=rsync`、operationStatus=unknown，期限分支 timedOut=true，取消分支 cancelled=true；已取消请求与远端传输结果分别保留，原进度、统计和错误继续返回
2. 同一观察器分别保存「业务结算时」「fixture 清理前」「fixture 清理后」三份进程与文件快照；本地 rsync／SSH 应在 fixture 清理前退出；远端 rsync／PowerShell 按各 profile 的实际状态记录，native-win32／PowerShell 当前完整链路应在清理前结束，其他 profile 的远端受控残留须注明由 fixture 清理
3. 逐项核对源摘要和原目标摘要保持、临时文件状态、SFTP WRITE／fastPut／createWriteStream 为 0，其他 alias 后继 exec 正常，sentinel 的 PID 与创建时间保持；观察器需同时记录本次实际数据派发和停止调用，fixture 后续 Stop-Process 的动作单独记录
4. MSYS2／Cygwin 本地 Job 的正常与嵌套 Job、继承输出管道的退出 0／非零、停止途中退出、明确未启动、缺少启动回执分别执行既有 S8 和 `WRSYNC-009`／F-06 回归；成功退出后保留 completed，结果未确认时保留 unknown，状态与实际退出证据一致
5. 结束后关闭本次 alias 和 stdio、终止自有 sentinel、agent 与 sshd，记录其最终身份及端口释放，再进行文件清理；执行资源管理脚本的 Node／PowerShell 自身也要有独立退出回执

### Windows 进程与 SFTP 观察方法

进程观察使用 `Get-CimInstance Win32_Process` 的 ProcessId、ParentProcessId、ExecutablePath、CommandLine 与 `CreationDate.ToUniversalTime().Ticks.ToString()`
选择条件为本次本地／远端 rsync 的精确可执行路径、SSH 命令中规范化后的 fixture 路径和已登记的正 PID，路径比较统一 `/` 与 `\` 并忽略 Windows 大小写；`--server` 和父子关系继续单独检查
以下片段在观察进程内使用，`$LocalRsync`、`$RemoteRsync`、`$Fixture` 均为本次绝对路径；`$Watched` 保存已经核实的 `{ pid, creationTicks }` 对，空列表直接保留 `@()`

```powershell
function Normalize-TestPath([string]$Value) {
    return $Value.Replace('/', '\').ToLowerInvariant()
}
$ids = @($Watched | ForEach-Object {
    if ($_.pid -le 0) { throw 'Expected an owned positive PID' }
    [uint32]$_.pid
})
$all = @(Get-CimInstance Win32_Process)
$rows = @($all | Where-Object {
    $_.ProcessId -gt 0 -and (
        ($_.ExecutablePath -and (
            (Normalize-TestPath $_.ExecutablePath) -eq (Normalize-TestPath $LocalRsync) -or
            (Normalize-TestPath $_.ExecutablePath) -eq (Normalize-TestPath $RemoteRsync))) -or
        ($_.Name -ieq 'ssh.exe' -and $_.CommandLine -and
            (Normalize-TestPath $_.CommandLine).Contains((Normalize-TestPath $Fixture))) -or
        $_.ProcessId -in $ids)
} | ForEach-Object {
    $p = $_
    $ticks = $p.CreationDate.ToUniversalTime().Ticks.ToString()
    $old = @($Watched | Where-Object { $_.pid -eq $p.ProcessId })
    if ($old.Count -eq 0 -or $old[0].creationTicks -ceq $ticks) {
        [pscustomobject]@{
            pid = $p.ProcessId; parentPid = $p.ParentProcessId
            creationTicks = $ticks; name = $p.Name
            executable = $p.ExecutablePath; commandLine = $p.CommandLine
        }
    }
})
ConvertTo-Json -InputObject $rows -Depth 4 -Compress
```

先在干净 fixture 对 `$Watched=@()` 自检，要求无 PID 0、无匹配运行进程且输出 `[]`
对远端 rsync，沿 `$all` 中的 ParentProcessId 取得实际 PowerShell 父链，直到本次 sshd，保存各父进程创建时间；每步核对父进程的创建时间不晚于子进程，父 PID 被更晚创建的进程复用或原父进程已退出时结束该关系，真实循环继续报错；用有效父链、复用父 PID、父进程已退出和真实循环对照验证观察脚本
native-win32 的本地与远端副本可置于两个自有目录，以精确路径区分
MSYS2／Cygwin 保留各自原 runtime 路径，通过 `--server`、本地 rsync／SSH 的实际父子关系和远端 sshd 父链区分角色，观察器同时保留各自的程序版本、路径和创建时间
本地关系使用同一 runtime 的 `ps.exe -W -l`：用 SSH 行的 `WINPID` 匹配 CIM 中已核实的 SSH 身份，再以其 `PPID` 找到 POSIX 父行，要求该行的 `WINPID` 等于已核实的本地 rsync Windows PID，同时保存原始输出及映射
Windows 的 fork／exec 过渡父进程已经退出时，保留该状态，按上述 POSIX 关系验证当前 rsync／SSH；进程终态及清理仍按 Windows PID 与创建时间核对
清理前再次按 PID 查询，创建时间匹配才终止自有残留；同 PID 创建时间变化时保留新进程，原身份已结束

SFTP 和 spawn 记录沿仓内现有测试的 `syncBuiltinESMExports` 方式，在本次 MCP 的 Node `--import <observer-file-URL>` 中观察，完整进程替身与故障注入结果单独保存
将下面片段保存为本次 `observer.mjs`，只在测试子进程环境设置 `MCP_OBSERVE_MODULE` 为候选模块绝对路径、`MCP_OBSERVE_LOG` 为私有结果文件、`MCP_OBSERVE_CASE` 为预先创建的 caseId 文本文件；每个子项开始前更新 caseId
按上文用 `pathToFileURL` 转换观察器绝对路径，再通过客户端启动 `node --import <observer-file-URL> <候选dist/index.js>`，片段原样转发参数、返回对象、流和错误，SFTP WRITE 正向对照完成后再判断停止用例中的零重传

```javascript
import cp from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
const env = process.env
const log = event => appendFileSync(env.MCP_OBSERVE_LOG, JSON.stringify({
    time: Date.now(), caseId: readFileSync(env.MCP_OBSERVE_CASE, 'utf8').trim(), ...event,
}) + '\n', { mode: 0o600 })
const spawn = cp.spawn, spawnSync = cp.spawnSync
let sequence = 0
cp.spawn = function (...values) {
    const id = ++sequence, child = spawn.apply(this, values)
    log({ event: 'spawn', id, command: values[0], pid: child.pid, detached: values[2]?.detached })
    child.once('exit', (exitCode, signal) => log({ event: 'exit', id, pid: child.pid, exitCode, signal }))
    child.once('close', (exitCode, signal) => log({ event: 'close', id, pid: child.pid, exitCode, signal }))
    return child
}
cp.spawnSync = function (...values) {
    const id = ++sequence, result = spawnSync.apply(this, values)
    log({ event: 'spawnSync', id, command: values[0], pid: result.pid,
        args: path.win32.basename(values[0]).toLowerCase() === 'taskkill.exe' ? values[1] : undefined,
        status: result.status, signal: result.signal, error: result.error?.message })
    return result
}
syncBuiltinESMExports()
const { sessionManager } = await import(pathToFileURL(path.join(env.MCP_OBSERVE_MODULE, 'dist/session-manager.js')))
const getSftp = sessionManager.getSftp, watched = new WeakSet()
sessionManager.getSftp = async function (...args) {
    const sftp = await getSftp.apply(this, args)
    if (!watched.has(sftp)) {
        watched.add(sftp)
        for (const name of ['open', 'write', 'close', 'unlink', 'fastPut', 'fastGet', 'createWriteStream']) {
            const original = sftp[name]
            if (typeof original !== 'function') continue
            sftp[name] = function (...values) {
                log({ event: 'sftp-' + name, alias: args[0],
                    remotePath: ['open', 'unlink', 'createWriteStream'].includes(name) ? values[0] : undefined,
                    bytes: name === 'write' ? values[3] : undefined })
                return original.apply(this, values)
            }
        }
    }
    return sftp
}
log({ event: 'observer-ready', pid: process.pid })
```

该片段记录实际调用，完整的进程身份及数据阶段仍由 CIM、父子关系和非零 partial 确认；停止后 SFTP write／fastPut／createWriteStream 计数为 0，并与正向对照一起保存

通过 `ssh` 执行不消费标准输入的 `pwsh.exe -File` 管理命令时，使用 `ssh -n -T` 提前结束输入；通过标准输入发送脚本或数据的调用保持原输入通道，写入完成后显式发送 EOF
验收时让父客户端的标准输入保持打开，分别执行完整成功和资源检查失败对照，核对结果 JSON、管理进程退出、stdout／stderr EOF、`tee` 管道状态及退出码文件；成功返回 0，检查失败保留非零退出状态

资源脚本已经生成 JSON，但其控制进程尚未退出时，先按 PID／创建时间及输入状态检查，记录输出完成、进程状态和管道 EOF；需要清理时只结束本次控制进程，保留该管理请求原退出状态，并用新的独立 terminal 查询验证已登记身份和自有资源终态
管理请求退出 255 与后继 terminal 查询退出 0 分别记录，JSON 写入完成与进程正常退出分别判断

### Windows PTY 字节的条件判断

对应 `win-file-sync-01` 和 `pty-utf8-byte-limit-01`，准备写出非法／不完整 UTF-8 的合成 producer，先以无 PTY 的独立 SSH channel 接收 Buffer，确认 producer 实际写入的原字节
再在 codepage 65001 与 1252 的真实 Windows PTY 执行 producer，保存独立 SSH channel 收到的 Buffer，并与公开 `ssh_pty_read(mode="raw", clear=false)` 的 dataBase64 解码结果逐字节比较，最后显式 close
ConPTY 的 I/O 使用 UTF-8，producer 写出的非法字节经过控制台转换后，SSH 收到的字节可以已经改变；分别记录 producer 原字节、实际接收字节和公开保留结果
实际收到合法 UTF-8 时，「实际接收字节保留」可完成，「非法接收字节」条件保持未触发；注册 Buffer 故障注入继续验证非法／不完整输入，不将其记成 ConPTY 原生已收到非法字节

### win-connect-shell-01（S1-S3、S11-S12）

在 Windows 机器用可用的 OpenSSH named pipe、Pageant 和 Cygwin/MSYS
agent 分别连接测试主机，检查连接结果、ssh2 实际认证以及 `ssh_sync`
capability；路径含空格和 Unicode 的私钥先用安全 DACL、再用 Everyone 可读 DACL、无法读取 ACL 的条件和显式拒绝当前身份读取文件内容的
DACL 测试；安全私钥可用，不安全时返回
`key_acl_insecure`，无法验证或无法实际读取时返回 `key_acl_unverified`，不得报告 `key_path_usable`，不修改已有私钥；SSH
config 的 `IdentityFile`、`IdentityAgent` 覆盖引号、`~\\`、盘符、UNC 和转义空格；连接 POSIX 与 Windows 各一台，用
`cwd/env`、`&&`、分号、带空格值验证选定 shell 的命令分组；Windows `runAs`、`ssh_exec_as_user` 和 `ssh_exec_sudo`
必须在发送远端命令前返回 `unsupported_remote_platform`

保留 Windows OpenSSH 默认 `cmd`，用公开 `ssh_exec` 验证未配置 `cwd/env` 的普通右括号文本、复合输出、用户显式分组及 stdout/stderr 与非零退出码；普通命令的输出与退出码应与原生单层 cmd 一致，自省变量记录实际启动命令行；原生回归保留 `buildRemoteCommand` 的完整前缀，经默认 cmd 外层派发，覆盖 `echo trailing)`、顺序输出、`if` 分组和退出码 17；S7 显式程序路径同时验证单层 body 与完整默认 shell 派发，原生用例仅在非 Windows 环境条件 SKIP

### win-script-operation-01（S4、S6）

在保留默认 `cmd` shell 的隔离 Windows OpenSSH 主机，分别建立 `commandShell="powershell"` 和 `commandShell="cmd"` 的连接，执行含空格路径、中文字符的
`ssh_exec_script`；每种连接 shell 分别运行 PowerShell 与 cmd 脚本，cmd 带 `/Q` 参数，核对执行标记、`cwd`、`env`、`stdin` 和实际退出码，覆盖退出码 0 与非零；确认 `.ps1` 的 UTF-8 BOM 和 `.cmd` 的代码页 65001 使内容正确执行；检查临时 `.ps1/.cmd`
在脚本正文写入前为私有 DACL；拒绝 ACL 操作时脚本不执行且空文件被清理；启动 tracked
operation，读取 PID、创建时间、marker 校验状态；对正确身份取消并确认进程树结束；将 PID 重用、创建时间不符、marker
不符和进程元数据不可读分别故障注入；不得仅因关闭 SSH
channel 就返回取消成功；无法验证身份时 `cancellationStatus` 应为 `unknown` 或 `unsupported`

在独立任务首次取消时注入身份不符，核对 `success=false`、`cancelRequested=false`，让任务正常结束后 `status` 和 `read` 均返回 `completed`
用 PowerShell 分别执行正常命令、抛出异常和明确返回非零退出码的子进程，比较直接执行、`ssh_exec` 和后台任务的退出码；前一个外部命令失败但最后一条命令成功时，以最后一条命令为准

### win-file-sync-01（S5、S7-S10、S13）

通过仅支持 SFTP 的测试账号读取 UTF-8、带 BOM 的 UTF-16LE/BE、GBK 和 CRLF 文件的 `lineRange`；`binary=true`
解码 base64 后与原文件逐字节相同；对目录 manifest 使用 `maxEntries/maxFileBytes/maxTotalBytes`
测试有限结果，Windows 的 POSIX owner/mode 参数必须拒绝，`verify.aclSddl` 则验证根目录 DACL；对 native
Win32、MSYS2、Cygwin 配置独立 rsync profile，用带空格的盘符及 UNC 双向同步，观察
`-e`、远端 executable 和路径映射；默认 cmd 会话分别指定盘符、UNC、相对 rsync 路径，名称包含空格、中文、单引号和方括号，核对实际存在的程序通过探测并完成实际同步、缺失路径及目录被拒绝，裸命令名继续使用 PATH，后续同步按能力选择 rsync；本地或远端 rsync 不可用时应显示 SFTP
fallback 原因；Windows cmd／PowerShell 会话的 MSYS2／Cygwin 使用相同的启动命令完成原生 SSH `--version` 预检与 `--rsync-path` 传输，程序路径按字面保留 UNC 前缀、空格、中文和单引号；在原生 Windows PowerShell 5.1 执行实际生成的命令，以可控子进程核对带点的组合选项、等号选项、空格、中文、单双引号、反斜杠及空参数保持原边界，stdin/stdout 覆盖 0–255 全部字节且逐字节相同，stderr 标记与非零退出码原样返回；S8 原生命令用例仅在非 Windows 环境条件 SKIP；对照同步与异步启动，异步 rsync 应取得有效标准输入通道并及时收到 EOF，同端点及参数下的公开调用完成实际传输；程序关闭输入后正常退出时，空输入应直接发送 EOF，非空输入写入失败仍返回错误；子进程退出而后代仍持有输出管道时，分别在非零退出后和停止过程中施加超时或取消，核对原期限内的停止处理会结束等待并保留 unknown，成功退出后的停止仍保留 completed；实际启动命令增加远端进程时，继续在真实派发后验证原期限及取消，核对进程终态、目标内容和重传次数；模拟 rsync 传输开始后失败，不应再启动 SFTP 重传；分别让 SFTP 服务支持和不支持
`posix-rename@openssh.com`，后者应在上传前拒绝覆盖旧文件；PTY 输出插入非 UTF-8 字节及不完整多字节序列，`dataBase64`
解码结果必须与保留的原始字节相等；exec 超过输出字节预算时不得截断半个字符

native-win32 选择 `commandShell="powershell"` 时，保留测试端默认 cmd，验证显式程序的原生预检、公开上传、下载和 dry-run 均使用选定的 PowerShell，实际传输为 rsync，内容匹配，dry-run 保持零写入；程序在远端 PowerShell PATH 可见时，再用省略 `rsyncExecutable` 及显式裸名称验证同一矩阵，裸名称使用 PowerShell 查找，盘符、显式相对及 UNC 程序路径保持字面值；原生 S8 以正常 PATH 中的可控程序验证参数、原始字节及退出码
native-win32 的远端 UNC 兼容限制按附录 A 的具体成品记录；先用独立原生命令核实相同程序、参数和路径，分别记录本机 UNC、远端盘符和远端 UNC 的结果，远端源需独立确认存在，失败后的未知状态与不重传要求保持；其他成品与 MSYS2／Cygwin 仍按各自实际可用条件完成 UNC 双向要求

Windows 本机 MSYS2／Cygwin 使用每次操作独占的 Job Object 管理本地进程，分别在正常与嵌套 Job 环境验证 argv、原始字节、stderr、正常 0／非零退出及句柄生命周期；启动准备失败必须在真实 rsync 派发前返回失败，缺少启动回执的停止保持 unknown，控制标记应从公开 stderr 中剔除
在实际远端 marker、PID 和创建时间已核实后施加原期限或取消，分别记录结算时与 fixture 清理后的本地 rsync／SSH、远端程序、目标内容和重传次数，本地后代须在 fixture 清理前退出，其他 alias、外部 master 或独立 sentinel 保持；真实 rsync 已退出而后代仍持有 stdout／stderr 时，在停止前确认真实退出 0／非零，分别保留 completed／unknown，正常复制完成后再退出且无额外任务返回值写入 stdout

Windows 本机 Cygwin 下载设置 `preserveOwnerGroup=false` 时，从同一预检选定程序取得接收 UID；探测文件为空普通文件，owner SID 必须等于 TokenUser，`--dry-run --numeric-ids --owner --out-format=%U` 只返回单条合法 UID，未创建的探测目标始终不存在，结束后清理临时文件；以省略 `--owner` 的默认零作对照，实际 UID 为零仍有效
在初态相同的新盘符／UNC 下载目标上验证普通读取与原内容改写，覆盖新文件、原子替换、目录与内容未变化条目，源内容及属性保持，真实 dry-run 保持原目标；默认及显式 `preserveOwnerGroup=true`、其他 profile 和上传不采用本机接收账户映射
无效、截断、失败、超时及取消的探测在业务 rsync 派发前结束，超时计入原共用预检期限，合法的 SFTP 回退报告具体原因，取消不继续传输；公开 `verify.owner` 仍比较实际源目标归属

### win-upload-case-preflight-01

**前置**：本地源目录须允许同名不同大小写的名称同时存在，各平台使用自有临时名称实际检查；Windows 使用支持大小写敏感标志的 NTFS，并具备执行
`fsutil.exe file setCaseSensitiveInfo <空目录> enable`
的权限；创建名称后核对目录项确实同时存在，文件系统不支持或标志无法启用时，仅将依赖该前置的子用例标为条件 SKIP，保留具体原因；不同名称的用例继续执行

**步骤**：在区分大小写的本地文件系统建立 `a.txt` 和
`A.txt`，分别上传到已存在的 Windows 大小写敏感和不敏感目录；用默认 `cmd` 启动的 Windows OpenSSH 测试端验证超出 cmd 命令行长度的名称列表，列表包含空格、Unicode 和单引号；使用密码 SFTP 和密钥 rsync 两条路径；覆盖
file-directory、嵌套目录、Unicode 名称、exclude、默认跳过链接、
followSymlinks、循环目录链接和 dry-run；故障注入父目录不存在、exec 不可用、超时、截断响应和缺字段；无候选目录使用只支持 SFTP
的账号，POSIX 目标也执行大小写不同的文件上传

**预期**：传输和目录创建前完成共享预检；大小写不敏感目标出现实际碰撞时返回 `windows_filename_collision`
且零传输，已存在的敏感目录可保留两个名称；候选语义无法验证时返回 `case_semantics_unverified`
且零写入，不能转用其他传输继续；名称通过 Windows `CompareStringOrdinal` 比较，互异时可向不支持目录标志查询的 UNC 共享上传，存在潜在碰撞时继续使用 `GetFileInformationByHandleEx` 的 `FileCaseSensitiveInfo` 核实目录规则；不能用本地 lowercase 作为最终证据；不从祖先推断尚不存在目录的标志，dry-run 不创建目录；exclude
和链接处理与上传一致；没有候选时不新增 exec/PowerShell
要求，POSIX 名称语义不变

### win-path-permission-risk-01（S9、S11、S14）

用本地和远端均含空格的 Win32/UNC 路径运行 list/mkdir、单文件与目录同步，检查最终
basename、父目录与目标位置；在不支持 `FileCaseSensitiveInfo` 的 UNC 共享上双向传输含多个不同名称的目录，核对普通和 Unicode 名称及内容；加入仅大小写不同的名称时，应在写入该目录前返回 `case_semantics_unverified`

下载中断和既有目标文件的锁定阻止替换时，应保留原文件并清理临时文件；检查 Windows
会话产物及临时下载的 DACL 仅授权当前身份、SYSTEM 与 Administrators；分别运行无害
`grep -R secret`、普通 Python/Node、cmd 的 `taskkill /F`、PowerShell 的 `Remove-Item -Recurse`
和包含凭据参数的命令，风险字段按 shell 区分

## 10. 反馈修复与 OpenSSH 主连接复用

本节自动化入口为 `npm test`，其中 `test/openssh.test.mjs` 使用临时 HOME、临时密钥、loopback
sshd 和测试自有 master，真实 OpenSSH 用例要求 Linux、ssh、sshd、rsync 和 strace
在其他平台保留相应条件状态，不把模拟结果标为本机原生通过；所有清理只针对测试创建的进程和文件

### feedback-readdir-empty-01

让远端 READDIR 连续返回两个合法空页，再返回文件和协议 EOF，生成目录 manifest 预期空页之后的文件进入 count/hash，只有 EOF
结束枚举；持续空页受调用期限限制

### feedback-upload-timeout-01

分别让上传预检 stat、校验 stat、MD5 流和原子上传失败后的 unlink 不返回，使用较短 timeout 预期每个阶段在指定期限内返回，校验失败保留原目标，清理失败通过
cleanupWarning 明确报告

### feedback-read-bom-01

读取起始 BOM 与后续 U+FEFF 并存的 UTF-8、UTF-16LE/BE 文件，覆盖 offset、tail、lineRange、auto 和显式编码，预期只按文件起始位置处理
BOM，非零偏移和后续行开头的 U+FEFF
保留为正文，返回的字节偏移可继续分页

UTF-16 的显式 offset 为奇数字节时，auto 和显式编码均返回字符边界错误；tail 按编码调整到下一个完整字符，binary 保留原始字节

### feedback-partial-transfer-01

先成功上传父目录文件，再让子目录文件失败；另在真实 ssh2 SFTP 服务中分别让并发文件的一项 OPEN 或 WRITE 返回失败，并延迟其他已发出的
WRITE 响应
WRITE 失败应包含写入流只触发 close、errored 保留错误且未触发 error 事件的情况；另检查无错误但未完成写入就关闭的流

预期返回 success=false，保留已知 filesTransferred、bytesTransferred、added/updated/failed，已经发出的请求结算后再报告，失败文件不计入成功数
普通 ssh_upload 使用相同条件时返回明确错误，正常上传、下载与其他并发文件保持成功；超时状态可为 unknown
服务端确认完整内容或空文件后直接触发 close 时，即使 writableFinished=false 也应成功；仍有待写数据、未结束写入或确认字节数不足时返回失败

### feedback-terminal-utf8-01

tracked
operation 运行时输出部分多字节字符，先读取，再完成字符剩余字节；另一操作在残缺后缀处结束

预期：运行中可等待后续字节，终态残缺后缀返回明确编码错误并保留原缓冲，不无限返回空页；存储预算截断仍按已有
truncated 和偏移合同处理

### sync-single-file-verify-01

通过仅支持 SFTP 的账号和 OpenSSH
master 分别执行文件与目录目标的双向单文件同步，覆盖空文件、普通内容、Unicode/空格名称及覆盖请求 verify.sha256、owner、mode，以及
Windows 文件 ACL，预期检查实际目标文件并返回
kind=single_file；内容摘要与本地独立 SHA-256 一致，传输和校验状态分开报告 count/deletions/staleFiles
的单文件请求、已知源文件超出哈希预算的请求在传输前拒绝；内容在校验期间变化时明确失败

### sync-symlink-advice-01

下载包含符号链接的目录并请求完整校验，预期 transferSuccess 保留实际结果，校验明确 skipped，说明排除链接后重试下载建议不要求设置仅用于
upload 的 followSymlinks；
默认上传和下载均保持原有跳过链接策略

### openssh-reuse-parallel-01

终端预先建立测试 master，通过公开 MCP
stdio 执行 initialize、tools/list 和 tools/call，使用 backend=openssh 与同一 configHost 预期连接返回有效目标、masterReused、masterPid
和
identityStatus=master_trusted；同 alias 两个命令与一次目录同步并发完成，探测、传输和校验均使用该 master，不先建立 ssh2
session 覆盖 cwd、env、输出上限、远端退出 255 和独立 shell，连接结果不把配置与 PID 描述为独立远端身份认证

### openssh-lifecycle-01

同一 alias 启动两项操作，取消其中一项，再断开 alias；保留用户终端命令和另一个 alias；最后关闭测试 MCP 进程预期仅目标操作收到经过
PID/marker 验证的取消请求，同 alias 其余操作在单项取消后继续；
alias 断开使其未确认终态的操作为 unknown，用户 master、终端及其他 alias 保持工作 MCP 退出只关闭自身通道和本机子进程组，不发送
-O
exit/stop

### openssh-reuse-only-01

覆盖 master 预先不存在、失效、socket 被替换、alias 配置冲突及观察到的登录用户不符；在预检与实际命令之间让 socket
消失预期明确失败，strace 的 connect 记录只出现已有 AF_UNIX
socket 尝试，不出现 AF_INET/AF_INET6
SSH 连接，sshd 的新认证计数为零；实际复用失败路径执行失败代理，不把连接被防火墙拒绝当作验收成功

### openssh-capability-01

请求 password/key/agent/jumpHost、PTY、forward、独立 SFTP 工具、临时脚本上传或 Windows 组合；同步时移除本机/远端 rsync 或所需
GNU 工具预期在相关副作用之前返回具体能力错误，
不转用 ssh2/SFTP，不新建 master；脚本不创建临时远端文件，显式 configPath 保留路径和文件大小校验

### SSH-R8 取消、Shell、摘要与反馈结果

自动入口：`test/finding-regressions.test.mjs` 和 `test/openssh.test.mjs`

验收：在 rsync 自有真实子进程输出部分文件、删除及进度后取消，请求等待进程退出，保留统计并返回 unknown，原进程与其他 alias/master 可用；OpenSSH 普通 exec 执行 Bash 数组、
`[[ ... ]]`、pipefail 和 exit 7，保留登录 shell 语义及 START/END 退出状态；双向 SFTP 单文件显式摘要每端只读取一次，
公开结果与 transportVerification 摘要一致；仅请求 count 时其他 checks 为 null，整体匹配结果仍正确

F336：设置连接 runAs 后通过公开 mkdir handler 创建自有目录，返回 SFTP login 身份与实际 stat 的 uid/gid/mode，保持原权限策略

F398：公开 schema 拒绝零、负数及小数限速，双向 SFTP 并发及递归文件共用 KiB/s 总预算，rsync 消费同单位的 --bwlimit，默认不限速

F405/F407：脚本阶段 timeout 接受正整数至 3600000 ms，超过上限在派发前拒绝；宿主绝对期限与阶段期限分别记录，长任务使用 operation 状态查询及身份校验取消

### F310／F384／SSH-R8-C01 配置与标准输入

自动入口：`test/finding-regressions.test.mjs`、`test/openssh.test.mjs`

验收：活跃和等待连接的配置冲突只返回安全字段名，错误不包含配置值；公开 ssh_exec 的 stdin 在真实自有 loopback ssh2 和 OpenSSH master 通道中传递 UTF-8、NUL 和空输入，
并发送 EOF，省略时保持原行为；输入发送错误隐藏原始异常内容，请求取消返回 unknown，迟到通道不继续发送输入，其他 alias 和 master 继续可用

POSIX 本机的 OpenSSH 配置准备使用延迟输出合成配置的自有进程，准备期间 disconnect 返回成功，等待进程退出后 connect 失败且零次进入连接阶段
Windows 本机返回 `unsupported_backend`，`capability` 为 `local_platform`，不启动子进程或进入连接阶段，准备状态清理后 disconnect 返回未找到连接
各平台继续验证准备结束与连接登记之间发生 disconnect 时，连接代次检查仍拒绝旧请求

### M16-S01 配置准备与最终别名

自动入口：`test/finding-regressions.test.mjs`、`test/openssh.test.mjs`，名称包含 `M16-S01`

验收：合成配置把默认端口 22 与初始主机名解析为 loopback 的自有端口和地址，连续连接、断开、再连接均成功
准备或交接期间取消最终 alias 会拒绝旧请求，无关 alias 的取消保留当前请求，用户 master 继续工作

### M16-S02 公开执行取消

自动入口：`test/finding-regressions.test.mjs`，名称包含 `M16-S02`

验收：真实 SDK 取消 batch 与 parallel 后，后续派发次数为 0，`stopOnError=false` 同样停止
脚本上传取消后不再执行 chmod 或解释器，仅清理所属临时脚本；迟到 SFTP 不发送 OPEN／WRITE
密码 sudo 的迟到 channel 不发送 stdin，取消后其他请求与 master 继续工作

### M16-S03 OpenSSH 所属进程组

自动入口：`test/openssh.test.mjs`，名称包含 `M16-S03`

验收：原生 `ssh -G` 的合成 `Match exec` 后代保持 stdio 并延迟写 marker
超时、取消和输出限额三条路径及时结束所属进程组，marker 不产生，其他 alias 与 master 继续可用

### M16-S04 下载与诊断共用期限

自动入口：`test/finding-regressions.test.mjs`、`test/openssh.test.mjs`，名称包含 `M16-S04`

验收：250 ms 下载期限耗尽后不再请求远端诊断，提前失败只用剩余期限探测父目录
诊断中取消立即结束所属 SFTP 或 OpenSSH stat 通道，保留原下载错误、本地详情和原子目标文件

## 测试清理

1. 保存业务终态、文件摘要、临时文件清单及产品结算时的进程快照；operation 仍 running／starting 时按公开接口请求取消，unknown 保留实际远端未知状态，随后核对本次已登记的 PID、创建时间和 marker
2. 关闭本次 forward、PTY 和 SSH alias，再关闭独立 stdio 客户端；OpenSSH master 用 `-O check` 确认仍存活，随后由创建它的 fixture 使用同一 config、socket 和 UID 执行 `-O exit`
3. 在 fixture 清理前保存本地 rsync／SSH 与远端程序的状态，再按精确身份结束自有残留；原进程已退出或创建时间变化时，保留当前新进程，记录原身份已结束；检查其他 alias、master、terminal 和 sentinel 在产品停止时仍可用
4. 关闭本次 sentinel、agent、sshd 及资源管理控制进程，等待各自退出并重新 bind／连接检查测试端口已释放；管理请求退出码与独立 terminal 复查结果分别保留
5. 清理本次生成的私钥、PPK、agent 中的对应 key、本次新建且已空的 agent 状态、脚本、probe 和临时目录；显式 keepScript 的文件先完成 owner／mode／摘要断言，随后由所属账户清理；原文件、配置、账户、服务和现有 agent 保持
6. 保存 fixture 清理后的进程、监听和文件清单，隔离容器／VM 按其已有授权正常结束；被权限系统拒绝的删除保留原路径与明确状态，其他自有资源继续完成清理

命令超时后测试端口仍被监听时，先核对 PID、创建时间、命令与测试工作目录，再只终止本次进程；身份未取得时记录具体未知资源

## 附录 A：已知限制 / KNOWN-LIMIT

- exec-as-user-02 假设目标用户 .bashrc/.zshrc 中含 PATH 修改，否则与 with-loadProfile 输出可能一致
- path-whitelist-01（C.10 SSH_MCP_FILE_OPS_ALLOW_DIRS）：需重启 server 设置环境变量，CC 当前进程内无法直接执行
- sync-shared-sftp-01（D.1）/ sync-parallel-01（D.7）：性能验证依赖深目录或大量文件，跳过
- ssh-config 临时配置必须放 ~/.ssh/ 或 /etc/ssh/ 下（configPath 路径白名单生效，更严格保护已默认开启）
- win-file-sync-01（native-win32，nuket/rsync-windows 3.5.0-gdeeda96f）：该成品的 server 模式无法使用远端 UNC 源或目标，正斜杠形式丢失网络前缀，反斜杠形式按当前目录中的相对名称处理；独立原生调用同样失败时，远端 UNC 子项记为 KNOWN-LIMIT，本机 UNC 与远端盘符双向传输仍须验收，MSYS2／Cygwin 及其他 native-win32 成品按各自条件验证；rsync 实际派发后失败保持 unknown，不自动转用 SFTP 重传，远端 UNC 的 SFTP 路径按原用例单独验证
