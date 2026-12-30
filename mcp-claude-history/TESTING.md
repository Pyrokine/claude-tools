# mcp-claude-history 回归测试用例

每次发版前，agent 在 CC 会话内按章节顺序执行所有必跑用例，只有全部 PASS 或已登记为 KNOWN-LIMIT 才能发版

本文件只维护可复用的测试指导、用例定义、验收标准和长期限制，不记录单次执行结果、日期化回归记录或发版日志

## 共用自动验收与候选身份

仓库根目录的[共用入口](../.github/scripts/README_zh.md)按 `.github/validation.json` 执行 Linux 常规、最低工具链及 Windows 原生检查，保留 fmt、完整测试、Clippy、release 构建和 Cargo 包检查
Windows 同时使用 Git Bash 与原生 PowerShell 执行权限、并发 DACL 和导出事务回归，父进程模块路径按实际环境传递

候选测试使用独立源码副本；记录完整基线 SHA、未提交状态和源码快照，启动所产二进制的 `build-info` 与 `history_build_info`，核对版本、commit、target、profile 和 dirty
随后通过实际 stdio MCP 入口执行合成历史的普通查询、并发 scan、metadata 释放和导出，检查完整结果及 manifest
Windows 合成项目创建在本任务测试账户的原生 profile 下，查询显式限定该 project，并在结束后清理本次自建内容

正式发布前，非发布候选工作流在四个目标环境构建并执行 `build-info`，成功制品按同一 SHA 与实际 artifact ID 供 tag 发布复用

### 执行层次与复用条件

| 层次                   | 执行范围                                                                                                                          | 判定与记录                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 每次发版必验           | 共用自动检查、下文未标条件的用例、四项显式 ignored 资源／性能用例、合成 normal／scan 对照、公开读取与计算阶段取消、导出与资源终态 | 按原用例断言验收，保存实际入口、参数、构建身份和原始响应；源码、输入、工具、参数与环境未变化的有效证据继续复用 |
| 条件验收               | Windows 原生路径／DACL／共享别名、平台链接能力、已获授权的真实历史查询、发布阶段的构建身份与资产                                  | 在对应平台或数据授权成立时执行；缺少条件时写明具体未验证项，其他检查继续，长期限制登记附录 A                   |
| 追加性能测量与故障调查 | 请求期 RSS 采样、24 个独立 MCP 进程的峰值对照、旧／近期 mtime 的 syscall 读取量、进一步的阶段定位                                 | 性能专项、相关行为变化或现有结果需解释时执行；保留测量方法供复用，每次发版继续满足原用例合同                   |

`search-22` 的真实 SDK 取消与预算／序列化受控测试分别验收，精确阶段的观测方法见该用例
本地 dirty 候选按真实状态记录，正式成品再核对 clean commit 与发布身份

### 隔离目录与输入

所有合成数据写入本次自建目录，历史根由被测进程的 HOME 决定，来源为该 HOME 下的 `.claude/projects/`
Linux 使用独立非 root 环境，Windows 使用专用测试账户的原生 profile，并同时隔离 HOME、USERPROFILE、TMP 和 TEMP；先核对进程实际读取的历史根，再执行查询
现有日用 MCP、真实历史和导出目录保持原状

以下 Bash 示例在仓库根目录执行，`BASELINE_BIN`、`CANDIDATE_BIN` 分别指向已按共用入口构建的两个 release 二进制的绝对路径；两个构建采用相同工具链、target 和构建参数

```bash
umask 077
export HISTORY_RUN=$(mktemp -d "${TMPDIR:-/tmp}/history-validation.XXXXXXXX")
export HISTORY_HOME="$HISTORY_RUN/perf-home"
mkdir -p "$HISTORY_HOME" "$HISTORY_RUN/tmp" "$HISTORY_RUN/work" "$HISTORY_RUN/tools" "$HISTORY_RUN/evidence"
: "${BASELINE_BIN:?set the baseline release binary}"
: "${CANDIDATE_BIN:?set the candidate release binary}"
"$BASELINE_BIN" build-info > "$HISTORY_RUN/evidence/baseline-build-info.json"
"$CANDIDATE_BIN" build-info > "$HISTORY_RUN/evidence/candidate-build-info.json"
```

CLI 与独立 stdio 客户端的子进程均显式传入 HOME、TMPDIR、PATH 和 LANG，工作目录设为 `$HISTORY_RUN/work`
下面是单次 CLI 入口，调用其他命令时沿用同一组环境；构建阶段继续使用共用入口准备的 Cargo／Rust 环境

```bash
env -i HOME="$HISTORY_HOME" TMPDIR="$HISTORY_RUN/tmp" PATH="$PATH" LANG=C.UTF-8 \
  "$CANDIDATE_BIN" projects
```

stdio 初始化按 `initialize` → `notifications/initialized` → `tools/list` → `history_build_info` 顺序执行，SDK 的 `client.connect(transport)` 完成前两步
将 `history_build_info` 与本次实际二进制的 CLI `build-info` 比较，包含 `package_version`、`commit`、`target`、`profile`、`build_timestamp_utc`、`source_fingerprint`、`dirty` 和 `reproducible`
版本相同、源码指纹不同或 dirty 状态不同的成品分别记录

### 显式 release 用例入口

共用入口的 `cargo test --locked` 执行普通测试，以下四项带 `#[ignore]`，需在已准备的模块源码副本 `mcp-claude-history/` 中显式执行
保持 release、锁文件与单线程测量参数，逐条保存日志和退出状态，独立检查继续执行

```bash
(
  set +e
  failed=0
  for name in \
    search::tests::normal_summary_phase_measurement \
    search::tests::normal_search_phase_measurement \
    utils::tests::raw_record_parser_phase_measurement \
    stream_scan::tests::sources_catalog_exceeds_old_metadata_scope_without_buffering_paths
  do
    log="$HISTORY_RUN/evidence/${name##*::}"
    cargo test --release --locked "$name" -- --ignored --exact --nocapture --test-threads=1 > "$log.log" 2>&1
    status=$?
    printf '%s\n' "$status" > "$log.status"
    if [ "$status" -ne 0 ]; then failed=1; fi
  done
  exit "$failed"
)
```

完整执行可选用一次 `cargo test --release --locked -- --ignored --nocapture --test-threads=1` 代替以上四条，核对实际执行了这四个用例
`normal_summary_phase_measurement` 自建 200、1000、5000 对调用／结果，打印读取、解析、脱敏、收集、汇总、完整序列化、预算及请求耗时
`normal_search_phase_measurement` 对 text、tool_use、两种内部缓存及窗口外记录各处理 2000 条；parser 用例比较相同缓存的 Value 与消息解析
来源目录用例自建 65,000 个长名称文件，核对默认 128 条来源页、完整 coverage、32 MiB metadata 记账和目录释放
这些独立 pass 的计时存在重叠，各项原值分别保留

### 合成 normal／scan 对照数据

下列生成器使用标准库，创建 4 个项目、12 个物理来源和 60 行记录，供 `search-normal-performance`、`scan-01a` 及追加性能测量使用
每个来源的第 1 行为合法内部缓存，第 2 行为窗口外旧命中，第 3 行为工具调用，第 4 行为窗口内目标，第 5 行为非命中
其中 6 条目标通过无关 `cache-padding` 扩大到超过 8 MiB，逻辑正文保持短文本；逻辑正文超限的 regex 合同另按 `search-24` 验收

```text
$HISTORY_HOME/.claude/projects/
  fixture-perf-0/
    40000000-case.jsonl
    40000000-case/subagents/agent-20000000000a.jsonl
    40000000-case/subagents/workflows/run-0/agent-30000000000a.jsonl
  fixture-perf-1/ ...
  fixture-perf-2/ ...
  fixture-perf-3/ ...
```

在全新 `perf-home` 执行一次，生成器拒绝复用已有历史根，并记录每份输入的 SHA-256 和字节数

```bash
python3 -I - "$HISTORY_HOME" "$HISTORY_RUN/evidence/sources.json" <<'PY'
import hashlib
import json
from pathlib import Path
import sys


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def record(body, number, date, ordinal, kind="assistant"):
    return {"type": kind, "uuid": f"session-{ordinal}-{number}",
            "timestamp": date, "message": {"content": body}}


def records(ordinal):
    date = f"2026-10-01T00:00:{59-ordinal:02d}Z"
    marker = f"BENCH-REQ-{ordinal:02d}"
    operation = f"fixture-op-{ordinal:02d}"
    kind = "user" if ordinal % 4 == 3 else "assistant"
    if kind == "user":
        body = [{"type": "tool_result", "tool_use_id": f"synthetic-call-{ordinal}",
                 "content": json.dumps({"status": "ok", "operationId": operation, "note": marker})}]
    elif ordinal % 4 == 1:
        body = [{"type": "tool_use", "name": "mcp__fixture__query", "id": f"call-{ordinal}",
                 "input": {"operationId": operation, "note": marker}}]
    else:
        body = f"开始 operationId={operation} {marker} done"
    target = record(body, 4, date, ordinal, kind)
    if ordinal % 2 == 1:
        target["cache-padding"] = "y" * (8 * 1024 * 1024 + 4131)
    return [
        {"type": "api-request-blob", "message": {"uuid": "internal", "content": " ".join(["synthetic cache"] * 20000)}},
        record(f"{marker} too old", 2, "2025-10-01T00:00:00Z", ordinal),
        record([{"type": "tool_use", "name": "mcp__fixture__prepare", "id": f"synthetic-call-{ordinal}",
                 "input": {"note": "prepare fixture"}}], 3, date, ordinal),
        target,
        record("synthetic noise", 5, date, ordinal),
    ]


root = Path(sys.argv[1]) / ".claude/projects"
root.mkdir(parents=True, exist_ok=False)
manifest = []
for project in range(4):
    directory = root / f"fixture-perf-{project}"
    sid = f"400000{project:02d}-case"
    paths = [directory / f"{sid}.jsonl",
             directory / sid / "subagents" / f"agent-200000{project:02d}000a.jsonl",
             directory / sid / "subagents/workflows" / f"run-{project}" / f"agent-300000{project:02d}000a.jsonl"]
    for index, path in enumerate(paths):
        path.parent.mkdir(parents=True, exist_ok=True)
        data = b"".join(compact(row) + b"\n" for row in records(3 * project + index))
        with path.open("xb") as stream:
            stream.write(data)
        manifest.append({"source": str(path.relative_to(root)), "line": 4,
                         "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
assert len(manifest) == 12 and sum(row["bytes"] for row in manifest) == 54205136
with Path(sys.argv[2]).open("xb") as stream:
    stream.write(compact(manifest) + b"\n")
PY
```

各入口的专用 fixture 继续由仓内测试生成，例如 `src/search.rs` 的 summary 和取消用例、`src/stream_scan.rs` 的大记录／来源目录用例及 `src/mcp_rmcp.rs` 的跨项目用例
需要项目真实路径的 `projects-01` 使用自建的现存工作目录生成 project ID，映射规则为 ASCII 字母数字保留、其他字符转 `-`，对应 `config::project_path_to_id`
将含连字符、下划线、点号和空格的自建目录作为输入，另保留一个不存在的目录 ID 验证 `path_approximate`
通用功能 fixture 含 user、assistant、中文、Markdown 代码块，以及对应的 tool_use／tool_result；与性能数据放在不同 HOME，保证 `all=true` 的来源集合固定

### 合成查询、分页与完成判据

两版使用下面相同参数，分别执行 normal 和 scan；每轮按基线→候选、候选→基线、基线→候选交替，共三次，保留全部原始页

```json
{
  "all": true,
  "subagents": true,
  "since": "2026-07-14T00:00:00Z",
  "until": "2026-10-12T12:33:55.391Z",
  "types": "assistant,user",
  "max_total": 38000,
  "limit": 3
}
```

| 查询           | 追加参数                                                                 | 目标记录                                            |
| -------------- | ------------------------------------------------------------------------ | --------------------------------------------------- |
| 时间范围 regex | `pattern="\\bBENCH-REQ-[0-9]{2}\\b", regex=true`，JSON 中反斜杠写成 `\\` | 全部 12 个来源的第 4 行                             |
| 字面对照       | `pattern="BENCH-REQ-", regex=false`                                      | 同上                                                |
| 精确 operation | `pattern="fixture-op-07", regex=false`                                   | `fixture-perf-2` 中直接 subagent 的第 4 行，仅 1 条 |

1. 在独立进程完成身份核对，再以公共参数、所选 pattern 和 `mode` 调用 `history_search`
2. 每页先保存 `CallToolResult.content[0].text` 原文，检查 `isError`、解析后的响应和正文 UTF-8 字节数；`max_total=38000` 约束完整紧凑响应正文，JSON-RPC 外层单独保存
3. `has_more=true` 时原样执行返回的 `next_query`，包括空 scan 页；核对续查参数前进，继续到 `has_more=false`
4. normal 的时间顺序为目标 ordinal 11→0，精确查询只有 ordinal 7；与基线逐条比较完整记录及 `(source,line,uuid)`，验证分页无遗漏或重复
5. 两种查询均检查最终 `files_scanned=12`、`lines_scanned=60`、`records_in_scope=36`；广域查询命中 12 条，精确查询命中 1 条，`incomplete_reasons` 为空
6. normal 检查 `complete=true` 与 `stats.total_matches_exact=true`；scan 检查 `scan_complete=true`、`counts_exact=true`、`attribution_complete=true`
7. scan 使用最终 `metadata_query`，首次设置 `limit=5,max_total=38000`，随后原样消费 metadata 的每个 `next_query`；files 并集须与输入清单的 12 个来源一致，每份 `status=complete,lines=5`，issues／warnings 为空，各维度满足 `total=returned+omitted`
8. 使用该 scan 的 `metadata_query` 加 `release=true` 释放状态，要求 `released=true`，旧 cursor 随后返回 `cursor_unavailable`；normal 的完成状态直接由 normal 响应判断
9. 正常关闭客户端和 stdin，等待被测二进制退出，再核对自有 PID、线程和来源清单临时文件；输入 SHA-256 保持不变

CLI 使用相同环境与筛选重复查询，normal 另以 `--offset 0/3/6/9 --limit 3` 对照四页，scan 由同一进程自动消费正文和 metadata

```bash
env -i HOME="$HISTORY_HOME" TMPDIR="$HISTORY_RUN/tmp" PATH="$PATH" LANG=C.UTF-8 \
  "$CANDIDATE_BIN" search '\bBENCH-REQ-[0-9]{2}\b' --regex --all --subagents \
  --since 2026-07-14T00:00:00Z --until 2026-10-12T12:33:55.391Z \
  --types assistant,user --mode scan --limit 3 --max-total 38000 \
  > "$HISTORY_RUN/evidence/candidate-scan.ndjson"
```

CLI scan 按 `results` 与 `items` 区分正文和 metadata，cursor 只在产生它的进程内有效
执行者把逐用例状态、调用入口、输出、构建身份及清理结果保存在任务证据目录；失败、未触发阶段和条件未具备分别记录

**记号约定**：

- `<project>`：本次自建测试 project 名
- `<session-prefix>`：8 位 session 前缀
- `tmp:mcp-history-test/`：被测进程独立 TMPDIR 下的测试输出，读取工具返回的实际 bundle 路径

---

## 1. projects（列出项目）

