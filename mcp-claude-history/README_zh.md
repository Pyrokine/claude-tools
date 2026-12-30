# mcp-claude-history

[English](README.md) | 中文

Claude Code 对话历史搜索工具

模块版本：2.4.2

会话列表同时显示自定义名称与 UUID，大规模历史检索保留精确匹配数、筛选条件和分页

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/rust-1.89+-orange.svg)](https://www.rust-lang.org/)
[![MCP](https://img.shields.io/badge/MCP-compatible-purple.svg)](https://modelcontextprotocol.io/)

![Linux](https://img.shields.io/badge/Linux_x86__64-tested-success)
![macOS](https://img.shields.io/badge/macOS-build_available-blue)
![Windows](https://img.shields.io/badge/Windows-build_available-blue)

## 功能特性

- **搜索**：全文搜索，支持正则、时间过滤、类型过滤
- **获取**：获取完整消息内容，支持分块获取和图片导出
- **上下文**：获取消息前后的上下文
- **浏览**：列出项目和会话
- **静态二进制**：musl 静态链接，可在大多数 Linux x86_64 发行版上运行

## 迁移到 2.0

`history_get`、`history_search`、`history_context` 和 `history_trace`
导出时发布 bundle 目录，请求的文件名不再是最终文件路径默认创建唯一目录，例如
`results.export-<唯一后缀>/results.jsonl`；`overwrite=true` 使用带归属标记的固定目标读取返回的
`output.content`（search 为 `output.results`）、`output.manifest` 或提供的
`output_path`，不要按请求拼接路径，也不要假定 manifest 位于请求文件旁

导出 manifest 使用 schema v2：`mcp-claude-history.get-output.v2`、`mcp-claude-history.search-results.v2`、
`mcp-claude-history.context-output.v2` 和 `mcp-claude-history.trace-output.v2` 消费方应检查
`schema`，使用返回路径、完整性、字节数和脱敏元数据

context 和 trace 的 `max_total` 限制最终紧凑 JSON 响应的 UTF-8 字节数，包含元数据和 trace 的
`tool_calls`，不含 JSON-RPC 与 MCP framing 不能用字符数或消息文本长度代替这个预算，无法保留锚点和必要元数据时返回
`response_too_large`
预算裁剪在条目之间检查取消，导出发布前收到取消或超时会保留原 bundle；发布成功后，即使随后收到取消，响应仍返回已经发布的实际路径

仅传日期的 `until=YYYY-MM-DD` 使用次日 UTC 00:00 的排他边界，因此包含指定 UTC 日期全天；`today` 按 UTC 日历解释 RFC3339
`until` 仍包含指定瞬间

`history_get.range`
使用原始提取消息的 Unicode 字符半开坐标，脱敏会先检查完整消息，再选择 range，与敏感值任何部分相交就返回标记不要按脱敏预览计算
range 坐标，`redaction=off`
返回对应的完整原文范围

## MCP stdio 协议兼容

使用旧式 `initialize` 握手时，Server 最高协商到 MCP `2025-11-25`；在该握手中请求 `2026-07-28` 时，客户端收到 `2025-11-25`，应使用协商返回的版本

## 安装

### 下载二进制（推荐）

从 [GitHub Releases](https://github.com/Pyrokine/claude-tools/releases) 下载最新版本，原有 target
triple 资产名继续保留，已有自动化无需修改

| 平台                | 稳定资产名                                |
| ------------------- | ----------------------------------------- |
| Linux x86_64        | `mcp-claude-history-linux-x86_64.tar.gz`  |
| macOS Intel         | `mcp-claude-history-macos-x86_64.tar.gz`  |
| macOS Apple Silicon | `mcp-claude-history-macos-aarch64.tar.gz` |
| Windows x86_64      | `mcp-claude-history-windows-x86_64.zip`   |

```bash
# 下载并安装
curl -L \
  https://github.com/Pyrokine/claude-tools/releases/latest/download/mcp-claude-history-linux-x86_64.tar.gz \
  | tar xz
chmod +x mcp-claude-history
mv mcp-claude-history ~/.local/bin/
```

### 从源码编译

```bash
# 编译（静态链接，可在大多数 Linux x86_64 发行版上运行）
cargo build --release --target x86_64-unknown-linux-musl

# 安装
cp target/x86_64-unknown-linux-musl/release/mcp-claude-history ~/.local/bin/
```

## 配置

### Claude Code

```bash
claude mcp add mcp-claude-history -- mcp-claude-history --mcp
```

### Claude Desktop / 其他客户端

```json
{
    "mcpServers": {
        "mcp-claude-history": {
            "command": "mcp-claude-history",
            "args": ["--mcp"]
        }
    }
}
```

## 可用工具（8 个）

| 工具                    | 描述                                       |
| ----------------------- | ------------------------------------------ |
| `history_search`        | 搜索或逐批扫描对话历史                     |
| `history_scan_metadata` | 分页读取扫描范围、计数与诊断，释放扫描状态 |
| `history_get`           | 获取完整消息内容                           |
| `history_context`       | 获取消息上下文                             |
| `history_trace`         | 追踪附近消息和 tool 调用结果对             |
| `history_build_info`    | 查看当前运行二进制的构建身份               |
| `history_projects`      | 列出所有项目                               |
| `history_sessions`      | 列出项目的会话                             |

### history_projects

每个项目返回权威 `id`、用于展示的 `path`、`path_approximate`、会话数和最后活动时间；现存本地路径按文件系统还原，保留连字符、下划线、点号和空格

无法唯一解析到现存路径时，`path` 返回可读近似值，`path_approximate=true`，调用其他工具时使用 `id`

Windows 下可用现存的盘符或 UNC 路径选择项目，匹配时使用规范路径，忽略大小写；固定盘符和普通或扩展 `\\localhost\...` 路径经 Windows 确认为同一目录时匹配同一项目，多个项目匹配时返回 `project_ambiguous`

### history_sessions

| 参数        | 类型   | 默认值   | 说明                                   |
| ----------- | ------ | -------- | -------------------------------------- |
| `project`   | string | 当前项目 | 项目 ID                                |
| `redaction` | string | auto     | 会话主题使用 `auto`、`strict` 或 `off` |

每个会话通过 `id` 返回 UUID，`topic` 保留首条用户主题
可选 `title` 使用会话中最后一个非空 `custom-title` 名称，例如可据 `HDMap_3` 查找对应 UUID；没有自定义名称时省略 `title`

名称与主题先脱敏，再截取前 100 个字符
响应包含汇总 `redaction` 元数据，发生替换的字段分别返回 `title_redacted_count` 或 `topic_redacted_count`

### history_search

| 参数                      | 类型     | 默认值                 | 说明                                               |
| ------------------------- | -------- | ---------------------- | -------------------------------------------------- |
| `mode`                    | string   | normal                 | `normal`、逐批 `scan` 或来源分页 `sources`         |
| `cursor`                  | string   | -                      | 使用扫描返回的 `next_query`                        |
| `scan_bytes`              | number   | 16777216               | 单批处理预算，16384 至 268435456 字节              |
| `scan_ms`                 | number   | 1000                   | 单批主动处理时间预算，10 至 10000 ms               |
| `structured`              | string   | 随模式选择             | normal 用 `full`，scan 用 `preview`，保留显式选择  |
| `pattern`                 | string   | ""                     | 搜索词（空字符串返回所有）                         |
| `project`                 | string   | 当前项目               | 项目 ID（逗号分隔）                                |
| `all`                     | boolean  | false                  | 搜索所有项目                                       |
| `sessions`                | string   | -                      | 会话 ID（逗号分隔）                                |
| `sources`                 | string[] | -                      | 最多 128 个精确来源，与 source 互斥                |
| `output_content`          | string   | preview                | 文件正文 preview 或 full，与 structured 独立       |
| `export_snapshot`         | string   |                        | 从导出返回的 `next_query` 原样传入，继续导出       |
| `bounded_lines`           | boolean  | false                  | normal 读到最后一个允许的物理行                    |
| `release`                 | boolean  | false                  | 使用 cursor 释放 sources 目录                      |
| `source`                  | string   | -                      | search 或 scan metadata 返回的精确物理来源         |
| `since`                   | string   | -                      | 起始时间：RFC3339、UTC 日期或 `today`（含边界）    |
| `until`                   | string   | -                      | 结束时间：RFC3339、UTC 日期或 `today`（含边界）    |
| `types`                   | string   | assistant,user,summary | 消息类型，逗号分隔                                 |
| `subtypes`                | string   | -                      | 消息子类型，逗号分隔                               |
| `servers`                 | string   | -                      | MCP server 过滤，逗号分隔                          |
| `tools`                   | string   | -                      | MCP tool 过滤，逗号分隔                            |
| `lines`                   | string   | -                      | 行号范围（如 100-200, !300-400）                   |
| `regex`                   | boolean  | false                  | 使用正则                                           |
| `case_sensitive`          | boolean  | false                  | 区分大小写                                         |
| `subagents`               | boolean  | false                  | 包含 sidechain 和 remote-agent transcript          |
| `summary`                 | boolean  | false                  | 在 `stats.summary` 中包含聚合计数                  |
| `aggregate`               | boolean  | false                  | 返回聚合计数，响应正文省略结果行                   |
| `dry_run`                 | boolean  | false                  | 只预览项目、会话和文件，不读取消息正文             |
| `failed_tool_results`     | boolean  | false                  | 只返回 harness 标记 `is_error=true` 的 tool_result |
| `tool_payload_errors`     | boolean  | false                  | 只返回 JSON payload 自身报告错误的 tool_result     |
| `output`                  | string   | -                      | 导出结果目录，相对路径默认走受控临时目录           |
| `overwrite`               | boolean  | false                  | 覆盖已存在且带归属标记的导出目录                   |
| `output_format`           | string   | jsonl                  | `jsonl`                                            |
| `redaction`               | string   | auto                   | `auto`、`strict` 或 `off`                          |
| `offset`                  | number   | 0                      | 跳过前 N 条，不能和 `slice` 同用                   |
| `limit`                   | number   | -                      | 最多返回 N 条，不能和 `slice` 同用                 |
| `slice`                   | string   | -                      | 过滤和排序后的 Python 风格消息切片                 |
| `max_content`             | number   | 4000                   | 普通结果预览的最大字符数（1 至 1,000,000）         |
| `max_content_tool_result` | number   | 500                    | tool result 独立预览上限（1 至 1,000,000）         |
| `max_total`               | number   | 40000                  | 紧凑响应上限（512 至 10,000,000 字节）             |

未指定 `project` 或 `all` 时搜索当前项目，`sessions` 在所选项目范围内筛选
跨项目查找会话时使用 `all=true`，或显式指定 `project`，两者互斥

`subagents=false`（默认值）只搜索主 JSONL 文件，`true` 包括 `<session>/subagents/`、`<session>/remote-agents/`
下的直接 Agent 文件，以及 `<session>/subagents/workflows/<run>/agent-<id>.jsonl` 中的 Workflow 子会话，Workflow journal 不属于对话来源

`sessions` 按各文件自身的 ID 筛选，子会话可使用 Workflow 回执里的裸 Agent ID、`agent-<id>` 或 8 字符 ref 前缀，选择父会话 ID 时仅匹配父会话
普通、summary、aggregate、dry_run 和导出响应始终返回布尔型 `stats.effective_filters.subagents`，实际文件范围查看 coverage 或
`dry_run`，续查保持相同范围

normal 和 scan 都支持 `source`，CLI 使用 `--source`，原样使用 search 或 scan metadata 返回的绝对物理来源省略 `project`
时采用来源所在项目，显式 `project`、`sessions` 必须与该文件匹配，子会话仍需 `subagents=true` 未指定 `source`
的同名会话仍返回歧义错误，续查保留来源，scan 拒绝更改冻结来源只接受当前历史根内已识别布局的文件，拒绝相对路径、越界路径、未知布局和链接

默认 `types` 包含 `summary`，会检索上下文压缩摘要，只看原始对话时使用 `types=assistant,user`
合法 type 为 `assistant`、`user`、`summary`、`system`、`other`
合法 subtype 为 `human`、`tool_result`、`meta`、`text`、`tool_use`、`thinking`、`empty`、`summary`、`system`、`other`
`types=user,subtypes=human` 用于筛选普通 user 形态记录，作者身份未验证
读取自定义会话名称时，使用 `history_sessions` 返回的 `title` 字段
为兼容旧调用，传入 `types` 的已知 subtype 会自动移入 `subtypes`，未知 type 或 subtype 返回 `invalid_arguments`

`failed_tool_results` 保持旧语义，只检查 `tool_result.is_error``tool_payload_errors`
用于查找工具结果成功返回但正文 JSON 中包含 `success=false` 或 `error` 的记录非 regex 的 `pattern` 以空格表示 AND，`a|b`
表示一组 OR，`!term` 排除命中； `regex=true` 时 `pattern` 作为一个正则表达式设置 `since` 或 `until`
后，时间戳无法解析的 record 不匹配，并通过 `stats.skipped_invalid_timestamps` 和 `incomplete_reasons`
说明；日期按 UTC 解释：`since=YYYY-MM-DD` 从当日 UTC 00:00 开始，`until=YYYY-MM-DD` 包含该 UTC 日期全天；`today`
为当前 UTC 日期；RFC3339 显式时区偏移按 UTC 瞬间比较；`since` 不能晚于 `until`

`regex=false` 且 `case_sensitive=false` 时，搜索词和消息逐 Unicode scalar 转为小写
`ΟΣ` 匹配 `ΟΣ` 和 `οσ`，与 `ος` 保持区别；命中位置使用原始 Unicode 字符坐标，小写展开也保留原字符位置

搜索会在完整提取的消息上匹配 `pattern`，包括超出响应预览上限的 tool input

每项结果在 `content` 中返回有界正文预览，使用其 `ref` 调用 `history_get` 读取范围或导出

单条 record 含多个 tool block 时，server、tool、harness error 和 payload
error 条件必须由同一个 block 同时满足，返回的 tool name、input、result 和 error 字段也来自该 block 及其关联的
`tool_use_id`

`by_tool` 和 `by_server` 按命中消息计数，每条消息在每个汇总维度最多计一次，无工具筛选时采用第一个工具块，有筛选时采用第一个满足全部条件的工具块
同一条多工具消息在全量汇总里可归到工具 A，按工具 B 筛选时也可以计入 B

`tools` 中的名称按 OR 匹配，完整名称 `mcp__server__tool`
绑定同一个工具块的 server 和 tool，短名跨 server 匹配 tool；可以混合本地工具名（如 `Bash`）和完整 MCP 工具名；显式
`servers` 与 `tools` 按 AND 组合，完整工具名不会增加全局 server 过滤条件 `stats.effective_filters` 和 `next_query`
保留完整工具名，不再返回原有的自动拆分 warning

搜索完整性与工具归因分别报告，只有匹配内容、类型、时间和行范围的记录才会计入
`stats.attribution_incomplete_reasons`，命中记录继续保留 `metadata_incomplete_reason`
缺少工具关联不会把普通正文搜索标为不完整；按 `servers` 或 `tools` 筛选时，无法确认归属的记录会使 `incomplete_reasons`
包含 `tool_filter_unverifiable`，导出 manifest 包含相同归因原因

普通、summary、aggregate 和 output 搜索存在扫描缺口时返回
`total_matches_exact=false`，缺口包括超过上限的正则正文、读取或解析缺口及容量停止分页和响应预算删减保留原有精确计数，因此
`complete=false` 可以与 `total_matches_exact=true`
同时出现纯归因缺口继续独立，工具名称筛选无法验证时才影响正文计数精确性

`coverage.searched_files` 是尝试扫描的会话文件的稳定前缀，包含打开失败或扫描中途停止的当前文件，缺口由
`incomplete_reasons` 说明 `skipped_files` 是尚未尝试的后缀，两者不重叠；关键词命中在 `results` 中响应超出 `max_total`
时，优先缩减扫描路径等附属信息，再缩减命中消息；`dry_run` 不读取正文，只列计划文件范围

搜索输出默认使用 `redaction=auto` 处理消息正文、`tool_use` 预览和结构化 tool 字段，`auto` 覆盖 Authorization 和
Proxy-Authorization
header，以及常见 password、token、cookie、API key、secret、private key、key path 字段和 `SSHPASS` 密码环境变量，`strict`
还会处理 private key block、private host name 和 URL，`off` 返回原始内容并在 manifest 中记录
`enabled=false`，被处理的结果会返回 `redacted=true` 和 `raw_available=true` ，JSONL
manifest 会记录 redaction 元数据 JSON 字段名按解码后的字符串语义识别，覆盖 Unicode 转义和内嵌转义
JSON；字段名中的字面反斜杠不会被反复解码替换沿用原文值的位置，非敏感文本和格式保持原样
两种认证 header 的值覆盖 Basic、Bearer、Digest、自定义 scheme、AWS SigV2 和 AWS SigV4，完整遮蔽整体引用的值、带引号的认证参数、自定义
scheme 中含冒号的完整凭证及 SignedHeaders 中的分号
每个 JSON 字符串范围内的 header 名称、冒号、scheme、参数名和分隔符按解码后的字符识别，包含 Unicode 转义
无 JSON 字符串范围的字面转义和单个范围内的双反斜杠保留字面语义，解码层数来自实际外层字符串
普通文本与 JSON 编码的工具字符串均保留后续诊断、下一条 header 和后续 JSON 字段，普通与 indexed 记录使用相同边界，range
与凭证相交时返回一个脱敏标记

`auto` 和 `strict` 遮蔽文本中的完整 `Cookie` 和 `Set-Cookie` 值，包括 cookie-pair、属性和引号，支持 `:` 与 `=` 两种分隔符
遮蔽范围到实际或 JSON 解码后的 CR/LF、外层字符串结束处为止，保留下一条 header
正文、结构化预览、range 与导出使用相同边界

完整 JSON 正文脱敏后仍可按 JSON 解析，包含 tool-result text 中嵌入的 JSON；敏感数字、布尔值、null 和字符串均替换为 JSON 字符串标记，非敏感值保持原类型，range 继续使用原文字符坐标，
`off` 保留原文

auto 和 strict 也会遮蔽完整的 npm access token：小写 `npm_`
后接恰好 36 个 ASCII 字母或数字，前后使用完整 Unicode 单词边界；正文、结构化 tool 字段、record
视图及导出中的独立值和独立引号参数使用同一规则，包括序列化换行、回车和制表符之后的值；短值、长值及相连标识符保持原有行为，
`off`
保留原值

命令行中的 `--password`、`--http-password`、`--ftp-password`、`--proxy-password` 使用空白或 `=`
分隔时，密码值会被遮蔽，带引号的值和转义 JSON 使用相同规则；相邻的引号片段、普通片段和转义空格按完整参数遮蔽，外层 JSON
字符串边界和空值不会遮蔽后面的字段；用户名和非敏感参数保持可见，`off`
保留原始命令

auto 和 strict 会遮蔽紧凑的 token 返回语句中的 UUID 值，例如 `token created, returned a new UUID <value>` 和
`令牌创建成功，返回新 UUID <value>`
token 或令牌与返回子句位于同一行，中间最多 256 个字符，不跨换行或 JSON 字段关联；语句可位于换行、回车或制表符之后，序列化
tool 字段中的对应转义形式使用相同规则
只替换 UUID 值，普通 session、ref、operation 标识保持可见，`off`
保留原文

未加引号的赋值名称或命名参数使用有界 RHS 扫描，保留不含值字符串字面量的完整调用、属性链、下标和 lambda，例如
`token = text(node, 1)`、`sorted(values, key=lambda x: x['durationNs'])` 和 `process_key = path.name.rsplit('.', 1)[0]`
字符串例外按语法位置判断，包括下标中形如标识符的字段名，以及方法 `(分隔符, 整数)[下标]`
中只含标点的分隔符不使用函数名称白名单，不对代码块整体豁免普通字符串参数、返回字符串的 lambda、拼接、无法分类的表达式和超过
32 层的嵌套会遮蔽整个候选 RHS；未闭合或超深嵌套会覆盖剩余候选文本保留表达式后仍扫描内层敏感字段与
Authorization/Cookie，带引号的 JSON 键和结构化敏感字段仍按完整值脱敏这只是有限语法识别，纯文本
`token=foo(bar)` 无法证明值是代码还是凭证；`off`
保留原文各消息工具与导出共享这些规则，range 在全文脱敏判定后按原始 Unicode 坐标选取

`auto` 也会保留 `const unsigned token` 声明中的小整数，以及键和值均从循环变量取字段的 `by_key` 字典推导式
`history_get(view="record")` 保留 assistant 记录 `message.usage` 中标准 token 计数的无符号整数，字符串值与工具输入输出中的同名字段继续按常规规则脱敏

仅在 strict 中判为位置字段的未加引号名称保留双冒号命名空间与日志分隔符，例如 `host::method()` 和
`ghost_appearance :: description`，`password::value` 等凭证字段、引用字段、`host:::1`
等三冒号值及独立私有 IP/URL 检查保持原有保护

`output` 接受文件路径或目录，`tmp:relative/path` 写入受控临时目录，`cwd:relative/path`
以 History 进程的工作目录为基准，调用方所在的 Git worktree 不改变这个基准
未加前缀的相对路径也写入受控临时目录；每次导出发布一个目录，包含正文、manifest 和图片；默认给目录名增加唯一后缀；显式文件名
`results.jsonl` 对应 `results.export-<唯一后缀>/results.jsonl`，设置 `overwrite=true` 后目标固定为
`results.export/results.jsonl`；要覆盖某次唯一文件导出，可将返回的正文路径作为 `output`，并设置
`overwrite=true`；search 的正文路径为 `output.results`，其他工具为 `output.content`；它们与 `output.manifest`、提供的
`output_path` 都是实际路径；将带归属标记的旧导出目录作为 `output`，并指定 `overwrite=true`（CLI 为
`--overwrite`）即可替换该目录，目录名带点时同样保持目标位置，无关目录不接受覆盖
search 校验输出文件扩展名，get 校验字符范围，通过后才创建或恢复导出；临时导出才会初始化临时会话
文件在目标目录同级暂存并同步后发布；检查恢复记录期间目标目录重新出现时，覆盖请求仍按目录处理该路径；覆盖中断后，可用 `overwrite=true` 恢复带归属标记的目录，包括名称带点的目录
其他进程留下的恢复记录须超过 30 秒，且能确认原进程已退出，否则返回
`output_busy`；新目录尚未发布则恢复旧目录，已确认发布则保留新目录并清理旧备份；状态无法确认时返回
`output_restore_failed`，不删除两个目录；Windows 输出路径拒绝 ADS、保留设备名、非法字符和末尾空格或点号；私有 ACL 创建或校验失败返回
`privacy_not_enforced_on_windows`；MCP 服务启动或首次使用临时输出时，只清理归属标记匹配、超过 24 小时且原进程已退出的临时会话，旧版目录、无标记目录及
`cwd:` 输出保留；成功导出到 `tmp:` 后，响应的 `output.retention` 给出清理条件；`cwd:`
响应不带该字段；每次临时会话最多 256 项、128
MiB，绝对 `output` 路径须解析到 History 进程的工作目录或受控临时会话内，已有 symlink 的真实目标在 `..`
之前解析，末尾目录尚不存在时也使用相同规则，相对路径继续拒绝 `..` 组件

发布前同步已存在的正文与 manifest，保留文件内容并要求文件已经存在，Windows 文件同步使用可写句柄，同步失败时返回错误，清理未发布的暂存目录并保留原
bundle

Windows 导出路径接受当前用户、SYSTEM 或 Administrators 作为 owner，owner 保持原值；DACL 禁止继承，仅保留当前用户的一条 FullControl Allow，其他 owner 在修改 DACL
前被拒绝，错误中包含 owner SID
权限通过 Windows 原生 API 设置并回读验证，每个文件均无需启动 PowerShell，目录规则由新建子文件和子目录继承
更新父目录权限时保留已有子项各自的 DACL，使并发扫描与导出分别设置自己的文件权限
权限错误包含失败的具体操作、目标路径和原始错误；DACL 回读不符时，错误区分安全描述符与 ACE 校验，并包含实际权限字段
返回的 Windows canonical 盘符路径可再次作为 `output`，包含 `\\?\C:\...` 路径

normal 搜索导出与内联结果使用相同过滤、时间排序和去重，导出最多 20,000 条、16 MiB；v2
manifest 记录实际条数、字节数、`complete` 和 `incomplete_reasons`
normal、aggregate、scan 与 ref 读取工具使用索引处理合法大记录，字面 pattern 覆盖完整逻辑正文 regex 在逻辑正文不超过 8
MiB 时完整匹配，超过时保留其他结果，通过
`regex_content_limit`、实际 source/line 与不精确统计说明未检查范围，物理行大小本身不会排除合法消息 context 和 trace
的选定窗口超过 2,000 条或 32
MiB 时分别返回 `session_window_limit`、`session_window_memory_limit`，不缓存整个会话

`slice` 按 Python 半开范围规则工作，在全部过滤和按时间排序后执行，`[-10:]` 返回最近 10 条匹配消息，`[-10:-1]`
排除最新消息，最多返回 9 条，`max_total` 删除部分切片结果时，`next_query`
会携带剩余范围对应的归一化正数 slice，连续续查不会离开原切片分页也会保留
`lines`，包括排除范围和开放范围预算无法容纳任何结果且 continuation 无法前进时返回
`response_too_large`，不会重复返回同一个 slice

`max_total` 统计 `history_search` 返回的紧凑 UTF-8 JSON 文本，不包含 JSON-RPC 和 MCP transport framing，响应会返回
`serialized_bytes`、`max_total_bytes`、`limits_applied` 和 `complete`，导出的 JSONL 内容不受对话响应预算缩减，
`next_query` 和导出 manifest 会保留 `max_content_tool_result`

#### normal 响应预算

normal 保留时间排序、UUID 去重、regex 和 slice，收集到 50,000 个命中或 32 MiB 结果缓存时停止并报告缺口
每次请求的执行期限为 120 秒，`limit` 限制返回条数，匹配仍检查选定来源
普通 MCP 查询超时且参数兼容 scan 时，使用 `available.scan_query` 按原筛选条件和 `regex` 设置分页
scan 按物理记录顺序返回并保留重复 UUID；要保留 normal 的排序和去重，使用 `project`、`sessions` 或精确 `source` 缩小查询范围

不带 `output` 的 normal 查询以各文件打开时的字节数为读取边界，之后追加的记录留给下次查询
对近期有写入或检测到变化的文件，工具复核已读取的字节，文件被替换、截短、已读字节被改写或连续写入导致无法完成复核时返回 `source_changed`

Rust regex 不支持 look-around 和 backreference
normal 与 scan 完整验证 JSON，跳过缓存正文和未知外层字段的内存构造；文件名 pattern 匹配消息正文，精确选择物理文件使用 `source`
重复的同名外层字段沿用最后值；`user` 和 `assistant` 记录必须带 `message`，显式 `null` 有效
`lines_scanned` 统计读取的 JSONL 物理行，`records_in_scope` 统计行号和时间范围内、类型和正文筛选前的有效可查询记录，`total_matches` 统计实际命中
normal 默认校验整个来源；`bounded_lines=true`（CLI 为 `--bounded-lines`）读到 `lines` 排除后最后一个允许的物理行，例如 `lines="1-100,!91-100"` 读到第 90 行
停止行之前的记录仍用于工具关联，包括被筛选范围排除的行；时间戳可乱序，仅设置日期时仍需读取文件
用精确 `source` 限制物理来源，来源较多时用 `mode="sources"` 配合分组 scan 分批读取

被 `max_total` 缩减的 metadata 在 `stats.metadata_dimensions` 中按字段列出，例如 `coverage.searched_files` 和
`summary.by_tool`，每个受影响维度返回 `total`、`returned`、`omitted`，被删为空数组不表示真实零分布
只缩减元数据时，命中结果的完整状态保持不变；`response_too_large` 报告所需字节数，能够恢复时提供 `next_query` 或精确 `history_get` 指针，续查保留返回的过滤条件

`structured=preview` 限制结构化 tool 字段，`original_bytes` 是完整脱敏 JSON 在 preview 截断前的 UTF-8 字节数 `get`
指针保留完整 ref、project、source、view、原始 block 下标和 redaction 模式 normal 默认 `full`，scan 默认 `preview`；显式
`full` 不会因预算自动变为 preview，无法容纳时使用错误中的 get 指针或预算建议

#### 全文文件导出

`output_content=preview` 保持原有单条正文预览上限，传入 `output_content=full` 和 `output` 导出完整脱敏正文
`max_content`、`max_content_tool_result` 仍控制对话预览及结构化 preview，`structured`
独立选择完整工具 JSON 或带精确 get 指针的预览，排序阶段保存记录位置，写入时逐条生成正文
`aggregate=true` 时，响应与 manifest 返回所有已收集命中的聚合计数，导出正文仍写入选中的行

指定 `until` 的首次导出只读取各来源打开时已有的字节，随后追加的记录留在本次导出范围之外
工具在发布前校验原有字节，无法确认原内容完整时返回 `source_changed`

每个导出包最多 20,000 条、16 MiB，停在完整 JSONL 行末；已得到完整排序结果且写出至少一条时，达到条数或字节上限会返回 `next_query`
续读时保留返回的筛选条件、范围和 `export_snapshot`（CLI 为 `--export-snapshot`），写入新的导出包
续读校验已扫描的来源内容、命中顺序和剩余范围；内容、筛选条件或范围变化，或已选精确来源消失时，返回 `source_changed`，不发布新分段

首条超过字节上限时，`output.blocked_record` 提供精确的 `history_get` 查询，指向正文或导致超限的原始 `tool_input`、`tool_result` 块
达到脱敏上限时保留之前已写入的完整行，报告 `redaction_index_limit` 和未写入范围，不返回 `next_query`；取消或写入失败时终止发布
manifest 分别报告 `record_set_complete`、`content_complete` 与绝对半开范围 `unexported_range`；扫描缺口设置 `unexported_range_exact=false`，此时用更小的来源组或逐批 scan 读取

#### 来源目录与分组扫描

`history_search(mode="sources", ...)` 冻结来源路径清单，分页时只读取文件元数据。`limit` 默认 128，范围为 1..128
每页返回 `enumeration_complete`、`source_progress`、`files_total`、`items` 和可执行的 `scan_query`；用 `next_query` 续读，结束后执行 `release_query`
每项的 `modified_at` 是建立目录时读取的 UTC 文件修改时间，取不到时为 `null`
设置 `sources_only=true`（CLI：`--sources-only`）时，路径只出现在 `items`，`scan_query` 为 `null`；发起正文扫描时，将选中的 `items[].source` 放入 `sources`，沿用原项目和消息筛选条件

私有磁盘清单合计最多 128 MiB，目录状态内存最多 32 MiB。每个实例最多四个目录，空闲 20 分钟过期，访问后续期
释放、过期、枚举失败和正常进程退出都会清理清单；强制退出后，后续目录请求只清理已过期且已确认所属进程退出的清单
首次响应失败会释放新目录；已有 cursor 的可恢复预算错误保留续查参数，不消费来源项
项目选择失败保留领域错误码与候选列表，同一服务器仍可处理修正后的请求

页提交前取消或到期会释放本次新建目录，页提交后的迟到取消或到期保留成功页、续查及释放参数
最近页仍可重放，目录可显式释放，后续请求独立检查取消与期限

normal 与 scan 的 `sources` 最多接受 128 个精确来源，与 `source`
互斥，project、session 与 subagents 条件继续取交集；显式来源分组允许保留同 ID 的不同物理文件，每组开始 scan
时冻结文件字节，多个分组不构成全局原子快照

CLI `search --mode sources` 输出目录页，`search --mode scan --grouped`
在同一进程消费目录分组、全部正文页和 metadata 页；分组 NDJSON 增加 `kind=sources|body|metadata` 与 `group`
首次枚举来源时，若 metadata 配额失败且尚未返回正文，CLI
可缩小分组；其他失败返回已输出页数和条数、失败分组及未消费分组，退出码非零，已部分消费的分组不自动重放正文错误保持为主错误，metadata
失败放在
`metadata_error` 中；CLI 退出前释放本进程的 cursor，错误回执提供重新开始所需的参数
`restart_query` 从该组正文开头重读，包含此前已返回的行；`restart_sources_query` 重新枚举来源，并保留请求中的 `sources_only=true`
预算错误包含 `required_bytes`

#### 逐批 scan

从 `history_search(mode="scan", ...)` 开始，随后原样执行每页返回的 `next_query`
scan 按确定的文件和物理行顺序返回，保留重复 UUID 的来源，冻结筛选、时间边界和来源字节边界；追加后缀不计入快照，文件替换、截短和检测到的来源变化明确失败；空结果页仍可推进，继续读取至
`scan_complete=true` 且 `has_more=false`

行扫描、索引和正文投影共用单批 `scan_bytes`，长行可跨批次处理，累计 `stats.bytes_processed` 包含重复读取，数值可超过来源文件的字节数
`scan_ms` 限制单批主动处理时间；scan 拒绝 `slice`、非零 `offset`、`output` 和 `dry_run`
`regex=true` 对不超过 8 MiB 的逻辑正文完整匹配，超过时记录 `regex_content_limit`、来源和行号，继续读取后续记录，并报告 `counts_exact=false`

响应分别返回 `scan_id`、累计 `stats`、`scan_complete`、`counts_exact` 和 `attribution_complete`
完整 coverage、有效筛选、summary 桶、warning 和归因记录通过 `history_scan_metadata`
读取；非法 UTF-8 和损坏 JSON，包括损坏超大记录，计入
`invalid_records`，metadata 保留实际 source/ref/line；扫描继续读取合法后缀，返回
`counts_exact=false`；容量、来源变化和其他处理错误仍明确失败；消息正文中的长字段名不因超过 4
KiB 被拒绝，普通、引用、Unicode 和嵌套 JSON 转义字段沿用现有脱敏规则，无效字符串转义按原始字段文本判定；超大记录中的 JSON
对象键仍受每键 4
KiB 解码后 UTF-8 索引限制

普通搜索与索引扫描跳过内部元数据，包括没有消息 UUID 的 `api-request-blob` 缓存记录，这些记录仍可通过
`history_get(view="record")` 读取；带字符串 `prompt` 的 `queued_command` 附件和带字符串 `content` 的 `enqueue` 记录可以用 `types="other"` 搜索正文
两类队列记录保留物理来源和行号，没有 UUID 时也能作为 `history_context` 锚点，记录类型固定为 `other`
损坏 JSON、非法 UTF-8 和缺少必填字段的对话消息继续报告诊断

冻结来源名称保存在私有目录中，每次扫描最多 128 MiB，长路径不再重复占用 metadata 内存；coverage 分页完整还原 project、session 和 source，32 MiB 诊断 metadata 配额保持有效，
扫描释放、过期、取消或进程正常退出时清理目录

normal 在 `stats.metadata_dimensions` 中说明 coverage 条目的省略情况，`stats.total_matches_exact` 继续说明命中计数的精确性，每条返回结果保留自己的精确
`source`，已定位来源后传入 `source` 可将后续查询限定到该物理文件，`max_total` 仍覆盖包含 metadata 的完整响应

normal 与 scan 在所选项目和 subagents 范围内校验 `sessions`，不存在时返回 `session_not_found`，附 `available.missing_sessions` 和 `available.matched_sessions`，后者可用于查询已匹配的子集
来源有歧义时返回 `session_ambiguous` 和至多两个精确候选，更多候选时标记 `sources_truncated=true`，使用 `source` 选择一份，或通过 `sources` 显式选择多份
选择多个会话时，MCP 使用逗号分隔的 `sessions="abcdef01,23456789"`，CLI 重复传参：`--sessions abcdef01 --sessions 23456789`

cursor 绑定当前 MCP 实例，按相同预算重试最近成功请求时原样重放改变重放预算、冻结筛选，使用旧 cursor
或其他实例都会返回明确错误单条记录无法容纳时保留该记录，
`response_too_large.available.next_query`
指向尚未消费的当前页每个实例最多保留四个扫描，空闲 20 分钟过期，每次扫描的 metadata 上限为 32
MiB，消费结束后释放状态；取消会停止读取和 CPU 工作，并释放对应 cursor 状态；MCP 传输层丢弃已取消请求的响应，包括取消前已形成的结果页
`scan_metadata_quota` 返回
`metadata_bytes_used`、`requested_bytes`、`max_metadata_bytes`、`remaining_bytes`、`files_enumerated` 和 `scan_phase`
字节数为配额记账值，不是进程 RSS；按项目或会话缩小查询范围，读取失败扫描的 metadata 后释放状态，32 MiB 上限保持有效

CLI `search --mode scan` 在一个进程中驱动全部批次，先输出 NDJSON 结果页，再输出 metadata 页通过 `results`
识别结果页，通过 `items` 识别 metadata 页，随后释放状态；`--cursor` 不支持跨 CLI 进程续查

### history_scan_metadata

| 参数        | 类型    | 默认值 | 说明                                       |
| ----------- | ------- | ------ | ------------------------------------------ |
| `scan_id`   | string  | 必填   | 使用返回的 `metadata_query`                |
| `cursor`    | string  | -      | metadata `next_query` 中的 cursor          |
| `limit`     | number  | 100    | 每页条目数，1 至 10000                     |
| `max_total` | number  | 40000  | 紧凑 UTF-8 JSON 预算，512 至 10000000 字节 |
| `release`   | boolean | false  | 停止并释放扫描状态，不能与 `cursor` 同传   |

扫描结束或失败后，metadata 提供稳定分页，此前返回 `scan_in_progress` 每项包含 `kind` 和 `value`，`dimensions`
分别报告各维度的总条目数、返回数和遗漏数原样消费 metadata `next_query` 至 `has_more=false`，再传 `scan_id` 和
`release=true`，释放不删除用户导出

### history_get

| 参数        | 类型   | 说明                                                                              |
| ----------- | ------ | --------------------------------------------------------------------------------- |
| `ref`       | string | 必填，消息定位（session前8位:行号）                                               |
| `source`    | string | search 或 scan metadata 返回的精确绝对来源路径                                    |
| `view`      | string | `content`（默认）、`tool_input`、`tool_result` 或 `record`                        |
| `block`     | number | 工具视图使用原始 `message.content` 数组下标                                       |
| `range`     | string | 所选原始视图的 Unicode 字符半开范围（如 `0-100000`）                              |
| `output`    | string | 输出文件或目录（自动提取图片，相对路径默认走受控临时目录，持久化请显式写 `cwd:`） |
| `overwrite` | bool   | 覆盖已存在且带归属标记的导出目录                                                  |
| `project`   | string | 项目 ID                                                                           |
| `redaction` | string | `auto`、`strict` 或 `off`，默认 `auto`                                            |

`output="cwd:relative/path"` 按 History 进程的工作目录解析；向其他 worktree 导出时，可使用允许范围内的绝对路径，或用
`tmp:` 导出后查看 `output.content` 返回的实际路径

同一 History 进程重复读取未变化的来源时，可复用近期的行位置；发现来源变化时，从文件开头重新定位请求的行

直接返回过大时会返回 `content_too_large`，包含 `content_size`、`valid_range`、`parsed_range`、`head`、`tail`、
`range_suggestion` 和
`output_suggestion`range 使用原始消息的 Unicode 字符位置auto 和 strict 会先检查完整消息，再渲染 range，只要 range
与敏感值有交集就返回脱敏标记，`redaction=off`
返回对应的原始 range，包括完整 tool input

引用文本中的赋值只扫描到当前字符串边界，保留后续字段与消息块，合法空 range 返回空正文和零次替换，起点超出原始视图的 range
仍被拒绝

`view=tool_input` 返回规范化 input JSON，`view=tool_result` 返回规范化的完整 tool_result
block 同类型工具块超过一个时，使用原始 content 数组的 `block`
下标选择，range 坐标对应所选视图超大 JSONL 记录先建立索引，再渲染 range 或发布 output

`view=record`
返回整条原 JSON 对象的规范化文本，按所选模式脱敏，包含默认 content 视图不显示的原记录类型与内部
payload，也支持缺少消息元数据的对象该视图不保留来源中的空白或字段顺序，不接受
`block`，不单独提取图片文件，range 使用脱敏前规范化对象的 Unicode 字符位置来源边界、输出配额和私有导出权限保持，默认 content
与工具视图在所有记录大小下均要求消息完整；user/assistant 缺少 `message` 时返回 `parse_error`
`message:null`、`message:{}` 和空正文字符串继续合法

搜索结果和 preview 的 get 指针包含 `source`，ref 匹配多个物理文件时，读取工具返回 `session_ambiguous`
和候选来源将返回的 source 原样传给 get、context 或 trace，CLI 使用 `--source`
路径必须属于已识别历史布局中与 ref/project 一致的来源，不接受任意文件或链接

### history_context

| 参数             | 类型    | 默认值  | 说明                                                      |
| ---------------- | ------- | ------- | --------------------------------------------------------- |
| `source`         | string  | -       | search 或 scan metadata 返回的精确来源路径                |
| `ref`            | string  | -       | 必填，消息定位                                            |
| `before`         | number  | -       | 向前取 N 条（仅计数同时匹配 `types` 和 `pattern` 的消息） |
| `after`          | number  | -       | 向后取 N 条（仅计数同时匹配 `types` 和 `pattern` 的消息） |
| `until_type`     | string  | -       | 持续到指定类型                                            |
| `until_ref`      | string  | -       | 持续到同一 session 内的另一个 ref                         |
| `direction`      | string  | forward | forward/backward                                          |
| `types`          | string  | -       | 要包含的消息类型（逗号分隔）                              |
| `subtypes`       | string  | -       | 要包含的消息子类型（逗号分隔）                            |
| `project`        | string  | -       | 项目 ID                                                   |
| `output`         | string  | -       | 导出选中上下文并返回 `output_path`                        |
| `overwrite`      | boolean | false   | 覆盖已存在且带归属标记的导出目录                          |
| `redaction`      | string  | auto    | `auto`、`strict` 或 `off`                                 |
| `max_content`    | number  | 4000    | 单条最大字符数                                            |
| `max_total`      | number  | 40000   | 完整紧凑 JSON 响应的 UTF-8 字节上限                       |
| `pattern`        | string  | -       | 内容过滤 pattern，仅计数/返回匹配该 pattern 的消息        |
| `regex`          | boolean | false   | 是否使用正则匹配                                          |
| `case_sensitive` | boolean | false   | 是否区分大小写                                            |

锚点消息（由 `ref` 指定）始终包含，`before`/`after` 只计数同时匹配 `types`、`subtypes` 和脱敏后 pattern 的消息
两项计数均未指定时，context 扩展到 EOF；仅指定 `before` 时，`after` 为零

局部 context 和 trace 查询支持超过 100000 条消息的会话，限制按选定跨度计算
跨度内的全部有效消息，包括展示过滤排除的消息，都计入 2,000 条和 32 MiB 上限，超限分别返回
`session_window_limit`、`session_window_memory_limit`
匹配消息之间相隔大量隐藏记录时，较小的 `before`/`after` 计数也会跨越上限，可用相邻的 `until_ref` 限定跨度，或用
`history_search` 检索匹配消息
诊断只涵盖已扫描前缀，不检查未扫描后缀；合法 JSONL session metadata
record 不产生警告；损坏 JSON 和不完整消息产生警告，user/assistant 记录中 UUID、type、timestamp 齐全但缺少 `message`
字段时也计为不完整
合法超大记录使用共享索引，保留消息位置与工具配对

单条消息超过 `max_content` 或完整 UTF-8 JSON 响应超过 `max_total` 时返回 `truncated=true` 连锚点与元数据也装不下时返回
`response_too_large`

ref 必须是非空 session prefix 加正整数行号，例如 `c86bc677:1234` `direction` 仅支持 `forward` 或 `backward`，且只用于
`until_type`，`until_type` 只接受有效消息 type 范围模式三选一：`before`/`after`、`until_type`、`until_ref`，不能混用
`until_type` 包含指定方向最近的边界，不受展示过滤影响，不将锚点自身作为边界；没有边界时只选择锚点 `until_ref`
双向包含两个端点，端点不存在时返回 `ref_not_found`

### history_trace

| 参数             | 类型    | 默认值  | 说明                                       |
| ---------------- | ------- | ------- | ------------------------------------------ |
| `source`         | string  | -       | search 或 scan metadata 返回的精确来源路径 |
| `ref`            | string  | -       | 必填，消息定位                             |
| `before`         | number  | 20      | 锚点前消息数，按 type/pattern 过滤后计数   |
| `after`          | number  | 20      | 锚点后消息数，按 type/pattern 过滤后计数   |
| `project`        | string  | -       | 项目 ID                                    |
| `types`          | string  | -       | 要包含的消息类型                           |
| `subtypes`       | string  | -       | 要包含的消息子类型                         |
| `pattern`        | string  | -       | 内容过滤 pattern                           |
| `regex`          | boolean | false   | 是否使用正则                               |
| `case_sensitive` | boolean | false   | 是否区分大小写                             |
| `servers`        | string  | -       | 按 MCP server 过滤 `tool_calls`            |
| `tools`          | string  | -       | 按 tool 名过滤 `tool_calls`                |
| `until_type`     | string  | -       | 持续到指定消息类型                         |
| `until_ref`      | string  | -       | 持续到同一 session 内的另一个 ref          |
| `direction`      | string  | forward | `until_type` 的 forward/backward           |
| `output`         | string  | -       | 导出选中 trace 并返回 `output_path`        |
| `overwrite`      | boolean | false   | 覆盖已存在且带归属标记的导出目录           |
| `redaction`      | string  | auto    | `auto`、`strict` 或 `off`                  |
| `max_content`    | number  | 4000    | 单条最大字符数                             |
| `max_total`      | number  | 40000   | 完整紧凑 JSON 响应的 UTF-8 字节上限        |

`history_trace` 返回附近消息，并在 `tool_calls` 中列出识别到的 tool 调用和对应 tool_result，有 `tool_use_id`
的 result 只匹配相同 ID；没有 ID 时先匹配 assistant parent UUID，再在仅有一个 pending
call 时使用旧版顺序兼容，每个 call 返回 `match_method`，未匹配和歧义 result 进入有数量上限的
`association_issues`，结构化 tool-result preview 在 JSON 序列化前按 key 递归脱敏，也会处理 text 中嵌入的 JSON
object，trace 导出使用同一份脱敏 preview未设置 `until_type` 或 `until_ref` 时，`before` 和 `after`
默认各为 20ref、direction、type、subtype 和互斥范围模式规则与 `history_context` 相同

### history_build_info

返回当前运行二进制的包版本、commit、target、profile、UTC 构建时间、dirty 状态和构建身份是否可复现
`source_fingerprint` 根据模块的 Rust 源码、构建脚本、Cargo manifest 和 lockfile 的文件内容生成，可区分同一 commit 的本地改动
CLI 对应命令为 `mcp-claude-history build-info`，也支持 `mcp-claude-history --version`
MCP redaction schema 列出 `auto`、`strict`、`off`，旧参数 `none` 和 `raw` 仍按 `off` 解析

## 使用示例

### 搜索

```bash
# 基础搜索
mcp-claude-history search "error"

# 正则搜索
mcp-claude-history search "error|warning" --regex

# 按时间过滤最近的消息
mcp-claude-history search "" --since 2026-04-29 --limit 10

# 在一个进程内遍历来源，NDJSON 依次包含结果页和 metadata 页
mcp-claude-history search "error" --mode scan --all --subagents --redaction strict

# 最近 10 条匹配消息
mcp-claude-history search "" --slice '[-10:]'

# Python 半开区间，排除最新一条匹配消息
mcp-claude-history search "" --slice '[-10:-1]'

# 搜索指定项目
mcp-claude-history search "bug" --project=-home-user-myproject

# 过滤 MCP tool call 并返回摘要
mcp-claude-history search "" --servers mcp-chrome --tools browse,evaluate --summary

# 查找工具结果成功返回但正文 JSON 仍报告错误的记录
mcp-claude-history search "" --tool-payload-errors --servers mcp-chrome

# 写 JSONL 便于分块处理
mcp-claude-history search "error" --output tmp:history/error.jsonl --output-format jsonl

# 用 strict redaction 导出搜索结果
mcp-claude-history search "error" --redaction strict --output tmp:history/error.jsonl --output-format jsonl
```

### 获取完整内容

```bash
# 通过 ref 获取消息
mcp-claude-history get --ref c86bc677:1234

# 导出到受控临时目录（包含图片）
mcp-claude-history get --ref c86bc677:1234 --output tmp:export

# 明确持久化到当前工作目录
mcp-claude-history get --ref c86bc677:1234 --output cwd:export

# 导出到明确的文本文件并保留原始内容
mcp-claude-history get --ref c86bc677:1234 --output tmp:history/message.txt --redaction off

# 分块获取大内容
mcp-claude-history get --ref c86bc677:1234 --range 0-100000
```

### 获取上下文

```bash
# 获取前后各 5 条消息
mcp-claude-history context --ref c86bc677:1234 --before 5 --after 5

# 获取前 10 条 user 消息（按类型过滤）
mcp-claude-history context --ref c86bc677:1234 --before 10 --types user

# 获取直到下一条用户消息
mcp-claude-history context --ref c86bc677:1234 --until-type user --direction forward

# 只返回锚点周围匹配 pattern 的消息
mcp-claude-history context --ref c86bc677:1234 --before 5 --after 5 --pattern error --case-sensitive

# 导出同一 session 内两个 ref 之间的上下文
mcp-claude-history context --ref c86bc677:1234 --until-ref c86bc677:1300 --output tmp:history-context

# 用 strict redaction 导出上下文到明确的文本文件
mcp-claude-history context --ref c86bc677:1234 --before 5 --after 5 --output tmp:history/context.txt --redaction strict
```

### 追踪 tool 调用

```bash
# 追踪附近消息和 tool 调用结果对
mcp-claude-history trace --ref c86bc677:1234 --before 20 --after 20

# 追踪并导出 ref 附近的 chrome browse/evaluate 调用
mcp-claude-history trace --ref c86bc677:1234 --servers mcp-chrome --tools browse,evaluate --output tmp:history-trace

# 用 strict redaction 导出 trace 到明确的文本文件
mcp-claude-history trace --ref c86bc677:1234 --before 5 --after 5 --output tmp:history/trace.txt --redaction strict
```

### 浏览

```bash
# 列出所有项目
mcp-claude-history projects

# 列出项目的会话
mcp-claude-history sessions --project=-home-user-myproject
```

## ref 格式

```
ref = session前8位:行号
例如：c86bc677:1234
```

主 session 的 prefix 是完整 session ID 的前 8 位（如 `c86bc677-9f5f-4e49-8e16-5e175a059610`） `agent-<id>`
session 的规范 prefix 是去掉 `agent-` 后的前 8 位`ref`、session 过滤和 `until_ref` 均接受规范 prefix 或完整 session ID

## 许可证

MIT 许可证 - 详见 [LICENSE](LICENSE)
