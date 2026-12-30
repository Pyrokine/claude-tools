# MCP-SSH

[English](README.md) | 中文

一个功能完善的 SSH MCP 服务器，适用于 AI 助手（Claude、Cursor、Windsurf 等）

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026%2B-green.svg)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-compatible-purple.svg)](https://modelcontextprotocol.io/)

![Linux](https://img.shields.io/badge/Linux-tested-success)
![macOS](https://img.shields.io/badge/macOS-untested-yellow)
[![Windows](https://img.shields.io/badge/Windows-native%20regressions-success)](TESTING.md)

## 迁移到 3.0

`maxOutputSize`
现在按 UTF-8 字节分别限制 exec 的 stdout/stderr 返回正文，原来按 JavaScript 字符串长度计量；非 ASCII 输出需要重新计算预算，并检查
`stdoutTruncated` / `stderrTruncated`；`maxOutputSize=3` 可返回一个汉字，不能返回三个，文本只返回完整字符

PTY 的 `bufferSize` 参数与列表结果中的 `bufferSize`，以及 read/list 中的 `unreadRawBytes` 和 `rawBufferLimit`
均按原始字节计量；raw 读取使用 `clear=true` 时，响应中的计数和 `rawBufferTruncated`
描述清理前的状态，下次读取才反映清理后的缓冲区；精确读取 ANSI 或二进制输出用 `dataBase64`，`data` 是 UTF-8 文本预览

文件读取支持 `encoding`（`auto`、`utf8`、`utf16le`、`utf16be`、`gbk`）和无损 `binary=true`；偏移按字节计量，分页使用
`next_offset`，`auto`
在文件起始处判断编码，后续分页也使用该判断，非零偏移的 U+FEFF 保留为正文；预算不足以容纳下一个完整字符时返回错误，EOF
处编码无效也会失败；binary 读取按实际字节前移；`lineRange`
的行号和末行换行状态只描述已返回的前缀

连接 Windows 主机须设置 `remotePlatform="windows"`，本机为 Windows 不会改变远端默认值；按主机设置 `commandShell` 和
`remotePathStyle`，使用 Windows rsync 时显式设置 `rsyncProfile`；下文 Windows 功能和示例继续适用
本机权限、启动身份与文件名检查忽略继承的 `PSModulePath`，从 PowerShell 7 启动 MCP 时仍可使用 Windows PowerShell 5.1，远端命令和用户脚本沿用各自配置的环境

## 主机密钥信任

默认 ssh2 后端在用户认证前验证服务器密钥，直连、每层跳板、转发目标和重连均执行验证，每次 rekey 使用新的验证预算，首次握手继续遵守原连接期限读取
`~/.ssh/known_hosts`、`~/.ssh/known_hosts2` 及标准系统 `ssh_known_hosts`
文件未知主机使用首次信任（TOFU），先将密钥保存到 `~/.ssh/known_hosts`，再继续认证；连接结果返回目标的
`hostKey.status`（`added` 或 `known`）及 SHA-256 指纹，`hostKeys`
列出每层跳板和目标的 host、port、状态与指纹首次连接需要独立于网络路径的身份保证时，预置经过核实的可信密钥

已有可信密钥自动参与主机密钥算法排序，服务器同时提供 Ed25519 时，已保存的 ECDSA 密钥仍可直接使用；RSA pin 同时适用于 RSA
SHA2 签名
每层跳板、目标和重连均执行该处理，协商得到的密钥仍在认证前与已保存的密钥逐字节核对

密钥变化、撤销或匹配记录损坏时，初次握手和 rekey 均拒绝连接；rekey 信任失败会取消该 client 及依赖目标的自动重连
密钥不匹配错误的 `details.hostKey` 返回协商算法、当前密钥类型和 SHA-256 指纹，以及已存指纹对应的 `known_hosts` 文件与行号，原信任记录保持不变
目标失败保留共享跳板和无关 alias；显式 connect/reconnect 重新验证信任，普通网络断线仍自动重连
支持哈希主机名、host/port、IPv6、多名称、通配和否定模式，匹配
CA 或主机证书记录时使用 OpenSSH
后端；首次信任写入使用持有者目录排他锁，等待有期限且可取消
准备与权限检查共用连接总期限，五秒锁竞争预算从准备完成后开始，并受该总期限约束
完整持有者记录发布后才开始写入信任；在同一可核实的本地进程域内，自动恢复已核实退出的持有者
Linux 使用 `/proc` 启动标识与 PID 命名空间，macOS 使用 `kern.bootsessionuuid`，Windows 通过系统自带 PowerShell 查询内核的
`SystemBootEnvironmentInformation.BootIdentifier`
存活或已复用的 PID、存活探测被拒绝、启动标识或进程域无法取得或不匹配时，保留锁并等待至期限或取消
旧格式空 `.mcp-lock` 文件没有持有者记录，保持原样，确认没有旧版 writer 使用它后再手动移除

信任记录追加到原文件，保留既有记录、注释、权限和 Windows DACL；开始追加后，写入、同步、关闭、取消或期限失败均在认证前拒绝连接，并说明追加结果未知、存在部分写入的可能
保留文件中的实际字节，包括其他 writer 已完成的记录，未经截断或回滚；重试前检查错误报告中的部分写入状态
信任文件允许公开读取，检查非可信用户的写权限；已匹配的只读记录仍可使用，未知主机无法保存信任时明确失败

`ProxyJump none` 表示禁用配置中的跳板，显式参数或模板的 `jumpHost` 在校验前覆盖 `ProxyJump`；OpenSSH
master 沿用独立的信任关系，详见下文

## 复用已有 OpenSSH 主连接

默认 `backend="ssh2"` 保留密码与密钥认证、跳板、SFTP、PTY 和转发，设置 `backend="openssh"` 复用终端已经建立的 master：

```text
ssh_connect(backend="openssh", configHost="myserver", alias="shared")
ssh_exec(alias="shared", command="pwd", cwd="/tmp", env={TASK: "inspect"})
ssh_sync(alias="shared", localPath="/local/data", remotePath="/remote/data", direction="upload", verify={sha256: true})
```

`ssh -G` 解析有效的 host、user、port 和 `ControlPath`，也可通过 `controlPath` 显式指定 socket，`configPath`
保留原有路径与文件大小校验

OpenSSH 按原生规则处理 `Host`、`Match`、`Include` 和 `ProxyJump`，其中包含用户配置的 `Match exec`
命令；实际执行阶段使用已经解析的目标和 socket，不重新读取这份配置

该后端只复用已有连接，master 不存在、被替换或失效时明确报错；实际命令和 rsync 通道在复用失败后通过失败代理终止，不新建 SSH
连接、重新认证或转用 ssh2/SFTP

通过 configHost 或 controlPath 选择已有 master，password、key、agent 和 `jumpHost` 等新认证参数在连接前拒绝

连接结果包含 `backend`、`masterReused`、`masterPid`、`identityStatus="master_trusted"`
和实际观测的登录信息，沿用用户所选 master 的信任；工具检查 socket 所有权、alias 配置冲突和登录用户不符，不把 `ssh -G` 或
`ssh -O check` 描述成独立的远端主机身份认证

支持本机和远端均为 POSIX 的命令、tracked operation、文件元数据与 rsync 同步；同步要求本机和远端具备 rsync，远端具备 GNU
`find`、`stat`、`head` 和 `realpath`，缺少能力时具体报错
失败响应的 `details` 保留 `code`、`backend`、`reason` 和 `retryable`，例如本机缺少 rsync 时的
`reason="local_rsync_unavailable"`

有界目录 manifest 和流式 SHA-256 校验均使用同一 master，不要求先建立 ssh2 会话或额外安装远端 Python；独立 SFTP
工具、临时脚本上传、PTY、转发和 Windows 组合返回
`unsupported_backend`

每条命令使用独立 shell，`runAs`、`cwd` 和 `env` 显式指定，原终端的 `su` 或环境变量变更不作为新通道状态

取消单项只针对已经验证的目标进程；断开 alias 时关闭该 alias 的自有通道
MCP 关停时停止受理新连接和传输，取消正在准备的连接，等待已受理的上传、下载和同步完成发布或清理临时文件，再关闭相应连接；用户的 OpenSSH master 与终端连接保持打开

远端退出状态无法确认时，受影响 operation 保持 `unknown`；`ssh_reconnect`
重新绑定配置所指的已有 master，不创建新的 master

## 功能特性

- **多种认证方式**：密码、SSH 密钥
- **SSH Config 支持**：读取 `~/.ssh/config`，支持 Host 多别名、`Host *` 继承、ProxyJump（`user@host:port` 格式）
- **连接管理**：连接池复用、心跳保持、自动重连
- **会话持久化**：会话信息保存，支持重连
- **命令执行**：
    - 基础执行（带超时）
    - PTY 模式（用于 `top`、`htop` 等交互式命令）
    - `sudo` 执行
    - `su` 切换用户执行
    - 批量执行
    - 多主机并行执行
- **持久化 PTY 会话**：用于长时间运行的交互式命令（top、htop、tmux、vim 等）
    - 输出缓冲区，支持轮询读取
    - 发送按键和命令
    - 窗口大小调整
- **文件操作**：上传、下载、读取、写入、目录列表（通过 SFTP）
- **智能同步**：文件与目录同步，默认 ssh2 在 rsync 不可用时使用 SFTP，OpenSSH 后端保持 rsync
- **环境配置**：LANG、LC_ALL、自定义环境变量
- **跳板机支持**：通过堡垒机连接

## 兼容客户端

| 客户端              | 状态 |
| ------------------- | ---- |
| Claude Code         | ✅   |
| Claude Desktop      | ✅   |
| Cursor              | ✅   |
| Windsurf            | ✅   |
| Continue.dev        | ✅   |
| Cline               | ✅   |
| 其他 MCP 兼容客户端 | ✅   |

## 安装

支持 Node.js 22（22.22.2 及以上）、24（24.15.0 及以上）、26 及更新主版本

### npm（推荐）

```bash
npm install -g @pyrokine/mcp-ssh
claude mcp add ssh -- mcp-ssh
```

### 从源码安装

```bash
git clone https://github.com/Pyrokine/claude-tools.git
cd claude-tools/mcp-ssh
npm install
npm run build
claude mcp add ssh -- node "$PWD/dist/index.js"
```

## 配置

### Claude Code

```bash
# npm 安装
claude mcp add ssh -- mcp-ssh

# 源码构建
claude mcp add ssh -- node /path/to/mcp-ssh/dist/index.js
```

### Claude Desktop / 其他客户端

添加到 MCP 配置文件（如 `~/.claude/settings.json` 或客户端特定配置）：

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

## 可用工具（35 个）

### 连接管理

| 工具                | 描述                                |
| ------------------- | ----------------------------------- |
| `ssh_connect`       | 建立 SSH 连接（支持 ~/.ssh/config） |
| `ssh_disconnect`    | 关闭连接                            |
| `ssh_list_sessions` | 列出精简会话，可选详情或字段筛选    |
| `ssh_reconnect`     | 重新连接断开的会话                  |
| `ssh_config_list`   | 列出 ~/.ssh/config 中的 Host        |

`ssh_list_sessions()` 默认返回 `backend`、`alias`、规范化 `identity`、`runAs`、`connected` 和
`lastUsedAt`，OpenSSH 条目另含 `masterReused` 与 `identityStatus`；使用 `detail=true` 获取连接详情，或通过
`fields=[...]` 选择字段，任何模式都不返回 `keyPath`
ssh2 的 `connected` 同时检查底层 socket 的可写与打开状态，close 事件迟到时也能报告传输已断开
隐式跳板别名与其他活跃连接冲突时使用目标专属别名，配置兼容的跳板继续共享；显式指定的冲突别名返回错误

ssh2 连接启用 TCP_NODELAY，减少交互命令和小文件 SFTP 请求之间的等待，直连、跳板和替代连接使用相同行为，无需新增选项

`ssh_reconnect` 会在发布替代连接前，使绑定旧 client 的 operation、PTY、forward 和传输能力缓存失效

自动重连 timer 绑定发起调度的 session 和 client，不会断开同一 alias 下后来发布的新会话

旧 client 延迟到达的 `close` 不会让过期资源继续挂在同一 alias 下；通过 jump host 建立目标连接时，如果取消发生在
`forwardOut` pending 阶段，延迟 callback 返回的 channel 会先销毁再结束连接请求

### 命令执行

| 工具                | 描述                            |
| ------------------- | ------------------------------- |
| `ssh_exec`          | 执行命令（支持 PTY 模式）       |
| `ssh_exec_as_user`  | 以其他用户身份执行（通过 `su`） |
| `ssh_exec_sudo`     | 使用 `sudo` 执行                |
| `ssh_exec_batch`    | 批量执行多条命令                |
| `ssh_exec_parallel` | 在多台主机上并行执行命令        |
| `ssh_quick_exec`    | 一次性执行：连接、执行、断开    |
| `ssh_exec_script`   | 上传并执行远端临时脚本          |

`ssh_exec` 超时后，原命令的远端状态未知，回执包含 `details.remoteProcessKnown=false`
确认原命令状态后，再决定是否重新执行
尚未启动且无需 PTY 或标准输入的长命令，可用 [`ssh_operation_start`](#可跟踪任务) 启动并取得 `operationId`

`ssh_exec_script.interpreter` 表示可执行文件名或路径，选项通过 `interpreterArgs` 单独传递，例如 `interpreter="python3", interpreterArgs=["-I"]`
数组每项作为独立参数转义，省略时沿用默认空参数；POSIX 默认使用 bash，Windows 默认使用连接 shell，保留 cmd 或 PowerShell 的脚本调用方式
脚本从标准输入读数据时，使用 `stdin` 单独传入 UTF-8 内容，执行通道发送输入后关闭标准输入，输入不会写入临时脚本、解释器参数或命令文本，脚本仍可自行输出这些内容

远端为 Windows 时，`ssh_exec_script` 给 PowerShell 脚本写入 UTF-8 BOM，避免 Windows
PowerShell 将 Unicode 脚本误读为系统编码；CMD 脚本先切换到代码页 65001 再执行 UTF-8 内容，切换失败则终止。Windows 两种连接 shell 都支持含空格的脚本路径，并返回所选解释器的退出码；POSIX 脚本内容保持不变

需要在其他目录上传脚本时，将 `remoteTempDir` 设为已存在的可信远端目录绝对路径；`cwd` 仍只设置脚本运行目录
省略时继续使用 POSIX 的 `/tmp` 或 Windows 系统临时目录。Windows 在上传前验证所选目录的 ACL
脚本全程使用请求开始时选定的连接；alias 改绑时停止后续阶段，清理未完成时报告原临时文件未移除。`keepScript=true` 在脚本启动后保留临时文件，上传或准备失败时仍尝试清理；删除回执超时时，清理结果为未知
SFTP 上传失败时，脚本不会执行，回执包含 `failureStage`、服务端已确认的字节数 `acknowledgedBytes`，以及服务端已返回的数值状态码 `sftpStatusCode`
服务端只返回通用 `Failure`（`sftpStatusCode=4`）时，具体原因仍未知

### 可跟踪任务

| 工具                   | 描述                                 |
| ---------------------- | ------------------------------------ |
| `ssh_operation_start`  | 启动可跟踪的长时间远端命令           |
| `ssh_operation_status` | 立即读取状态，或在指定时限内等待终态 |
| `ssh_operation_read`   | 按字节偏移读取有上限的输出           |
| `ssh_operation_cancel` | 请求取消任务                         |
| `ssh_operation_list`   | 列出未过期任务，可按 alias 过滤      |

### 文件操作

| 工具             | 描述                              |
| ---------------- | --------------------------------- |
| `ssh_upload`     | 上传本地文件到远程                |
| `ssh_download`   | 从远程下载文件到本地              |
| `ssh_read_file`  | 读取远程文件内容                  |
| `ssh_write_file` | 写入内容到远程文件                |
| `ssh_list_dir`   | 列出远程目录内容                  |
| `ssh_file_info`  | 获取文件/目录元数据               |
| `ssh_mkdir`      | 创建远程目录                      |
| `ssh_sync`       | 智能同步（优先 rsync，回退 SFTP） |

`ssh_read_file` 接受普通文件，空文件返回空内容
目录在打开读取流前被拒绝，并提示使用 `ssh_list_dir`；其他非普通目标返回类型错误
`timeout` 分别限制每次 SFTP 操作，超时回执中的 `failureStage` 为 `sftp_acquisition`（获取通道）、`stat`（读取文件元数据）或 `read`（读取文件内容，含编码探测和 `lineRange`）

按字节续读时使用上一页的 `next_offset`；偏移无法作为文本起点时返回 `details.code="invalid_text_offset"`
首读或续读时字节无法解码，返回 `details.code="invalid_text_encoding"` 和本次采用的编码；可指定文件编码，或用 `binary=true` 读取原始字节

### PTY 会话（持久化交互式终端）

| 工具             | 描述                                                      |
| ---------------- | --------------------------------------------------------- |
| `ssh_pty_start`  | 启动持久化 PTY 会话（用于 top、htop、tmux 等）            |
| `ssh_pty_write`  | 向 PTY 发送数据（按键、命令）                             |
| `ssh_pty_read`   | 读取 PTY 输出（screen 模式：当前屏幕，raw 模式：ANSI 流） |
| `ssh_pty_resize` | 调整 PTY 窗口大小                                         |
| `ssh_pty_close`  | 关闭 PTY 会话                                             |
| `ssh_pty_list`   | 列出所有 PTY 会话                                         |

### 端口转发

| 工具                 | 描述                                 |
| -------------------- | ------------------------------------ |
| `ssh_forward_local`  | 本地端口转发（ssh -L）：访问远程服务 |
| `ssh_forward_remote` | 远程端口转发（ssh -R）：暴露本地服务 |
| `ssh_forward_close`  | 关闭端口转发                         |
| `ssh_forward_list`   | 列出所有端口转发                     |

## Windows 与跨平台 SSH

连接 Windows 主机时设置 `remotePlatform="windows"`；默认值始终是 `posix`，与客户端操作系统无关；Windows 默认使用
`commandShell="powershell"` 和 `remotePathStyle="win32"`；远端 SFTP 若使用 `/C:/...`，设置
`remotePathStyle="sftp-posix"`；还可选择 `commandShell="cmd"`，在所选 shell 中设置 `cwd` 和 `env` 后执行完整命令
cmd 保留普通文本中的右括号、显式命令分组和退出码；未配置 `cwd` 或连接／请求级环境值时仅需 `cmd.exe`，配置这些值时使用 Windows PowerShell 设置后调用 cmd
`ssh_quick_exec` 同样支持 `remotePlatform`、`commandShell` 和 `agent`；Windows 的 `runAs`、`ssh_exec_as_user` 和 `ssh_exec_sudo` 在发送命令前返回
`unsupported_remote_platform`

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

`ssh_connect(agent="...")` 支持 agent socket 和 Windows OpenSSH named pipe；Windows 上的 `agent="pageant"`
通过正在运行的 Pageant 窗口认证，需要本机 Windows PowerShell 可执行 `Add-Type`，请求共用连接期限，连接取消后停止
使用 Pageant 的 OpenSSH named pipe 时，显式传入实际 pipe 路径
未显式设置 agent 和私钥时，SSH config 的 `IdentityAgent` 可提供路径；`IdentityAgent none` 或
`agent="none"`
明确禁用 agent 和环境 socket 回退，即使配置私钥也保留禁用状态，ProxyJump 主机同样适用；密码和密钥认证仍可使用；显式参数或模板中的
`agent` 优先于 SSH config；重连保留该选择，外部 OpenSSH/rsync 在 `none`
下也禁用环境 agent；连接结果返回远端平台、shell、路径格式，以及 Windows 私钥的
`keyAclStatus`；已有私钥只校验权限，不自动修改；`key_acl_insecure`、`key_acl_unverified`
均拒绝读取；Windows 会话文件和临时下载文件在写入正文前设置并验证私有 DACL；Windows 脚本和 atomic 上传的临时文件先由 SFTP
独占创建空文件，DACL 验证后才写入正文，清理也使用 SFTP

脚本准备、ACL 校验和目录名称检查支持 Windows OpenSSH 默认的 `cmd` shell，这些检查需要远端 PowerShell，较长的名称列表不经过命令行传递；若 Windows PowerShell 无法在临时目录编译名称检查程序，传输在预检阶段停止

PowerShell 命令和后台任务保留最后一个外部命令的退出码
Windows 后台任务返回 PID 与创建时间；取消时检查进程命令行中的随机标记和创建时间，匹配后才执行 `taskkill /T /F`
身份检查失败时，`cancellationStatus` 返回 `unknown` 或 `unsupported`，任务结束后按实际执行结果报告状态；仅 SSH 通道关闭时，取消结果仍待核实

`ssh_read_file.lineRange` 通过 SFTP 扫描，支持 CRLF、UTF-8、UTF-16LE/BE 和 GBK；`encoding="auto"` 从文件开头识别 UTF-16 BOM，无 UTF-16 BOM 时使用 UTF-8；读取没有 BOM 的 UTF-16 文件时须指定编码
`binary=true` 将原始字节以 base64 返回在 `content` 和 `content_base64` 中；偏移按远端文件的字节计数；GBK 文件使用 `lineRange` 或 `binary=true`

`ssh_exec.maxOutputSize` 分别限制 stdout/stderr 正文的 UTF-8 字节数，截断由 `stdoutTruncated`、`stderrTruncated` 单独提示；PTY raw 的 `dataBase64` 保存原始字节，`data` 是文本预览

目录校验通过 SFTP 有界遍历与流式哈希；Windows 上不接受 POSIX `verify.owner`、`verify.mode`；`verify.aclSddl`
可单独比较 Windows 远端根目录的 DACL SDDL；覆盖已有目标时，`ssh_upload(atomic=true)` 在传输前检查 SFTP
`posix-rename@openssh.com` 扩展，无法确认支持时不覆盖旧文件；`ssh_sync` 支持
`rsyncProfile`（`posix`、`native-win32`、`msys2`、`cygwin`）和远端
`rsyncExecutable`；本机或远端为 Windows 时须显式设置 profile 才探测 rsync；预检失败时改用 SFTP 并返回
`selectedTransport` 与 `decisionReason`；rsync 传输开始后失败时远端状态标为未知，不自动重新传输
`rsyncExecutable` 支持含空格或 Unicode 的盘符、UNC 和相对路径；`commandShell="cmd"` 对显式路径通过 Windows PowerShell 按字面检查，裸命令名保留 cmd 的 PATH 查找，传输预检仍会在启动 rsync 前验证程序可执行
Windows 上的 MSYS2／Cygwin 传输通过 Windows PowerShell 5.1 启动 rsync，保留盘符、相对和 UNC 程序路径、参数边界、二进制输出及程序退出码；设置 `rsyncProfile="native-win32"` 和 `commandShell="powershell"` 后，即使 SSH 服务器默认使用 cmd，rsync 也在选定的 PowerShell 中执行，默认 `rsync` 和显式裸程序名按 PowerShell 的 PATH 查找；原生 SSH 预检在传输前验证相同的启动命令，传输全程支持取消并遵守请求的操作期限
Windows 客户端停止 MSYS2／Cygwin 传输时，也会结束本次本地 rsync 和 SSH 后代进程；停止前已观察到 rsync 成功退出的请求保留 completed，启动准备失败时明确报告未派发，传输结果未确认时保持 unknown

使用 nuket/rsync-windows 3.5.0-gdeeda96f 时，远端 rsync 使用盘符路径，该成品的 server 模式无法打开远端 UNC 源或目标，本机 UNC 路径仍可使用
远端 UNC 单文件使用 SFTP 工具 `ssh_upload` 或 `ssh_download`；目录同步使用未配置 `rsyncProfile` 的 Windows 连接，让 `ssh_sync` 在传输前选择 SFTP

Windows 目录上传会在两种传输开始前，按 `exclude` 和 `followSymlinks` 筛选后的源名称检查候选碰撞；名称比较使用 Windows
ordinal 大小写规则；忽略大小写后名称互异时，UNC 共享无须查询目录标志即可上传；名称存在潜在碰撞时，继续查询已存在目标父目录的大小写敏感标志，确认碰撞返回
`windows_filename_collision`，父目录不存在、shell 不可用、查询超时或响应不完整则返回
`case_semantics_unverified`，此时没有上传或创建目录，dry-run 也不写入；已存在且启用大小写敏感的目录允许保留仅大小写不同的名称，不从祖先目录推断新目录的规则；没有候选时不增加
PowerShell 或
exec 要求，普通 SFTP-only 上传继续可用，POSIX 上传保留其名称语义

通过 SFTP 将目录下载到 Windows 时，`ssh_sync` 按 Windows 原生规则比较待下载名称和本地已有名称
忽略大小写后各名称仍能区分时，即使 UNC 共享不支持查询目录的大小写标志，也能下载
若两个名称仅大小写不同且无法核实目录标志，工具在写入该目录前返回 `case_semantics_unverified`；名称检查收到取消请求时也会在写入前停止
当普通文件的目标被非普通文件占用时，目录预览与实际下载均返回失败

## 使用示例

### 使用 SSH Config（推荐）

如果已在 `~/.ssh/config` 中配置了主机：

```
# 列出可用主机
ssh_config_list()

# 使用配置的主机名连接
ssh_connect(configHost="myserver")
ssh_exec(alias="myserver", command="uptime")

# 使用自定义配置文件路径
ssh_connect(configHost="myserver", configPath="/custom/path/config")
```

支持的 SSH config 特性：

- `Host` 多别名（如 `Host a b c`）
- `Host *` 全局默认继承（仅第一个 `Host *` 块）
- `HostName`、`User`、`Port`、`IdentityFile`
- `ProxyJump`，支持 `user@host:port` 格式（仅第一跳）
- 显式参数优先于 config 值（如 `ssh_connect(configHost="x", user="覆盖值")`）

**不支持**（跳过）：

- `Include` 指令
- `Match` 块（整个块跳过直到下一个 `Host`）
- 通配符模式（如 `Host *.example.com`）

**行为说明**：

- 多个 `Host *` 块：仅使用第一个
- 重复的 Host 定义：`ssh_config_list` 显示全部，`ssh_connect` 使用第一个
- ProxyJump 中的 IPv6：使用方括号格式 `[2001:db8::1]:22`

### 多主机并行执行

在多个已连接的主机上并行执行同一命令：

```
1. ssh_connect(configHost="server1")
2. ssh_connect(configHost="server2")
3. ssh_connect(configHost="server3")
4. ssh_exec_parallel(aliases=["server1", "server2", "server3"], command="uptime")
```

每台主机的结果包含与 `ssh_exec` 相同的元数据，包括 `failureKind`、`effectiveUser`、`cwd`、截断字段和诊断建议
`ssh_exec_parallel` 单次最多 32 个 alias，默认最多并发 4 台主机，可用 `maxConcurrency` 调整（最大 8），并支持
`maxOutputSize` 限制每台主机的输出 parallel 和 batch 的 stdout/stderr 及 head/tail 预览共享单次请求 16 MiB 预算，返回
`outputBytes`、`maxOutputBytes` 和
`outputTruncated`，每条命令保留实际字节数与截断标志预算耗尽后截断文本，保留所有命令的实际成功状态、退出状态与 batch 的
`executed` 计数后续连接断开或诊断失败时，已经完成的命令结果仍会返回

channel 关闭且没有收到退出状态时，返回 `exitCode=null`、`failureKind="ssh_transport"`、 `operationStatus="unknown"` 和
`retryable=false`，保留已收到的输出，检查远端实际状态后再决定是否重复命令收到明确退出信号时，通过 `exitSignal`
保留该信号，并归类为已知的远端命令失败

### 基础：连接和执行

```
ssh_connect(host="<server-host>", user="root", keyPath="~/.ssh/id_rsa", alias="myserver")
ssh_exec(alias="myserver", command="ls -la /home")
ssh_disconnect(alias="myserver")
```

### 连接模板和 runAs

模板可以通过 `SSH_MCP_TEMPLATES` 或 `~/.mcp-ssh/templates.json`
提供，工具显式参数优先于模板值；选中的模板会在连接前校验，SSH 端口必须是 1 到 65535 的整数；模板无效时，错误只返回模板名和字段路径，不返回认证值
JSON 语法错误只报告来源和可取得的数字位置或行列，不返回原始文本片段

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

`ssh_connect` 返回实际发布会话的 `identity`、`loginUser`、`runAs`、`reused`、`defaultEnvKeys`、`envKeys`，以及同一
`user@host:port` identity 下已连接 alias 的
`reusableSessions`，并发调用只有在完整会话配置一致时才复用同一 alias，包括 endpoint、认证、`runAs`、环境变量、jump
host、keepalive 和 timeout；pending 或 active 连接的配置冲突时会被拒绝，即使 `user@host:port`
identity 相同，template 缺失时返回可用模板名，`configHost` 缺失时返回 SSH config 候选并提示调用 `ssh_config_list`

配置冲突通过 `details.differingFields` 返回不同的配置字段名，字段值和凭证保持私有
OpenSSH 配置准备按请求 alias、`configHost` 或初始连接地址登记，disconnect 会终止本次自有 `ssh -G` 进程
准备结束与连接登记之间发生的取消同样生效，`ssh -G` 改变主机名、用户或端口后，后续请求仍可重新连接解析后的 alias

`ssh_exec(..., stdin="text")` 经 ssh2 或复用的 OpenSSH 通道写入 UTF-8 内容并发送 EOF，空字符串只发送 EOF，省略时保持原输入行为，输入不写入命令字符串或输入发送错误，
请求取消或超时后，丢弃仍在等待通道窗口额度的输入并关闭本次通道，远端进程状态仍未知，alias、master 和其他通道继续可用，命令主动输出输入内容时按实际命令输出返回

宿主取消请求后，批量命令与排队中的并行任务停止派发，`stopOnError=false` 同样生效
脚本停止后续上传、权限准备和解释器执行，迟到的 sudo 通道不再接收密码
脚本清理仅删除本次创建的临时文件，取得 SFTP 通道和等待删除应答共用独立期限，最长 30000 ms；应答超时后删除结果仍未知
`keepScript=true` 在开始执行后保留脚本，上传或准备失败时仍执行清理
取消仅关闭本次通道，其他请求及复用的 OpenSSH master 继续可用

### 跳板机

通过跳板机连接内网服务器：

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

### 切换用户执行（su）

适用于 SSH 以 root 登录，但需要以其他用户执行命令的场景：

```
1. ssh_connect(host="<server-host>", user="root", keyPath="~/.ssh/id_rsa", alias="server")
2. ssh_exec_as_user(alias="server", command="whoami", targetUser="appuser")
   // 输出: appuser
```

默认加载 shell 配置以确保环境变量可用（`su -c`
创建非交互式 shell，不会自动执行 rc 文件），支持 bash（`.bashrc`）、zsh（`.zshrc`
）及其他 shell（`.profile`），如不需要可设置 `loadProfile=false`

`ssh_exec`、`ssh_exec_as_user` 和 `ssh_exec_sudo` 使用相同的身份优先级：`useLoginUser=true` 使用登录用户，否则本次
`runAs` 覆盖连接级 `runAs`，再使用连接级 `runAs`

`ssh_exec` 和 `ssh_exec_as_user`
返回执行元数据：`loginUser`、`effectiveUser`、`identity`、`cwd`、`resolvedCwd`、`shell`、
`profileLoaded`、`envInjectedKeys`、`failureKind`、`stdoutBytes`、`stderrBytes` 和截断提示，大输出会返回 `stdoutHead`、
`stdoutTail`、`stderrHead`、`stderrTail` 和 `recommendedReadCommand`

timeout 错误也包含超时前已经产生的 head/tail 输出；stdout 和 stderr 使用增量解码，UTF-8 字符即使跨越多个 SSH data
chunk，也会完整返回

`commandRisk`
按所选 shell 报告破坏性、提权、凭据参数、进程控制及资源使用风险，只读搜索中的敏感词和普通 Python/Node 命令不会仅凭词语触发风险提示

`commandRisk`
仅提供诊断，不改变命令执行或执行结果，搜索风险使用实际执行 timeout，包括默认的 30 秒
不超过 5 分钟的搜索和带数字 `-maxdepth` 的 find 按有界搜索处理，其他独立的无界搜索及 `tail -f` 等持续命令仍返回对应风险
POSIX 分类将 here-doc 正文视为输入，支持引用及部分引用 delimiter、反斜杠引用、`<<-`
和多个 here-doc 在大小写精确匹配的 delimiter 后恢复命令检查；未引用正文与双引号参数内的有效命令替换仍会检查 EOF 的后台
`&` 会报告；`&&`、重定向、转义 `&` 和引用输入不会误报为后台操作

### 可跟踪的长时间命令

需要命令跨越一次同步工具调用继续执行时，使用 operation 工具组：

```
ssh_operation_start(alias="server", command="long-running-job", maxOutputBytes=1048576, startTimeoutMs=30000)
ssh_operation_status(operationId="op_xxx", waitMs=5000)
ssh_operation_read(operationId="op_xxx", stdoutOffset=0, stderrOffset=0, maxBytes=65536)
ssh_operation_cancel(operationId="op_xxx")
```

start 返回不可预测的 `operationId`，服务端在请求 SSH
channel 前创建记录，保存有硬上限的 stdout 和 stderr，并在校验每个任务独立的 marker 后记录远端 PID；`startTimeoutMs`
限制 channel 建立等待，默认 30 秒、最大 10 分钟，超时错误的 details 返回 `operationId`，对应记录进入可查询的 `unknown`
终态，在旧 channel request 返回或 alias 断开前拒绝同 alias 的另一次 pending start；`maxOutputBytes` 默认 1 MiB、最大 8
MiB，`retentionMs` 默认 1 小时、最大 24 小时
`ssh_operation_read`、`ssh_operation_status` 或 `ssh_operation_cancel` 找不到记录时，`details` 返回 `code="operation_not_tracked"`、`operationStatus="unknown"` 和 `remoteProcessKnown=false`
先用 `ssh_operation_list` 查看当前实例；无匹配记录时，核对原服务实例和远端进程状态
`ssh_operation_read.maxBytes` 默认 64 KiB、最大 1
MiB，marker 和 PID 未完成校验时拒绝取消，shell
profile 在 marker 前写入的 stderr 会保留为任务输出，包括未换行 preamble 后紧接 marker 的情况；使用 operation
marker 前缀但 token 不匹配、长度超限或进程元数据无效时，记录进入 `failed`
终态、关闭 channel 并开始 retention 计时；断开或替换 SSH session 后才返回的 exec、sudo、SFTP、PTY start 和 operation
start callback 都会被拒绝并销毁 channel，sudo callback 在 timeout 后返回时也会先关闭，不会写入密码；operation
listener 会在 SSH exec callback 返回前安装，极短命令即使立即输出 marker 并关闭，也会进入终态并设置 `finishedAt` 和
`expiresAt`；SSH 会话在 tracked command 运行期间断开后状态变为 `unknown`，不会声称远端进程已经停止，`ssh_exec`
保持原有同步 timeout 行为
channel 关闭但未提供退出码或信号时，tracked operation 同样进入 `unknown`，`exitCode=null`，保留输出、marker、PID 和 retention
元数据
重复命令前检查远端实际状态，已知退出码、信号与已确认取消继续保留各自终态

`ssh_operation_status` 默认立即返回，传入 `waitMs` 可等待终态，范围为 1 至 30000 ms，等待超期时返回当前状态及 `waitTimedOut=true`，停止等待不影响任务本身

POSIX tracked 命令使用可用的 `setsid -w` 等待实际命令，包括 `setsid` 派生子进程的情况；非零退出为
`failed`，零退出仍可含 stderr 输出命令在 `sh` 下执行，`pipefail` 等 Bash 选项须显式使用 `bash -lc`；没有 `setsid`
时，`processGroup=false`，取消只针对 PID POSIX 取消先校验 marker，再使用 `sh`
与 Bash 支持的信号参数发送 TERM，终止期间产生的系统诊断保留在 stderr

### 交互式命令（PTY 模式）

用于需要终端的命令：

```
ssh_exec(alias="server", command="top -b -n 1", pty=true)
```

### 临时脚本执行和日志查询 recipe

```
ssh_exec_script(alias="server", script="set -e\nwhoami\npwd", cwd="/tmp", runAs="appuser")
```

日志发现和过滤使用 `ssh_exec_script`，大结果再用 `ssh_read_file` 分块读取：

```bash
find /var/log/app -maxdepth 1 -type f -printf '%T@ %p\\n' \
  | sort -nr | head -20 > /tmp/mcp-log-files.txt
grep -n -I -F 'ERROR' /var/log/app/*.log \
  | head -100 > /tmp/mcp-log-errors.txt
```

执行上面的脚本，再读取结果：

```
ssh_exec_script(alias="server", script=<script-above>, timeout=30000)
ssh_read_file(alias="server", remotePath="/tmp/mcp-log-errors.txt", maxBytes=65536)
```

日志查询由通用命令和文件工具组合完成；`ssh_exec_script.timeout` 分别限制临时脚本上传、权限准备和执行阶段，每阶段独立计时，显式值为正整数，最大 3600000 ms；清理阶段独立计时，使用请求值与 30000 ms 中的较小值，省略参数时为 30000 ms

未传显式超时时，命令保持 30000 ms 默认值，SFTP 保持 600000 ms 默认值，宿主请求期限独立生效
同步脚本超时或失去执行通道时，可返回 `operationStatus="unknown"` 和 `remoteProcessKnown=false`，再次执行前检查原任务
要跟踪尚未启动的长脚本任务，将不含输入数据的脚本暂存到已授权的远端路径，再用 `ssh_operation_start` 指定解释器执行该脚本，通过 `ssh_operation_read` 读取输出、通过 `ssh_operation_status` 查询终态

### 设置环境变量

```
ssh_connect(
  host="<server-host>",
  user="root",
  keyPath="~/.ssh/id_rsa",
  env={"LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8"}
)
```

### 快速一次性执行

无需管理连接，适用于单次命令；`ssh_quick_exec` 为每次调用创建唯一临时 alias，`readyTimeout` 只限制连接阶段，`timeout`
只限制远端命令执行阶段：

```
ssh_quick_exec(
  host="<server-host>",
  user="root",
  keyPath="~/.ssh/id_rsa",
  command="uptime"
)
```

### 文件操作

```
// 上传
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
// 目录返回 UPLOAD_PATH_IS_DIRECTORY，大文件上传成功后会提示优先使用 ssh_sync，并返回推荐调用

// 下载
ssh_download(alias="server", remotePath="/var/log/app.log", localPath="/tmp/app.log")

// 读取文件内容
ssh_read_file(alias="server", remotePath="/etc/hosts")
ssh_read_file(alias="server", remotePath="/var/log/app.log", tail=true, maxBytes=65536)
ssh_read_file(alias="server", remotePath="/var/log/app.log", offset=1048576, maxBytes=65536)
ssh_read_file(alias="server", remotePath="/var/log/app.log", lineRange="120-180")
```

`ssh_upload` 返回本地路径策略诊断、远端父目录探测、远端目标元数据和可选校验结果，使用 `verifySize`、`verifyMd5`、
`verifyMode`、`verifyOwner` 或 `verifyMtime` 指定校验项
`atomic=true` 时，工具在目标目录独占创建随机命名的临时文件，在 `diagnostics.tempRemotePath` 返回临时路径，全部指定校验通过后才执行 rename
`finalRemotePath` 表示最终目标，`verifiedRemotePath`、`verifiedTempRemotePath`（仅原子上传）和 `verification.actual.remotePath` 在 rename 后仍指向校验时使用的路径

已有目标使用 `posix-rename@openssh.com` 替换，新目标使用标准 SFTP rename
未发出 rename 请求或服务端明确拒绝时，工具尝试删除临时文件，返回 `operationStatus="failed"`、`targetReplaced=false` 和 `targetReplacementStatus="not_replaced"`
已发出 rename 请求但结果未确认时，返回 `operationStatus="unknown"`、`targetReplaced=null` 和 `targetReplacementStatus="unknown"`，工具跳过清理，重试前检查目标和临时路径

父目录和目标探测、递归建目录、文件哈希、rename 和临时文件清理使用 SFTP，普通上传可用于 SFTP-only 服务，无需 GNU
`stat`、`md5sum`、`sha256sum`、`mkdir`、`mv` 或 `rm`，目录 manifest 校验也通过 SFTP 读取远端目录树

`ssh_download` 先以 `0600` mode 写入目标同目录的临时文件，SFTP 流关闭且传输字节数与 SFTP `stat`
报告的大小一致后再 rename 到本地目标；新文件保持 `0600`；替换普通文件时保留其 `rwx`
位，但不复制 setuid、setgid 或 sticky 位；目标是 symlink、目录或其他非普通对象时，在远端读取开始前拒绝；下载失败、提前截断或取消时会删除临时文件，已有本地目标保持原内容；SFTP
目录列表在构造子路径前会拒绝空名称、`.`、`..`、NUL 和路径分隔符

命令执行结果在远端命令非零退出且没有 stdout/stderr 时返回 `emptyOutputFailure=true`，同时给出 effective
user、cwd 和可用的后续读取建议，`ssh_read_file` 默认读取 1 MiB，`maxBytes` 超过 16 MiB 时会在远端传输前拒绝，返回
`total_size`、
`read_offset`、`requested_offset`、`read_bytes`、`read_end`、`next_offset`、`remaining_bytes`、`sample_kind` 和
`truncated`，调用方可以区分完整读取、头部样本、尾部样本、字节范围和行范围；文本读取不会截断 UTF-8 字符，后续分段应使用
`next_offset`；行范围读取不执行远端 shell 工具

`ssh_upload`、`ssh_download`、`ssh_read_file`、`ssh_write_file`、`ssh_list_dir`、`ssh_file_info` 和 `ssh_mkdir`
支持 `timeout`，默认 10 分钟，最大 1 小时
下载与失败诊断共用一个期限，下载超时或宿主取消后停止远端探测，保留原错误与本地详情
下载失败返回 `failed`，区分临时传输与 `local_rename`，已有目标保持原内容

宿主取消 `ssh_upload` 后，工具停止新的探测、传输、校验和 rename；上传已确认但校验中断时，保留 `transferSuccess=true`
上传前只读探测失败返回 `operationStatus="failed"`、`failureStage="preflight"`，已确认写入字节为 0
上传和写入已派发 OPEN、WRITE 或 CLOSE 但未收到确认时，返回 `operationStatus="unknown"`；服务端明确拒绝时返回 `failed`
`failureStage`、受影响路径和 `acknowledgedBytes` 保留已确认进度；`retryable=false` 时先检查路径再重试
原子上传失败单列临时路径与 `finalRemotePath`，临时写入失败保留最终目标。MCP 客户端仅显示 `ssh_upload` 或 `ssh_mkdir` 取消时，
使用 `ssh_file_info` 检查受影响路径再重试

`ssh_list_dir` 和 `ssh_file_info` 返回按 `07777` 掩码提取的数值 `mode`，`permissions` 用作展示，其中 setuid/setgid 使用
`s`/`S`，sticky 使用 `t`/`T`；`verifyMode` 支持 `4755` 等四位八进制值和 `-rwsr-xr-x`
等权限文本；校验直接比较数值 mode，不从展示文本反向推导

### 目录筛选与分页

`ssh_list_dir` 未传下列六个参数时，继续返回完整的 `{success, path, count, files}`，条目按目录优先、名称排序，
`showHidden=false` 排除名称以点开头的条目；传入任一筛选或分页参数后启用有界响应，默认每页最多 100 条、64 KiB

| 参数             | 类型             | 默认值           |
| ---------------- | ---------------- | ---------------- |
| `namePattern`    | string           | 无               |
| `modifiedAfter`  | ISO 8601，带时区 | 无               |
| `modifiedBefore` | ISO 8601，带时区 | 无               |
| `offset`         | 非负整数         | `0`              |
| `limit`          | 正整数           | 有界模式 `100`   |
| `maxBytes`       | 正整数           | 有界模式 `65536` |

`namePattern`：名称区分大小写，复用同步 exclude 的 `*` 和 `?` 通配规则，其他字符按字面匹配

`modifiedAfter`：修改时间下界，包含，例如 `2026-01-01T00:00:00Z`

`modifiedBefore`：修改时间上界，不包含，须大于或等于 `modifiedAfter`

`offset`：筛选并排序后的条目位置，默认 `0`

`limit`：单页最多返回条数，有界模式默认 `100`

`maxBytes`：返回 JSON 文本的 UTF-8 字节预算，包含元数据和格式空白，有界模式默认 `65536`

名称、时间和隐藏文件条件取交集，时间区间为 `[modifiedAfter, modifiedBefore)`，起止相同时返回空结果；有界响应中， `count`
表示本页条数，`total_count` 表示全部匹配条数，并返回 `offset`、`has_more` 和 `next_offset`，保持筛选条件不变，使用
`next_offset` 续查，直到 `has_more=false`；偏移达到或超过末尾时返回空页，保留该偏移

```text
ssh_list_dir(
  alias="server", remotePath="/var/log/app", namePattern="*.log",
  modifiedAfter="2026-01-01T00:00:00Z", modifiedBefore="2026-01-02T00:00:00Z",
  offset=0, limit=100, maxBytes=65536
)
```

字节预算约束成功响应的 JSON 文本，不包含 MCP 协议外层；分页元数据或下一完整条目无法放入预算时，工具返回
`LIST_DIR_MAX_BYTES_TOO_SMALL`、`requiredBytes`，`offset` 和 `next_offset` 保持不变，提高 `maxBytes`
后从该位置重试，错误诊断可超过请求预算；条目始终完整返回，不为满足预算而跳过条目

每次调用都完成 SFTP `readdir`
后再筛选和分页，分页只限制响应，不提供远端增量枚举或冻结快照，调用之间目录变化会改变偏移对应的条目；内部目录读取、递归下载、同步和目录校验保持现有枚举合同；默认
ssh2/SFTP 后端不变，OpenSSH
master 模式仍拒绝独立 SFTP 目录读取

### 使用 rsync 或 SFTP 同步目录

默认 ssh2 后端在直连且存在已校验 key path 或可用 SSH agent 时选择 rsync，password、inline key、jump
host 和其他无法安全交给独立 OpenSSH 进程的路由直接使用 SFTP OpenSSH master 后端始终使用所选主连接，要求 rsync 可用：

```
// 同步本地目录到远程（上传）
ssh_sync(
  alias="server",
  localPath="/local/project",
  remotePath="/remote/project",
  direction="upload"
)
// 返回 selectedTransport、decisionReason、各阶段耗时和传输计数

// 带排除模式
ssh_sync(
  alias="server",
  localPath="/local/project",
  remotePath="/remote/project",
  direction="upload",
  exclude=["*.log", "node_modules", ".git"]
)

// 从远程下载
ssh_sync(
  alias="server",
  localPath="/local/backup",
  remotePath="/remote/data",
  direction="download"
)

// 试运行（预览，不实际传输）
ssh_sync(..., dryRun=true)

// 上传单文件后校验远端 owner/mode
ssh_sync(..., direction="upload", verifyOwner="appuser", verifyMode="0644")

// 上传或下载单文件后校验，目标也可为目录
ssh_sync(..., verify={sha256: true, owner: true, mode: true, maxFileBytes: 268435456})

// 使用有界 manifest 校验目录
ssh_sync(
  ...,
  verify={count: true, sha256: true, owner: true, mode: true, staleFiles: true}
)

// 校验传输前存在且应由 --delete 删除的条目已经消失
ssh_sync(..., delete=true, verify={deletions: true})
```

目录源路径在 rsync 和 SFTP 模式下都表示“把源目录内容同步到目标根目录”，目录源使用 `recursive=false`
会被明确拒绝，相对排除模式按源目录下的相对路径匹配，不含 `/` 的模式匹配每一级 basename
尾部 `/` 将模式限定为目录，`provider/` 排除每一级同名目录及其内容，保留名为 `provider` 的普通文件

`dryRun=true` 只读，不传输或删除文件，SFTP 的 `preview` 返回匹配的普通文件数、预计字节数、跳过的链接和不支持的条目数量，并在 16 KiB 的条目预算内列出最多 100 个相对路径及大小
`preview.truncated` 表示文件清单未全部展示，单文件预览使用实际传输的目标路径，目标参数为目录时，`wouldOverwrite` 检查目录内将写入的文件
SFTP 上传预览也检查已有的目录目标，包括各级子目录，目标需要是目录但实际为文件时，预览会报告失败

SFTP 递归同步和预览共用服务端上限：`SSH_MCP_SFTP_MAX_FILES` 默认允许 10000 个匹配文件，`SSH_MCP_SFTP_MAX_BYTES` 默认限制总大小为 10 GiB
预览成功时返回预计字节数及 `preview.maxFiles`、`preview.maxBytes`，上传或下载时，并发文件与子目录共用一份字节预算，超出剩余预算的数据不会写向目标
文件数超限返回 `SFTP_SYNC_FILE_LIMIT` 和 `maxFiles`，字节数超限返回 `SFTP_SYNC_BYTE_LIMIT` 和 `maxBytes`
`filesTransferred` 和 `bytesTransferred` 统计已确认传输完成的文件数和实测字节数，同步中途停止时也保留这些计数
上传失败后远端可留下未传完的文件，下载失败则保留既有本地文件
`verify.maxEntries`、`verify.maxFileBytes` 和 `verify.maxTotalBytes` 单独限制校验，可用 `dryRun` 规划较小批次

单文件上传要求远端父目录存在，已知父目录缺失或父路径为文件时，在上传前返回 `failureStage="remote_prepare"` 和 `REMOTE_PARENT_NOT_FOUND` 或
`REMOTE_PARENT_NOT_DIRECTORY`
缺失目录使用 `ssh_mkdir` 创建，目录同步仍按递归创建规则执行
下载自动创建缺失的本地父目录，rsync 的本地准备失败在传输进程启动前返回 `failureStage="local_prepare"`

客户端请求带 `_meta.progressToken` 时，SFTP 和 rsync 的单文件及递归同步按实际传输进度发送 `notifications/progress`，每秒最多一次
`progress` 是递增通知序号，`message` 给出当前文件的字节数和百分比，总量已知时一并显示；未传 token 的调用保留相同传输结果
取消后停止后续通知，通知失败产生 warning，并在可取得时返回 `progressWarning`，实际传输保留自身结果
操作期限、客户端绝对请求期限和由进度重置的空闲期限分别生效，rsync 的完成 `output` 保留有界的文件明细和统计，进度行不占用该预算，最近一次进度通过 `lastProgress` 返回

长时间同步可用 `ssh_sync(..., background=true)` 在传输前取得 `operationId`，用 `ssh_operation_status` 查看状态与 `lastProgress`，任务结束后用 `ssh_operation_read` 从 `stdout` 读取同步结果 JSON
同步在启动前就停止时，通过状态查看 `error`；结果最多保存 1 MiB，解析前检查 `stdoutTruncated`，终态记录保留 1 小时
用 `ssh_operation_cancel` 请求停止同步，再查询终态。排队或读取删除基线期间收到取消或 alias 断开时，传输尚未派发，任务以 `cancelled` 结束；基线读取超时返回 `failed` 和 `timedOut=true`，其他基线错误返回 `failed` 和原因
传输完成后取消已请求的校验时，任务以 `cancelled` 结束，结果保留 `transferSuccess=true`、已传文件数和字节数。一次同步的传输与校验使用同一连接；alias 改绑时，未完成的校验报告连接变化，已确认的传输结果保留
传输结果为 `unknown` 时，检查已派发的文件写入、目录创建或删除。同一 alias 同时最多运行一个后台同步任务

普通文件可在 upload 和 download 中使用 `verify.sha256`、`verify.owner`、`verify.mode` 与 Windows
`verify.aclSddl`，校验目标为实际传输的文件，结果使用 `kind="single_file"`
设置 `verify.sha256=true` 才计算和比较文件摘要，省略或设为 `false` 时，本地和远端均跳过哈希计算，包括 SFTP 传输层校验
`verify.count`、`verify.deletions` 和 `verify.staleFiles`
要求目录源，单文件传输前会明确拒绝；已知源文件超过请求的哈希字节上限时，也在传输前拒绝

目录校验会生成有界的本地和远端 manifest，可比较条目数、SHA-256 root
manifest、owner、包括 setuid、setgid、sticky 在内的四位八进制 mode、旧文件和删除结果；`verify.deletions=true`
必须同时设置 `delete=true`，工具会在传输前记录目标目录，只检查这些删除候选是否消失，`staleFiles`
则独立检查目标端全部额外条目，响应只返回摘要和最多 20 个 mismatch 样本，不返回完整 manifest，默认上限为 10000 个条目、单文件
256
MiB、总哈希字节 1 GiB，可通过 `verify.maxEntries`、`verify.maxFileBytes` 和 `verify.maxTotalBytes`
提高到最多 50000 个条目、单文件 4 GiB、总哈希字节 16 GiB，遇到被跳过的 symlink 或不支持的文件系统条目时，校验会明确返回
`skipped`，不会报告部分匹配成功

请求校验后，mismatch、skipped 或校验错误都会令顶层 `success=false`，`transferSuccess` 仍单独表示传输是否完成，
`verificationStatus`、`verificationSuccess` 和 `failedChecks`
描述校验结果，SFTP 单文件同步还会返回本地和远端的 size、mode 或 permissions、mtime、owner/group，设置 `verify.sha256=true`
时通过 SFTP 流读取计算 SHA-256 对比，upload 单文件使用
`verifyOwner` 和 `verifyMode`，目录、download 或 dryRun 使用这两个字段时，工具在传输前拒绝请求
文件和目录逐项校验均可使用 `verify.owner` 和 `verify.mode`
校验不会自动执行 chown/chmod，SFTP 新目录使用目标端默认权限，新下载文件使用
`0600`，覆盖既有本地普通文件保留其 rwx；请求 mode 校验后，权限不同会令已完成的传输返回校验失败
rsync 默认在接收方有权限时保留源属主和属组，设置 `preserveOwnerGroup=false` 后使用目标端的归属规则
Windows 客户端的 Cygwin 下载将目标属主设为本机执行账户，属组沿用目标端规则，目录和内容未变化的文件也适用
工具在共用预检期限内，使用同一本机 rsync 程序取得执行账户的 UID；身份检查失败或超时后在当前会话改用 SFTP 时，分别报告 `rsync_receiver_identity_unavailable` 或 `rsync_receiver_identity_timeout`
`verify.owner` 仍比较源和目标的属主

对于具有已校验 key path 或可用 SSH agent 的 ssh2 直连，rsync 使用该连接已验证的远端地址和主机密钥，OpenSSH 使用本次专用配置，跳过本机 SSH 配置
无法确认同一端点时，在当前会话使用 SFTP，并报告 `rsync_session_identity_unavailable`；password、inline key 和 jump host 使用 SFTP，OpenSSH master 会话复用原连接，不改用 SFTP
Windows 客户端仅在路由和 `rsyncProfile` 允许使用 rsync 时检查密钥路径的 ACL

本机和远端能力检查共用 `preflightTimeout`，默认 10 秒，包含 Windows 二次 rsync 探测所需的连接；超时返回 `phaseStatus.capabilityPreflight="failed"`，不具备 rsync 条件时返回 `rsyncProbe.status="skipped"`
该连接超时时，`fallbackReason` 为 `rsync_connect_timeout`，SFTP 回退沿用原会话和剩余操作时间
向 Windows 上传目录时，文件名预检超时会在传输前停止，并返回 `failureStage="preflight"`、`timedOut=true`、`timeout` 和 `phaseDurations.capabilityPreflight`
OpenSSH master 会话的本机或远端 rsync 能力检查超时时，同步在传输前停止，返回 `failureStage="preflight"`、`timedOut=true`、`timeout` 和 `phaseDurations.capabilityPreflight`
Windows SFTP 目录下载在派发前读取源元信息、打开根目录通道或检查文件名超时时，返回 `operationStatus="failed"` 和 `failureStage="preflight"`

`phaseDurations` 分别记录各阶段耗时，单位为毫秒：`capabilityPreflight` 记录本机和远端的能力检查，Windows 的连接检查和二次 rsync 探测均计入该阶段，`connect` 单列连接检查的耗时
`operation` 记录所选传输或预览，`postTransferMetadata` 记录 SFTP 单文件传输后读取大小、权限等元信息的耗时，`verification` 记录显式请求的校验耗时

`connectTimeout` 和 `operationTimeout` 默认分别为 30 秒和 10 分钟，同步总期限也覆盖父目录元数据探测、SFTP 获取、逐文件传输和校验，同步之外的父目录探测保持 10
秒默认期限取消或期限耗尽后，停止后续 OPEN、MKDIR 和 rename 请求，
已经派发的请求仍可保持
`unknown`
本地与远端目录遍历、内容哈希、删除基线及传输后的 ACL 校验共用这条绝对期限
校验超期会关闭本次持有的哈希流并停止后续检查，保留已完成的文件数、字节数与 `transferSuccess`，整体返回 `success=false`
并明确报告校验超期，`phaseStatus.operation` 表示传输阶段状态，`phaseStatus.verification` 和 `phaseDurations.verification` 分别记录请求校验的状态与耗时，`verification.failureStage` 区分超期与取消
校验阶段使用剩余的 `operationTimeout`

`bandwidthLimitKiBps` 为可选总传输限速，单位 KiB/s（1 KiB = 1024 bytes），适用于双向 rsync 和 SFTP，省略时保持原不限速行为，SFTP 并发文件和递归子目录共用本次限速，
元数据和显式校验读取单独消耗资源，例如 `ssh_sync(..., bandwidthLimitKiBps=1024)` 请求 1 MiB/s

取消运行中的 rsync 请求时，工具终止并等待本次本地进程组，保留已报告的文件明细、删除计数和 `lastProgress`
退出结果未确认时返回 `cancelled=true`、`operationStatus="unknown"`，先检查已派发的远端写入和删除
收到退出码 0 后，取消剩余输出读取时传输仍为 `completed`，提前停止读取会报告 `outputTruncated=true`
alias、其他请求和复用的 OpenSSH master 保持可用；rsync 未启动时返回 `operationStatus="failed"`，传输尚未派发
后台同步保存的 JSON 正文与状态查询使用同一 `status`，`operationStatus` 单独表示传输结果，后续校验失败时仍保留已完成的传输结果

目录 `checks` 使用 `null` 表示未请求，`true` 表示已执行且匹配，`false` 表示不匹配，顶层 `verificationStatus` 区分未请求、跳过、匹配、不匹配和错误，
显式单文件 SHA-256 校验发现两端大小不同时直接返回 `size` 不匹配；大小相同时各读取一遍，将摘要共享给
`transportVerification`，保留字节预算及元数据稳定性检查

POSIX 大文件可以使用 `verify: { sha256: true, sha256Method: "remote" }`，远端绝对路径须在 SFTP 和登录 Shell 中指向同一文件
工具在远端通过 `head -c` 和 `sha256sum` 计算，只通过 SSH 传回摘要；一端读取失败时停止另一端，单独报告校验错误，保留已完成的传输结果
只支持 SFTP 的服务器沿用省略 `sha256Method` 的调用方式

`ssh_write_file(..., mode="0600")` 以指定的 POSIX 权限创建普通文件，接受 `0000` 至 `0777` 的八进制字符串，允许省略首位 `0`
指定 `mode` 时拒绝已有目标及 `append=true`，工具核实打开文件的权限后才发送内容，远端应用了不同权限或无法读取权限时返回失败，已确认创建的空文件会保留
成功时返回实际 `mode` 和 `permissions`，省略 `mode` 保留既有写入和追加行为，Windows 使用 ACL 并拒绝此参数

`ssh_mkdir` 使用 SFTP 登录身份，命令 `runAs` 单独生效，响应包含 `loginUser`、`runAs`、`creationIdentity="sftp_login"` 和实际数值 `owner`、
`group`、`mode` 及 `permissions`，后续目录访问由返回的权限决定
宿主取消后，工具停止创建后续目录和读取元信息，已创建的目录保留
创建已确认且元信息因取消或读取失败而不可用时，结果保留 `success=true`、`operationStatus="completed"`、`retryable=false` 和 `metadataStatus="unavailable"`
`metadataError` 保留原因及超时详情，使用 `ssh_file_info` 读取已省略的 `owner`、`group`、`mode` 和 `permissions`
MKDIR 已派发且结果未确认时，返回 `operationStatus="unknown"`、`failureStage="mkdir"` 和对应的 `mkdirPath`，再次创建前检查该路径，目录同步在此状态下仍保留已传文件数和字节数

目录根摘要按路径的 UTF-8 字节排序，不依赖枚举顺序或 locale，大小写不同与 NFC/NFD 不同的名称保持独立，不归一化文件名

完整的 OpenSSH 主机证书和配置策略通过已有 OpenSSH master 使用，SFTP 不支持
`delete=true`，此类请求会明确失败，不会报告已经删除 rsync 从完整 stdout 流按完整明细行统计上传和下载，展示预览单独限制长度，
`outputTruncated`
表示预览省略了尾部文本

显式选择符号链接作为下载源时，下载该链接指向的文件或目录。下载目录时跳过目录内部的链接，源目录本身是链接时也遵守此规则；这些条目导致校验不完整时，可排除它们再同步和校验，`followSymlinks` 只控制上传
目录传输失败时保留已完成文件数、字节数和失败计数。单文件在上传完成或原子下载发布后登记文件数与字节数，再执行哈希校验，校验超时保留这些计数，校验状态返回
`unknown`，字节传完不代表哈希匹配；部分文件完成后发生超时，远端状态仍可为 `unknown`

SFTP 在全部 WRITE 与 CLOSE 收到成功应答后才计入上传成功文件，WRITE 失败或写入流提前关闭时返回传输失败，包含未触发 error 事件的情况
并发目录上传等待已经发出的请求结束，再返回已完成的文件数、字节数和失败计数

递归下载在每次目录副作用前，按真实本地目标检查允许范围，包含已有 symlink 祖先，指向允许范围内的 symlink 继续可用 Windows
的同目录名称检查使用目标目录原生大小写属性与 ordinal 比较，保留精确同名更新，
无法取得原生名称语义时明确报错

`ssh_upload(timeout=...)` 将该期限应用于每次元数据读取、摘要计算、传输、校验和 rename
临时文件清理使用独立期限，仅处理已确认属于本次上传且仍在同一连接上的临时文件，取消后开始的清理最长 30 秒
OPEN 或 rename 结果未确认时保留现场供检查，清理失败单独报告

跟踪任务的终态输出以残缺 UTF-8 字符结束时返回编码错误；运行中的未完成字符仍可等待后续字节

### 持久化 PTY 会话（top、tmux 等）

用于持续刷新或需要持续交互的命令：

```
// 1. 启动 top 的 PTY 会话
ssh_pty_start(alias="server", command="top", rows=24, cols=80)
// 返回: { "ptyId": "pty_1_1234567890" }

// 2. 读取当前输出（轮询）
ssh_pty_read(ptyId="pty_1_1234567890")
// 返回: { "data": "top - 10:30:15 up 5 days...", "active": true, "unreadRawBytes": 123, "foregroundProcess": "top" }

// 3. 发送命令（如退出 top）
ssh_pty_write(ptyId="pty_1_1234567890", data="q")

// 4. 完成后关闭
ssh_pty_close(ptyId="pty_1_1234567890")
```

tmux 会话示例：

```
// 启动 tmux
ssh_pty_start(alias="server", command="tmux new -s work")

// 在 tmux 中发送命令
ssh_pty_write(ptyId="pty_1_xxx", data="ls -la\r")

// 读取输出
ssh_pty_read(ptyId="pty_1_xxx")

// 分离 tmux（Ctrl+B, D）
ssh_pty_write(ptyId="pty_1_xxx", data="\x02d")
```

`ssh_pty_read` 和 `ssh_pty_list` 返回 `lastInputAt`、`lastOutputAt`、`lastReadAt`、
`unreadRawBytes`、`rawBufferLimit`、`rawBufferTruncated`、`foregroundProcess`，列表项还返回
`bufferSize`，这些 size 字段都按字节计数，screen 输出使用增量解码；raw 的 `dataBase64`
无损保存原始字节，包括不完整的 UTF-8 序列，`data` 是文本预览；`rawBufferTruncated=true`
表示从上次 clear 起已有更早的 raw 输出因字节上限被丢弃；raw 读取默认
`clear=true`，响应返回清理前的字节数和截断标志，随后重置 raw 缓冲区和标志；screen 读取不清理 raw 状态；有限命令自然结束后仍可读取最终
screen，返回
`active=false`，直到显式 close 或 closed session 保留期结束，默认 5 分钟，可通过 `SSH_MCP_PTY_CLOSED_RETENTION_MS`
调整；`ssh_pty_write` 返回 `accepted=true` 表示本地 stream 已接收输入， `backpressured=true`
只表示缓冲区达到高水位，不代表输入丢失；`ssh_pty_close` 返回 `closed`、`not_found`、`failed` 或
`unknown`，可重试的失败会保留 PTY 状态 screen 读取等待先前排队的 xterm 写入完成解析，包含 `active=false`
前的末尾输出未解析 UTF-16 code
unit 达到 1048576 个时暂停读取输出，降到 262144 个时恢复，该解析背压独立于 raw 字节上限和输入侧的 `backpressured`
标志解析失败时关闭输出 channel，返回 `parserError` 并保留可读的 raw 输出

常用控制序列：

- 回车: `\r` 或 `\n`
- Ctrl+C: `\x03`
- Ctrl+D: `\x04`
- Ctrl+Z: `\x1a`
- 上箭头: `\x1b[A`
- 下箭头: `\x1b[B`

### 端口转发

访问远程内网服务或暴露本地服务：

```
// 本地转发：通过 localhost:13306 访问远程 MySQL (<service-host>:3306)
ssh_forward_local(alias="server", localPort=13306, remoteHost="<service-host>", remotePort=3306)

// 远程转发：将本地开发服务器 (3000) 暴露到远程端口 8080
ssh_forward_remote(alias="server", remotePort=8080, localHost="127.0.0.1", localPort=3000)

// 由 SSH 服务器动态分配远程端口，使用返回结果中的 remotePort
ssh_forward_remote(alias="server", remotePort=0, localHost="127.0.0.1", localPort=3000)

// 列出所有转发
ssh_forward_list()

// listener 释放后返回成功
ssh_forward_close(forwardId="fwd_1_xxx", mode="graceful", timeoutMs=5000)

// 销毁活跃连接后释放 listener
ssh_forward_close(forwardId="fwd_1_xxx", mode="force", timeoutMs=5000)
```

关闭成功表示本地 `server.close` 或远端 `unforwardIn` callback 已完成，结果包含 `listenerReleased`、`remoteUnforwarded`、
`activeConnections`、`closeMode` 和 `retryable`；`ssh_forward_list` 返回 `lifecycle` 和
`acceptingConnections`，`closing` 状态仍可重试，但不再接收流量；超时或 callback 失败时 forward 仍保留在
`ssh_forward_list`，可以使用同一 `forwardId` 重试，本地转发关闭成功后端口可立即重新 bind，`remotePort=0`
会返回实际分配端口，后续连接路由和 `unforwardIn` 都使用该端口

forward 在 `listen` 或 `forwardIn` 完成前就进入生命周期管理，disconnect 会取消 pending
creation；延迟返回的本地 listener 会被关闭，延迟分配的远端 listener 会被移除；close 开始后立即拒绝新的本地或远端连接
`forwardOut`、close 和 unforward 的延迟 callback 修改状态前会检查同一生命周期记录，已关闭的 forward 不会重新出现在
`ssh_forward_list`；每条本地转发连接同时跟踪本地 socket 和 SSH `forwardOut`
channel，任一端关闭或失败都会销毁另一端，force close 只在两端都销毁且 `activeConnections` 归零后返回；remote force
close 在 `unforwardIn`
后遵循相同的连接排空规则，同一连接两端的 close/error 事件只递减一次计数；每个 alias 最多允许 32 个 pending `forwardOut`
请求，close 会等待全部 callback；如果 SSH 服务端始终不回应 channel-open，请求会超时并保留可重试的 forward，同时拒绝同 alias
新建 local
forward，避免 ssh2 pending channel 继续累积，此时断开 alias 才能释放始终不返回的底层请求

## 配置选项

### 连接选项

| 选项                    | 类型   | 默认值      | 描述                                          |
| ----------------------- | ------ | ----------- | --------------------------------------------- |
| `backend`               | string | `ssh2`      | `ssh2` 或仅复用已有 master 的 `openssh`       |
| `controlPath`           | string | `ssh -G` 值 | 已有 OpenSSH control socket                   |
| `host`                  | string | _必需_      | 服务器地址                                    |
| `user`                  | string | _必需_      | 用户名                                        |
| `password`              | string | -           | 密码认证                                      |
| `keyPath`               | string | -           | SSH 私钥路径                                  |
| `port`                  | number | 22          | SSH 端口                                      |
| `alias`                 | string | 自动生成    | 连接别名，用于后续引用                        |
| `template`              | string | -           | 连接模板名                                    |
| `env`                   | object | -           | 环境变量                                      |
| `defaultEnv`            | object | -           | 连接级默认环境变量                            |
| `runAs`                 | string | -           | 默认执行用户                                  |
| `keepaliveInterval`     | number | 30000       | 心跳间隔（毫秒）                              |
| `readyTimeout`          | number | 30000       | 等待 SSH ready 的超时，最大 600000 毫秒       |
| `jumpHost.readyTimeout` | number | 继承顶层值  | 跳板机等待 SSH ready 的超时，最大 600000 毫秒 |

连接失败返回 `failureStage`、`retryable` 和限量建议，`failureStage` 为 `preflight`、`authentication`、`ready_timeout`、
`transport_or_handshake`、`host_key` 或 `unknown`，多跳连接还可能返回 `connectionStep`，取值为 `key_read`、`jump_connect`、
`jump_forward` 或 `target_connect`

### 执行选项

| 选项            | 类型    | 默认值       | 描述                                |
| --------------- | ------- | ------------ | ----------------------------------- |
| `timeout`       | number  | 30000        | 命令超时（毫秒）                    |
| `cwd`           | string  | -            | 工作目录                            |
| `env`           | object  | -            | 额外环境变量                        |
| `pty`           | boolean | false        | 启用 PTY 模式（用于交互式命令）     |
| `maxOutputSize` | number  | 10 MiB 字节  | stdout/stderr 各自的 UTF-8 字节上限 |
| `runAs`         | string  | 连接级 runAs | 本次命令执行用户                    |
| `useLoginUser`  | boolean | false        | 跳过连接级 runAs                    |
| `loadProfile`   | boolean | true         | runAs 时加载目标用户 shell 配置     |

传入 `cwd` 或 `env` 时，生成的 shell 命令会用 `&&` 连接 `cd` 和每个通过校验的
`export`，再把完整用户命令作为当前登录 shell 的一个转义后 `eval`
参数执行；目录切换或环境变量注入失败后，用户命令的任何部分都不会执行，包括 `;`、换行或 `||`
后的内容，Bash/Zsh 专有语法仍由直接 SSH 命令所用的解释器处理

## 安全

### 私钥/配置文件路径白名单

`keyPath`（私钥）和 `configPath`（SSH 配置文件）必须位于以下目录之一：

- `~/.ssh/` — 用户 SSH 目录
- `/etc/ssh/` — 系统 SSH 目录

如需扩展白名单，设置环境变量 `SSH_MCP_ALLOWED_KEY_DIRS`，Linux/macOS 用 `:` 分隔，Windows 用 `;` 分隔：

```bash
export SSH_MCP_ALLOWED_KEY_DIRS=/opt/secrets:/var/lib/keys
```

受信任根目录会解析文件系统别名，包含 macOS 系统路径，原请求路径和解析后的文件都须处于允许的根目录内，指向允许范围外的链接会被拒绝
白名单外的文件会被拒绝，错误信息为 `Invalid private key path: ...` 或 `Invalid config path: ...`

### 可选：文件操作路径白名单

`ssh_upload`、`ssh_download`、`ssh_sync` 默认接受任意本地路径，如需在共享环境下限定到指定目录（推荐）， 设置
`SSH_MCP_FILE_OPS_ALLOW_DIRS`（路径分隔符跟随 Node `path.delimiter`：POSIX 用 `:`，Windows 用 `;`）：

```bash
export SSH_MCP_FILE_OPS_ALLOW_DIRS=/tmp:/home/me/work
```

设置后，白名单外的本地路径会被拒绝，symlink 会通过 `realpath` 解析；白名单生效时，
`ssh_sync(direction="upload", followSymlinks=true)`
会在选择 transport 前被拒绝，symlink 可在校验和传输之间改变目标，rsync 也无法把预检目标绑定到后续 `-L` 读取；应保持
`followSymlinks=false`，或先把普通文件复制到允许目录再同步

### 文件大小上限

- 私钥文件：最大 64 KB
- SSH 配置文件：最大 1 MB

超过上限的文件在读取前即被拒绝

### `ssh_sync` 的 symlink 处理

`ssh_sync(direction="upload", ...)` 对本地 symlink 的处理因底层传输方式而异：

| `followSymlinks` | SFTP 路径                    | rsync 路径                      |
| ---------------- | ---------------------------- | ------------------------------- |
| `false`（默认）  | 跳过并写入 `skippedSymlinks` | 使用 `--no-links` 跳过          |
| `true`           | 上传链接目标内容             | 使用 `-L` / `--copy-links` 跟随 |

两种传输都会跳过 device 和特殊文件系统条目，SFTP 返回 `skippedUnsupported` 和最多 10 个样本路径，rsync 使用
`--no-devices --no-specials`，目录校验也会报告被跳过的 symlink 和不支持条目，不会把不完整 manifest 当成匹配成功

## 项目结构

```
mcp-ssh/
├── src/
│   ├── index.ts           # MCP Server 入口，工具定义
│   ├── session-manager.ts # 连接池、执行、心跳
│   ├── file-ops.ts        # SFTP 文件操作
│   └── types.ts           # TypeScript 类型定义
├── dist/                  # 编译后的 JavaScript
├── package.json
├── tsconfig.json
└── README.md
```

## 贡献

欢迎贡献！请随时提交 Pull Request

## 许可证

MIT 许可证 - 详见 [LICENSE](LICENSE)

## 相关项目

- [Model Context Protocol](https://modelcontextprotocol.io/) - MCP 规范
- [MCP Servers](https://github.com/modelcontextprotocol/servers) - 官方 MCP 服务器实现