### projects-01

**步骤**：`history_projects()`

**预期**：返回数组，每项含 `id`、`path`、`path_approximate`、`session_count` 和 `last_activity`；至少含
`<project>`现存路径中的连字符、下划线、点号和空格保持原样，`path_approximate=false`；无法唯一解析的历史项目明确返回
`path_approximate=true`

---

## 2. sessions（列出会话）

### sessions-01

**步骤**：`history_sessions(project="<project>")`

**预期**：返回 `project`、`sessions` 和 `redaction`；每个会话包含 `id`、`ref_prefix`、`line_count`、`start_time`、
`end_time`、`size_bytes` 和可选 `topic`

### sessions-02: topic 脱敏

**步骤**：在受控 JSONL fixture 的首条 user 内容中写入 `token=<test-value>`，依次调用
`history_sessions(project="<project>", redaction="auto")`、`redaction="strict"` 和 `redaction="off"`

**预期**：`auto` 和 `strict` 的 `topic` 不包含测试值，且 `topic_redacted_count` 和响应 `redaction.redacted_count`
反映替换数量；`off` 保留原始 topic

### sessions-03: 空 project

**步骤**：`history_sessions(project="<not-exist>")`

**预期**：错误信息明确（不挂死）

### sessions-04: 名称与 UUID

**步骤**：受控会话依次写入消息、多个 `custom-title`、空名称及普通消息里的同名字段，通过 history_sessions 读取

**预期**：`title` 为最后一个非空自定义名称，`id` 与 `topic` 保持原值，内部标题不改变消息时间范围，物理行数包含这些记录；没有自定义名称时省略 title

### sessions-05: 名称脱敏

**步骤**：受控名称包含合成 token、域名与超过 100 字符的 Unicode 文本，分别使用 auto、strict 与 off

**预期**：名称先按策略脱敏再生成 100 字符预览，超长时附省略号，title_redacted_count 与汇总计数一致；off 保留原始名称内容，主题继续独立处理

---

## 3. search（按关键词搜索）

### search-01: 简单 pattern

**步骤**：`history_search(pattern="error", project="<project>", limit=10)`

**预期**：返回 `results` 数组，每项含 `ref`、`type` 和 `content`；短消息的 `content` 包含 "error"，长消息按
`max_content` 返回有界正文预览

### search-02: regex 模式

**步骤**：`history_search(pattern="^error|^warn", regex=true, project="<project>")`

**预期**：返回符合正则的消息

### search-03: case_sensitive

**步骤**：先 `case_sensitive=false` 搜 "Error"；再 `case_sensitive=true` 搜 "Error"

**预期**：前者结果 ≥ 后者；不同大小写的命中数差异可见

### search-03a: Unicode scalar 小写与原文坐标

**步骤**：在同一合成来源写入普通记录及通过无关 padding 扩大到超过 8 MiB 的记录，正文为 `前缀😀ΟΣ suffix`
通过公开 history_search 分别消费 normal 与 scan 的全部页，覆盖 `ΟΣ` 自匹配、AND、OR、排除词及 case_sensitive
执行 `scalar_lowercase_queries_preserve_streamed_original_positions` 检查流式原始位置，保留现有全部 Unicode scalar 对照

**预期**：忽略大小写时 `ΟΣ` 与 `οσ` 命中，`ος` 不命中；`!ΟΣ` 排除该消息
区分大小写时保留原文比较；普通与 indexed/scan 的命中、正文和计数正确，原始命中位置为 3
`İ` 的组合点展开及现有 sigma 正负断言继续成立

### search-04: types 过滤

**步骤**：`history_search(pattern="...", types="user")`

**预期**：仅返回 type=user 的消息

### search-04a: user-shaped 消息筛选

**步骤**：`history_search(pattern="...", types="user", subtypes="human")`

**预期**：只返回 `type=user, subtype=human` 的普通 user-shaped record结果和说明不得把该分类表示为可验证的真人作者来源

### search-05: subagents 扫描范围与有效配置

**步骤**：在隔离 HOME/TMPDIR 创建自有主 JSONL、`<session>/subagents/agent-local.jsonl`、
`<session>/remote-agents/agent-remote.jsonl`、`<session>/subagents/workflows/<run>/agent-nested.jsonl` 和同级
`journal.jsonl`，分别省略 subagents、传 false 和 true 对每组分别查询全部会话、父 ID、各子
ID，覆盖普通、summary、aggregate、dry_run、output，以及 limit 和
max_total 续查读取公开 MCP
schema，核对 subagents 的默认值和文件范围说明

**预期**：省略与 false 只含主文件，true 纳入直接 subagent、remote-agent 与已识别的嵌套 Workflow
agent，journal 不参与检索 sessions 匹配文件自身 ID，父 ID 不自动包含子会话，未选中的子 ID 返回 session_not_found
normal 成功响应始终回显布尔型
`stats.effective_filters.subagents`，false 不省略；scan 通过 metadata 的 filters 条目回显 coverage、导出与 CLI/MCP
使用相同来源，续查不重复或遗漏，
schema 说明默认值和实际支持的布局

### search-05a: normal 与 scan 的 sessions 校验

**步骤**：在自有 fixture 中创建同名的直接 subagent 和 Workflow subagent，normal 与 scan 分别查询不存在的 ID、同名 ID、有效 ID 与不存在 ID 的组合，再传精确 `source`
或同时包含两份路径的 `sources`

**预期**：两种模式分别返回 `session_not_found` 或 `session_ambiguous`，歧义响应提供至多两个精确候选，更多候选时 `sources_truncated=true`；单个 source 选择一份，
显式 sources 可选择两份；scan 在正文扫描前校验，候选路径按每个 filter 有界保留

### search-05a-id: Workflow 裸 Agent ID

**步骤**：在不同合成项目的 Workflow 目录建立子会话，依次用裸 Agent ID、带 `agent-` 的完整 ID 和 8 字符 ref 前缀通过 normal 与 scan 查询
再创建同 ID 的直接子会话，用相同筛选查询，分别指定 `source` 和显式 `sources`，对照 `subagents=false` 与任意 9 字符截短 ID

**预期**：三种 ID 形式都定位同一子会话，同 ID 来源返回 `session_ambiguous`，精确 `source` 可选定一个物理文件，显式 `sources` 保留所选文件
关闭 `subagents` 或传入非规范截短 ID 时返回 `session_not_found`

### search-05b: 成功页后的原生 MCP 取消

**步骤**：在隔离 rmcp duplex 连接中扫描三条自有 JSONL，设置每页一条；第二页统计提交后、返回前发送该请求的 `notifications/cancelled`，读取实际协议响应，再用返回的 `next_query`
续查

**预期**：rmcp 丢弃已取消请求的响应，客户端未收到成功页；第二页内部计数已提交，但扫描状态释放，旧 cursor 返回 `cursor_unavailable`；正常关闭连接后服务退出；场景总期限为 15 秒，
覆盖响应、取消与服务退出，不操作当前 MCP 进程

### search-06: subagents flag CLI 与 MCP 一致

**步骤**：CLI `mcp-claude-history search "test" --subagents`；MCP 调用同参数

**预期**：返回结果一致（E.3 验证）

### search-07: since/until 时间过滤

**步骤**：`history_search(pattern="...", since="2026-01-01", until="2026-12-31")`

**预期**：仅返回该时间窗内的消息；无效日期和 `since > until`
返回参数错误，不能静默放宽范围时间过滤启用后，时间戳无法解析的 fixture record 不返回，`stats.skipped_invalid_timestamps`
和 `incomplete_reasons` 说明跳过数量；未启用时间过滤时该 record 仍可返回

### search-08: 分页 limit + offset

**步骤**：先 `limit=5, offset=0` 拿一批；再 `limit=5, offset=5` 拿下一批

**预期**：两批结果不重叠；如还有更多则 has_more=true

### search-08a: lines 分页续查

**步骤**：在至少 10 行的 fixture 上调用 `history_search(lines="5-7,!6", limit=1)`，随后原样执行返回的 `next_query`，直到
`has_more=false`

**预期**：每个 `next_query` 都保留规范化的
`lines="5-7,!6"`；结果只含第 5、7 行，顺序不变且不重复单行、闭区间、开放区间和排除范围都应按相同规则保留

### search-09: slice 最近消息

**步骤**：`history_search(pattern="", project="<project>", slice="[-10:]")`

**预期**：返回过滤后按时间排序的最近 10 条消息；stats.slice 含 raw/start/end/total_before_slice/total_after_slice

### search-10: slice 半开范围

**步骤**：`history_search(pattern="", project="<project>", slice="[-10:-1]")`

**预期**：不包含最新一条匹配消息；最多返回 9 条；`slice` 与 `offset/limit` 同用时返回参数错误

### search-11: max_content / max_total

**步骤**：`history_search(pattern="...", max_content=200, max_total=2000)`

**预期**：普通消息 preview 不超 200 字符；紧凑 JSON 的实际 UTF-8 字节数不超过 2000；`serialized_bytes`
与实际序列化长度一致；返回 `max_total_bytes`、`limits_applied` 和 `complete`

### search-11a: tool result 独立上限

**步骤**：`history_search(pattern="", subtypes="tool_result", max_content=2000, max_content_tool_result=100, limit=5)`

**预期**：tool result preview 不超 100 字符；普通消息仍使用 `max_content=2000`；`next_query` 保留
`max_content_tool_result=100`

### search-11b: escaping 与首条超限

**步骤**：使用含大量引号、反斜杠、中文、tool input/result 和 image metadata 的 fixture，调用 `max_total=50000`

**预期**：最终紧凑 JSON 不超过 50000 字节；首条结果单独超限时返回有界 preview 和 ref，或结构化 `response_too_large`
；不返回完整大正文

### search-11c: slice 预算续查范围

**步骤**：使用至少 20 条有序匹配记录的 fixture，分别调用 `slice="[10:20]"` 和 `slice="[-10:]"`，将 `max_total`
设为只能保留切片前几条；随后执行返回的 `next_query`

**预期**：首次响应 `complete=false`、`has_more=true`；`next_query` 携带从下一条绝对位置到原结束位置的归一化正数
`slice`，不含 `offset` 和 `limit`；连续执行每一页返回的 `next_query`
无重复，最终结果严格停在原切片范围末尾；把预算继续降低到一条结果也无法容纳时返回 `response_too_large`，不返回原地不动的
`next_query`

### search-12: pattern 为空+all=true

**步骤**：`history_search(all=true, project="<project>", limit=10)`

**预期**：返回参数错误，all=true 不能和 project 同时使用

### search-13: server/tool 强过滤

**步骤**：`history_search(pattern="", project="<project>", servers="mcp-chrome", tools="browse", limit=10)`

**预期**：仅返回匹配 server/tool 的 tool_use 记录，每条含 matched_filters

### search-13a: 多 tool block 字段关联

**步骤**：在同一 assistant record 中放入三个 `tool_use`，各自使用不同 name、input marker 和 `tool_use_id`；下一条 user
record 放入对应的三个 `tool_result`，让首项 payload 报错、中间项
`is_error=true`、末项成功分别按每个 tool、`failed_tool_results` 和 `tool_payload_errors` 查询

**预期**：每次选择第一个同时满足全部过滤条件的 block；返回的 server、tool、input、result、`is_error` 和 payload
error 状态都来自该 block 及其 `tool_use_id`，不得拼接其他 block 的字段首项和中间项失败都能被相应过滤条件命中

### search-14: summary/jsonl/incomplete

**步骤**：

```text
history_search(
    pattern="",
    project="<project>",
    summary=true,
    output="tmp:mcp-history-test/search.jsonl",
    output_format="jsonl",
    max_total=1000
)
```

**预期**：预算足够时返回 summary、coverage、incomplete/incomplete_reasons；输出文件为 JSONL，manifest 存在必要元数据无法放入
`max_total=1000` 时，返回 `response_too_large` 和 `available.next_query`；按建议预算恢复并保留原
`output`、`output_format`，核对实际输出、manifest 和 summary，不把初始拒绝记成请求成功

### search-14a: 内容完整性与工具归因

**步骤**：在独立 fixture 中分别构造
`unknown_id`、`missing_id`、`ambiguous_parent`，再添加正常用户文字；分别通过关键词、`subtypes=human`
、时间和行范围排除工具记录；再查询匹配的工具记录，以及用
`servers/tools` 筛选无法确认归属的记录；对普通、`summary`、`aggregate` 和 JSONL 导出重复查询

**预期**：被排除的工具记录不影响内容完整性，也不进入归因诊断；匹配工具记录的关联缺失仅进入
`stats.attribution_incomplete_reasons` 和记录级
`metadata_incomplete_reason`，正文搜索仍完整；工具名称或服务筛选无法确认时，返回
`tool_filter_unverifiable`，`complete=false`、`total_matches_exact=false`；manifest 与响应的归因原因一致，真实 parse/read
错误及容量限制仍保持不完整语义

### search-14b: 扫描路径不挤占命中消息

**步骤**：构造一条短命中和大量无关会话路径，将紧凑响应限制为 1800 字节，再用不匹配的关键词执行零命中查询

**预期**：缩减 `coverage.searched_files` 并保留首条命中，`stats.metadata_dimensions` 返回 `total/returned/omitted`
只有元数据缩减时，`complete` 与 `total_matches_exact` 保持为 true，包括零命中的查询
必要字段和首条记录仍超预算时，`response_too_large` 报告所需字节和不跳过首条的恢复查询

### search-14c: 容量与读取缺口在四种模式下的计数

**步骤**：分别构造单条 record 超过 2,048 个 tool block、跨 record 超过 2,048 个 pending ID、pending 字段累计超过 8
MiB 的 fixture，每组保留一条短命中对普通、summary、aggregate 和 output 重复查询，再使用读取失败与损坏 JSON
fixture；同时执行 search-14a 的归因矩阵

**预期**：四种模式都通过 `incomplete_reasons` 说明对应缺口，并返回 `incomplete=true`、`total_matches_exact=false`
合法超大记录和 regex 边界按 search-24 验收，工具容量原因分别为
`tool_blocks_cap`、`tool_pending_cap`、`tool_pending_bytes_cap`，读取和解析原因带实际计数纯归因缺口仍只影响归因诊断，名称筛选无法确认时保留
`tool_filter_unverifiable`；manifest 的完整性和原因与扫描结果一致

### search-14d: 已扫描前缀与未扫描后缀

**步骤**：准备排序相邻的两个 session，第一个含 5 条 UUID 各异的短于 8 MiB 的合法命中行，每条正文约 7
MiB；第二个只有一条短命中，对普通、summary、`aggregate=true` 加 `output` 使用 `max_content=100` 查询
在 aggregate 单独测试超过 50,000 个独立 UUID、超过 50,000 条空 UUID 命中，以及总 UUID 字节超过 32 MiB 的 fixture，保留后续 session
再检查空文件、首文件读取失败、零文件及 `dry_run=true`

**预期**：普通和 summary 在 32 MiB 结果缓存停止后，`files_scanned=1`，`searched_files` 只含第一个 session，`skipped_files` 只含第二个
带 output 的 aggregate 统计两个文件的 6 条命中，导出 6 条预览，manifest 与响应的查询覆盖一致
去重、命中及字节容量停止时，当前文件仍属于已尝试范围；打开失败也计入尝试数
两个路径集合无交集，预算缩减后的剩余路径保持归属；全扫描时 skipped 为空，零文件时两个集合为空
`dry_run` 不读取正文，`files_scanned=0`，单独返回计划范围

### search-14e: 混合工具名与筛选关联

**步骤**：在隔离 fixture 中写入
`Bash`、`mcp__mcp-ssh__ssh_exec`、两个 server 的 read/write 工具，以及各自的 tool_result；分别混合查询本地名与完整 MCP
名、两个指定 server/tool 组合、
短名和显式 servers，再加入多工具 record 与 harness/payload 错误条件对普通、summary、aggregate、JSONL 导出比较命中集；用 limit
和 max_total 分别触发分页与预算续查，
再测试 slice 的预算续查；通过 dry_run 检查有效过滤条件

**预期**：混合查询不排除本地工具，完整名称只匹配指定的 server/tool 组合，不匹配交叉组合；短名继续跨 server 匹配显式 servers
与 tools 按 AND 组合，错误条件与工具名必须在同一 block 满足
`stats.effective_filters.tools` 和 `next_query.tools`
保留完整名称，servers 不包含推导值；续查不遗漏、不重复命中，导出与内联结果一致；dry_run 不读取正文

### search-15: summary 噪声控制

**步骤**：同一关键词分别运行 `types="assistant,user,summary"` 和 `types="assistant,user"`

**预期**：前者可包含 `type=summary` 结果，后者不包含 summary；文档明确默认会搜索 summary

### search-16: 默认 redaction

**步骤**：搜索含 `Authorization`、`token`、`cookie` 或 `password` 字段的 tool_use/tool_result 记录，并导出
`output="tmp:mcp-history-test/redaction.jsonl"`

**预期**：导出的 JSONL 中敏感值显示为 `[redacted]`，记录含 `redacted=true` 和 `raw_available=true`；工具响应的 `results`
为空并通过 `output` 返回结果文件与 manifest，manifest 含 `redaction.enabled=true` 与规则列表

### search-17: redaction 模式和显式 JSONL 文件路径

**步骤**：同一查询分别执行 `redaction="strict"` 与 `redaction="off"`，导出到
`output="tmp:mcp-history-test/redaction-strict.jsonl"` 和 `output="tmp:mcp-history-test/redaction-off.jsonl"`

**预期**：默认显式文件名导出到 `<stem>.export-<唯一后缀>/` 目录，JSONL 和 manifest 同在该目录；`overwrite=true` 才以
`<stem>.export/` 为固定目标；`strict` manifest 含 `mode="strict"`、 `enabled=true`、`raw_available=true`；`off`
manifest 含 `mode="off"`、`enabled=false`、`rules=[]`、`raw_available=true`

### search-17a: 完整 tool input 与带前缀 JSON 脱敏

**步骤**：构造一个长度超过 300 字符的 tool input，把 `FAR_NEEDLE` 放在第 200 字符之后，并让正文包含
`Output: {"password":"fixture_secret"}` 和 fenced JSON分别用 `redaction="auto"`、`strict`、`off` 搜索并导出

**预期**：三种模式都能通过 `FAR_NEEDLE` 命中；auto 和 strict 的响应及导出不含 `fixture_secret`，off 保留完整原文；
`max_content` 只限制结果预览，不改变搜索集合

### search-17a-cookie: 完整 Cookie header 与外层边界

**步骤**：在隔离 HOME/TMPDIR 的合成历史中，写入
`Cookie: theme=light; sid=fixture-session-credential` 与下一行 `X-Diagnostic: visible`
覆盖 `Cookie=`、大小写名称、cookie-pair 内部引号、实际及 JSON 解码后的 CR/LF、空值、JSON 包装及跨缓冲边界
通过无关 padding 将同一记录扩大到超过 8 MiB，分别以 auto、strict、off 调用 get 的 content、record、tool_input、
tool_result、normal/scan search、context 和 trace；支持 output 的入口读取实际导出及 manifest
使用原始 Unicode 坐标选择凭据内部、分号、相交范围和空范围，完整消费 scan 的 next_query

**预期**：auto/strict 的正文、结构化字段、tool_calls.result_preview、导出和 manifest 均不含合成凭据
下一行和后续 JSON 字段完整保留，JSON 输出仍可解析；相交范围返回脱敏标记，空范围返回空文本且计数为零
off 返回原文及对应原始范围，计数为零；普通与 indexed 路径分别直接检查泄漏和非敏感文本

### search-17a-json: 完整 JSON 正文的标量脱敏

**步骤**：在自有 fixture 的普通记录和超过 8 MiB 的记录中写入完整 JSON 正文，包含敏感键的数字、布尔值、null、字符串、嵌套对象及非敏感对照；将相同正文嵌入 tool-result text，分别通过
search、get 和完整导出使用 auto、strict、off，解析外层结果及内层正文，并检查相交 range

**预期**：auto 和 strict 将敏感值替换为 JSON 字符串标记，内外两层 JSON 均可解析，非敏感字段与类型保持，普通与流式路径结果一致；脱敏计数准确，range 沿用原始字符坐标，off 逐字保留原文

### search-17b: Unicode 转义字段名与字面反斜杠

**步骤**：在隔离 fixture 中用下面的构造保留字段名的字面反斜杠，不要先解析后重序列化 `body`

```javascript
const body = '{"pass' + String.fromCharCode(92) + 'u0077ord":"fixture_secret"}'
if (!body.includes(String.fromCharCode(92) + 'u0077') || JSON.parse(body).password !== 'fixture_secret') {
    throw new Error('fixture must retain its original Unicode escape')
}
const literal = JSON.stringify({ ['pass' + String.fromCharCode(92) + 'u0077ord']: 'public_value' })
```

将 `body` 原样写入 user 字符串、嵌套 JSON、带前缀或 fenced JSON、序列化 tool input 和 tool-result `text` 使用
`JSON.stringify(body)` 及再次 `JSON.stringify` 构造多层嵌入文本，并加入 `literal`
作为不应反复解码的对照分别用 auto、strict 和 off 调用 get、search、context、trace、sessions；前四个工具分别导出并按返回路径读取正文及
manifest 对含中文前缀的原文，
使用只覆盖敏感值内部或部分字符的 get
range，再读取导出结果

**预期**：auto 和 strict 的内联、会话主题、tool-result 文本及导出均不出现 `fixture_secret`，相交 range 返回 `[redacted]`
原文字段名、非敏感文本、格式和 Unicode 坐标保持，`literal`
的字面反斜杠不会被解读成敏感字段名 off 保留完整原文与对应原文 range；manifest 为 v2，脱敏模式和替换计数与实际正文一致

### search-17c: 代码 RHS 与敏感值字面量

**步骤**：在隔离 HOME/TMPDIR 的自有 JSONL 中，将 `token = text(node, 1)`、
`sorted(values, key=lambda x: x['durationNs'])`、`process_key = path.name.rsplit('.', 1)[0]`
分别写入普通文本、fenced 文本、JSON
String 和工具输入使用无效测试值覆盖直接赋值、普通及转义敏感 JSON、无字段名的调用参数、内层敏感赋值或 JSON、lambda
返回字符串、字符串拼接、未闭合表达式和超过 32 层的括号，增加中文前缀及只覆盖测试值内部的
range 分别调用 auto、strict、off 的 get、search、context、trace，比较内联与导出；用内层裸敏感赋值验证保留表达式仍继续扫描

**预期**：三个代码原例在三种模式下保持完整，auto/strict 的测试值及其内部 range 不泄漏，off 返回对应原文字符串参数、返回字符串的
lambda、拼接和不满足有限语法的候选 RHS 整体遮蔽下标字段名和方法
`(标点分隔符, 整数)[下标]`
按语法位置判断，不以任意短字符串、熵值或函数名称豁免括号深度最多 32，未闭合或超限时不得留下未检查尾部；带引号的 JSON
敏感键与结构化敏感字段仍整值脱敏内层敏感字段、Authorization/Cookie 检测保持，全文替换后按原
Unicode
range 选取，直接返回和导出一致

将 `token=fixture-secret`、带字符串参数及未闭合的 RHS 放入 JSON 的 `command`
字符串，后面保留普通字段和另一条消息块，再用 `JSON.stringify` 嵌套两次，分别测试普通记录与超过 8 MiB 的索引记录

**预期**：RHS 的敏感区间止于外层字符串内容边界，后续字段、引号、消息块和 Unicode 文本保持原样，普通与流式脱敏的正文和计数一致，索引路径使用有界读取

### search-17d: SSHPASS 密码环境变量脱敏

**步骤**：在隔离 HOME/TMPDIR 的自有 JSONL 中，将合成测试密码写入
`SSHPASS=<test-value>`、`export SSHPASS='<test-value>'`、工具输入 `env.SSHPASS`、Unicode 转义键和嵌套 JSON 字符串，加入
`LANG`、`SSHPASS_FD`、`SSHPASS_FILE` 对照字段构造超过 8
MiB 的工具输入，将密码字段放在长文本之后，使用中文和 emoji 前缀计算原始 Unicode
range 分别用 auto、strict、off 调用 get 的正文与 tool_input、normal/scan
search、context、trace、sessions，并读取各入口的导出正文与 manifest
range 只选择测试密码内部的部分字符，继续消费 scan 的 next_query，直到完成

**预期**：auto 和 strict 的预览、结构化值、会话主题及导出均不包含测试密码，range 与密码值相交时只返回脱敏标记
LANG、SSHPASS_FD、SSHPASS_FILE 保持原值，超大输入的非敏感长文本完整保留，
off 返回原文及对应原始 range 导出 manifest 的脱敏模式、完整性和字节数与实际文件一致，文件权限符合现有私有输出合同；不读取或复用真实认证材料

### search-17e: 命令行密码参数脱敏

**步骤**：在隔离 HOME/TMPDIR 的自有 JSONL 中，使用合成测试密码构造
`wget --user fixture-user --password <test-value> --preserve-permissions`，并覆盖
`--http-password`、`--ftp-password`、`--proxy-password`
的空白、等号、单双引号值及转义 JSON 增加引号前后相邻的普通字符、转义空格、单引号中的反斜杠、转义引号，以及
tab、换行、回车分隔分别测试参数位于命令末尾和后面还有非敏感参数的情况；在 JSON 字符串中增加空值与缺少值的命令，
保留后续 note 字段测试密码包含点、逗号、方括号和大括号，增加
`--ask-password`、`--password-file fixture-path` 及普通说明文字对照将命令分别写入普通正文、tool input、tool
result 和嵌套 JSON 字符串，其中一条输入超过 8
MiB，密码位于长文本之后分别用 auto、strict、off 调用 sessions、get 正文与 tool_input、normal/scan
search、context、trace 和文件导出使用中文与 emoji 前缀计算原始 Unicode
range，分别选择密码内部、相邻后缀和转义空格中的部分字符；继续消费 scan 的 next_query，直到完成

**预期**：auto/strict 将整个密码参数替换为一个脱敏标记，不能留下相邻片段或转义空格后的密码内容，range
与任一参数片段相交时只返回该标记所有入口、预览、结构化值及导出不含测试密码或其范围片段，
带点的密码不能被当作代码属性链保留空值和缺少值的命令不越过外层字符串边界，note、用户名、后续非敏感参数、非密码 env
和长文本保持原值负例不被当作密码值参数，off 保留完整原文及对应 range 导出 manifest 的脱敏模式、
完整性、UTF-8 字节数和私有文件权限与实际文件一致，不读取或复用真实凭证

### search-17f: token 返回文字中的 UUID 脱敏

**步骤**：在隔离 HOME/TMPDIR 的自有 JSONL 中，用合成 UUID 构造
`token created, returned a new UUID <value>`、`令牌创建成功，返回新 UUID <value>`
和 Markdown 返回文字，分别将完整语句放在换行、回车和制表符之后，再序列化为嵌套工具参数
加入普通 session/operation UUID、不同 JSON 字段、实际换行、字面反斜杠加 n、返回会话 UUID 的负例，负例中的 token 标签与返回子句分处两行
覆盖中文长上下文、嵌套 JSON 字符串、tool
input/result、64 KiB 缓冲边界和超过 8
MiB 的输入与结果，UUID 位于长文本之后分别用 auto、strict、off 调用 sessions、get 正文与结构化 view、normal/scan
search、context、trace 和文件导出使用中文与 emoji 前缀计算原始 Unicode
range，只选择 UUID 内部的部分字符，并完整消费 scan 的 next_query

**预期**：auto/strict 只替换明确 token 返回语句中的 UUID 值，负例、标识及非敏感长文本保持原值普通文本、嵌套结果与分块投影使用相同规则，range
与 UUID 相交时返回完整脱敏标记，off 返回原文及对应
range 导出 manifest 的模式、完整性、UTF-8 字节数与实际文件一致，文件权限为 0600，不读取真实认证配置或复用真实值

### search-17g: 私有位置名称后的双冒号

**步骤**：在隔离 HOME/TMPDIR 的自有 JSONL 中，写入 `ghost_appearance :: description`、`host::method()`、
`url::parse()`、`endpoint::status` 和 `domain::lookup`，覆盖普通消息和超过 8 MiB 的消息加入
`host: fixture-machine`、`password::fixture-secret`、`host:::1`、带引号的 host 字段、双冒号后独立私有 IP/URL
及命名空间调用内的敏感赋值分别用 auto、strict、
off 调用 get、normal/scan
search、context、trace 和导出，选择双冒号与敏感值内部的原始 Unicode range，完整消费 scan 的 next_query

**预期**：未加引号、恰好两个冒号且仅在 strict 中敏感的位置名称保持原文，普通与超大读取结果一致凭证字段、引用字段、三冒号值、内层敏感赋值和独立私有
IP/URL 保持原有保护，敏感范围不泄漏局部值，off 保留原文直接返回、
预览与完整导出使用同一规则，不读取或复用真实认证材料

### search-17h: 独立 npm token 脱敏

**步骤**：在隔离 HOME/TMPDIR 的自有 JSONL 中，使用小写 `npm_`
加 36 个合成 ASCII 字母或数字构造测试值，不读取或使用真实凭证将测试值放入独立正文、普通字段和数组，以及 `printf`
格式串之后的独立引号参数；覆盖 tool input、tool
result、嵌套 JSON 字符串和 record 视图，分别在换行、回车和制表符之后放置独立测试值，并覆盖对应的序列化转义形式
加入 35/37 位正文、大写前缀、非法正文字符、相连的 ASCII/Unicode 标识符、普通 npm 名称、占位符、非敏感参数和合法代码表达式作为对照；转义换行后的值紧邻
Unicode 字母或组合字符时仍保留原值
将测试值放在当前
reader 的实际缓冲边界两侧，并构造超过 8
MiB 的输入和结果，保留长的非敏感前缀分别以 auto、strict、off 调用 sessions、get 的
content/tool_input/tool_result/record、normal/scan
search 的 full/preview、context、trace 及导出，完整消费 scan 的 next_query 和预览中的 get 恢复指针使用中文、emoji 和原始
Unicode 坐标选择测试值内部、
完整值及相邻边界范围；检查与赋值、Authorization、strict
URL 重叠时的替换计数，并读取完整导出正文与 manifest

**预期**：auto/strict 在所有入口和视图中遮蔽完整测试值，范围与测试值任意部分相交时返回完整脱敏标记，重叠区间只计一次两种读取路径保持相同规则，普通字段、相邻非敏感参数和长文本保持原有内容，结构化
JSON 有效，
负例不被独立 token 规则误判 normal、aggregate 和 output 通过索引读取合法大记录，字面 pattern 检查完整逻辑正文，regex
超限明确报告未检查范围；超预算时返回现有明确错误和恢复信息，
不通过增加预算或完整加载超大记录替代有界读取 off 返回完整原值及对应原始范围，计数为零；导出 manifest
的模式、字节数、完整性和私有权限与实际文件一致，凭证形状、单词边界和模式行为与双语 README 一致

### search-18: 过滤参数校验

**步骤**：分别调用 `history_search(types="visitor")`、`history_search(subtypes="author")`、
`history_search(types="human")`

**预期**：前两项返回 `invalid_arguments` 并列出合法值；最后一项保留兼容行为，自动作为 `subtypes="human"`
执行并返回 warning

### search-19: summary、aggregate 和 dry_run

**步骤**：对同一受控 fixture 分别调用 `summary=true`、`aggregate=true` 和 `dry_run=true`

**预期**：`summary` 在 `stats.summary` 返回分组计数并保留结果行；`aggregate` 不返回结果行；`dry_run`
不读取消息正文，返回选中的项目、会话和文件

### search-20: 高基数 metadata 与零条 summary 续查

**步骤**：创建至少 80 个 session 和不同 tool 桶，用 normal、`summary=true, limit=0, max_total=4096` 查询逐项核对
`stats.metadata_dimensions`，原样执行 `next_query`；对 limit 分页和正文预算删减分别查询

**预期**：可以辨识被省略的维度，`total=returned+omitted`，空数组不被解释为真实零分布；扫描无缺口时
`total_matches_exact=true`，展示删减和 `has_more` 不改变精确计数；首次保留 `limit=0` 的零结果合同，下一页 `limit>=1`
且 offset 前进，最终 UTF-8 JSON 不超过预算

### search-21: structured full、preview 与 get 指针

**步骤**：创建超过响应预算的 tool input/result，分别显式传 `structured=full` 和 `preview` 在原始业务 JSON 中加入同名
`get`、`original_bytes`、`budget_preview` 字段，再原样调用响应给出的 get 指针与预算恢复查询

**预期**：full 不会静默转 preview，无法容纳时明确拒绝并报告占用；提高到建议预算后保留完整脱敏结构 preview 的恢复指针包含真实完整
ref、project、source、view、block，不能由业务字段替换，
完整获取和预览指向同一记录

### search-22: 普通预算性能与取消

**步骤**：显式执行 ignored 的 `normal_summary_phase_measurement`，使用 200、1000、5000 对合成 tool_use/tool_result，保留
`all=true, max_total=38000, redaction="strict", servers="mcp-ssh", since="2026-07-14T00:00:00Z"`、
`subagents=true, subtypes="tool_use", summary=true, types="assistant", until="2026-10-12T12:33:55.391Z"`
，不传 limit，再通过公开 stdio
SDK 给正在读取与计算的 normal 请求发送取消，分别检查读取、预算处理和最终 JSON 序列化路径

**预期**：记录读取、解析、脱敏、汇总、完整序列化、预算与完整请求的实际耗时，不把独立 pass
相加为严格阶段分解预算删除维度或尾部结果时不反复序列化全部结果，返回连续前缀与可前进的 next_query，
精确计数保持取消后实际来源读取和 CPU 工作停止，不能只验证客户端 AbortError，也不能把取消改为普通 read_error 后返回成功

#### 公开计算阶段取消的重建与执行

使用独立非 root Linux 环境、strace、可读的 `/proc` 和已准备的同一份 MCP TypeScript SDK
SDK 复用候选源码副本中 `mcp-ssh/node_modules/@modelcontextprotocol/sdk`，记录其 package version；下面脚本保存在 `$HISTORY_RUN/tools/history-compute-cancel.mjs`，只使用本节给出的代码和本次临时目录
计算用 HOME 与前述 12 来源性能 HOME 分开，5000 对记录和全部查询参数与仓内 `normal_summary_phase_measurement` 一致，不传 limit

```javascript
import assert from 'node:assert/strict';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

assert.equal(process.argv.length, 7);
assert.notEqual(process.getuid(), 0);
const [binary, home, tmp, out, sdk] = process.argv.slice(2).map(value => resolve(value));
const { Client } = await import(pathToFileURL(join(sdk, 'dist/esm/client/index.js')).href);
const { StdioClientTransport } = await import(pathToFileURL(join(sdk, 'dist/esm/client/stdio.js')).href);
assert(!existsSync(join(home, '.claude')));
for (const directory of [home, tmp, out]) { mkdirSync(directory, { recursive: true }); }
assert.equal(readdirSync(out).length, 0);
const directory = join(home, '.claude/projects/summary-compute-fixture');
mkdirSync(directory, { recursive: true });
const source = join(directory, 'summary0.jsonl');
const fd = openSync(source, 'wx', 0o600);
try {
  for (let index = 0; index < 5000; ++index) {
    const common = { timestamp: '2026-10-01T00:00:00Z' };
    writeSync(fd, JSON.stringify({ ...common, uuid: `summary-${index}`, type: 'assistant', message: { content: [{ type: 'tool_use', id: `call-${index}`, name: `mcp__mcp-ssh__probe_${index}`, input: { note: 'x'.repeat(1500), password: 'synthetic-not-a-credential' } }] } }) + '\n');
    writeSync(fd, JSON.stringify({ ...common, uuid: `result-${index}`, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `call-${index}`, content: 'completed' }] } }) + '\n');
  }
} finally { closeSync(fd); }
const old = new Date(Date.now() - 600000);
utimesSync(source, old, old);
const params = { all: true, max_total: 38000, redaction: 'strict', servers: 'mcp-ssh', since: '2026-07-14T00:00:00Z', subagents: true, subtypes: 'tool_use', summary: true, types: 'assistant', until: '2026-10-12T12:33:55.391Z' };
const sent = [], replies = [];
const wire = (direction, message) => appendFileSync(join(out, 'wire.jsonl'), JSON.stringify({ direction, message }) + '\n', { mode: 0o600 });
class ObservedTransport extends StdioClientTransport {
  async send(message) { sent.push(message); wire('send', message); return super.send(message); }
}
const transport = new ObservedTransport({ command: '/usr/bin/strace', args: ['-ff', '-ttt', '-yy', '-s', '0', '-e', 'trace=read,pread64,readv,preadv,close', '-o', join(out, 'compute.trace'), binary, '--mcp'], cwd: home, stderr: 'pipe', env: { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
transport.stderr.on('data', chunk => appendFileSync(join(out, 'server.stderr'), chunk, { mode: 0o600 }));
const client = new Client({ name: 'history-synthetic-cancellation', version: '1' });
const cpu = pid => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ').slice(11, 13).map(Number).reduce((a, b) => a + b);
const trace = () => readdirSync(out).filter(name => name.startsWith('compute.trace.')).flatMap(name => readFileSync(join(out, name), 'utf8').split('\n')).filter(line => line.includes(`<${source}>`));
const readBytes = () => trace().filter(line => /(?:read|pread64|readv|preadv)\(/.test(line)).reduce((sum, line) => sum + Number(line.match(/\)\s+= (\d+)$/)?.[1] ?? 0), 0);
const closed = () => trace().some(line => /close\(.*\)\s+= 0$/.test(line));
async function waitFor(predicate, message) {
  const deadline = performance.now() + 4000;
  while (performance.now() < deadline) { const value = predicate(); if (value) { return value; } await delay(2); }
  assert.fail(message);
}
let pid;
const result = { params, sourceBytes: statSync(source).size, fixturePairs: 5000, sdkVersion: JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8')).version };
try {
  await client.connect(transport);
  const handler = transport.onmessage;
  transport.onmessage = message => { replies.push(message); wire('receive', message); handler(message); };
  assert((await client.listTools()).tools.some(tool => tool.name === 'history_search'));
  const identity = await client.callTool({ name: 'history_build_info', arguments: {} });
  assert(!identity.isError);
  result.identity = JSON.parse(identity.content[0].text);
  assert.equal(result.identity.profile, 'release');
  pid = await waitFor(() => Number(readFileSync(`/proc/${transport.pid}/task/${transport.pid}/children`, 'utf8').trim()), 'missing target PID');
  assert.equal(realpathSync(`/proc/${pid}/exe`), realpathSync(binary));
  result.pid = pid;
  assert.equal(readBytes(), 0);
  const controller = new AbortController();
  let settled = false;
  const start = performance.now();
  const pending = client.callTool({ name: 'history_search', arguments: params }, undefined, { signal: controller.signal, timeout: 10000 }).then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
  const request = sent.filter(message => message.method === 'tools/call').at(-1);
  await waitFor(() => !settled && closed() && readBytes() >= result.sourceBytes, 'complete source read and close not observed while pending');
  const afterReadCpu = cpu(pid);
  await waitFor(() => !settled && cpu(pid) > afterReadCpu, 'pending CPU work after source close not observed');
  result.readBytesAtCancel = readBytes();
  result.sourceClosedBeforeCancel = closed();
  result.cpuTicksAfterSourceClosed = cpu(pid) - afterReadCpu;
  result.cancelAfterMs = performance.now() - start;
  controller.abort(new Error('fixture post-read compute cancellation'));
  const cancelled = await pending;
  assert.match(String(cancelled.error), /fixture post-read compute cancellation/);
  await waitFor(() => sent.some(message => message.method === 'notifications/cancelled' && message.params.requestId === request.id), 'missing SDK cancellation notification');
  await client.ping();
  await delay(120);
  const stoppedReads = readBytes(), idleCpu = cpu(pid);
  await delay(160);
  assert.equal(readBytes(), stoppedReads);
  assert.equal(stoppedReads, result.readBytesAtCancel);
  result.idleCpuTicks = cpu(pid) - idleCpu;
  assert(result.idleCpuTicks <= 3);
  assert(!replies.some(message => message.id === request.id));
  const controlReply = await client.callTool({ name: 'history_search', arguments: params }, undefined, { timeout: 10000 });
  assert(!controlReply.isError);
  const control = JSON.parse(controlReply.content[0].text);
  assert.equal(control.stats.total_matches, 5000);
  assert(control.stats.total_matches_exact && control.has_more);
  assert(control.results.length > 0);
  assert.deepEqual(control.results.map(row => row.uuid), control.results.map((_, index) => `summary-${index}`));
  assert.equal(control.next_offset, control.results.length);
  assert.equal(control.next_query.offset, control.next_offset);
  assert(Buffer.byteLength(controlReply.content[0].text) <= 38000);
  assert(!replies.some(message => message.id === request.id));
  writeFileSync(join(out, 'uncancelled-control.json'), controlReply.content[0].text + '\n', { flag: 'wx', mode: 0o600 });
  result.finalReadBytesBeforeControl = stoppedReads;
  result.control = { matches: control.stats.total_matches, returned: control.results.length, nextOffset: control.next_offset };
} finally { await client.close(); }
assert(!existsSync(`/proc/${pid}`));
const termination = readFileSync(join(out, `compute.trace.${pid}`), 'utf8').trim().split('\n').at(-1);
assert.match(termination, /\+\+\+ exited with 0 \+\+\+$/);
result.serverExited = true;
result.serverExit = { code: 0, signal: null, trace: termination };
writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
```

设置 SDK 包根目录后执行，标准输出／错误与退出状态保存在本次证据目录

```bash
: "${HISTORY_SDK:?set the prepared MCP SDK package directory}"
node "$HISTORY_RUN/tools/history-compute-cancel.mjs" "$CANDIDATE_BIN" \
  "$HISTORY_RUN/compute-home" "$HISTORY_RUN/compute-tmp" \
  "$HISTORY_RUN/evidence/compute" "$HISTORY_SDK"
```

开始取消的条件为：请求仍 pending → strace 已观察到全部来源字节及成功 close → 同一目标进程继续消耗 CPU → SDK 通过 signal 发送该 requestId 的取消通知
取消后先等待 ping，再经过 120 ms 停止观察和 160 ms 空闲观察，来源读取量保持，CPU 增量至多 3 ticks，原 requestId 无迟到响应，正对照精确命中 5000 条并返回可续查的连续前缀
阶段未被观测到时记录未完成，保留 trace 和原参数；正常关闭后的资源终态单独记录
公开计算阶段按上述边界判断，预算与最终序列化的精确检查点由下方受控用例判断

#### 读取期间取消与精确检查点

normal 读取期间使用另一个独立 HOME，生成 1024 条 assistant 消息，每条正文为 128 KiB 的 `x`，UUID 唯一、时间为 `2026-10-01T12:00:00Z`
查询参数为 `project="sdk-normal",pattern="nonmatching fixture",summary=true,redaction="strict",max_total=38000`
复用上方 SDK 和 strace 的观察方式，每次请求发出前保存该来源累计读取字节数 `start`，确认请求 pending 且来源已开始读取、尚未读完一半，再发送取消
取消后等待 ping，经过 120 ms 停止观察保存 `stopped`，再观察 160 ms，要求最终读取量等于 `stopped` 且 `stopped-start < sourceBytes/2`；CPU 增量至多 3 ticks，原 requestId 无迟到响应
随后不取消执行同参数，要求完整读取 1024 行、精确零命中

scan 读取期间使用独立 `sdk-scan` 项目：首行为 `early-needle`，随后 3 条正文各为 22 MiB 的 `a` 加 ` far-needle`
首次查询 `project="sdk-scan",mode="scan",pattern="needle",limit=1,scan_bytes=268435456,scan_ms=10000`，拿到第 1 行与 `next_query` 后，原样使用 `next_query` 发起续查，在实际读取大记录时取消
续查发出前重新保存 `start`，扣除首轮已读取的字节，按 normal 相同的 120 ms 和 160 ms 观察窗断言最终读量保持且本次读取仍小于来源的一半
要求 SDK 发出对应通知、旧 cursor 和 metadata 返回 `cursor_unavailable`、`history-scan` 线程结束，读取与 CPU 停止；新建扫描仍显式选择 `project="sdk-scan"`，随后 release，验证线程退出和旧 cursor 失效

以下命令在模块源码副本中执行，完整测试已覆盖且输入未变时复用其有效结果

```bash
cargo test --locked search::tests::normal_and_aggregate_cancelled_reads_stop_without_becoming_read_errors -- --exact
cargo test --locked search::tests::budget_and_json_serialization_stop_during_cpu_work -- --exact
cargo test --locked mcp_rmcp::tests::request_cancellation_remains_active_during_response_serialization -- --exact
```

第一项在读取字节检查点取消 normal／aggregate，要求返回 cancelled 并结束读取
第二项在预算及 JSON 编码的 CPU 检查点取消；第三项在 rmcp 响应序列化期间触发请求取消，覆盖 compact 和 pretty 输出
分别保留公开协议层与进程内检查点的证据

### search-normal-performance: 全文匹配与大记录索引

**步骤**：使用 release 构建显式执行 ignored 的 `normal_search_phase_measurement`，分别记录相同规模非命中文本、tool input、内部缓存和正文含嵌套 `uuid` 的缓存的解析、关联与匹配耗时，基线与候选采用相同构建模式
执行 `raw_record_parser_preserves_compatibility_and_error_categories`，对照普通消息与重复字段解析的字段值和错误分类，覆盖缺失与 null、重复字段最后值、source 别名、转义键、内部缓存、未知字段数值及嵌套深度边界
执行 `association_projection_preserves_validation_and_metadata` 与 `association_projection_preserves_tool_indices_and_pending_state`，对照完整正文和范围外关联字段的 JSON 校验、数值与嵌套限制、原块下标、关联 key、pending 数量及字节数；范围内正文完整保留
执行 `excluded_raw_values_preserve_tool_attribution_and_parse_errors`，覆盖 serde_json RawValue 字面及转义保留键、各层嵌套解包、时间和行范围外调用的工具归因，以及无效内嵌 JSON 的正文与元数据解析错误
合成测量同时比较范围外 text/tool input 的解析成本，完整校验 JSON，保留窗口外调用与窗口内结果的工具归因
执行 `tool_association_borrows_payload_and_preserves_rendering`，检查普通工具记录筛选前借用原 payload，关联 key、块下标、失败属性与 auto／strict／off
渲染保持
执行 `record_lines_reuse_consumed_buffers_with_bounded_capacity`，检查连续普通行归还后复用容量，保留实际字节计量，超过原行上限的容量不保留
时间筛选同时覆盖范围内外及无效 timestamp，核对行范围外调用与范围内结果的关联、排除类型的无效时间计数，以及 normal／scan 的计数和诊断
执行 `case_insensitive_match_positions_preserve_unicode_expansion_and_word_rules`，检查 ASCII、中文、emoji、Unicode 小写展开、Greek
sigma、AND/OR/排除词及命中预览位置
执行 `mixed_ascii_lowercase_preserves_every_unicode_scalar_and_original_position`，逐一对照所有合法 Unicode scalar 的原逐字符 lowercase
结果及原始命中位置
执行 `streamed_ascii_case_folding_matches_ordinary_unicode_word_rules`，对照普通与流式匹配的大小写、Unicode 展开、Greek sigma、词项及位置语义
执行 `indexed_string_runs_preserve_boundaries_escapes_and_scan_budgets`，覆盖读取块边界、JSON 转义、代理项、非法控制字符和小批次续查，并对照
`internal_record_classification_matches_ordinary_parser` 的大记录耗时
执行 `text_cursor_ascii_runs_preserve_projection_and_seek` 与
`text_cursor_ascii_runs_preserve_cancellation_and_byte_accounting`，检查连续 ASCII、canonical 输出、跨缓冲 Unicode／转义、双向
seek、取消及实际读取字节计量
执行 `record_lines_preserve_byte_boundaries_snapshots_and_batch_accounting`，检查所有字节值、CRLF、64 KiB 读取缓冲边界、无结尾换行、冻结终点，以及小于、等于和跨越缓冲的小批次读取计量
执行 `bounded_jsonl_lines_preserve_chunks_utf8_errors_and_byte_accounting` 及现有超大行、读取失败控制，检查会话统计读取的分块、UTF-8 错误后续读、大小上限和字节计量
使用同一组合成普通与超过 8 MiB 的记录，交替执行基线和候选的 normal／scan 查询，分别记录 CPU 与 wall 耗时、精确命中、行数和 metadata 完成状态
在独立候选 MCP 中按下方“真实数据查询（条件）”执行已获授权的原全项目时间范围 regex 查询和精确 operationId 查询，保留原 project、subagents、pattern、limit 与响应预算，
分别记录返回状态、耗时、来源与行数、命中计数和完整性诊断

**预期**：匹配使用完整提取正文，Unicode 字符位置和词项语义保持；索引完整验证字符串并保留真实字节跨度，批次预算与取消继续生效
实际查询在原 120 秒期限与 32 MiB 结果缓存上限内返回；读取、解析、归因、来源变化或配额缺口继续按原字段报告，结果预览数量不充当来源覆盖范围

#### 请求耗时、retained-result 计费与峰值 RSS

常规合成对照使用前述固定生成器与查询顺序，记录从首次 `history_search` 发出到末个正文页收到的 body wall／CPU，再记录消费完 metadata 和 release 的 full wall／CPU
normal 的 full 无 metadata 阶段；两版分别保留原始序列和三次中位数，先比较结果与覆盖，再比较耗时

32 MiB 为 normal 保留结果的计费上限，值为 33,554,432 字节
对本节完整、未截断的 normal 结果，按 `src/search.rs` 的计费公式重建：每条完整 `SearchResult` 的紧凑 UTF-8 JSON 字节数加 256，全部结果求和
输入、结构或正文出现 preview 截断时，先通过足够的正常分页取得完整行，或者使用仓内容量用例检查该边界；扫描 metadata 响应的序列化大小另列为 payload bytes
进程 RSS 单独实测，scan 的内部堆／缓存占用没有由 metadata payload 直接测得

追加峰值对照只选择时间范围 regex 与精确 operation 两种查询，各执行 normal／scan，两版各三次，每个组合启动全新的 stdio MCP，共 24 个进程
版本顺序继续交替，同一份合成来源、绝对数据根、SDK、环境、参数和测量工具保持；每个进程完成身份、全部正文、metadata、release 和正常退出
在 SDK 中将启动命令设为 GNU time 包裹的实际二进制：

```javascript
const transport = new StdioClientTransport({
  command: '/usr/bin/time',
  args: ['-v', '-o', timePath, binary, '--mcp'],
  cwd: work,
  env: { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C' },
  stderr: 'pipe',
});
```

`timePath` 为本次独立进程的证据文件，`binary/home/tmp/work` 使用隔离准备中的绝对路径，SDK 从上节相同包根导入
通过 `/proc/<time-pid>/task/<time-pid>/children` 找到实际 History PID，回读 `/proc/<pid>/exe`，记录二进制 SHA-256、进程 starttime 与 PID namespace
CPU 读取该 PID 的 `/proc/<pid>/stat`，在最后一个 `) ` 之后分字段，索引 11、12 为 utime、stime；差值乘 `1000 / SC_CLK_TCK` 得到毫秒
wall 使用单调时钟，分别覆盖 body 和 full，不把启动、初始化或关闭混入请求计时

从初始化前到正常关闭，以目标间隔 2 ms 采集该 PID 的 `VmRSS`、`VmHWM`、Threads 和单调时间，记录实际最大采样间隔及请求期样本数
响应后读取一次 VmHWM；关闭 stdin 并等待 GNU time 和二进制结束后，保存 time 文件中的 `Maximum resident set size (kbytes)` 和 `Exit status`
GNU time 的值作为目标进程生命周期峰值，覆盖启动至关闭；请求期间的采样峰值和响应时 VmHWM 分别报告，单位为 KiB
关闭阶段内核移除 VmRSS 等计数器时保留关闭观测；请求期间缺采样、找错 PID 或缺少生命周期峰值时，该项记录未完成
每组报告三次中位数和最大值，保留目标进程与监测器的区分，进程 RSS 继续按独立指标展示

#### syscall 读取量对照

在需要复核读取成本时，使用同一份 12 来源数据，各做旧 mtime 和近期 mtime 两组
每个版本执行前把全部合成来源的 mtime 分别设为当前时间减 600 秒、当前时间，来源正文与 SHA-256 保持
下面只修改生成器写入的合成来源，第二参数换为 `recent` 即为近期组

```bash
python3 -I - "$HISTORY_HOME" older <<'PY'
import os
from pathlib import Path
import sys
import time

assert sys.argv[2] in ("older", "recent")
root = Path(sys.argv[1]) / ".claude/projects"
sources = sorted(root.rglob("*.jsonl"))
assert len(sources) == 12 and all(not path.is_symlink() for path in sources)
stamp = time.time() - (600 if sys.argv[2] == "older" else 0)
for source in sources:
    os.utime(source, (stamp, stamp))
PY

env -i HOME="$HISTORY_HOME" TMPDIR="$HISTORY_RUN/tmp" PATH="$PATH" LANG=C.UTF-8 \
  /usr/bin/strace -f -qq -ttt -yy -s 0 -e trace=read,pread64 \
  -o "$HISTORY_RUN/evidence/candidate-older-read.trace" \
  "$CANDIDATE_BIN" search '\bBENCH-REQ-[0-9]{2}\b' --regex --all --subagents \
  --since 2026-07-14T00:00:00Z --until 2026-10-12T12:33:55.391Z \
  --types assistant,user --max-total 38000 \
  > "$HISTORY_RUN/evidence/candidate-older-read.json"
```

这里 normal 查询不传 limit，预算足以容纳全部 12 条目标；为另外三个版本／mtime 组合使用独立的输出前缀
逐行解析 trace 的 `read`／`pread64` 成功返回值，仅累加 FD 注释路径与 `sources.json` 精确来源相同的非负字节数，保存每来源和总读取量
检查每个输出仍为 12 个来源、60 行、36 条范围内记录、12 个精确命中，完整正文顺序与普通查询一致，退出码为零
按相同 mtime 组比较基线与候选，近期来源为快照复核发生的重复读取单独列出；syscall 读取量可以超过源文件总字节数
strace 运行的耗时和 CPU 另列，三次普通 MCP 计时继续使用未跟踪的进程

#### 真实数据查询（条件）

真实全项目时间范围 regex 和其他私有项目的精确 operationId 查询分别列项
执行前需要当前任务授权覆盖的历史根、项目／子会话范围和原始参数对象，随后在独立候选 MCP 中原样重放，记录实际输入、状态、耗时、来源、行数、命中与完整性
授权范围或原参数缺失时，该项写未验证，继续合成验收；真实参数保存在获准的私有任务记录中，公共指南使用本节合成标识符

#### 资源终态与清理

每个 scan／sources 目录使用返回的 release 请求释放，保存实际回执，关闭自己的 SDK 客户端及 stdio，等待 History 与 GNU time／strace 正常退出
在测试清理动作之前检查自有 PID 及其 starttime、`history-scan` 线程、临时 sources 清单和写入中的导出；失败或取消的原始状态继续保留
输入清单、逐页响应、metadata、manifest、trace、time、采样与退出状态保存在任务证据目录，分别标明复用、实际执行和未验证范围
确认归属后清理本次合成 HOME、TMPDIR、临时驱动和自有导出，保留要求交付的证据及既有用户导出；宿主拒绝某项清理时保持私有权限，并记录具体残留和所需授权

### search-23: 公开 schema 与参数说明

**步骤**：通过新构建的 `tools/list`
读取 pattern、regex、output/output_format、subagents、mode/cursor/scan 预算和 structured 参数验证普通 AND/OR/排除词项、Rust
regex 不支持的 look-around/backreference、合法 JSONL 导出、错误的 `.json` search 导出和 `cwd:` 绝对路径

**预期**：schema、CLI 与双语 README 说明相同合同，合法请求按约定执行，不支持的格式和路径明确拒绝新增参数由正式字段解析，不进入被忽略的
extra，完整 next_query 保留有效范围

---

### search-24: normal 大记录与 regex 精确边界

**步骤**：在自有临时历史目录中创建超过 8
MiB 的合法消息、超大 tool_use 和对应 tool_result，匹配词位于尾部，覆盖 Unicode、AND/OR/排除词、行范围、工具筛选、重复 UUID
与非单调时间；再加入物理行超过 8
MiB 但逻辑正文很短的记录、合法 api-request-blob、坏 JSON、非法 UTF-8 和缺字段消息通过公开 CLI 与 stdio
MCP 对 normal、summary、aggregate、preview/full
output 重复查询；aggregate 的超大工具输入同时覆盖省略 structured 的默认请求和显式 preview 请求

**预期**：字面检索覆盖完整逻辑正文，时间排序和 UUID 去重保持，工具关联在行过滤前更新；合法内部记录不计为损坏无文件输出的
aggregate 只返回统计，默认 structured 不触发工具结构的响应预算错误，工具筛选与
UUID 去重后的精确计数保持一致 regex 对不超过 8
MiB 的逻辑正文精确匹配，超限返回 regex_content_limit、受影响 source/line 和
total_matches_exact=false，保留其余结果坏输入继续报告实际位置，合法大记录不出现
oversized_jsonl_lines 缺口

### search-25: 全文导出与事务边界

**步骤**：生成带尾标记的 4515 字符消息及嵌套工具字段，分别使用 output_content=preview/full、structured=preview/full 和
auto/strict/off 导出加入
thinking/text 与 tool_use/tool_result 混合消息，工具块位于原始 content 数组的非零下标；再加入超过 8
MiB 的合法正文和能触发 20,000 条或 16 MiB 上限的消息，按 `next_query` 导出剩余条目并比较所有分段的 UUID 顺序
分别覆盖 `limit` 和正数 `slice`，更改续读的起止位置；在排序与写入之间及分段之间改写等长内容、追加记录或移除已选精确来源，另测取消和写入失败
在可正常导出的记录之后加入超过脱敏区间上限的记录；分别构造首条正文与首条工具结构单独阻止导出，并验证 `output.blocked_record` 的读取参数

**预期**：preview 保持原有截断，full 正文完整且脱敏，structured 独立选择结构输出；工具结构保留实际类型、content 与原始 block 下标
达到导出上限时停在完整 JSONL 行边界，续读按相同筛选条件、排序与剩余范围写入；来源或续读范围变化返回 `source_changed`
移除精确来源后首次查询仍返回 `source_unavailable`；取消或写入失败时保留已发布的 bundle，未完成的分段不发布，权限保持私有
达到脱敏上限时保留此前完整 JSONL 行，`cap_reasons` 包含 `redaction_index_limit`，manifest 的 `unexported_range` 从首个未写入的记录开始，不返回 `next_query`
首条正文超过字节上限时定位 `content`；工具结构导致超限时定位 `tool_input` 或 `tool_result` 和原始 block 下标
manifest 的 `record_set_complete`、`content_complete`、`unexported_range` 和 `unexported_range_exact` 与文件一致

### search-25a: 活跃来源的普通检索

**步骤**：执行 `normal_search_freezes_live_sources_and_rejects_changed_prefixes`，在多个合成项目的主会话和 Workflow 子会话中搜索
分别在普通记录、索引记录及已读字节复核期间更新时间或追加正文，再分别改写、改写后追加、替换或截短文件

**预期**：更新时间及追加后仍返回打开时范围内的原记录，追加内容留给下次搜索，跨项目命中顺序和计数正确
复核中改写已读字节后又增长，或连续写入使复核无法完成时，均返回 `source_changed`；替换与截短同样拒绝，导出范围由 search-25 独立验收

### search-26: 有限行范围减去排除

**步骤**：加入已排除前缀中的工具调用、允许范围内的工具返回，以及被尾部范围排除的坏行；用 `lines="2-4,!3,!4"` 分别执行默认 normal 和 `bounded_lines=true`

**预期**：默认 normal 读取 4 行并报告坏行；`bounded_lines=true` 读取 2 行，工具返回仍关联到前缀调用，尾部坏行不计入报告

## 4. get（获取完整消息）

### get-01: 普通获取

**步骤**：先 search 得到一个 ref（如 `c86bc677:1234`）；`history_get(ref="<ref>")`

**预期**：返回完整消息内容（不截断）

### get-02: range 分块

**步骤**：`history_get(ref="<ref>", range="0-1000")`，再 `range="1000-2000"`

**预期**：两块互补，组合等于完整内容（按字符计）

### get-02a: range 与敏感值交集

**步骤**：fixture 正文使用
`前缀 password=fixture_secret 后缀`按原始 Unicode 字符位置分别读取完整 secret、左侧部分、右侧部分和字段名不在 range 内的
secret，再用 strict 模式重复；其中一组结果写入
`output`

**预期**：auto 和 strict 的每个相交 range 只返回脱敏标记，不出现 secret 的任何局部字符；range 前后的普通字符按原始坐标保留；导出正文和
manifest 使用同一结果，manifest 的
`sample_kind="range"` 且 redaction count 非零

### get-02b: 合法空 range

**步骤**：在敏感值内部、敏感值左右两侧边缘、普通正文和 Unicode 字符处设置
`start=end`，分别读取 content、tool_input、record 视图及超过 8
MiB 的记录，再导出一组结果，对起点等于原文长度、超出长度和反向范围分别请求

**预期**：合法空范围的正文为空，字符数和替换数均为零；导出正文为空，manifest 的替换计数为零
解析成功后，起点等于或大于原文长度时返回 `invalid_range`；反向范围返回 `invalid_arguments`

### get-03: range 越界

**步骤**：`history_get(ref="<ref>", range="999999-1000000")`

**预期**：返回 `invalid_range`，错误的 `available` 包含 `original_content_size`、`valid_range` 和 `parsed_range`，按原始 Unicode 字符长度报告边界

使用独立 `TMPDIR`（Windows 为 `TMP` 和 `TEMP`），单独执行 `cargo test --locked get::tests::range_errors_match_between_ordinary_and_indexed_records -- --exact`，核对普通记录与索引记录返回相同的范围错误，非法导出不创建目标目录，合法导出由生产入口建立带归属标记的临时会话，随后非法覆盖保留原正文和 manifest

### get-04: ref 格式错

**步骤**：`history_get(ref="invalid")`

**预期**：错误信息明确

### get-05: ref 不存在

**步骤**：分别调用 `history_get(ref="00000000:1")` 和 `history_get(ref="00000000:0")`

**预期**：前者返回 session 不存在或行号超限；后者返回 `ref_invalid`，因为行号必须为正整数

### get-06: output 写文件 + canonicalize 校验（C.1 验证）

**步骤**：

1. `history_get(ref="<ref>", output="tmp:mcp-history-test/out.json")` → 应成功
2. `history_get(ref="<ref>", output="/etc/x.json")` → 应被拒绝（不在允许根目录内）
3. cwd 内建 symlink `mcp-history-test/escape -> /etc`，再 `output="cwd:mcp-history-test/escape/x.json"`
   → 应被拒绝（canonicalize 后越界）

**预期**：1 通过；2、3 被拒绝；canonicalize 防止 symlink escape

**目录复用对照**：分别以 `tmp:`、`cwd:` 显式文件名导出，再把返回的带点导出目录原样用于 `output`，设置 `overwrite=true`
并选择较短的 range
同时验证绝对目录、对应前缀相对目录和带末尾分隔符的目录写法，正文与 manifest 仍发布到同一目录，内容符合所选
range；普通新文件名仍按文件处理

执行 `completed_dotted_overwrite_is_recognized_after_initial_lookup_misses`，模拟首次查找时目录暂缺，随后另一进程完成发布；分别在备份已清理、恢复记录还在或也已清理时核对目录识别

### get-07: TooLarge 直接给 head/tail

**步骤**：找一条 content_size > 100000 的消息，运行 `history_get(ref="<ref>")`

**预期**：返回 `content_too_large`，含
`content_size`、`valid_range`、`range_suggestion`、`output_suggestion`、`head`、`tail` ，不需要调用方再次猜 range

### get-08: redaction=off 和显式文本文件路径

**步骤**：`history_get(ref="<ref>", redaction="off", output="tmp:mcp-history-test/get-message.txt")`

**预期**：默认 `.txt` 文件及 manifest 一同导出到 `<stem>.export-<唯一后缀>/` 目录；manifest 含
`schema="mcp-claude-history.get-output.v2"`、
`redaction.mode="off"`、`redaction.enabled=false`、`redaction.raw_available=true`、`original_content_size`

### get-08a: 完整 tool input 与三种 redaction 模式

**步骤**：tool input 使用超过 300 字符的参数，在尾部放入
`FAR_NEEDLE password=fixture_secret`，分别调用 auto、strict 和 off，并分别验证直接响应与导出文件

**预期**：三种模式均保留 `FAR_NEEDLE` 和完整输入长度；auto 与 strict 不含
`fixture_secret`；off 原样保留 secret；响应和导出使用相同模式，不存在固定 200 字符截断

### get-08b: 原 JSON 记录与内部 payload

**步骤**：在隔离 HOME/TMPDIR 创建普通和超过 8
MiB 的 progress/system、file-history-snapshot 根对象，包含没有消息元数据的对象、嵌套
`password`、无凭证标记和中文 emoji 通过公开 MCP `history_get(view="record")` 和 CLI `get --view record`
分别执行 auto、strict、off、Unicode range 与完整 output，再验证 `block`、非法 view、非对象根值和默认 content/tool 视图

**预期**：record 返回规范化、按所选模式脱敏的整条原对象，原 type、内部结构与无凭证标记保留；auto/strict 遮蔽嵌套秘密，off
只用于自有无效凭证并保留原对象 range 使用脱敏前规范化文本的 Unicode
字符位置，与敏感值任何部分相交都返回完整脱敏标记，不泄露后缀；输出 manifest 为
v2、view=record、complete=true，字节数与文件一致，目录与文件保持私有权限 record 不接受 block，非法 view
与非对象根值明确拒绝，不单独生成图片文件；默认正文与工具块视图行为保持，不把原内部对象计为普通消息或业务完成证据

---

## 5. context（获取上下文）

### context-01: before/after

**步骤**：`history_context(ref="<ref>", before=2, after=2)`

**预期**：返回锚点前 2 条、锚点本身、锚点后 2 条，共 5 条

### context-02: direction=backward

**步骤**：`history_context(ref="<ref>", until_type="user", direction="backward")`

**预期**：从锚点向前扩展，到第一条 user 消息停止

### context-03: types 过滤

**步骤**：`history_context(ref="<ref>", before=5, after=5, types="user,assistant")`

**预期**：锚点仍包含（即使被 types 过滤），其他消息仅限指定 types

### context-04: until_type

**步骤**：`history_context(ref="<ref>", until_type="user")`

**预期**：从锚点向后取，遇到第一条 user 则停止

### context-05: subtypes 过滤

**步骤**：`history_context(ref="<ref>", before=5, after=5, types="assistant", subtypes="tool_use")`

**预期**：锚点仍包含；其他消息仅包含 assistant/tool_use

### context-06: until_ref + output

**步骤**：`history_context(ref="<ref>", until_ref="<same-session-ref>", output="tmp:mcp-history-test/context")`

**预期**：只接受同一 session 的 until_ref；返回 `output_path`；跨 session until_ref 返回参数错误

### context-06a: 互斥范围和参数校验

**步骤**：分别调用 `history_context(ref="<ref>", before=1, until_type="user")`、
`history_context(ref="<ref>", until_type="user", until_ref="<same-session-ref>")`、
`history_context(ref="<ref>", direction="sideways")` 和 `history_context(ref="<prefix>:0")`

**预期**：全部返回 `invalid_arguments` 或 `ref_invalid`，不忽略任一冲突参数

### context-06b: agent session 的规范 ref

**步骤**：在 `subagents/agent-12345678abcdef.jsonl` 中创建至少两条消息，分别使用 `12345678:1` 和完整
`agent-12345678abcdef:1` 作为 ref，再用对应短 ref 或完整 ID 的第 2 行作为 `until_ref`

**预期**：短 ref 和完整 session ID 都定位到同一 agent session；`until_ref` 成功返回两行，输出 ref 使用规范前缀
`12345678`

### context-07: max_content / max_total

**步骤**：`history_context(ref="<ref>", before=10, after=10, max_content=100)`，并使用单条内容为 `FIVE` 的 fixture 调用
`max_content=1`

**预期**：每条 preview 不超 100 字符；`FIVE` 返回 `F` 且响应含 `truncated=true`单条 `max_content` 截断和整体 `max_total`
截断任一发生都必须报告 truncated

### context-08: redaction=strict 和显式文本文件路径

**步骤**：
`history_context(ref="<ref>", before=2, after=2, redaction="strict", output="tmp:mcp-history-test/context.txt")`

**预期**：默认 `.txt` 文件及 manifest 一同导出到 `<stem>.export-<唯一后缀>/` 目录；manifest 含
`schema="mcp-claude-history.context-output.v2"`、
`redaction.mode="strict"`、`redaction.enabled=true`、`redaction.raw_available=true`

### context-09: 合法非消息 JSONL record

**步骤**：使用受控 session fixture，依次写入合法 session metadata、损坏 JSON、缺少 `message`
的不完整消息 record 和正常锚点消息，再调用 `history_context`

**预期**：合法 metadata 被忽略且不计入解析警告；损坏 JSON 和不完整消息各计入 1 行解析警告；锚点消息正常返回

---

## 6. trace（追踪 tool 调用）

### trace-01: 近邻消息和 tool 调用结果对

**步骤**：`history_trace(ref="<ref>", before=20, after=20)`

**预期**：返回 `anchor_ref`、`messages`、`tool_calls`；若附近有 tool_use 和 tool_result，`tool_calls` 含
`status="completed"`、`result_ref`、`result_preview`

### trace-02: filters + output

**步骤**：

```text
history_trace(
    ref="<ref>",
    before=20,
    after=20,
    types="assistant,user",
    servers="mcp-chrome",
    tools="browse",
    output="tmp:mcp-history-test/trace"
)
```

**预期**：messages 遵守 types/subtypes/pattern 过滤；tool_calls 遵守 servers/tools 过滤；返回 `output_path`

### trace-03: until_ref 同 session 校验

**步骤**：`history_trace(ref="<ref>", until_ref="<same-session-ref>")`，再用跨 session ref 作为 until_ref

**预期**：同 session 成功；跨 session 返回参数错误

### trace-03a: agent session 的规范 until_ref

**步骤**：对 `agent-12345678abcdef.jsonl` 使用 `ref="12345678:1", until_ref="12345678:2"`，再用完整 session ID 重复

**预期**：两种形式都成功，返回消息 ref 使用 `12345678`；其他 agent 或主 session 的 `until_ref` 仍被拒绝

### trace-03b: 互斥范围

**步骤**：`history_trace(ref="<ref>", before=1, until_type="user")`

**预期**：返回 `invalid_arguments`，不能静默忽略 `before`

### trace-04: max_total 截断

**步骤**：`history_trace(ref="<ref>", before=200, after=200, max_total=1000)`

**预期**：最终紧凑 JSON（含 `tool_calls`、`association_issues`、其他字段）不超过 1000
UTF-8 字节，`truncated=true`；超预算时可减少 `tool_calls`，不可返回不完整的单条 tool call；锚点无法容纳时返回
`response_too_large`

### trace-05: 严格关联

**步骤**：使用截断窗口 fixture，其中窗口内有两个 pending call、一个显式错误 `tool_use_id` result、一个正确 ID
result，以及一个无 ID result

**预期**：错误 ID result 不消费 pending call；正确 ID result 使用
`match_method="tool_use_id"`；多个 pending 且无 ID 时进入 `association_issues` 并标记
`ambiguous`；只有一个 pending 时才使用 `legacy_single_pending`

### trace-06: parent UUID 关联

**步骤**：result 不含 `tool_use_id`，但 `sourceToolAssistantUUID` 或 `parentUuid` 指向包含 tool use 的 assistant 消息

**预期**：对应 call 返回 `match_method="parent"`

### trace-07: redaction=strict 和显式文本文件路径

**步骤**：`history_trace(ref="<ref>", before=2, after=2, redaction="strict", output="tmp:mcp-history-test/trace.txt")`

**预期**：默认 `.txt` 文件及 manifest 一同导出到 `<stem>.export-<唯一后缀>/` 目录；manifest 含
`schema="mcp-claude-history.trace-output.v2"`、
`redaction.mode="strict"`、`redaction.enabled=true`、`redaction.raw_available=true`

fixture 的 tool_result 同时包含结构化 object、array 和 text 内嵌 JSON

`tool_calls.result_preview` 与导出文件均不包含原始敏感值，manifest 的 `redacted_count` 计入 preview 脱敏

### trace-08: 合法非消息 JSONL record

**步骤**：使用受控 session fixture，依次写入合法 session metadata、损坏 JSON、缺少 `message`
的不完整消息 record 和正常锚点消息，再调用 `history_trace`

**预期**：合法 metadata 被忽略且不计入解析警告；损坏 JSON 和不完整消息各计入 1 行解析警告；锚点消息和 tool
trace 正常返回

---

## 7. build identity

### build-01

**步骤**：调用 `history_build_info()`，并运行 `mcp-claude-history build-info`

**预期**：两者返回相同的 package version、commit、target、profile、UTC build timestamp 和 dirty 状态；release
binary 的 commit 与发布 commit 一致且 `dirty=false`、`reproducible=true`；本地 dirty 构建不得返回 `reproducible=true`

### build-02

**步骤**：检查 GitHub Release 资产

**预期**：每个平台同时存在稳定平台名和原 target triple 名，两个压缩包内容一致

---

## 8. 安全 / 输入校验

### project-id-01: 项目路径映射与非法值

**步骤**：准备一个现存项目的绝对路径 `<existing-project-path>` 和对应的项目 ID；依次传入
`project="<existing-project-path>"`、该项目 ID、`project="../../../etc"`、`project="/not-an-existing-project"` 和
`project=".hidden"`

**预期**：现存绝对路径和项目 ID 查询同一个项目；其余输入不能映射到现存项目，返回 `invalid_project_id` 或
`project_not_found`，不访问项目目录之外的文件

---

## 9. 边界条件

### empty-jsonl-01

**步骤**：用空 jsonl 调 `history_search`

**预期**：返回空数组，不 panic

### binary-content-01

**步骤**：隔离 fixture 中写入非法 UTF-8 消息，前后各有合法消息，分别调用 `history_get`、normal search 和 scan

**预期**：get 对目标坏行明确返回解析错误；normal
search 跳过并报告坏行；scan 的详细位置与合法后缀按 scan-07 验收，不挂起或返回完整成功

---

## 10. Windows 和资源边界

### history-boundary-01：UTC 日期和排序

**步骤**：受控 fixture 分别写入 `2026-10-08T23:30:00-01:00`、`2026-10-09T00:15:00Z`、`2026-10-10T00:00:00Z`，按
`since="2026-10-09", until="2026-10-09"` 查询，并用 UTC 当天调用 `since="today"`；另用有时区偏移的 RFC3339 查询

**预期**：日期边界按 UTC 定义，前两条按真实 UTC 时间排序，次日零点不在 `until` 当日范围；`today`
与当天 UTC 日期等价内联和导出排序一致

### history-boundary-02：搜索导出容量

**步骤**：用超过 20,000 条结果的受控 fixture 导出，比较文件行数、文件字节数与 manifest 的
`count`、`bytes`、`complete`、`incomplete_reasons`，再使用单行超过 8 MiB 的 JSONL fixture 查询

**预期**：最多导出 20,000 条、16 MiB；manifest 标明对应 `export_record_cap` 或
`export_byte_cap`；合法大行经索引匹配，坏 JSON 和非法 UTF-8 保留具体 source/line 诊断，不发生无界内存增长

### history-boundary-03：context/trace 完整 JSON 预算与窗口

**步骤**：让 fixture 含大量中文、转义字符及多个 tool call，分别调用 `history_context` 和 `history_trace`，设
`max_total=700`，再使选中窗口超过 2,000 条或 32 MiB

**预期**：成功响应完整紧凑 JSON 不超过 700 UTF-8 字节，保留锚点并以 `truncated=true` 告知删减；装不下锚点时报
`response_too_large`；超过 2,000 条报 `session_window_limit`，超过 32 MiB 报 `session_window_memory_limit`

### history-boundary-04：超长会话的局部读取

**步骤**：在隔离项目中生成 100005 条有效消息，交替写入 assistant tool_use 和 user
tool_result，使用第 31714 行及第 100002 行作 ref，分别调用 context/trace，传入
`before=0, after=1, types="user", subtypes="tool_result", max_content=1500, max_total=3500`

**预期**：两种工具均返回锚点及下一条匹配的 tool_result，不因会话总消息数报错；trace 使用跨度内未显示的 tool_use
关联结果，敏感字段保持脱敏，完整紧凑 JSON 不超过 3500
UTF-8 字节

### history-boundary-05：稀疏匹配和范围边界

**步骤**：构造超过 5000 条消息的 fixture，使匹配项之间包含超过 2000 条非匹配消息；分别测试 before/after
的零值、缺省值、稀疏匹配、无后续匹配，以及 until_type 双向最近边界和无边界；对
until_ref 测试相同端点、双向端点、跨 session、非法 ref、缺失端点和有效但跨度超限的端点

**预期**：before/after 联合匹配 type、subtype 与脱敏后的 pattern，锚点始终包含；已经超出保留窗口的必要匹配项仍报
`session_window_limit`，不能被当作不存在后续没有匹配时不把非匹配尾部计入最终窗口，后来出现匹配且选定跨度超限时才报错
until_type 不将锚点自身作为边界，无边界只选锚点；until_ref 包含两端，缺失报
`ref_not_found`，非法或跨 session 报 `ref_invalid`
context 两项计数均缺省时扩展到 EOF，仅指定 before 时 after 为零；trace 计数模式缺省前后各 20 条

### history-boundary-06：窗口容量、读取诊断和导出

**步骤**：分别选择跨度为 2000/2001 条的窗口，以及原始 JSONL 字节数（含换行）恰为 32
MiB/多一个字节的窗口；在锚点之前和已满足范围之后放置坏行与超大行，再模拟索引和正文读取之间文件截短、所选行损坏或类型变化；按反向
ref 范围导出，并用过滤条件仅保留锚点

**预期**：恰好达到容量上限时成功，超限明确报错；诊断保留已扫描前缀的错误计数，不统计未扫描后缀；文件变化明确失败，不返回部分成功导出正文中的锚点标记、消息数、脱敏内容与响应一致，manifest
的行数和完整性与实际选定范围一致

### history-output-01：唯一目录、覆盖和失败恢复

**步骤**：同一 `output="tmp:mcp-history-test/export"` 连续导出两次，再对第一次的目录使用 `overwrite=true`；尝试覆盖没有
`.mcp-history-bundle` 归属标记的目录执行 `get.rs`
中的中断恢复测试，分别模拟旧目录已移到备份、新目录已发布、目录被更改，以及其他进程的恢复记录未满 30 秒、已满 30 秒但进程仍在运行、已满
30 秒且进程已退出Windows 上使用无共享权限的目录句柄占用旧目录后再尝试覆盖

**预期**：默认两次导出返回不同目录，正文与 manifest
位于同一目录；只有已标记目录允许显式覆盖被占用或权限不足时返回错误，旧目录可用，不混用新旧文件；中断后再次覆盖会恢复旧目录或确认新目录并清理旧备份，其他进程的恢复记录未满
30 秒或原进程仍在运行时返回
`output_busy`；状态无法确认时返回 `output_restore_failed`，原目录和备份均保留

Windows runner 同时执行
`export_bundle_publishes_together_and_requires_explicit_overwrite`、
`export_sync_failure_preserves_existing_bundle_and_removes_staging`
与中断恢复测试，覆盖正常发布、覆盖、缺失暂存 manifest 和同步错误

**预期**：同步现有文件时句柄具备写权限，同步过程保留原内容并要求文件已经存在，失败继续向调用方返回错误，未发布的暂存目录被清理，原
bundle 保持完整；目录同步只按对应平台合同执行

### history-output-02：Windows 原生路径和 DACL

**条件**：在 Windows runner 执行

**步骤**：在已有本机共享可访问的 Windows 测试目录中，用固定盘符、普通及扩展 `\\localhost\...` 路径读取同一自建文件，再用三种路径查询同一合成项目；对照大小写变体、同卷相邻目录，以及两个项目记录指向同一目录

未配置同目录本机共享时，该原生别名子项记录实际前置，其余 Windows 检查继续

逐个尝试 `tmp:sample:stream.txt`、`tmp:CON.txt`、尾随空格或点号、控制字符、非法符号路径，检查拒绝结果及文件未创建
为受控空文件添加显式 Everyone 读取 ACE，再设置私有 DACL 并检查该 ACE 已删除
对不存在的路径设置 DACL 并检查错误，再创建目录、含空格正文文件和 manifest，检查各自的 DACL

**预期**：路径别名指向同一项目，歧义明确返回 `project_ambiguous`；非法输出路径被拒绝且不产生文件
返回的 canonical 盘符路径（包含 `\\?\C:\...`）可再次作为 `output` 并覆盖同一个带归属标记的目录
私有 DACL 仅授予当前用户 FullControl Allow，目录规则由子文件和子目录继承；权限通过原生 Windows API 设置后回读验证，无法创建或验证时返回 `privacy_not_enforced_on_windows`
完整授权语料矩阵仍逐项验证全部视图、脱敏模式、原字符 range、真实导出正文与 manifest，文件权限检查与导出次数保持
Windows 临时配额扫描遇到目录消失或 Access Denied 时，按现有上限重新检查完整会话；持续不可访问返回实际错误，配额计数和字节上限保持

通过 Bash 和原生 PowerShell 分别执行 `cargo test --locked utils::tests::windows_private -- --nocapture` 与
`cargo test --locked get::tests::`，每条命令均须成功

`windows_private_acl_preserves_concurrent_child_protection` 使用独立临时根目录，让多个工作线程同时更新父目录权限并创建、保护和清理各自的子目录与文件
父目录设置只作用于当前对象，新建子项继续继承目录规则，已有子项保持各自的 DACL 保护位，所有 owner、单条当前用户 ACE、继承标记和 FullControl 校验保持
权限错误应包含失败操作、目标路径和原始错误；安全描述符与 ACE 校验错误继续包含相应的实际权限字段，函数直接返回当前校验结果
`windows_private_acl_accepts_verified_directories_while_enumerated` 持有已开始读取的目录枚举句柄，再设置并验证同一目录的私有权限
另执行 `cargo test --locked stream_scan::tests::windows_source_catalogs_share_a_private_root_across_processes -- --exact --nocapture --test-threads=1`
该用例让两个独立子进程共享自建私有 TMP，在同步开始后各构造并释放 300 个实际来源目录，检查所有构造成功、子进程退出及临时目录清理
`windows_private_acl_sharing_modes_preserve_data_and_recover_after_release` 分别用不共享的读取句柄占用自建目录和文件，比较显式 FILE_ALL_ACCESS、现有 MAXIMUM_ALLOWED 安全句柄及权限函数的结果
显式 FILE_ALL_ACCESS 应返回共享错误 32；权限函数遇共享拒绝时，检查 `privacy_not_enforced_on_windows`、失败操作、准确路径和原始共享错误，释放自有占用句柄后检查正文保持且完整私有权限校验成功
原 `scalar_lowercase_queries_match_normal_indexed_and_scan` 与完整 History 回归继续验证 MCP scan 入口、来源缓存及结果分页

使用独立临时 fixture，对目录和文件分别设置当前用户、SYSTEM、Administrators 和内置 Users 组 owner，读取实际 owner 后调用权限函数

**预期**：当前用户、SYSTEM 和 Administrators
owner 在当前进程具有 WRITE_DAC 权限时可设置私有 DACL，owner 保持原值，DACL 禁止继承，仅保留当前用户的一条 FullControl Allow，显式 Everyone
ACE 被删除；Users 组 owner 返回
`privacy_not_enforced_on_windows`，错误包含该 SID，owner、DACL 和正文保持原样，可信 owner 集合不作为 DACL 授权集合

另对 Users 组 owner 分别保留 FullControl 和只读 DACL，确认两种对象均返回包含 owner SID 的拒绝结果；只读用例在当前 SID、禁用特权的线程 token 下调用权限函数，使
FILE_FLAG_BACKUP_SEMANTICS 的备份／还原特权保持关闭，函数返回或异常退出时恢复原线程身份
SYSTEM owner 仅授予当前用户读取权限且调用者缺少 WRITE_DAC 时，返回明确的写入 DACL 权限错误；三种失败对象的原 owner、DACL 和正文均保持
只读目录的 Read 规则继承到 sentinel 文件；限制权限前保留该自建对象的 READ_CONTROL／WRITE_DAC 句柄与原 DACL，全部不变断言完成后经原句柄恢复 DACL 并完成清理，测试清理保持被测 owner
测试仅修改自建临时对象，原生 owner 设置或清理失败须报告 fixture 失败，不能记为通过或以模拟值替代

### history-output-03：CLI 与 MCP 参数

**步骤**：运行 `mcp-claude-history --version` 和 `build-info`；检查四个输出工具的 MCP `overwrite` 和 redaction
schema，并传入旧值 `none`、`raw`

**预期**：CLI 返回版本号，`build-info` 保留构建身份；redaction schema 列出
`auto/strict/off`，旧别名仍能解析；`overwrite=true` 未指定 `output` 时返回 `invalid_arguments`

### history-output-04：临时会话自动清理范围

**步骤**：在独立测试根目录中创建带新归属标记的已退出进程会话和运行中进程会话，再创建旧版标记目录与无标记目录；先按当前时间执行清理，再用超过
24 小时的测试时钟执行清理Linux 和 Windows
runner 都执行 `get.rs` 的对应单元测试

**预期**：只有超过 24 小时且原进程已退出的新标记会话被清理；运行中的会话、未到期会话、旧版标记目录和无标记目录均保留`tmp:`
导出响应带 `output.retention`，`cwd:` 导出不带，`cwd:` 路径不在清理范围

---

## 11. 逐批 scan 与 metadata

### scan-01: 超过 normal 上限与物理来源

**步骤**：隔离 HOME/TMPDIR 下创建 50,005 条合法命中，含重复 UUID；通过新 release 的 stdio SDK 初始化、`tools/list` 和
`history_build_info` 核对身份调用 `history_search(mode="scan", ...)`，原样消费每页 `next_query` 到结束，并用 CLI
`search --mode scan` 重复

**预期**：全部 50,005 条物理记录返回，重复 UUID 来源保留，每页严格满足 max_total，顺序按文件和物理行确定最终
`scan_complete=true`、`counts_exact=true`，累计命中和返回数一致 CLI 在同一进程输出结果页再输出 metadata 页，消费方按
`results` 与 `items` 区分，结束后释放状态，不支持跨进程 cursor

### scan-01a: 跨项目正则检索与超时续查

**步骤**：用基线和候选的 release 构建对同一批包含主会话、子会话、合成工具输入和结果的多个项目执行精确编号 regex，交替测量耗时
执行 `broad_normal_and_scan_preserve_filename_pattern_and_recent_date_filters` 和 `regex_scan_preserves_cursor_filters_and_reports_unchecked_records`
用受控期限触发普通查询或序列化超时，原样执行回执的 `available.scan_query`，消费全部 `next_query` 和 metadata，并尝试更改续查的 regex 设置

Linux 可通过自有进程暂停触发原 120 秒期限，使用独立合成 HOME、stdio SDK 和 strace，客户端观察期限设为 150 秒
生成 1024 条时间为 `2026-10-01T00:00:00Z` 的 user 消息，每条正文为 128 KiB，仅第 1、512、1024 行含四位编号 `match-0001`、`match-0512`、`match-1024`
`pattern` 使用正则 `\bmatch-\d{4}\b`，同时设置 `regex=true`、`since="2026-01-01",until="2026-12-31"`、`subagents=true`、`limit=1` 和 `max_total=38000`，显式选择该合成项目
请求仍 pending 且 strace 已记录该来源的成功读取、读取量未到来源一半时，向已核对可执行文件的自有 History PID 发送 `SIGSTOP`
以该 PID 的 trace 中 `stopped by SIGSTOP` 回执确认暂停，等待 121 秒后发送 `SIGCONT`，恢复后应收到 `deadline_exceeded` 及可执行的 `available.scan_query`
原样消费恢复查询至 1024 行全部检查完成，核对 3 条命中，再消费 metadata、release 并验证旧 cursor 失效，客户端和服务正常退出
控制步骤异常时先恢复仍暂停的自有 PID，再关闭连接并等待退出，保留当时的响应、trace 与资源状态

**预期**：normal 保留按时间排序、UUID 去重和响应字节预算，scan 按物理记录返回并保留重复 UUID，超时恢复保留 regex 和原筛选
续查拒绝更改冻结筛选；物理行较大、逻辑正文不超过 8 MiB 的记录继续参与匹配，逻辑正文超限则保留来源与行号诊断、继续读取后续记录，并报告 `counts_exact=false`

### scan-02: 空批次、低预算与最近页重放

**步骤**：使用跨多个 16
KiB 缓冲的记录，在低 scan_bytes 下查询无命中和远处命中把响应预算降低到单条记录无法容纳，再按错误中的 next_query
恢复；重复最近成功请求，再改变其预算和冻结筛选

**预期**：空批次有可推进的 cursor，不能按空结果宣告结束；预算拒绝保留记录和当前页，不跳过、不重复最近成功页按原预算原样重放，累计数不重复增加；不同重放预算、冻结筛选和旧
cursor 明确拒绝 scan_bytes
统计索引与投影等处理读取，不要求等于文件唯一字节数

### scan-03: 快照、取消、释放与实例

**步骤**：扫描期间分别追加后缀、截短、替换来源；用另一个 MCP 实例消费原 cursor 在持续处理的大记录上发送 SDK
RequestOptions.signal 取消，再读取同一 scan_id 的 metadata 显式 release 未完成扫描，检查停止后线程、读取和 CPU 状态；执行过期状态测试

**预期**：追加后缀不计入冻结快照，截短、替换和检测到的来源变化明确失败，跨实例拒绝取消和 release
实际终止工作，取消后扫描状态不可续用，不删除旧数据或用户导出；过期状态明确拒绝，不返回假成功

### scan-04: metadata 全维度分页

**步骤**：完成含多个 project/session/tool 桶、warning 和未知 tool_use_id 的扫描，用较小 limit/max_total 逐页消费 metadata
next_query 核对所有 files、filters、summary、issues 与 warnings，分别在完成前、失败后与 release 后调用

**预期**：完成前返回 scan_in_progress，完成或失败后稳定分页，每项包含 kind/value，各维度 total=returned+omitted 累加各页
returned 得到维度 total，完整 files
清单与实际扫描一致，缺口和归因有真实 source/ref/reason
scan_complete、counts_exact、attribution_complete 分开报告，未知关联不得按顺序猜配；释放后 cursor 不可用

### scan-05: 超大记录与大窗口

**步骤**：使用超过 8
MiB 的合法 tool_result，前一条为对应 tool_use，后一条为普通消息把匹配词放在远处，秘密跨多个缓冲边界；验证 scan、get 的原
Unicode
range、tool_input/tool_result
view，以及 source 指定的 context/trace 锚点对多个工具块分别使用原始 content 数组 block 下标，并读取导出正文与 manifest

**预期**：大记录在完整逻辑正文上匹配，有界预览不泄漏秘密或改变匹配集合相交 range 返回脱敏标记，结构视图与原块一致，context/trace
保留前后位置和真实工具关联，完整结果可通过 get/output 恢复合法大行不再被
get/context/trace 当作缺失，窗口消息数与原始字节容量仍有效，格式损坏与资源配额明确报告

### scan-06: 来源歧义、布局与安全边界

**步骤**：在直接 subagent 和 Workflow 目录各建同名 agent 文件，先按短 ref 查询，再使用 search/metadata 返回的 source 调用
get/context/trace 与 CLI
--source 增加未知布局、root 外路径、ref/project 不匹配和受支持布局内的链接，Windows 条件下增加 reparse/junction 与同长度替换文件

**预期**：未指定 source 时明确返回 session_ambiguous，指定真实 source 时三种读取入口选中同一物理文件父 ID 不自动展开，journal
不进入来源；越界、不匹配、链接和不支持布局不能被 source
参数用作任意文件读取通道 Windows 条件结果独立记录，Linux 验证不能替代 Windows 原生证据

### scan-07: 损坏记录的实际位置与合法后缀

**步骤**：隔离来源依次写入合法消息、非法 UTF-8、损坏普通 JSON、带非法后缀的超过 8 MiB
JSON、非法 UTF-8 的超大记录和合法消息原样消费 scan
next_query 至结束，再读取全部 metadata；另用资源超限记录检查非解析错误

**预期**：前后合法消息均按真实物理行返回，四条坏记录计入 invalid_records，metadata 的 issue 含真实 source/ref/line 和解析原因
scan_complete=true、
counts_exact=false，不把坏行计为已经完整检查；非解析错误仍明确失败，保留已有恢复参数与来源坐标

### scan-07a: 内部 API 缓存记录

**步骤**：隔离来源依次写入两条 UUID 不同的合法消息，中间放置精确类型为 `api-request-blob`、含 `message` 但没有 `uuid` 与
`timestamp` 的缓存记录，分别使用普通大小和超过 8 MiB 的缓存记录，通过 normal、scan、context、trace 查询两条消息，再以
`view=record` 读取缓存记录；另加入坏 JSON、非法 UTF-8、缺 uuid 的 user 消息和缺 timestamp 的 assistant 消息

**预期**：合法缓存记录作为内部记录跳过，scan 的
`counts_exact=true`、`invalid_records=0`，正常消息保持真实行号，`view=record`
保留缓存 payload；normal 同样忽略合法内部缓存，不因物理行超过 8
MiB 产生缺口，其他坏记录仍产生可定位诊断，缺字段的对话消息保持解析错误

### scan-08: 大小记录的结构预览与严格脱敏恢复

**步骤**：普通和超大 tool_input/tool_result 含相同工具、时间筛选、长秘密、Unicode 与私有 URL，分别查询 structured=preview 和
full 原样执行 preview 或拒绝响应中的
get 指针，普通 full 预算拒绝按 next_query 恢复；允许处理中先返回可推进空页

**预期**：大小记录的 matched_filters 一致，get 指针保留 redaction=strict 和精确 source/view/block
original_bytes 等于恢复的完整脱敏 JSON 的 UTF-8 字节数，preview 使用字符上限且不泄漏秘密，full 不自动转换为 preview 超大
full 无法容纳时错误保留位置与 get 指针，
正常预算续查保留未消费记录，不重复或跳过

### scan-09: 长字段候选与原始范围

**步骤**：在超过 8 MiB 的合法消息正文中加入超过 4
KiB 的普通和敏感字段名，覆盖无引号、单引号、双引号、Unicode、嵌套 JSON 转义及无效字符串转义将敏感词放在缓冲边界两侧，分别使用末尾
key、中间 key 和末尾 pwd，保留远处匹配词与合法后缀通过 scan、get 原始
Unicode
range、source 指定的 context/trace 验证，并与普通记录的完整脱敏结果比较；另用真正超长 JSON 对象键及来源读取错误检查边界

**预期**：长正文中的字段候选不触发字段长度拒绝，敏感值仍脱敏，普通字段及中间 key 不被误替换，pwd
只匹配完整字段名无效字符串转义按原始字段文本判定，读取或取消错误不被当作转义失败忽略；有脱敏替换时沿用正文头部预览，
远处匹配记录仍返回原 Unicode
range 与前后消息位置保持，真正 JSON 对象键仍受每键 4 KiB 解码后 UTF-8 索引限制

### scan-10: metadata 配额诊断

**步骤**：使用自有来源清单分别触发枚举阶段和记录阶段的 metadata 配额，检查错误后完整消费 metadata_query，再 release

**预期**：scan_metadata_quota 保留 32
MiB 上限，返回 metadata_bytes_used、requested_bytes、max_metadata_bytes、remaining_bytes、files_enumerated 和 scan_phase
占用与剩余配额满足上限，申请量大于剩余额度，拒绝不改变已记账占用；字节数为配额记账值，不是进程 RSS 失败 metadata
保留已枚举来源与实际处理状态，未完成来源不标成 complete，release 后 cursor 不可用，
已有导出和其他临时资料保留

### scan-11: 精确来源选择与续查

**步骤**：在隔离 fixture 中建立两个同名 agent 来源，先验证不带 source 时拒绝，再逐一带 source 调用 normal、scan 和 CLI
`--source`
使用 limit=1 与低响应预算连续消费 next_query，读取全部 metadata 并 release；尝试改变冻结 source
分别使用相对路径、历史根外路径、未知布局、链接、项目或会话不匹配，以及未启用 subagents
的子会话来源核对公开 schema 与正常有效筛选、matched_filters、next_query 和扫描 filters 中的 source

**预期**：每次只返回指定物理文件，metadata 的 files_total=1，续查保留 source，冻结来源变更返回 cursor_filter_mismatch
省略项目时采用来源所在项目，显式项目与会话范围取交集，
所有不合法来源明确拒绝未指定 source 的同名会话仍拒绝，32
MiB 配额和来源根归属检查保持，失败扫描状态可 release

---

### sources-01: 冻结目录、分组与生命周期

**步骤**：在自有临时目录生成 65,000 个长路径来源，使旧 scan metadata 记账超过 32
MiB，执行 sources_catalog_exceeds_old_metadata_scope_without_buffering_paths 的 ignored 资源回归；省略 limit 使用默认 128 条来源页，
记录首轮枚举与首个 128 条页面耗时，再消费完整目录；直接 scan 完成后逐页核对全部 coverage，来源、session 和 project 无遗漏或重复，记录 metadata 内存记账与目录字节数，保持 32 MiB
诊断上限，用 MCP
sources 模式逐页消费 items 与 scan_query，测试 limit、字节预算、最近页重放、冻结条件变更、跨实例、sources/source 互斥、项目和
session 交集及同 ID 物理来源核对 128
MiB 总存储、32
MiB 内存记账、20 分钟空闲 TTL 与访问续期，覆盖 release、取消、失败和正常退出清理；强制终止残留仅在所属进程退出且过期后清理

**预期**：来源页并集无重复或遗漏，枚举与正文进度独立，每组不超过 128 个来源，正文在分组开始时冻结预算拒绝不消费目录项，配额拒绝不发布半成品，改变冻结条件或使用其他实例
cursor 明确报错，自有清单按生命周期清理

### broad-pattern: 跨项目、子会话与近期文件名 pattern

**步骤**：执行 `broad_normal_and_scan_preserve_filename_pattern_and_recent_date_filters`，在四个项目的主会话、普通子会话及 workflow
子会话中放置合成缓存、旧日期命中、近期文件名命中与非命中消息，通过公开 MCP history_search 分别消费 normal 和 scan 的全部页，再消费 metadata
执行 `raw_record_parser_preserves_null_missing_unknown_and_duplicate_fields`，与原 Value 解析结果比较缺字段、null、重复字段、未知字段和损坏 JSON；
显式执行 ignored 的 `raw_record_parser_phase_measurement` 记录相同合成缓存的解析对照

**预期**：两种模式均返回全部 12 个物理来源的近期正文命中，文件名 pattern 不充当来源过滤；扫描完整性、物理行号与时间、类型筛选保持，未知缓存仍跳过，非法记录继续报告诊断，输出 `query_ms`
和解析耗时只作为合成环境测量

### sources-02: 公开 grouped CLI 失败边界

**步骤**：执行 search --mode scan --grouped
--project=<fixture>，完整消费 kind=sources/body/metadata 与 group；分别模拟初始来源配额失败、已经返回正文后的来源变动及写
stdout 失败

**预期**：同一进程完成目录、正文、metadata 和
release，成功来源无遗漏或重复仅初始枚举且尚未返回正文的配额失败能够缩小分组，其他失败退出非零，报告已输出页数、条数、失败来源与未消费分组，保留正文消费边界

### repair-paths: 绝对路径与真实链接语义

**步骤**：隔离 HOME、CWD、TMPDIR，用合成历史通过 CLI get 和 MCP history_get 导出目录及显式文件，分别传入允许根下的
`missing/../../escape`、`missing/../inside`、普通绝对路径、`tmp:` 和 `cwd:` 路径，链接可用时加入指向嵌套目录的
`link/../inside` 及外向链接

**预期**：越界目录和文件路径在创建目录前返回 `invalid_output_dir`，合法父目录写法保留，返回路径与实际写入位置一致，`..`
按已有链接的真实目标解释，相对父目录和外向链接仍拒绝，唯一 bundle、overwrite 归属及事务恢复用例继续适用

### repair-authorization: 普通与 indexed 认证值

**步骤**：使用合成 Basic、Bearer、自定义 scheme、Digest、AWS SigV2 和 AWS SigV4 认证值，对 Authorization 与
Proxy-Authorization 覆盖整体引用值、凭证冒号、SignedHeaders 分号、带引号参数、空凭证、下一条 header 与后续诊断
共享语料覆盖 0–3 层 JSON 编码，合法 JSON 字符串中的 Unicode 转义分别位于 header 名称首字及内部字符、Proxy 名称与连字符、冒号、scheme、参数名、空白、等号、逗号、分号和引号
加入无 JSON 引号范围的字面转义、单层范围内的双反斜杠、正常字段和闭合引号作为负例
将相同记录分别保持为普通行及填充至超过 8 MiB 的索引行，覆盖 normal/scan/context/trace
对普通正文、Bash tool_use 和 tool_result，分别经公开 get 的 content、record、tool_input、tool_result、凭证内部 range
和事务导出读取，对照 `auto`、`strict`、`off`

**预期**：auto 和 strict 完整遮蔽 scheme 与凭证，整体引用值与带引号认证参数均无残留，后续 header 与诊断文本保留；普通和
indexed 对照显式期待结果，凭证内部 range 仅返回一个标记，自定义 scheme 的冒号前后凭证分别检查，off 精确保留原文或原始范围
导出正文与内联结果相同，manifest 的脱敏计数、原文字符数、输出字符数及字节数准确

### repair-message-integrity: 普通与索引消息完整性

**步骤**：对 user 和 assistant 创建缺少 `message`、`message:null`、`message:{}`、`message:{"content":""}` 四类合成记录
物理行分别小于、等于和超过 8 MiB，在合成 HOME 中经公开 stdio MCP 读取 content 和 record
使用 normal、scan、context、trace 比较缺字段诊断，保留合法空消息和合法后缀；context/trace 选定窗口保持在 32 MiB 内

**预期**：缺少 `message` 的 content 读取均返回 `parse_error`，搜索和窗口读取报告解析缺口，scan metadata 保留 source/line
null、空对象和空正文仍返回空字符串，record 仍能读取完整原对象及内部元数据，大小记录使用相同规则

### repair-budget: 编码工作量与取消边界

**步骤**：执行 `repair_h03_context_encoding_work_is_linear` 和
`repair_h03_trace_encoding_work_is_linear_and_cancellable`，通过测试专用计数统计实际 JSON 编码字节，覆盖 2,000
条消息、Unicode、转义、工具摘要和
association
issue；对真实导出分别在发布前取消、发布成功后取消

**预期**：条目预算计算只编码每项一次，最终整体校验一次，编码累计字节受输入大小与最终响应大小的线性界限约束，完整响应满足
max_total，锚点保留且工具摘要完整；发布前取消清理暂存并保留旧 bundle，发布后返回真实成功路径，
下一次请求继续独立检查取消

### repair-scan-errors: CLI 正文与辅助诊断

**步骤**：用正文超出 max_total 的合成来源执行普通和 grouped CLI
scan；再使前一组成功、当前组先返回部分正文后遇到预算错误，比较直接 MCP scan 的预算错误与同实例加大预算续查

**预期**：CLI 主错误保持 `response_too_large`
和 required_bytes，metadata 失败仅作为 metadata_error；保留 body_pages_returned、body_rows_returned、失败来源、当前
group、completed_groups
和未消费分组，退出码非零；清理后的 cursor 不作为续查参数返回，restart_query 从该组开头重新读取，MCP 存活实例的预算续查继续有效

### repair-sources: 首次失败释放与既有 cursor 恢复

**步骤**：通过公开 MCP
sources 连续提交五次 limit=129 与 limit=0，再执行合法 limit=1；为首次调用设置不足的 max_total，已有目录续页也设置不足预算，随后调整预算并重放最近页，最后
release

**预期**：无效 limit 在枚举前拒绝且不占四个目录名额，首次响应失败释放新目录并报告 released=true；已有 cursor 的预算错误不消费项目，保留
next_query 与 release_query，调整预算后继续，
最近页重放、显式释放与 TTL 用例继续适用

### sources-domain-error-and-commit

**步骤**：在同一 ScanStore 和公开 MCP 实例中，依次请求不存在的项目、all/project 冲突和没有当前项目，随后执行合法 sources 和
release
测试错误详情原值为对象、数组、标量及 None；连续五次在首次页提交前取消，再分别在页提交完成后取消或到期，重放最近页并释放目录

**预期**：原领域错误、候选列表和原详情保留，错误详情扩展不触发 panic，目录锁与后续合法请求仍可用
提交前失败清理新清单且不占目录配额；提交后保留成功页、cursor 和 release_query，重放可用，释放后私有清单删除，下一次请求独立检查取消

## 附录 A：已知限制 / KNOWN-LIMIT

当前未登记长期豁免，非法 UTF-8 与 range 越界使用隔离 fixture 验证，不能按缺少现成历史数据跳过
