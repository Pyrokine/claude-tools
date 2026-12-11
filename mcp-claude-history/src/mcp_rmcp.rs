//! rmcp 路径：用 SDK 替代手写 JSON-RPC（mcp.rs）
//!
//! 业务函数（search/get/context/projects/sessions）保持同步，通过
//! tokio::task::spawn_blocking 包装，避免阻塞 rmcp 异步运行时

use rmcp::{
    ErrorData as McpError, ServerHandler, ServiceExt,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::*,
    schemars, tool, tool_handler, tool_router,
};
use serde::Deserialize;
use std::{borrow::Cow, collections::BTreeMap};

use crate::config::Config;
use crate::context::{ContextParams, context};
use crate::get::{GetParams, get};
use crate::projects::list_projects;
use crate::search::{DEFAULT_MAX_CONTENT, DEFAULT_MAX_CONTENT_TOOL_RESULT, DEFAULT_MAX_TOTAL, SearchParams, search};
use crate::sessions::list_sessions;
use crate::trace::{TraceParams, trace};
use crate::types::{BuildIdentity, ErrorResponse};
use crate::utils::{
    parse_optional_line_ranges_param, parse_optional_message_slice_param, parse_optional_range_param,
    parse_optional_redaction_mode_param, parse_time_bounds, split_csv_param,
};

async fn run_history_work<T: Send + 'static>(
    request: rmcp::service::RequestContext<rmcp::RoleServer>,
    action: impl FnOnce() -> Result<T, ErrorResponse> + Send + 'static,
    render: impl FnOnce(Result<T, ErrorResponse>) -> Result<CallToolResult, McpError> + Send + 'static,
) -> Result<CallToolResult, McpError> {
    let cancelled = request.ct.clone();
    let control =
        crate::record_reader::WorkControl::new(move || cancelled.is_cancelled(), std::time::Duration::from_secs(120));
    tokio::task::spawn_blocking(move || {
        control.run(|| {
            let result = crate::record_reader::check_work()
                .and_then(|_| action())
                .and_then(|value| {
                    crate::record_reader::check_work()?;
                    Ok(value)
                });
            render(result)
        })
    })
    .await
    .map_err(|error| McpError::internal_error(format!("join error: {error}"), None))?
}

fn default_max_content_schema() -> Option<usize> {
    Some(DEFAULT_MAX_CONTENT)
}

fn default_max_content_tool_result_schema() -> Option<usize> {
    Some(DEFAULT_MAX_CONTENT_TOOL_RESULT)
}

fn default_max_total_schema() -> Option<usize> {
    Some(DEFAULT_MAX_TOTAL)
}

fn default_subagents_schema() -> Option<bool> {
    Some(false)
}

#[derive(schemars::JsonSchema, serde::Deserialize)]
#[allow(dead_code)]
#[serde(rename_all = "lowercase")]
enum RedactionSchema {
    Auto,
    Strict,
    Off,
}

#[derive(Debug, Deserialize, serde::Serialize, schemars::JsonSchema)]
pub struct SearchToolParams {
    /// normal（默认）保留时间排序与 UUID 去重；scan 读取冻结来源的物理行；sources 分页来源目录
    #[serde(default)]
    pub mode: Option<String>,
    /// 原样使用 scan/sources 返回的 next_query；绑定当前进程，最近一页按原预算重试会重放
    #[serde(default)]
    pub cursor: Option<String>,
    /// 单批处理字节预算，包含索引和投影读取，在固定缓冲边界检查
    #[serde(default)]
    #[schemars(range(min = 16384, max = 268435456))]
    pub scan_bytes: Option<u64>,
    /// 单批主动处理时间预算，10..10000 ms，不计批次之间的空闲
    #[serde(default)]
    #[schemars(range(min = 10, max = 10000))]
    pub scan_ms: Option<u64>,
    /// preview 限制结构化字段并附 history_get 定位；full 返回完整脱敏结构，normal 默认 full，scan 默认 preview
    #[serde(default)]
    pub structured: Option<String>,
    /// 空串匹配全部；非 regex 时空格表示 AND、a|b 表示 OR、!term 排除；匹配完整正文，不受预览长度限制
    #[serde(default)]
    pub pattern: Option<String>,
    /// 项目 ID 或路径，逗号分隔；未指定 project/all 时搜索当前项目
    #[serde(default)]
    pub project: Option<String>,
    /// true 搜索所有项目；与 project 互斥，默认 false
    #[serde(default)]
    pub all: Option<bool>,
    /// 会话 ID 或 8 字符 ref 前缀，逗号分隔；子会话接受裸 Agent ID 或 agent-<id>，另设 subagents=true；跨项目使用 all=true
    #[serde(default)]
    pub sessions: Option<String>,
    /// 原样使用 search 或 scan metadata 返回的精确 source，选择一个物理文件；与显式 project、sessions 取交集，子会话仍需 subagents=true
    #[serde(default)]
    pub source: Option<String>,
    /// 精确来源数组，每组最多 128 个；与 source 互斥，project/session/subagents 条件仍生效
    #[serde(default)]
    pub sources: Option<Vec<String>>,
    /// sources 模式只返回目录项，不附带重复路径的 scan_query；默认 false
    #[serde(default)]
    pub sources_only: Option<bool>,
    /// sources 模式释放来源目录，需要 cursor；不删除用户导出
    #[serde(default)]
    pub release: Option<bool>,
    /// 文件正文 preview（默认）或 full；与 structured 独立，full 需要 output
    #[serde(default)]
    pub output_content: Option<String>,
    /// 起点（含）：带时区的 RFC3339，如 2026-01-01T12:00:00Z；UTC 日期 YYYY-MM-DD 或 today
    #[serde(default)]
    pub since: Option<String>,
    /// 终点：带时区的 RFC3339（含）；UTC 日期 YYYY-MM-DD 或 today 覆盖该 UTC 整日
    #[serde(default)]
    pub until: Option<String>,
    /// 逗号分隔的消息类型：assistant、user、summary、system、other；会话标题通过 history_sessions.title 读取
    #[serde(default)]
    pub types: Option<String>,
    /// 逗号分隔的消息子类型：human、tool_result、meta、text、tool_use、thinking、empty、summary、system、other；human 仅表示 user 形态记录，作者身份未验证
    #[serde(default)]
    pub subtypes: Option<String>,
    #[serde(default)]
    #[schemars(
        description = "Comma-separated MCP servers; combined with tools using AND. Full tool names do not add \
            server filters."
    )]
    pub servers: Option<String>,
    #[serde(default)]
    #[schemars(
        description = "Comma-separated tool names matched using OR. Full mcp__server__tool names bind server \
            and tool; short names match the tool across servers and can include local tools such as Bash."
    )]
    pub tools: Option<String>,
    #[serde(default)]
    pub summary: Option<bool>,
    #[serde(default)]
    pub aggregate: Option<bool>,
    #[serde(default)]
    pub failed_tool_results: Option<bool>,
    #[serde(default, alias = "failedToolsOnly", alias = "tool_error")]
    pub failed_tools_only: Option<bool>,
    #[serde(
        default,
        alias = "toolPayloadErrors",
        alias = "payload_errors",
        alias = "error_payload_only"
    )]
    pub tool_payload_errors: Option<bool>,
    #[serde(default, alias = "dryRun", alias = "explain")]
    pub dry_run: Option<bool>,
    /// normal 导出 JSONL bundle；相对路径默认 tmp:；cwd: 以 MCP 服务进程的工作目录为基准，使用返回的实际 output 路径
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub overwrite: Option<bool>,
    /// search 导出只支持 jsonl，不能使用 json；scan 不支持 output
    #[serde(default)]
    pub output_format: Option<String>,
    /// 按 next_query 续读时，保留导出标识、筛选条件与剩余范围
    #[serde(default)]
    pub export_snapshot: Option<String>,
    #[serde(default)]
    #[schemars(with = "Option<RedactionSchema>")]
    pub redaction: Option<String>,
    #[serde(default)]
    pub lines: Option<String>,
    /// normal 设置为 true 时读取到 lines 包含范围减去排除范围后的末行
    #[serde(default)]
    pub bounded_lines: Option<bool>,
    /// normal 和 scan 将 pattern 作为 Rust regex；逻辑正文单条上限 8 MiB，拒绝 look-around 和 backreference
    #[serde(default)]
    pub regex: Option<bool>,
    #[serde(default)]
    pub case_sensitive: Option<bool>,
    #[serde(default)]
    pub offset: Option<usize>,
    /// normal 的结果条数；scan 每页 1..10000（默认 100）；sources 每页 1..128（默认 128）
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub slice: Option<String>,
    #[serde(default)]
    #[schemars(
        description = "Regular result preview limit in characters; independent from max_content_tool_result",
        default = "default_max_content_schema",
        range(min = 1, max = 1000000)
    )]
    pub max_content: Option<usize>,
    #[serde(default)]
    #[schemars(
        description = "Tool-result preview limit in characters; independent from max_content",
        default = "default_max_content_tool_result_schema",
        range(min = 1, max = 1000000)
    )]
    pub max_content_tool_result: Option<usize>,
    #[serde(default)]
    #[schemars(
        description = "Maximum compact SearchResponse JSON payload in UTF-8 bytes; excludes JSON-RPC framing",
        default = "default_max_total_schema",
        range(min = 512, max = 10000000)
    )]
    pub max_total: Option<usize>,
    #[serde(default)]
    #[schemars(
        description = "Default false searches only main JSONL files. True also includes <session>/subagents, \
            <session>/remote-agents, and <session>/subagents/workflows/<run>/agent-<id>.jsonl. Workflow journal \
            files are excluded. sessions matches each file's own ID; a parent ID does not include its children.",
        default = "default_subagents_schema"
    )]
    pub subagents: Option<bool>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ScanMetadataToolParams {
    pub scan_id: String,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    #[schemars(range(min = 1, max = 10000))]
    pub limit: Option<usize>,
    #[serde(default)]
    #[schemars(range(min = 512, max = 10000000))]
    pub max_total: Option<usize>,
    /// 释放扫描状态，终止尚未完成的读取；不删除用户导出
    #[serde(default)]
    pub release: Option<bool>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct GetToolParams {
    pub r#ref: String,
    /// 原样使用 search 或 scan metadata 返回的 source，精确选择同名会话来源；只允许当前历史目录内的已识别布局
    #[serde(default)]
    pub source: Option<String>,
    /// content（默认）、tool_input、tool_result 或 record；record 返回整条原 JSON 对象的规范化脱敏文本，包括内部记录
    #[serde(default)]
    pub view: Option<String>,
    /// 仅工具视图使用原始 message.content 数组下标；多个工具块时必须指定，record 不接受 block
    #[serde(default)]
    pub block: Option<usize>,
    /// 原始视图的 Unicode 字符半开范围，使用 start-end，例如 0-100000，end 为排他端点
    #[serde(default)]
    pub range: Option<String>,
    /// 导出事务 bundle；cwd: 以 MCP 服务进程的工作目录为基准；相对路径默认 tmp:；绝对路径仅允许服务进程工作目录或受控临时会话根内，使用返回的实际 output 路径
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub overwrite: Option<bool>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    #[schemars(with = "Option<RedactionSchema>")]
    pub redaction: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ContextToolParams {
    pub r#ref: String,
    /// 原样使用 search 或 scan metadata 返回的 source，精确选择同名会话来源；只允许当前历史目录内的已识别布局
    #[serde(default)]
    pub source: Option<String>,
    /// 锚点前匹配 types、subtypes、pattern 的消息数；选定跨度内全部消息（含被过滤的消息）计入 2,000 条上限
    #[serde(default)]
    pub before: Option<usize>,
    /// 锚点后匹配 types、subtypes、pattern 的消息数；选定跨度内全部消息（含被过滤的消息）计入 2,000 条上限
    #[serde(default)]
    pub after: Option<usize>,
    #[serde(default)]
    pub until_type: Option<String>,
    /// 截止到另一个 ref（session:line），从 anchor 到该 ref（含）
    #[serde(default)]
    pub until_ref: Option<String>,
    /// `forward` or `backward`; applies only to until_type.
    #[serde(default)]
    pub direction: Option<String>,
    /// 逗号分隔的消息类型：assistant、user、summary、system、other；会话标题通过 history_sessions.title 读取
    #[serde(default)]
    pub types: Option<String>,
    /// 逗号分隔的消息子类型：human、tool_result、meta、text、tool_use、thinking、empty、summary、system、other；human 仅表示 user 形态记录，作者身份未验证
    #[serde(default)]
    pub subtypes: Option<String>,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub regex: Option<bool>,
    #[serde(default)]
    pub case_sensitive: Option<bool>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    #[schemars(range(min = 1, max = 1000000))]
    pub max_content: Option<usize>,
    #[serde(default)]
    #[schemars(
        description = "Maximum complete compact response JSON bytes, including metadata",
        range(min = 512, max = 10000000)
    )]
    pub max_total: Option<usize>,
    /// 导出到文件；tmp: 写入受控临时目录，cwd: 以 MCP 服务进程的工作目录为基准
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub overwrite: Option<bool>,
    #[serde(default)]
    #[schemars(with = "Option<RedactionSchema>")]
    pub redaction: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct TraceToolParams {
    pub r#ref: String,
    /// 原样使用 search 或 scan metadata 返回的 source，精确选择同名会话来源；只允许当前历史目录内的已识别布局
    #[serde(default)]
    pub source: Option<String>,
    /// 锚点前匹配 types、subtypes、pattern 的消息数；选定跨度内全部消息（含被过滤的消息）计入 2,000 条上限
    #[serde(default)]
    pub before: Option<usize>,
    /// 锚点后匹配 types、subtypes、pattern 的消息数；选定跨度内全部消息（含被过滤的消息）计入 2,000 条上限
    #[serde(default)]
    pub after: Option<usize>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    #[schemars(range(min = 1, max = 1000000))]
    pub max_content: Option<usize>,
    #[serde(default)]
    #[schemars(
        description = "Maximum complete compact response JSON bytes, including tool_calls and metadata",
        range(min = 512, max = 10000000)
    )]
    pub max_total: Option<usize>,
    /// 逗号分隔的消息类型：assistant、user、summary、system、other；会话标题通过 history_sessions.title 读取
    #[serde(default)]
    pub types: Option<String>,
    /// 逗号分隔的消息子类型：human、tool_result、meta、text、tool_use、thinking、empty、summary、system、other；human 仅表示 user 形态记录，作者身份未验证
    #[serde(default)]
    pub subtypes: Option<String>,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub regex: Option<bool>,
    #[serde(default)]
    pub case_sensitive: Option<bool>,
    #[serde(default)]
    pub servers: Option<String>,
    #[serde(default)]
    pub tools: Option<String>,
    #[serde(default)]
    pub until_type: Option<String>,
    #[serde(default)]
    pub until_ref: Option<String>,
    /// `forward` or `backward`; applies only to until_type.
    #[serde(default)]
    pub direction: Option<String>,
    /// 导出到文件；tmp: 写入受控临时目录，cwd: 以 MCP 服务进程的工作目录为基准
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub overwrite: Option<bool>,
    #[serde(default)]
    #[schemars(with = "Option<RedactionSchema>")]
    pub redaction: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema, Default)]
pub struct ProjectsToolParams {}

#[derive(Debug, Deserialize, schemars::JsonSchema, Default)]
pub struct SessionsToolParams {
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    #[schemars(with = "Option<RedactionSchema>")]
    pub redaction: Option<String>,
}

#[derive(Clone)]
pub struct McpHistoryService {
    config: Config,
    scans: crate::stream_scan::ScanStore,
    #[allow(dead_code)]
    tool_router: ToolRouter<Self>,
}

fn pretty_error(error: ErrorResponse) -> String {
    serde_json::to_string_pretty(&error)
        .unwrap_or_else(|failure| format!("history error {} (error serialization failed: {failure})", error.error))
}

fn ok_text(text: String) -> Result<CallToolResult, McpError> {
    Ok(CallToolResult::success(vec![ContentBlock::text(text)]))
}

fn error_text(text: String) -> Result<CallToolResult, McpError> {
    Ok(CallToolResult::error(vec![ContentBlock::text(text)]))
}

fn tool_text_result(result: Result<impl serde::Serialize, ErrorResponse>) -> Result<CallToolResult, McpError> {
    serialized_tool_text_result(result, true, std::convert::identity)
}

fn compact_tool_text_result(result: Result<impl serde::Serialize, ErrorResponse>) -> Result<CallToolResult, McpError> {
    serialized_tool_text_result(result, false, std::convert::identity)
}

fn scan_after_search_deadline(
    mut error: ErrorResponse,
    params: &SearchParams,
    mut filters: serde_json::Value,
) -> ErrorResponse {
    if error.error != "deadline_exceeded" {
        return error;
    }
    if params.slice.is_some()
        || params.offset != 0
        || params.limit == Some(0)
        || params.bounded_lines
        || params.output.is_some()
        || params.dry_run
        || !params.ignored_keys.is_empty()
    {
        error.message = "历史读取超过执行时间；请保留查询模式，按 project、sessions 或 source 缩小来源".to_string();
        return error;
    }
    if params.use_regex {
        filters["regex"] = serde_json::json!(true);
    }
    if let Some(since) = params.since {
        filters["since"] = serde_json::json!(since.to_rfc3339());
    }
    if let Some(until) = params.until {
        filters["until"] = serde_json::json!(until.query_value());
    }
    filters["mode"] = serde_json::json!("scan");
    filters["structured"] = serde_json::json!(params.structured.as_deref().unwrap_or("full"));
    filters["max_total"] = serde_json::json!(params.max_total);
    if let Some(limit) = params.limit.filter(|&limit| limit <= 10_000) {
        filters["limit"] = serde_json::json!(limit);
    }
    let original = error.available.clone();
    error.details_mut().insert("scan_query".to_string(), filters);
    error.details_mut().insert(
        "scan_order".to_string(),
        serde_json::json!("physical_record_order_without_global_uuid_deduplication"),
    );
    if !serde_json::to_vec_pretty(&error).is_ok_and(|encoded| encoded.len() <= params.max_total.min(1024 * 1024)) {
        error.available = original;
    }
    error
}

fn serialized_tool_text_result(
    result: Result<impl serde::Serialize, ErrorResponse>,
    pretty: bool,
    map_error: impl FnOnce(ErrorResponse) -> ErrorResponse,
) -> Result<CallToolResult, McpError> {
    let value = match result {
        Ok(value) => value,
        Err(error) => return error_text(pretty_error(map_error(error))),
    };
    let mut bytes = Vec::new();
    match crate::record_reader::serialize_json(&mut bytes, &value, pretty) {
        Ok(_) => ok_text(String::from_utf8(bytes).expect("JSON is UTF-8")),
        Err(error) if matches!(error.error.as_str(), "cancelled" | "deadline_exceeded") => {
            error_text(pretty_error(map_error(error)))
        }
        Err(error) => Err(McpError::internal_error(
            format!("history response serialization failed: {}", error.message),
            None,
        )),
    }
}

impl McpHistoryService {
    pub fn new() -> Self {
        Self {
            config: Config::from_env(),
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: Self::tool_router(),
        }
    }
}

#[tool_router]
impl McpHistoryService {
    #[tool(description = "Search Claude Code history. `human` means user-shaped; it does not verify human authorship.")]
    async fn history_search(
        &self,
        Parameters(p): Parameters<SearchToolParams>,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResult, McpError> {
        let cfg = self.config.clone();
        let mode = p.mode.as_deref().unwrap_or("normal");
        if mode != "normal" && mode != "scan" && mode != "sources" {
            return error_text(pretty_error(crate::utils::invalid_arguments(
                "mode 仅支持 normal、scan 或 sources",
            )));
        }
        if mode == "normal" && (p.cursor.is_some() || p.scan_bytes.is_some() || p.scan_ms.is_some()) {
            return error_text(pretty_error(crate::utils::invalid_arguments(
                "cursor、scan_bytes、scan_ms 需要 mode=scan",
            )));
        }
        let scanning = mode == "scan";
        let sourcing = mode == "sources";
        if !sourcing && p.sources_only.is_some() {
            return error_text(pretty_error(crate::utils::invalid_arguments(
                "sources_only 需要 mode=sources",
            )));
        }
        if !sourcing && p.release.unwrap_or(false) {
            return error_text(pretty_error(crate::utils::invalid_arguments(
                "release 需要 mode=sources",
            )));
        }
        let mut explicit_filters =
            serde_json::to_value(&p).map_err(|error| McpError::internal_error(error.to_string(), None))?;
        explicit_filters
            .as_object_mut()
            .expect("SearchToolParams object")
            .retain(|key, value| {
                !value.is_null()
                    && ![
                        "mode",
                        "cursor",
                        "scan_bytes",
                        "scan_ms",
                        "limit",
                        "max_total",
                        "release",
                    ]
                    .contains(&key.as_str())
            });

        let projects: Vec<String> = split_csv_param(p.project.as_deref());
        let sessions: Vec<String> = split_csv_param(p.sessions.as_deref());
        let types: Vec<String> = split_csv_param(Some(p.types.as_deref().unwrap_or("assistant,user,summary")));
        let subtypes: Vec<String> = split_csv_param(p.subtypes.as_deref());
        let servers: Vec<String> = split_csv_param(p.servers.as_deref());
        let tools: Vec<String> = split_csv_param(p.tools.as_deref());
        let ignored_keys = p.extra.keys().cloned().collect::<Vec<_>>();
        let lines = match parse_optional_line_ranges_param(p.lines.as_deref()) {
            Ok(lines) => lines,
            Err(e) => return error_text(pretty_error(e)),
        };
        let (since, until) = match parse_time_bounds(p.since.as_deref(), p.until.as_deref()) {
            Ok(bounds) => bounds,
            Err(e) => return error_text(pretty_error(e)),
        };
        let slice = match parse_optional_message_slice_param(p.slice.as_deref()) {
            Ok(slice) => slice,
            Err(e) => return error_text(pretty_error(e)),
        };
        let redaction = match parse_optional_redaction_mode_param(p.redaction.as_deref()) {
            Ok(redaction) => redaction,
            Err(e) => return error_text(pretty_error(e)),
        };

        let params = SearchParams {
            pattern: p.pattern.unwrap_or_default(),
            projects,
            all_projects: p.all.unwrap_or(false),
            sessions,
            source: p.source,
            sources: p.sources.unwrap_or_default(),
            sources_only: p.sources_only.unwrap_or(false),
            output_content: p.output_content.unwrap_or_else(|| "preview".to_string()),
            since,
            until,
            types,
            subtypes,
            servers,
            tools,
            lines,
            bounded_lines: p.bounded_lines.unwrap_or(false),
            use_regex: p.regex.unwrap_or(false),
            case_sensitive: p.case_sensitive.unwrap_or(false),
            offset: p.offset.unwrap_or(0),
            limit: p.limit,
            slice,
            max_content: p.max_content.unwrap_or(DEFAULT_MAX_CONTENT),
            max_content_tool_result: p.max_content_tool_result.unwrap_or(DEFAULT_MAX_CONTENT_TOOL_RESULT),
            max_total: p.max_total.unwrap_or(DEFAULT_MAX_TOTAL),
            summary: p.summary.unwrap_or(false),
            aggregate: p.aggregate.unwrap_or(false),
            failed_tool_results: p.failed_tool_results.unwrap_or(false) || p.failed_tools_only.unwrap_or(false),
            tool_payload_errors: p.tool_payload_errors.unwrap_or(false),
            dry_run: p.dry_run.unwrap_or(false),
            redaction,
            ignored_keys,
            warnings: Vec::new(),
            output: p.output,
            overwrite: p.overwrite.unwrap_or(false),
            output_format: p.output_format,
            export_snapshot: p.export_snapshot,
            subagents: p.subagents.unwrap_or(false),
            structured: p.structured,
        };
        let cancelled = context.ct.clone();
        if sourcing {
            if p.scan_bytes.is_some() || p.scan_ms.is_some() {
                return error_text(pretty_error(crate::utils::invalid_arguments(
                    "sources 枚举不使用正文 scan 预算",
                )));
            }
            let scans = self.scans.clone();
            let request = crate::stream_scan::SourcesRequest {
                params,
                cursor: p.cursor,
                release: p.release.unwrap_or(false),
                explicit_filters,
            };
            return run_history_work(
                context,
                move || scans.sources(&cfg, request),
                |result| match result {
                    Ok(text) => ok_text(text),
                    Err(error) => error_text(pretty_error(error)),
                },
            )
            .await;
        }
        if scanning {
            let scans = self.scans.clone();
            let request = crate::stream_scan::ScanRequest {
                params,
                cursor: p.cursor,
                scan_bytes: p.scan_bytes,
                scan_ms: p.scan_ms,
                explicit_filters,
            };
            let signal = std::sync::Arc::new(move || cancelled.is_cancelled());
            let control_signal = signal.clone();
            let control =
                crate::record_reader::WorkControl::new(move || control_signal(), std::time::Duration::from_secs(120));
            let result = tokio::task::spawn_blocking(move || control.run(|| scans.search(&cfg, request, signal)))
                .await
                .map_err(|error| McpError::internal_error(format!("join error: {error}"), None))?;
            return match result {
                Ok(text) => ok_text(text),
                Err(error) => error_text(pretty_error(error)),
            };
        }
        let recovery = params.clone();
        run_history_work(
            context,
            move || search(&cfg, params),
            move |result| {
                serialized_tool_text_result(result, false, |error| {
                    scan_after_search_deadline(error, &recovery, explicit_filters)
                })
            },
        )
        .await
    }

    #[tool(
        description = "Page through a completed scan's frozen file coverage, effective filters, exact summary \
            buckets, warnings and attribution refs. Follow next_query until has_more=false, then release=true. \
            Does not delete exports."
    )]
    async fn history_scan_metadata(
        &self,
        Parameters(p): Parameters<ScanMetadataToolParams>,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResult, McpError> {
        let scans = self.scans.clone();
        let request = crate::stream_scan::MetadataRequest {
            scan_id: p.scan_id,
            cursor: p.cursor,
            limit: p.limit.unwrap_or(100),
            max_total: p.max_total.unwrap_or(DEFAULT_MAX_TOTAL),
            release: p.release.unwrap_or(false),
        };
        run_history_work(
            context,
            move || scans.metadata(request),
            |result| match result {
                Ok(text) => ok_text(text),
                Err(error) => error_text(pretty_error(error)),
            },
        )
        .await
    }

    #[tool(
        description = "Get message text or a selected tool input/result by ref. range uses original Unicode \
            character offsets before redaction; oversized records are indexed without loading their whole JSON \
            value. output exports a complete transactional bundle."
    )]
    async fn history_get(
        &self,
        Parameters(p): Parameters<GetToolParams>,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResult, McpError> {
        let cfg = self.config.clone();
        let range = match parse_optional_range_param(p.range.as_deref()) {
            Ok(range) => range,
            Err(e) => return error_text(pretty_error(e)),
        };
        let redaction = match parse_optional_redaction_mode_param(p.redaction.as_deref()) {
            Ok(redaction) => redaction,
            Err(e) => return error_text(pretty_error(e)),
        };
        let params = GetParams {
            r#ref: p.r#ref,
            range,
            output: p.output,
            overwrite: p.overwrite.unwrap_or(false),
            project: p.project,
            source: p.source,
            redaction,
            view: p.view,
            block: p.block,
        };
        run_history_work(context, move || get(&cfg, params), tool_text_result).await
    }

    #[tool(
        description = "Get surrounding messages using before/after, until_type, or until_ref. Local queries \
            support large sessions; the selected span is limited to 2,000 messages and 32 MiB, including hidden \
            messages. Diagnostics cover the scanned prefix only."
    )]
    async fn history_context(
        &self,
        Parameters(p): Parameters<ContextToolParams>,
        request: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResult, McpError> {
        let cfg = self.config.clone();
        let types: Vec<String> = split_csv_param(p.types.as_deref());
        let subtypes: Vec<String> = split_csv_param(p.subtypes.as_deref());
        let redaction = match parse_optional_redaction_mode_param(p.redaction.as_deref()) {
            Ok(redaction) => redaction,
            Err(e) => return error_text(pretty_error(e)),
        };
        let params = ContextParams {
            r#ref: p.r#ref,
            before: p.before,
            after: p.after,
            until_type: p.until_type,
            until_ref: p.until_ref,
            direction: p.direction.unwrap_or_else(|| "forward".to_string()),
            project: p.project,
            source: p.source,
            types,
            subtypes,
            max_content: p.max_content.unwrap_or(4000),
            max_total: p.max_total.unwrap_or(40000),
            pattern: p.pattern,
            regex: p.regex.unwrap_or(false),
            case_sensitive: p.case_sensitive.unwrap_or(false),
            output: p.output,
            overwrite: p.overwrite.unwrap_or(false),
            redaction,
        };
        run_history_work(request, move || context(&cfg, params), compact_tool_text_result).await
    }

    #[tool(
        description = "Trace nearby messages and tool call/result pairs. Choose one range mode. Local queries \
            support large sessions; the selected span is limited to 2,000 messages and 32 MiB, including hidden \
            messages. Diagnostics cover the scanned prefix only."
    )]
    async fn history_trace(
        &self,
        Parameters(p): Parameters<TraceToolParams>,
        request: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResult, McpError> {
        let cfg = self.config.clone();
        let redaction = match parse_optional_redaction_mode_param(p.redaction.as_deref()) {
            Ok(redaction) => redaction,
            Err(e) => return error_text(pretty_error(e)),
        };
        let params = TraceParams {
            r#ref: p.r#ref,
            before: p.before,
            after: p.after,
            project: p.project,
            source: p.source,
            max_content: p.max_content.unwrap_or(4000),
            max_total: p.max_total.unwrap_or(40000),
            types: split_csv_param(p.types.as_deref()),
            subtypes: split_csv_param(p.subtypes.as_deref()),
            pattern: p.pattern,
            regex: p.regex.unwrap_or(false),
            case_sensitive: p.case_sensitive.unwrap_or(false),
            servers: split_csv_param(p.servers.as_deref()),
            tools: split_csv_param(p.tools.as_deref()),
            until_type: p.until_type,
            until_ref: p.until_ref,
            direction: p.direction.unwrap_or_else(|| "forward".to_string()),
            output: p.output,
            overwrite: p.overwrite.unwrap_or(false),
            redaction,
        };
        run_history_work(request, move || trace(&cfg, params), compact_tool_text_result).await
    }

    #[tool(description = "Get the running server build identity")]
    async fn history_build_info(&self, _: Parameters<ProjectsToolParams>) -> Result<CallToolResult, McpError> {
        tool_text_result(Ok::<_, ErrorResponse>(BuildIdentity::current()))
    }

    #[tool(description = "List all projects with conversation history")]
    async fn history_projects(
        &self,
        _: Parameters<ProjectsToolParams>,
        request: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResult, McpError> {
        let cfg = self.config.clone();
        run_history_work(request, move || list_projects(&cfg), tool_text_result).await
    }

    #[tool(description = "List project sessions with UUIDs and optional custom titles. \
            Titles and topics are redacted before preview; redaction defaults to auto.")]
    async fn history_sessions(
        &self,
        Parameters(p): Parameters<SessionsToolParams>,
        request: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResult, McpError> {
        let cfg = self.config.clone();
        let project = p.project.clone();
        let redaction = match parse_optional_redaction_mode_param(p.redaction.as_deref()) {
            Ok(redaction) => redaction,
            Err(e) => return error_text(pretty_error(e)),
        };
        run_history_work(
            request,
            move || list_sessions(&cfg, project.as_deref(), redaction),
            tool_text_result,
        )
        .await
    }
}

const STDIO_PROTOCOL_VERSION: ProtocolVersion = ProtocolVersion::V_2025_11_25;

#[tool_handler]
impl ServerHandler for McpHistoryService {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_protocol_version(STDIO_PROTOCOL_VERSION)
            .with_server_info(Implementation::new("mcp-claude-history", env!("CARGO_PKG_VERSION")))
            .with_instructions("MCP server for searching Claude Code conversation history")
    }

    fn supported_protocol_versions(&self) -> Cow<'static, [ProtocolVersion]> {
        Cow::Borrowed(ProtocolVersion::known_up_to(&STDIO_PROTOCOL_VERSION))
    }
}

/// rmcp 路径启动入口（替代 mcp.rs 的 run_mcp_server）
pub async fn run_mcp_server_rmcp() -> anyhow::Result<()> {
    crate::get::cleanup_expired_temp_sessions();
    let service = McpHistoryService::new().serve(rmcp::transport::stdio()).await?;
    service.waiting().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stdio_preserves_initialize_negotiation() {
        let service = McpHistoryService::new();
        let supported = service.supported_protocol_versions();
        assert!(!supported.contains(&ProtocolVersion::V_2026_07_28));
        for (requested, expected) in [
            (ProtocolVersion::V_2024_11_05, "2024-11-05"),
            (ProtocolVersion::V_2025_11_25, "2025-11-25"),
            (ProtocolVersion::V_2026_07_28, "2025-11-25"),
        ] {
            let request = InitializeRequestParams::new(ClientCapabilities::default(), Implementation::new("test", "1"))
                .with_protocol_version(requested);
            let negotiated = service.negotiate_initialize(&request).unwrap();
            assert_eq!(negotiated.protocol_version.as_str(), expected);
        }
    }

    async fn test_context() -> rmcp::service::RequestContext<rmcp::RoleServer> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        let (client, server) = tokio::io::duplex(65536);
        let serving = tokio::spawn(async move { McpHistoryService::new().serve(server).await });
        let mut client = tokio::io::BufReader::new(client);
        client
            .get_mut()
            .write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\
            \"params\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{},\
            \"clientInfo\":{\"name\":\"test\",\"version\":\"1\"}}}\n",
            )
            .await
            .unwrap();
        let mut response = String::new();
        client.read_line(&mut response).await.unwrap();
        client
            .get_mut()
            .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
            .await
            .unwrap();
        let running = serving.await.unwrap().unwrap();
        let context = rmcp::service::RequestContext::new(RequestId::Number(0), running.peer().clone());
        running.cancel().await.unwrap();
        context
    }

    #[tokio::test]
    async fn history_search_export_continuation_rejects_changed_range_content_and_missing_exact_source() {
        use std::fs;
        use std::io::Write;
        let root = std::env::temp_dir().join(format!("history-export-mcp-{}", std::process::id()));
        fs::create_dir_all(root.join("project")).unwrap();
        let root = root.canonicalize().unwrap();
        let source = root.join("project/session.jsonl");
        let fill = |suffix: char| {
            let mut file = fs::File::create(&source).unwrap();
            let payload = "x".repeat(6 * 1024 * 1024);
            for (uuid, day) in [("middle", 2), ("early", 1), ("late", 3)] {
                let row = serde_json::json!({"uuid":uuid,"type":"user","timestamp":format!("2026-01-0{day}T00:00:00Z"),
                    "message":{"content":format!("{payload}{suffix}")}});
                serde_json::to_writer(&mut file, &row).unwrap();
                writeln!(file).unwrap();
            }
            file
        };
        drop(fill('A'));
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        let call = async |query: serde_json::Value| {
            let wrapped = service
                .history_search(Parameters(serde_json::from_value(query).unwrap()), test_context().await)
                .await
                .unwrap();
            let wrapped = serde_json::to_value(wrapped).unwrap();
            let reply: serde_json::Value =
                serde_json::from_str(wrapped["content"][0]["text"].as_str().unwrap()).unwrap();
            (wrapped["isError"] == true, reply)
        };
        let first = serde_json::json!({"source":source,"slice":"[0:3]","output":"tmp:review-mcp-first",
            "output_content":"full","redaction":"off"});
        let (error, response) = call(first.clone()).await;
        assert!(!error, "{response}");
        let mut next = response["next_query"].clone();
        assert_eq!(next["slice"], "[2:3]");
        assert_eq!(next["source"], source.to_str().unwrap());
        let first_path = std::path::Path::new(response["output"]["results"].as_str().unwrap());
        let first_contents = fs::read_to_string(first_path).unwrap();
        let uuids: Vec<_> = first_contents
            .lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()["uuid"].clone())
            .collect();
        assert_eq!(uuids, ["early", "middle"]);

        next["output"] = serde_json::json!("tmp:review-mcp-resume");
        let (error, resumed) = call(next.clone()).await;
        assert!(!error, "{resumed}");
        let remaining_path = std::path::Path::new(resumed["output"]["results"].as_str().unwrap());
        let remaining: serde_json::Value = serde_json::from_slice(&fs::read(remaining_path).unwrap()).unwrap();
        assert_eq!(remaining["uuid"], "late");
        assert_eq!(resumed["has_more"], false);

        for slice in ["[1:3]", "[2:2]"] {
            let mut shifted = next.clone();
            shifted["slice"] = serde_json::json!(slice);
            let (error, response) = call(shifted).await;
            assert!(error);
            assert_eq!(response["error"], "source_changed");
        }
        let original_metadata = fs::metadata(&source).unwrap();
        fill('B')
            .set_times(fs::FileTimes::new().set_modified(original_metadata.modified().unwrap()))
            .unwrap();
        assert_eq!(fs::metadata(&source).unwrap().len(), original_metadata.len());
        let (error, response) = call(next.clone()).await;
        assert!(error);
        assert_eq!(response["error"], "source_changed");

        let mut outside = next.clone();
        outside["source"] = serde_json::json!(root.with_extension("jsonl"));
        let (error, response) = call(outside).await;
        assert!(error);
        assert_eq!(response["error"], "invalid_arguments");
        fs::remove_file(&source).unwrap();
        for (query, expected) in [(next, "source_changed"), (first, "source_unavailable")] {
            let (error, response) = call(query).await;
            assert!(error);
            assert_eq!(response["error"], expected);
        }
        assert_eq!(fs::read_to_string(first_path).unwrap(), first_contents);
        fs::remove_dir_all(remaining_path.parent().unwrap()).unwrap();
        fs::remove_dir_all(first_path.parent().unwrap()).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn all_history_readers_honor_request_cancellation_before_io() {
        let service = McpHistoryService {
            config: Config {
                projects_dir: std::env::temp_dir().join("history-cancel-nonexistent-source"),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        for tool in [
            "search", "scan", "sources", "get", "context", "trace", "metadata", "sessions", "projects",
        ] {
            let request = test_context().await;
            request.ct.cancel();
            let mut params = serde_json::json!({"ref":"session0:1", "project":"project", "before":0, "after":0});
            let result = match tool {
                "search" | "scan" | "sources" => {
                    if tool != "search" {
                        params["mode"] = serde_json::json!(tool);
                    }
                    service
                        .history_search(Parameters(serde_json::from_value(params).unwrap()), request)
                        .await
                }
                "get" => {
                    service
                        .history_get(Parameters(serde_json::from_value(params).unwrap()), request)
                        .await
                }
                "context" => {
                    service
                        .history_context(Parameters(serde_json::from_value(params).unwrap()), request)
                        .await
                }
                "trace" => {
                    service
                        .history_trace(Parameters(serde_json::from_value(params).unwrap()), request)
                        .await
                }
                "metadata" => {
                    service
                        .history_scan_metadata(
                            Parameters(serde_json::from_value(serde_json::json!({"scan_id":"cancelled"})).unwrap()),
                            request,
                        )
                        .await
                }
                "sessions" => {
                    service
                        .history_sessions(Parameters(serde_json::from_value(params).unwrap()), request)
                        .await
                }
                "projects" => {
                    service
                        .history_projects(Parameters(ProjectsToolParams {}), request)
                        .await
                }
                _ => unreachable!(),
            }
            .unwrap();
            let result = serde_json::to_value(result).unwrap();
            assert_eq!(result["isError"], true, "{tool}: {result}");
            let body: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(body["error"], "cancelled", "{tool}: {body}");
        }
    }

    #[tokio::test]
    async fn repair_sources_public_invalid_limits_leave_capacity_available() {
        let root = std::env::temp_dir().join(format!("history-source-limit-{}", std::process::id()));
        let project = root.join("fixture");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("fixture1.jsonl"), "").unwrap();
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        for (params, expected) in [
            (
                serde_json::json!({"mode":"sources", "project":"missing"}),
                "project_not_found",
            ),
            (
                serde_json::json!({"mode":"sources", "project":"fixture", "all":true}),
                "invalid_arguments",
            ),
            (serde_json::json!({"mode":"sources"}), "no_current_project"),
        ] {
            let result = service
                .history_search(
                    Parameters(serde_json::from_value(params).unwrap()),
                    test_context().await,
                )
                .await
                .unwrap();
            let result = serde_json::to_value(result).unwrap();
            assert_eq!(result["isError"], true);
            let body: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(body["error"], expected);
            assert_eq!(body["available"]["details"][0]["id"], "fixture");
        }
        for limit in [129, 129, 129, 129, 129, 1] {
            let params = serde_json::json!({"mode":"sources", "project":"fixture", "sources_only":true, "limit":limit});
            let result = service
                .history_search(
                    Parameters(serde_json::from_value(params).unwrap()),
                    test_context().await,
                )
                .await
                .unwrap();
            let result = serde_json::to_value(result).unwrap();
            let body: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            if limit == 1 {
                assert_ne!(result["isError"], true, "{result}");
                assert_eq!(body["items"].as_array().unwrap().len(), 1);
                assert!(body["items"][0]["modified_at"].is_string());
                assert!(body["scan_query"].is_null());
                assert_eq!(body.to_string().matches("fixture1.jsonl").count(), 1);
                let params = body["release_query"].clone();
                let released = service
                    .history_search(
                        Parameters(serde_json::from_value(params).unwrap()),
                        test_context().await,
                    )
                    .await
                    .unwrap();
                assert_ne!(serde_json::to_value(released).unwrap()["isError"], true);
            } else {
                assert_eq!(body["error"], "invalid_arguments");
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn mh_h03_public_sources_retains_completed_page_on_late_cancellation() {
        let root = std::env::temp_dir().join(format!(
            "history-sources-late-cancel-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let project = root.join("fixture");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("fixture1.jsonl"), "").unwrap();
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        for _ in 0..5 {
            let request = test_context().await;
            let cancelled = request.ct.clone();
            let config = service.config.clone();
            let scans = service.scans.clone();
            let result = run_history_work(
                request,
                move || {
                    let result = scans.sources(
                        &config,
                        crate::stream_scan::SourcesRequest {
                            params: SearchParams {
                                projects: vec!["fixture".into()],
                                ..SearchParams::default()
                            },
                            cursor: None,
                            release: false,
                            explicit_filters: serde_json::json!({}),
                        },
                    );
                    cancelled.cancel();
                    result
                },
                |result| match result {
                    Ok(text) => ok_text(text),
                    Err(error) => error_text(pretty_error(error)),
                },
            )
            .await
            .unwrap();
            let result = serde_json::to_value(result).unwrap();
            assert_ne!(result["isError"], true, "{result}");
            let page: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(page["items"].as_array().unwrap().len(), 1);
            let release = service
                .history_search(
                    Parameters(serde_json::from_value(page["release_query"].clone()).unwrap()),
                    test_context().await,
                )
                .await
                .unwrap();
            assert_ne!(serde_json::to_value(release).unwrap()["isError"], true);
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn repair_h01_h02_public_get_validates_paths_and_redacts_exports() {
        let owner = format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(format!("history-get-repair-{owner}"));
        let project = root.join("fixture");
        std::fs::create_dir_all(&project).unwrap();
        let text = "Authorization: Basic Zml4dHVyZTpwYXNz\nAuthorization: Custom fixture.opaque\nAuthorization: \
            AWS4-HMAC-SHA256 Credential=EXAMPLE\
            ACCESS/20261027/us-east-1/s3/aws4_request, \
            SignedHeaders=host;x-amz-date, \
            Signature=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nAuthorization: AWS \
            EXAMPLE\
            ACCESS:fixture-signature=\nX-Diagnostic: visible";
        std::fs::write(
            project.join("fixture1.jsonl"),
            format!(
                "{}\n{}\n",
                serde_json::json!({
                    "type": "user",
                    "uuid": "fixture",
                    "timestamp": "2026-10-01T00:00:00Z",
                    "message": {
                        "content": text
                    }
                }),
                serde_json::json!({
                    "type": "assistant",
                    "uuid": "fixture-tool",
                    "timestamp": "2026-10-01T00:00:01Z",
                    "message": {
                        "content": [{
                            "type": "tool_use",
                            "id": "fixture-tool-use",
                            "name": "Bash",
                            "input": {"command": text, "note": "visible"}
                        }]
                    }
                })
            ),
        )
        .unwrap();
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        let temp_root = crate::get::resolve_output_dir("tmp:.").unwrap();
        for suffix in ["escape", "escape/body.txt"] {
            let params = serde_json::json!({
                "ref": "fixture1:1",
                "project": "fixture",
                "output": temp_root.join(format!("missing-{owner}/../../{suffix}"))
            });
            let result = service
                .history_get(
                    Parameters(serde_json::from_value(params).unwrap()),
                    test_context().await,
                )
                .await
                .unwrap();
            let result = serde_json::to_value(result).unwrap();
            assert_eq!(result["isError"], true, "{result}");
            let body: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(body["error"], "invalid_output_dir");
        }
        for mode in ["auto", "strict", "off"] {
            for (reference, view) in [
                ("fixture1:1", "content"),
                ("fixture1:1", "record"),
                ("fixture1:2", "content"),
                ("fixture1:2", "record"),
                ("fixture1:2", "tool_input"),
            ] {
                for export in [false, true] {
                    let mut params =
                        serde_json::json!({"ref":reference, "project":"fixture", "view":view, "redaction":mode});
                    if export {
                        params["output"] =
                            serde_json::json!(temp_root.join(format!("missing-{owner}/../get-{owner}/body.txt")));
                    }
                    let result = service
                        .history_get(
                            Parameters(serde_json::from_value(params).unwrap()),
                            test_context().await,
                        )
                        .await
                        .unwrap();
                    let result = serde_json::to_value(result).unwrap();
                    assert_ne!(result["isError"], true, "{result}");
                    let body: serde_json::Value =
                        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
                    let content = if export {
                        std::fs::read_to_string(body["output"]["content"].as_str().unwrap()).unwrap()
                    } else {
                        body["content"].as_str().unwrap().to_string()
                    };
                    assert_eq!(
                        content.contains("Zml4dHVyZTpwYXNz"),
                        mode == "off",
                        "{view} {mode} {content}"
                    );
                    assert_eq!(
                        content.contains("fixture.opaque"),
                        mode == "off",
                        "{view} {mode} {content}"
                    );
                    for secret in [concat!("EXAMPLE", "ACCESS"), "0123456789abcdef", "fixture-signature="] {
                        assert_eq!(
                            content.contains(secret),
                            mode == "off",
                            "{reference} {view} {mode} {content}"
                        );
                    }
                    assert!(content.contains("X-Diagnostic: visible"));
                }
            }
        }
        assert!(!temp_root.join(format!("missing-{owner}")).exists());
        std::fs::remove_dir_all(temp_root.join(format!("get-{owner}"))).unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn repair_h03_published_get_survives_late_cancellation() {
        let root = std::env::temp_dir().join(format!(
            "history-publish-cancel-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let project = root.join("fixture");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(
            project.join("fixture1.jsonl"),
            format!(
                "{}\n",
                serde_json::json!({
                    "type": "user",
                    "uuid": "fixture",
                    "timestamp": "2026-10-01T00:00:00Z",
                    "message": {
                        "content": "published-fixture"
                    }
                })
            ),
        )
        .unwrap();
        let request = test_context().await;
        let cancellation = request.ct.clone();
        let result = run_history_work(
            request,
            move || {
                let response = get(
                    &Config {
                        projects_dir: root.clone(),
                    },
                    GetParams {
                        r#ref: "fixture1:1".into(),
                        project: Some("fixture".into()),
                        source: None,
                        range: None,
                        output: Some(format!(
                            "tmp:publish-cancel-{}/body.txt",
                            root.file_name().unwrap().to_string_lossy()
                        )),
                        overwrite: false,
                        redaction: crate::utils::RedactionMode::Auto,
                        view: None,
                        block: None,
                    },
                );
                cancellation.cancel();
                std::fs::remove_dir_all(root).unwrap();
                response
            },
            tool_text_result,
        )
        .await
        .unwrap();
        let result = serde_json::to_value(result).unwrap();
        assert_ne!(result["isError"], true, "{result}");
        let body: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
        let content = std::path::Path::new(body["output"]["content"].as_str().unwrap());
        assert_eq!(std::fs::read_to_string(content).unwrap(), "published-fixture");
        assert_eq!(body["output"]["complete"], true);
        std::fs::remove_dir_all(content.parent().unwrap()).unwrap();
        let control = crate::record_reader::WorkControl::new(|| true, std::time::Duration::from_secs(1));
        assert_eq!(
            control.run(crate::record_reader::check_work).unwrap_err().error,
            "cancelled"
        );
    }

    #[tokio::test]
    async fn request_cancellation_remains_active_during_response_serialization() {
        struct CancelDuringSerialization {
            cancel: Box<dyn Fn() + Send>,
        }
        impl serde::Serialize for CancelDuringSerialization {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                (self.cancel)();
                serializer.serialize_str(&"x".repeat(65_536))
            }
        }
        for pretty in [false, true] {
            let request = test_context().await;
            let cancellation = request.ct.clone();
            let result = run_history_work(
                request,
                move || {
                    Ok(CancelDuringSerialization {
                        cancel: Box::new(move || cancellation.cancel()),
                    })
                },
                move |result| serialized_tool_text_result(result, pretty, std::convert::identity),
            )
            .await
            .unwrap();
            let result = serde_json::to_value(result).unwrap();
            assert_eq!(result["isError"], true);
            let body: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(body["error"], "cancelled");
        }
    }

    #[tokio::test]
    async fn large_anchor_preserves_window_positions_redaction_and_tool_pairing() {
        use std::fs;
        let owner = format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(format!("history-window-test-{owner}"));
        fs::create_dir(&root).unwrap();
        fs::write(root.join(".owner"), &owner).unwrap();
        let project = root.join("window");
        fs::create_dir(&project).unwrap();
        let source = project.join("window00.jsonl");
        let result_text = format!(
            concat!("前缀😀 Authorization: Bearer {}\n", "visible-after"),
            "x".repeat(crate::utils::MAX_JSONL_LINE_BYTES + 4096)
        );
        let records = [
            serde_json::json!({
                "type": "user",
                "uuid": "before",
                "timestamp": "2026-10-01T00:00:00Z",
                "message": {
                    "content": "before-normal"
                }
            }),
            serde_json::json!({
                "type": "assistant",
                "uuid": "call",
                "timestamp": "2026-10-01T00:00:01Z",
                "message": {
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "large-call",
                            "name": "mcp__fixture__probe",
                            "input": {
                                "note": "call-input"
                            }
                        }
                    ]
                }
            }),
            serde_json::json!({
                "type": "user",
                "uuid": "large-result",
                "timestamp": "2026-10-01T00:00:02Z",
                "message": {
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "large-call",
                            "content": result_text,
                            "is_error": false
                        }
                    ]
                }
            }),
            serde_json::json!({
                "type": "user",
                "uuid": "after",
                "timestamp": "2026-10-01T00:00:03Z",
                "message": {
                    "content": format!("after-normal-{}",
                    "y".repeat(32768))
                }
            }),
        ];
        let mut file = std::io::BufWriter::new(fs::File::create(&source).unwrap());
        use std::io::Write;
        for record in records {
            serde_json::to_writer(&mut file, &record).unwrap();
            file.write_all(b"\n").unwrap();
        }
        file.flush().unwrap();
        drop(file);
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        let params = serde_json::json!({
            "ref": "window00:3",
            "project": "window",
            "source": source,
            "before": 1,
            "after": 1,
            "max_content": 200,
            "redaction": "strict"
        });
        for result in [
            service
                .history_context(
                    Parameters(serde_json::from_value(params.clone()).unwrap()),
                    test_context().await,
                )
                .await
                .unwrap(),
            service
                .history_trace(
                    Parameters(serde_json::from_value(params.clone()).unwrap()),
                    test_context().await,
                )
                .await
                .unwrap(),
        ] {
            let result = serde_json::to_value(result).unwrap();
            assert_ne!(result["isError"], true, "{result}");
            let body: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(
                body["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|message| message["ref"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                ["window00:2", "window00:3", "window00:4"]
            );
            assert!(body["messages"][1]["content"].as_str().unwrap().contains("[redacted]"));
            assert!(!body["messages"][1]["content"].as_str().unwrap().contains("xxx"));
            assert!(
                body["messages"][2]["content"]
                    .as_str()
                    .unwrap()
                    .starts_with("after-normal-")
            );
            assert!(body["warnings"].as_array().is_none_or(Vec::is_empty));
            if let Some(calls) = body["tool_calls"].as_array() {
                assert_eq!(calls.len(), 1);
                assert_eq!(calls[0]["status"], "completed");
                assert_eq!(calls[0]["result_ref"], "window00:3");
                assert!(calls[0]["result_preview"].as_str().unwrap().contains("[redacted]"));
                assert!(!calls[0]["result_preview"].as_str().unwrap().contains("xxx"));
                assert!(body["association_issues"].as_array().is_none_or(Vec::is_empty));
            }
        }
        let filter_source = project.join("filter00.jsonl");
        let filter_records = [
            serde_json::json!({
                "type": "assistant",
                "uuid": "filter-call",
                "timestamp": "2026-10-01T00:00:00Z",
                "message": {
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "filter-call",
                            "name": "mcp__fixture__probe",
                            "input": {}
                        }
                    ]
                }
            }),
            serde_json::json!({
                "type": "user",
                "uuid": "filter-result",
                "timestamp": "2026-10-01T00:00:01Z",
                "message": {
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "filter-call",
                            "content": "fixture"
                        }
                    ]
                }
            }),
        ];
        fs::write(
            &filter_source,
            filter_records
                .iter()
                .map(|record| format!("{record}\n"))
                .collect::<String>(),
        )
        .unwrap();
        for tools in ["probe", "mcp__fixture__probe", "mcp__other__probe"] {
            let mut query = params.clone();
            query["ref"] = serde_json::json!("filter00:2");
            query["source"] = serde_json::json!(filter_source);
            query["after"] = serde_json::json!(0);
            query["tools"] = serde_json::json!(tools);
            let result = service
                .history_trace(Parameters(serde_json::from_value(query).unwrap()), test_context().await)
                .await
                .unwrap();
            let result = serde_json::to_value(result).unwrap();
            assert_ne!(result["isError"], true);
            let body: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(
                body["tool_calls"].as_array().unwrap().len(),
                usize::from(tools != "mcp__other__probe")
            );
        }
        let get_params = serde_json::json!({
            "ref": "window00:3",
            "project": "window",
            "source": source,
            "range": "100-200",
            "redaction": "strict"
        });
        let result = service
            .history_get(
                Parameters(serde_json::from_value(get_params).unwrap()),
                test_context().await,
            )
            .await
            .unwrap();
        let result = serde_json::to_value(result).unwrap();
        assert_ne!(result["isError"], true);
        let body: serde_json::Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(body["content"], "[redacted]");
        assert_eq!(fs::read_to_string(root.join(".owner")).unwrap(), owner);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn source_selects_duplicate_agent_files_across_public_readers() {
        use std::fs;
        let owner = format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(format!("history-source-test-{owner}"));
        fs::create_dir(&root).unwrap();
        fs::write(root.join(".owner"), &owner).unwrap();
        let config = Config {
            projects_dir: root.clone(),
        };
        let service = McpHistoryService {
            config: config.clone(),
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        let sources = [
            "project/parent00.jsonl",
            "project/parent00/subagents/agent-same.jsonl",
            "project/parent00/subagents/workflows/run/agent-same.jsonl",
        ];
        let mut paths = Vec::new();
        for (index, source) in sources.iter().enumerate() {
            let path = root.join(source);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(
                &path,
                format!(
                    "{}\n",
                    serde_json::json!({
                        "type": "assistant",
                        "uuid": format!("source-{index}"),
                        "timestamp": "2026-10-01T00:00:00Z",
                        "message": {
                            "content": [
                                {
                                    "type": "tool_use",
                                    "id": format!("call-{index}"),
                                    "name": "mcp__fixture__source",
                                    "input": {
                                        "note": format!("selected-source-{index}")
                                    }
                                }
                            ]
                        }
                    })
                ),
            )
            .unwrap();
            paths.push(path.canonicalize().unwrap());
        }
        let searched = service
            .history_search(
                Parameters(
                    serde_json::from_value(
                        serde_json::json!({"project":"project", "subagents":true, "structured":"preview"}),
                    )
                    .unwrap(),
                ),
                test_context().await,
            )
            .await
            .unwrap();
        let searched = serde_json::to_value(searched).unwrap();
        assert_ne!(searched["isError"], true);
        let response: serde_json::Value =
            serde_json::from_str(searched["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(response["results"].as_array().unwrap().len(), 3);
        for row in response["results"].as_array().unwrap() {
            let source = row["source"].as_str().unwrap();
            assert!(paths.iter().any(|path| path == std::path::Path::new(source)));
            let pointer = row["tool_input_redacted"]["get"].clone();
            assert_eq!(pointer["source"], source);
            let selected = service
                .history_get(
                    Parameters(serde_json::from_value(pointer).unwrap()),
                    test_context().await,
                )
                .await
                .unwrap();
            let selected = serde_json::to_value(selected).unwrap();
            assert_ne!(selected["isError"], true);
            assert!(
                selected["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("selected-source-")
            );
        }
        let error = crate::get::find_session_file(&config, "agent-same", Some("project"), None).unwrap_err();
        assert_eq!(error.error, "session_ambiguous");
        assert_eq!(error.available.unwrap()["sources"].as_array().unwrap().len(), 2);
        let filter_error = crate::search::search(
            &config,
            crate::search::SearchParams {
                projects: vec!["project".to_string()],
                sessions: vec!["agent-same".to_string()],
                subagents: true,
                ..crate::search::SearchParams::default()
            },
        )
        .unwrap_err();
        assert_eq!(filter_error.error, "session_ambiguous");
        assert!(filter_error.message.contains("available.sources 中的 source"));
        assert_eq!(filter_error.available.unwrap()["sources"].as_array().unwrap().len(), 2);
        for (index, source) in paths.iter().enumerate().skip(1) {
            let params = serde_json::json!({"ref":"agent-same:1", "source":source, "before":0, "after":0});
            for result in [
                service
                    .history_context(
                        Parameters(serde_json::from_value(params.clone()).unwrap()),
                        test_context().await,
                    )
                    .await
                    .unwrap(),
                service
                    .history_trace(
                        Parameters(serde_json::from_value(params).unwrap()),
                        test_context().await,
                    )
                    .await
                    .unwrap(),
            ] {
                let result = serde_json::to_value(result).unwrap();
                assert_ne!(result["isError"], true);
                let body: serde_json::Value =
                    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
                assert_eq!(body["messages"].as_array().unwrap().len(), 1);
                assert!(
                    body["messages"][0]["content"]
                        .as_str()
                        .unwrap()
                        .contains(&format!("selected-source-{index}"))
                );
            }
        }
        for (index, source) in paths.iter().enumerate() {
            let extra = serde_json::json!({
                "type": "user",
                "uuid": format!("extra-{index}"),
                "timestamp": "2026-10-01T00:00:00Z",
                "message": {
                    "content": format!("selected-source-{index} {}",
                    "x".repeat(32768))
                }
            });
            use std::io::Write;
            writeln!(fs::OpenOptions::new().append(true).open(source).unwrap(), "{extra}").unwrap();
            for mode in ["normal", "scan"] {
                let mut query = serde_json::json!({
                    "source": source,
                    "subagents": index > 0,
                    "mode": mode,
                    "limit": 1,
                    "max_content": 100,
                    "max_total": 15000
                });
                if mode == "scan" {
                    query["scan_bytes"] = serde_json::json!(16384);
                }
                let mut refs = Vec::new();
                let last = loop {
                    let result = service
                        .history_search(Parameters(serde_json::from_value(query).unwrap()), test_context().await)
                        .await
                        .unwrap();
                    let result = serde_json::to_value(result).unwrap();
                    assert_ne!(result["isError"], true, "{result}");
                    let body: serde_json::Value =
                        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
                    for row in body["results"].as_array().unwrap() {
                        assert_eq!(row["source"], source.to_str().unwrap());
                        assert!(
                            row["matched_filters"]
                                .as_array()
                                .unwrap()
                                .contains(&serde_json::json!(format!("source={}", source.display())))
                        );
                        refs.push(row["ref"].clone());
                    }
                    let Some(next) = body.get("next_query").filter(|next| !next.is_null()) else {
                        break body;
                    };
                    if mode == "normal" {
                        assert_eq!(body["stats"]["effective_filters"]["source"], source.to_str().unwrap());
                        assert_eq!(next["source"], source.to_str().unwrap());
                    } else if refs.len() == 1 {
                        let mut changed = next.clone();
                        changed["source"] = serde_json::json!(paths[(index + 1) % paths.len()]);
                        let result = service
                            .history_search(
                                Parameters(serde_json::from_value(changed).unwrap()),
                                test_context().await,
                            )
                            .await
                            .unwrap();
                        let result = serde_json::to_value(result).unwrap();
                        assert_eq!(result["isError"], true);
                        let error: serde_json::Value =
                            serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
                        assert_eq!(error["error"], "cursor_filter_mismatch");
                    }
                    query = next.clone();
                };
                assert_eq!(refs.len(), 2);
                assert_ne!(refs[0], refs[1]);
                if mode == "scan" {
                    assert_eq!(last["scan_complete"], true);
                    assert_eq!(last["stats"]["files_total"], 1);
                    let metadata = service
                        .scans
                        .metadata(crate::stream_scan::MetadataRequest {
                            scan_id: last["scan_id"].as_str().unwrap().to_string(),
                            cursor: None,
                            limit: 100,
                            max_total: 15000,
                            release: false,
                        })
                        .unwrap();
                    let metadata: serde_json::Value = serde_json::from_str(&metadata).unwrap();
                    let filters = metadata["items"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|item| item["kind"] == "filters")
                        .unwrap();
                    assert_eq!(filters["value"]["source"], source.to_str().unwrap());
                    service.scans.release(last["scan_id"].as_str().unwrap()).unwrap();
                }
            }
        }
        let unknown = root.join("project/unknown/agent-same.jsonl");
        fs::create_dir_all(unknown.parent().unwrap()).unwrap();
        fs::write(&unknown, b"{}\n").unwrap();
        for (source, project, expected) in [
            ("agent-same.jsonl".to_string(), None, "invalid_arguments"),
            (
                root.parent()
                    .unwrap()
                    .join("agent-same.jsonl")
                    .to_string_lossy()
                    .into_owned(),
                None,
                "invalid_arguments",
            ),
            (
                root.join("project/../agent-same.jsonl").to_string_lossy().into_owned(),
                None,
                "invalid_arguments",
            ),
            (unknown.to_string_lossy().into_owned(), None, "source_not_found"),
            (paths[0].to_string_lossy().into_owned(), None, "source_not_found"),
        ] {
            assert_eq!(
                crate::get::find_session_file(&config, "agent-same", project, Some(&source))
                    .unwrap_err()
                    .error,
                expected
            );
        }
        fs::create_dir(root.join("other-project")).unwrap();
        for (source, project, sessions, subagents, expected) in [
            ("agent-same.jsonl".to_string(), None, None, true, "invalid_arguments"),
            (
                root.parent()
                    .unwrap()
                    .join("agent-same.jsonl")
                    .to_string_lossy()
                    .into_owned(),
                None,
                None,
                true,
                "invalid_arguments",
            ),
            (
                root.join("project/../agent-same.jsonl").to_string_lossy().into_owned(),
                None,
                None,
                true,
                "invalid_arguments",
            ),
            (
                unknown.to_string_lossy().into_owned(),
                None,
                None,
                true,
                "source_not_found",
            ),
            (
                paths[1].to_string_lossy().into_owned(),
                Some("other-project"),
                None,
                true,
                "source_not_found",
            ),
            (
                paths[1].to_string_lossy().into_owned(),
                Some("project"),
                Some("parent00"),
                true,
                "session_not_found",
            ),
            (
                paths[1].to_string_lossy().into_owned(),
                None,
                None,
                false,
                "source_not_found",
            ),
        ] {
            for mode in ["normal", "scan"] {
                let query = serde_json::json!({
                    "mode": mode,
                    "source": source,
                    "project": project,
                    "sessions": sessions,
                    "subagents": subagents
                });
                let result = service
                    .history_search(Parameters(serde_json::from_value(query).unwrap()), test_context().await)
                    .await
                    .unwrap();
                let result = serde_json::to_value(result).unwrap();
                assert_eq!(result["isError"], true, "{result}");
                let error: serde_json::Value =
                    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
                assert_eq!(error["error"], expected);
                if let Some(scan_id) = error["available"]["scan_id"].as_str() {
                    service.scans.release(scan_id).unwrap();
                }
            }
        }
        assert_eq!(
            crate::get::find_session_file(&config, "agent-same", Some("other-project"), paths[1].to_str())
                .unwrap_err()
                .error,
            "source_not_found"
        );
        #[cfg(unix)]
        {
            let link = paths[1].with_file_name("agent-linked.jsonl");
            std::os::unix::fs::symlink(&paths[1], &link).unwrap();
            assert_eq!(
                crate::get::find_session_file(&config, "agent-linked", Some("project"), link.to_str())
                    .unwrap_err()
                    .error,
                "source_unavailable"
            );
            for mode in ["normal", "scan"] {
                let result = service
                    .history_search(
                        Parameters(
                            serde_json::from_value(serde_json::json!({"mode":mode, "source":link, "subagents":true}))
                                .unwrap(),
                        ),
                        test_context().await,
                    )
                    .await
                    .unwrap();
                let result = serde_json::to_value(result).unwrap();
                assert_eq!(result["isError"], true);
                let error: serde_json::Value =
                    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
                assert_eq!(error["error"], "source_unavailable");
                if let Some(scan_id) = error["available"]["scan_id"].as_str() {
                    service.scans.release(scan_id).unwrap();
                }
            }
        }
        for schema in [
            schemars::schema_for!(SearchToolParams),
            schemars::schema_for!(GetToolParams),
            schemars::schema_for!(ContextToolParams),
            schemars::schema_for!(TraceToolParams),
        ] {
            let schema = serde_json::to_value(schema).unwrap();
            assert!(
                schema["properties"]["source"]["description"]
                    .as_str()
                    .unwrap()
                    .contains("source")
            );
        }
        assert_eq!(fs::read_to_string(root.join(".owner")).unwrap(), owner);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn subagent_scope_is_explicit_across_public_search_modes() {
        use std::fs;
        let root = std::env::temp_dir().join(format!("mcp-history-scope-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        fs::write(root.join(".owner"), "H-SUBAGENT-SCOPE").unwrap();
        let project = root.join("scope");
        let sessions = [
            ("parent00", "parent00.jsonl"),
            ("agent-local000", "parent00/subagents/agent-local000.jsonl"),
            ("agent-remote00", "parent00/remote-agents/agent-remote00.jsonl"),
        ];
        for (id, path) in sessions {
            let path = project.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(
                path,
                format!(
                    "{}\n",
                    serde_json::json!({
                        "uuid": id,
                        "type": "user",
                        "timestamp": "2026-01-01T00:00:00Z",
                        "message": {
                            "content": format!("scope-needle-{id} {}",
                            "x".repeat(1000))
                        }
                    })
                ),
            )
            .unwrap();
        }
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        for subagents in [None, Some(false), Some(true)] {
            for session in [None, Some("parent00"), Some("agent-local000"), Some("agent-remote00")] {
                let expected = sessions
                    .iter()
                    .map(|(id, _)| *id)
                    .filter(|id| (subagents == Some(true) || *id == "parent00") && session.is_none_or(|s| *id == s))
                    .collect::<Vec<_>>();
                for mode in ["normal", "summary", "aggregate", "dry_run"] {
                    let mut params = serde_json::json!({"project": "scope", "pattern": "scope-needle"});
                    if let Some(subagents) = subagents {
                        params["subagents"] = serde_json::json!(subagents);
                    }
                    if let Some(session) = session {
                        params["sessions"] = serde_json::json!(session);
                    }
                    if mode != "normal" {
                        params[mode] = serde_json::json!(true);
                    }
                    let result = service
                        .history_search(
                            Parameters(serde_json::from_value(params).unwrap()),
                            test_context().await,
                        )
                        .await
                        .unwrap();
                    let wrapper = serde_json::to_value(result).unwrap();
                    let response: serde_json::Value =
                        serde_json::from_str(wrapper["content"][0]["text"].as_str().unwrap()).unwrap();
                    if expected.is_empty() {
                        assert_eq!(wrapper["isError"], true);
                        assert_eq!(response["error"], "session_not_found");
                    } else {
                        assert_ne!(wrapper["isError"], true);
                        assert_eq!(
                            response["stats"]["effective_filters"]["subagents"],
                            subagents == Some(true)
                        );
                        let mut actual = response["stats"]["coverage"]["sessions"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|v| v.as_str().unwrap())
                            .collect::<Vec<_>>();
                        actual.sort_unstable();
                        let mut expected = expected.clone();
                        expected.sort_unstable();
                        assert_eq!(actual, expected);
                    }
                }
            }
        }
        let mut query =
            serde_json::json!({"project": "scope", "pattern": "scope-needle", "subagents": true, "max_total": 3000});
        let mut found = Vec::new();
        let mut pages = 0;
        loop {
            let result = service
                .history_search(Parameters(serde_json::from_value(query).unwrap()), test_context().await)
                .await
                .unwrap();
            let wrapper = serde_json::to_value(result).unwrap();
            assert_ne!(wrapper["isError"], true, "{wrapper}");
            let text = wrapper["content"][0]["text"].as_str().unwrap();
            assert!(text.len() <= 3000);
            let response: serde_json::Value = serde_json::from_str(text).unwrap();
            assert_eq!(response["stats"]["effective_filters"]["subagents"], true);
            found.extend(
                response["results"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|r| r["session"].as_str().unwrap().to_string()),
            );
            pages += 1;
            assert!(pages <= 3);
            let Some(next) = response.get("next_query").filter(|q| !q.is_null()) else {
                break;
            };
            assert_eq!(next["subagents"], true);
            query = next.clone();
        }
        assert!(pages > 1);
        found.sort_unstable();
        assert_eq!(found, ["agent-local000", "agent-remote00", "parent00"]);
        let schema = serde_json::to_value(schemars::schema_for!(SearchToolParams)).unwrap();
        let description = schema["properties"]["subagents"]["description"].as_str().unwrap();
        assert!(description.contains("remote-agents") && description.contains("subagents"));
        assert_eq!(schema["properties"]["subagents"]["default"], false);
        assert_eq!(fs::read_to_string(root.join(".owner")).unwrap(), "H-SUBAGENT-SCOPE");
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn cookie_redaction_covers_public_views_previews_and_exports() {
        use std::{fs, io::Write};
        let root = std::env::temp_dir().join(format!("mcp-history-cookie-{}", std::process::id()));
        let secret = "fixture-session-credential";
        let text = format!("前缀😀\nCookie: theme=\"light\"; sid={secret}\r\nX-Diagnostic: visible");
        let nested = serde_json::json!({"note":text,"keep":"visible"}).to_string();
        for (size, padding) in [("small", 0), ("indexed", crate::utils::MAX_JSONL_LINE_BYTES + 1)] {
            let project = root.join(size);
            fs::create_dir_all(&project).unwrap();
            let mut file = fs::File::create(project.join("cookie00.jsonl")).unwrap();
            for record in [
                serde_json::json!({"uuid":"human","type":"user","timestamp":"2026-01-01T00:00:00Z",
                    "padding":"x".repeat(padding),"message":{"content":text}}),
                serde_json::json!({"uuid":"call","type":"assistant","timestamp":"2026-01-01T00:00:01Z",
                    "padding":"x".repeat(padding),"message":{"content":[{"type":"tool_use","id":"cookie-call",
                    "name":"Bash","input":{"command":nested,"keep":"visible"}}]}}),
                serde_json::json!({"uuid":"result","parentUuid":"call","type":"user",
                    "timestamp":"2026-01-01T00:00:02Z","padding":"x".repeat(padding),
                    "message":{"content":[{"type":"tool_result","tool_use_id":"cookie-call","content":nested}]}}),
            ] {
                writeln!(file, "{record}").unwrap();
            }
            drop(file);
            let service = McpHistoryService {
                config: Config {
                    projects_dir: root.clone(),
                },
                scans: crate::stream_scan::ScanStore::default(),
                tool_router: McpHistoryService::tool_router(),
            };
            for mode in ["auto", "strict", "off"] {
                for tool in [
                    "get",
                    "record",
                    "tool_input",
                    "tool_result",
                    "normal",
                    "scan",
                    "context",
                    "trace",
                ] {
                    for export in [false, true] {
                        if tool == "scan" && export {
                            continue;
                        }
                        let mut query = serde_json::json!({"project":size,"redaction":mode});
                        match tool {
                            "normal" | "scan" => {
                                query["mode"] = serde_json::json!(tool);
                                query["pattern"] = serde_json::json!("Cookie");
                                if tool == "scan" {
                                    query["scan_bytes"] = serde_json::json!(268435456);
                                    query["scan_ms"] = serde_json::json!(10000);
                                }
                            }
                            "context" | "trace" => {
                                query["ref"] = serde_json::json!("cookie00:3");
                                query["before"] = serde_json::json!(2);
                                query["after"] = serde_json::json!(0);
                            }
                            _ => {
                                let line = match tool {
                                    "tool_input" => 2,
                                    "tool_result" => 3,
                                    _ => 1,
                                };
                                query["ref"] = serde_json::json!(format!("cookie00:{line}"));
                                if tool != "get" {
                                    query["view"] = serde_json::json!(tool);
                                }
                                if tool == "record" {
                                    query["range"] = serde_json::json!("0-250");
                                }
                            }
                        }
                        if export {
                            query["output"] = serde_json::json!(format!("tmp:cookie-{size}-{mode}-{tool}"));
                        }
                        let mut rows = 0;
                        let last = loop {
                            let request = test_context().await;
                            let params = query.clone();
                            let result = match tool {
                                "normal" | "scan" => {
                                    service
                                        .history_search(Parameters(serde_json::from_value(params).unwrap()), request)
                                        .await
                                }
                                "context" => {
                                    service
                                        .history_context(Parameters(serde_json::from_value(params).unwrap()), request)
                                        .await
                                }
                                "trace" => {
                                    service
                                        .history_trace(Parameters(serde_json::from_value(params).unwrap()), request)
                                        .await
                                }
                                _ => {
                                    service
                                        .history_get(Parameters(serde_json::from_value(params).unwrap()), request)
                                        .await
                                }
                            }
                            .unwrap();
                            let wrapper = serde_json::to_value(result).unwrap();
                            assert_ne!(wrapper["isError"], true, "{size}/{mode}/{tool}: {wrapper}");
                            let response = wrapper["content"][0]["text"].as_str().unwrap();
                            let payload: serde_json::Value = serde_json::from_str(response).unwrap();
                            let page_rows = payload["results"].as_array().map_or(0, Vec::len);
                            rows += page_rows;
                            if mode != "off" {
                                assert!(!response.contains(secret));
                            }
                            let body = if export {
                                let key = if tool == "normal" { "results" } else { "content" };
                                let body = fs::read_to_string(payload["output"][key].as_str().unwrap()).unwrap();
                                let manifest =
                                    fs::read_to_string(payload["output"]["manifest"].as_str().unwrap()).unwrap();
                                assert!(!manifest.contains(secret));
                                assert!(serde_json::from_str::<serde_json::Value>(&manifest).is_ok());
                                fs::remove_dir_all(
                                    std::path::Path::new(payload["output"][key].as_str().unwrap())
                                        .parent()
                                        .unwrap(),
                                )
                                .unwrap();
                                body
                            } else {
                                response.to_string()
                            };
                            assert_eq!(
                                body.contains(secret),
                                mode == "off" && (tool != "scan" || page_rows > 0),
                                "{size}/{mode}/{tool}/{export}: {body}"
                            );
                            if tool != "scan" || !payload["results"].as_array().unwrap().is_empty() {
                                assert!(body.contains("X-Diagnostic: visible"), "{size}/{mode}/{tool}: {body}");
                            }
                            if tool == "trace" {
                                let preview = payload["tool_calls"][0]["result_preview"].to_string();
                                assert_eq!(preview.contains(secret), mode == "off", "{preview}");
                                assert!(preview.contains("X-Diagnostic: visible"), "{preview}");
                            }
                            if tool == "get" && !export && mode == "off" {
                                assert_eq!(payload["content"], text);
                            }
                            if tool == "scan" && payload["has_more"] == true {
                                query = payload["next_query"].clone();
                            } else {
                                break payload;
                            }
                        };
                        if tool == "scan" {
                            assert_eq!(rows, 3);
                            assert_eq!(last["scan_complete"], true);
                            let result = service
                                .history_scan_metadata(
                                    Parameters(
                                        serde_json::from_value(
                                            serde_json::json!({"scan_id":last["scan_id"],"release":true}),
                                        )
                                        .unwrap(),
                                    ),
                                    test_context().await,
                                )
                                .await
                                .unwrap();
                            assert_ne!(serde_json::to_value(result).unwrap()["isError"], true);
                        }
                    }
                }
                let credential = text[..text.find(secret).unwrap()].chars().count();
                let semicolon = text[..text.find(';').unwrap()].chars().count();
                for (start, end) in [
                    (credential + 3, credential + 8),
                    (semicolon, semicolon + 1),
                    (credential - 2, credential + 4),
                    (credential, credential),
                ] {
                    for export in [false, true] {
                        let mut query = serde_json::json!({
                            "ref":"cookie00:1","project":size,"redaction":mode,"range":format!("{start}-{end}")
                        });
                        if export {
                            query["output"] =
                                serde_json::json!(format!("tmp:cookie-range-{size}-{mode}-{start}-{end}"));
                        }
                        let result = service
                            .history_get(Parameters(serde_json::from_value(query).unwrap()), test_context().await)
                            .await
                            .unwrap();
                        let wrapper = serde_json::to_value(result).unwrap();
                        assert_ne!(wrapper["isError"], true, "{wrapper}");
                        let payload: serde_json::Value =
                            serde_json::from_str(wrapper["content"][0]["text"].as_str().unwrap()).unwrap();
                        let expected = if start == end {
                            String::new()
                        } else if mode == "off" {
                            text.chars().skip(start).take(end - start).collect()
                        } else {
                            "[redacted]".to_string()
                        };
                        let actual = if export {
                            let content = payload["output"]["content"].as_str().unwrap();
                            let actual = fs::read_to_string(content).unwrap();
                            let manifest: serde_json::Value = serde_json::from_slice(
                                &fs::read(payload["output"]["manifest"].as_str().unwrap()).unwrap(),
                            )
                            .unwrap();
                            assert!(!manifest.to_string().contains(secret));
                            assert_eq!(
                                manifest["redaction"]["redacted_count"],
                                usize::from(mode != "off" && start < end)
                            );
                            fs::remove_dir_all(std::path::Path::new(content).parent().unwrap()).unwrap();
                            actual
                        } else {
                            payload["content"].as_str().unwrap().to_string()
                        };
                        assert_eq!(actual, expected, "{size}/{mode}/{start}-{end}/{export}");
                    }
                }
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn scalar_lowercase_queries_match_normal_indexed_and_scan() {
        use std::{fs, io::Write};
        let root = std::env::temp_dir().join(format!("mcp-history-sigma-{}", std::process::id()));
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let text = "前缀😀ΟΣ suffix";
        let mut file = fs::File::create(project.join("sigma000.jsonl")).unwrap();
        for (uuid, padding) in [("normal", 0), ("indexed", crate::utils::MAX_JSONL_LINE_BYTES + 1)] {
            writeln!(
                file,
                "{}",
                serde_json::json!({"uuid":uuid,"type":"user",
                "timestamp":"2026-01-01T00:00:00Z","padding":"x".repeat(padding),"message":{"content":text}})
            )
            .unwrap();
        }
        drop(file);
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        for mode in ["normal", "scan"] {
            for (pattern, sensitive, expected) in [
                ("ΟΣ", false, 2),
                ("ΟΣ suffix", false, 2),
                ("absent|ΟΣ", false, 2),
                ("ΟΣ !absent", false, 2),
                ("suffix !ΟΣ", false, 0),
                ("!ΟΣ", false, 0),
                ("οσ", false, 2),
                ("ος", false, 0),
                ("ΟΣ", true, 2),
                ("οσ", true, 0),
            ] {
                let parsed = crate::utils::parse_search_pattern(pattern, sensitive);
                let direct = crate::utils::matches_pattern(text, &parsed, sensitive);
                assert_eq!(direct.0, expected > 0);
                if expected > 0 {
                    assert_eq!(direct.1, Some(3));
                }
                let mut query = serde_json::json!({"project":"project","mode":mode,"pattern":pattern,
                    "case_sensitive":sensitive});
                if mode == "scan" {
                    query["scan_bytes"] = serde_json::json!(268435456);
                    query["scan_ms"] = serde_json::json!(10000);
                }
                let mut rows = Vec::new();
                let last = loop {
                    let result = service
                        .history_search(Parameters(serde_json::from_value(query).unwrap()), test_context().await)
                        .await
                        .unwrap();
                    let wrapper = serde_json::to_value(result).unwrap();
                    assert_ne!(wrapper["isError"], true, "{wrapper}");
                    let payload: serde_json::Value =
                        serde_json::from_str(wrapper["content"][0]["text"].as_str().unwrap()).unwrap();
                    rows.extend(payload["results"].as_array().unwrap().iter().cloned());
                    if payload["has_more"] != true {
                        break payload;
                    }
                    query = payload["next_query"].clone();
                };
                assert_eq!(rows.len(), expected, "{mode}/{pattern}/{sensitive}");
                for row in rows {
                    assert_eq!(row["content"], text);
                }
                if mode == "scan" {
                    assert_eq!(last["scan_complete"], true);
                    let result = service
                        .history_scan_metadata(
                            Parameters(
                                serde_json::from_value(serde_json::json!({"scan_id":last["scan_id"],"release":true}))
                                    .unwrap(),
                            ),
                            test_context().await,
                        )
                        .await
                        .unwrap();
                    assert_ne!(serde_json::to_value(result).unwrap()["isError"], true);
                }
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn code_redaction_is_shared_by_search_context_trace_and_exports() {
        use std::fs;
        let root = std::env::temp_dir().join(format!("mcp-history-code-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        fs::write(root.join(".owner"), "H-REDACTION-CODE").unwrap();
        let project = root.join("code");
        fs::create_dir(&project).unwrap();
        let code = "token = text(node, 1)";
        let secret = "fixture_secret_NOT_A_REAL_CREDENTIAL";
        let records = [code.to_string(), format!("token=build(\"{secret}\")")];
        let body = records
            .iter()
            .enumerate()
            .map(|(i, text)| {
                format!(
                    "{}\n",
                    serde_json::json!({
                        "uuid": format!("code-{i}"),
                        "type": "assistant",
                        "timestamp": "2026-01-01T00:00:00Z",
                        "message": {
                            "content": [
                                {
                                    "type": "tool_use",
                                    "id": format!("tool-{i}"),
                                    "name": "Bash",
                                    "input": {
                                        "command": text
                                    }
                                }
                            ]
                        }
                    })
                )
            })
            .collect::<String>();
        fs::write(project.join("code0000.jsonl"), body).unwrap();
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        for mode in ["auto", "strict", "off"] {
            for tool in ["search", "context", "trace"] {
                for export in [false, true] {
                    let mut params = serde_json::json!({"project": "code", "redaction": mode});
                    if tool == "search" {
                        params["pattern"] = serde_json::json!("token");
                    } else {
                        params["ref"] = serde_json::json!("code0000:1");
                        params["before"] = serde_json::json!(0);
                        params["after"] = serde_json::json!(1);
                    }
                    if export {
                        params["output"] =
                            serde_json::json!(format!("tmp:mcp-history-code-{}/{tool}-{mode}", std::process::id()));
                    }
                    let result = match tool {
                        "search" => {
                            service
                                .history_search(
                                    Parameters(serde_json::from_value(params).unwrap()),
                                    test_context().await,
                                )
                                .await
                        }
                        "context" => {
                            service
                                .history_context(
                                    Parameters(serde_json::from_value(params).unwrap()),
                                    test_context().await,
                                )
                                .await
                        }
                        _ => {
                            service
                                .history_trace(
                                    Parameters(serde_json::from_value(params).unwrap()),
                                    test_context().await,
                                )
                                .await
                        }
                    }
                    .unwrap();
                    let wrapper = serde_json::to_value(result).unwrap();
                    assert_ne!(wrapper["isError"], true, "{wrapper}");
                    let response: serde_json::Value =
                        serde_json::from_str(wrapper["content"][0]["text"].as_str().unwrap()).unwrap();
                    let body = if export {
                        let key = if tool == "search" { "results" } else { "content" };
                        fs::read_to_string(response["output"][key].as_str().unwrap()).unwrap()
                    } else {
                        response.to_string()
                    };
                    assert!(body.contains(code), "{tool}/{mode}/{export}: {body}");
                    assert_eq!(body.contains(secret), mode == "off", "{tool}/{mode}/{export}: {body}");
                }
            }
        }
        assert_eq!(fs::read_to_string(root.join(".owner")).unwrap(), "H-REDACTION-CODE");
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn mixed_tool_search_modes_and_continuations_keep_full_names() {
        use std::{fs, io::Write};
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("mcp-history-mixed-public-{}", std::process::id()));
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let mut file = fs::File::create(project.join("mixed-tools-session.jsonl")).unwrap();
        for (idx, name) in [
            "Bash",
            "mcp__mcp-ssh__ssh_exec",
            "mcp__other__ssh_exec",
            "Bash",
            "mcp__mcp-ssh__ssh_exec",
        ]
        .iter()
        .enumerate()
        {
            writeln!(
                file,
                "{}",
                serde_json::json!({
                    "uuid": format!("call-{idx}"),
                    "type": "assistant",
                    "timestamp": "2026-01-01T00:00:00Z",
                    "message": {
                        "content": [
                            {
                                "type": "tool_use",
                                "id": format!("tool-{idx}"),
                                "name": name,
                                "input": {
                                    "command": "fixture-needle"
                                }
                            }
                        ]
                    }
                })
            )
            .unwrap();
        }
        drop(file);
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        let base = serde_json::json!({
            "pattern": "fixture-needle",
            "project": "project",
            "tools": "Bash,mcp__mcp-ssh__ssh_exec"
        });
        let search_params = SearchParams {
            pattern: "fixture-needle".into(),
            projects: vec!["project".into()],
            tools: vec!["Bash".into(), "mcp__mcp-ssh__ssh_exec".into()],
            limit: Some(1),
            ..SearchParams::default()
        };
        let expired = crate::record_reader::WorkControl::new(|| false, std::time::Duration::ZERO);
        let timeout = expired
            .run(|| search(&service.config, search_params.clone()))
            .unwrap_err();
        assert_eq!(timeout.error, "deadline_exceeded");
        for use_regex in [false, true] {
            let pattern = if use_regex {
                r"\bfixture-needle\b"
            } else {
                "fixture-needle"
            };
            let mut filters = base.clone();
            filters["pattern"] = serde_json::json!(pattern);
            let params = SearchParams {
                pattern: pattern.into(),
                use_regex,
                ..search_params.clone()
            };
            let rendered = expired
                .run(|| {
                    serialized_tool_text_result(Ok(0), false, |error| {
                        scan_after_search_deadline(error, &params, filters)
                    })
                })
                .unwrap();
            let rendered = serde_json::to_value(rendered).unwrap();
            assert_eq!(rendered["isError"], true);
            let rendered: serde_json::Value =
                serde_json::from_str(rendered["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(rendered["error"], "deadline_exceeded");
            let recovery = &rendered["available"];
            assert_eq!(
                recovery["scan_order"],
                "physical_record_order_without_global_uuid_deduplication"
            );
            let next = recovery["scan_query"].clone();
            assert_eq!(next["mode"], "scan");
            assert_eq!(next["pattern"], pattern);
            assert_eq!(next["regex"].as_bool().unwrap_or_default(), use_regex);
            assert_eq!(next["tools"], base["tools"]);
            assert_eq!(next["limit"], 1);
            let first = service
                .history_search(Parameters(serde_json::from_value(next).unwrap()), test_context().await)
                .await
                .unwrap();
            let first = serde_json::to_value(first).unwrap();
            assert_ne!(first["isError"], true, "{first}");
            let first: serde_json::Value = serde_json::from_str(first["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(first["results"][0]["tool"], "Bash");
            assert_eq!(first["has_more"], true);
            assert!(first["next_query"]["cursor"].is_string());
            service.scans.release(first["scan_id"].as_str().unwrap()).unwrap();
        }
        let offset = SearchParams {
            offset: 1,
            ..search_params
        };
        assert!(
            scan_after_search_deadline(timeout, &offset, base.clone())
                .available
                .is_none()
        );
        for mode in ["normal", "dry_run", "summary", "aggregate", "output"] {
            let mut params = base.clone();
            if mode == "output" {
                params["output"] = serde_json::json!(root.join("export"));
            } else if mode != "normal" {
                params[mode] = serde_json::json!(true);
            }
            let result = service
                .history_search(
                    Parameters(serde_json::from_value(params).unwrap()),
                    test_context().await,
                )
                .await
                .unwrap();
            let wrapper = serde_json::to_value(result).unwrap();
            assert_ne!(wrapper["isError"], true, "{mode}: {wrapper}");
            let response: serde_json::Value =
                serde_json::from_str(wrapper["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(
                response["stats"]["total_matches"],
                if mode == "dry_run" { 0 } else { 4 },
                "{mode}"
            );
            assert_eq!(
                response["stats"]["effective_filters"]["tools"],
                serde_json::json!(["Bash", "mcp__mcp-ssh__ssh_exec"])
            );
            assert_eq!(response["stats"]["effective_filters"]["servers"], serde_json::json!([]));
            if mode == "output" {
                let content = fs::read_to_string(response["output"]["results"].as_str().unwrap()).unwrap();
                let refs = content
                    .lines()
                    .map(|line| {
                        serde_json::from_str::<serde_json::Value>(line).unwrap()["ref"]
                            .as_str()
                            .unwrap()
                            .to_string()
                    })
                    .collect::<Vec<_>>();
                assert_eq!(refs, ["mixed-to:1", "mixed-to:2", "mixed-to:4", "mixed-to:5"]);
            }
        }
        for mode in ["limit", "budget", "slice"] {
            let mut query = base.clone();
            if mode == "limit" {
                query["limit"] = serde_json::json!(1);
            } else {
                query["max_total"] = serde_json::json!(2000);
            }
            if mode == "slice" {
                query["slice"] = serde_json::json!("[1:4]");
            }
            let mut refs = Vec::new();
            let mut pages = 0;
            loop {
                let result = service
                    .history_search(Parameters(serde_json::from_value(query).unwrap()), test_context().await)
                    .await
                    .unwrap();
                let wrapper = serde_json::to_value(result).unwrap();
                assert_ne!(wrapper["isError"], true, "{mode}: {wrapper}");
                let text = wrapper["content"][0]["text"].as_str().unwrap();
                if mode != "limit" {
                    assert!(text.len() <= 2000);
                }
                let response: serde_json::Value = serde_json::from_str(text).unwrap();
                refs.extend(
                    response["results"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|r| r["ref"].as_str().unwrap().to_string()),
                );
                pages += 1;
                assert!(pages <= 4);
                let Some(next) = response.get("next_query").filter(|q| !q.is_null()) else {
                    break;
                };
                assert_eq!(next["tools"], "Bash,mcp__mcp-ssh__ssh_exec");
                assert!(next.get("servers").is_none());
                query = next.clone();
            }
            assert!(pages > 1, "{mode} must exercise continuation");
            let expected = if mode == "slice" {
                vec!["mixed-to:2", "mixed-to:4", "mixed-to:5"]
            } else {
                vec!["mixed-to:1", "mixed-to:2", "mixed-to:4", "mixed-to:5"]
            };
            assert_eq!(refs, expected, "{mode}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn large_sessions_allow_local_context_and_trace_windows() {
        use std::{fs, io::Write};
        let root = std::env::temp_dir().join(format!("mcp-history-large-window-{}", std::process::id()));
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let mut file = std::io::BufWriter::new(fs::File::create(project.join("large-session.jsonl")).unwrap());
        for line in 1..=100_005 {
            let record = if line % 2 == 1 {
                serde_json::json!({
                    "uuid": format!("call-{line}"),
                    "type": "assistant",
                    "timestamp": "2026-01-01T00:00:00Z",
                    "message": {
                        "content": [
                            {
                                "type": "tool_use",
                                "id": format!("tool-{line}"),
                                "name": "Bash",
                                "input": {
                                    "command": "fixture"
                                }
                            }
                        ]
                    }
                })
            } else {
                serde_json::json!({
                    "uuid": format!("result-{line}"),
                    "type": "user",
                    "timestamp": "2026-01-01T00:00:00Z",
                    "parentUuid": format!("call-{}",
                    line - 1),
                    "message": {
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": format!("tool-{}",
                                line - 1),
                                "content": format!("message-{line} password=fixture_secret")
                            }
                        ]
                    }
                })
            };
            writeln!(file, "{record}").unwrap();
        }
        file.flush().unwrap();
        drop(file);
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        for line in [31_714, 100_002] {
            for tool in ["context", "trace"] {
                let params = serde_json::json!({
                    "ref": format!("large-session:{line}"), "project": "project", "before": 0, "after": 1,
                    "types": "user", "subtypes": "tool_result", "max_content": 1500, "max_total": 3500
                });
                let result = if tool == "context" {
                    service
                        .history_context(
                            Parameters(serde_json::from_value(params).unwrap()),
                            test_context().await,
                        )
                        .await
                } else {
                    service
                        .history_trace(
                            Parameters(serde_json::from_value(params).unwrap()),
                            test_context().await,
                        )
                        .await
                }
                .unwrap();
                let wrapper = serde_json::to_value(result).unwrap();
                assert_ne!(wrapper["isError"], true, "{tool}/{line}: {wrapper}");
                let text = wrapper["content"][0]["text"].as_str().unwrap();
                assert!(text.len() <= 3500);
                assert!(!text.contains("fixture_secret"));
                let response: serde_json::Value = serde_json::from_str(text).unwrap();
                let refs: Vec<_> = response["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|message| message["ref"].as_str().unwrap())
                    .collect();
                assert_eq!(refs, [format!("large-se:{line}"), format!("large-se:{}", line + 2)]);
                assert_eq!(response["messages"][0]["is_anchor"], true);
                if tool == "trace" {
                    assert!(
                        response["tool_calls"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|call| call["status"] == "completed")
                    );
                }
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn public_window_modes_preserve_defaults_filters_and_export_anchor_indices() {
        use std::{fs, io::Write};
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("mcp-history-window-modes-{}", std::process::id()));
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let mut file = fs::File::create(project.join("window-session.jsonl")).unwrap();
        for line in 1..=60 {
            writeln!(
                file,
                "{}",
                serde_json::json!({
                    "uuid": format!("message-{line}"),
                    "type": "user",
                    "timestamp": "2026-01-01T00:00:00Z",
                    "message": {
                        "content": format!("message-{line} password=fixture_secret")
                    }
                })
            )
            .unwrap();
        }
        drop(file);
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        for tool in ["context", "trace"] {
            let cases = [
                (
                    serde_json::json!({}),
                    if tool == "context" { (31, 60) } else { (11, 51) },
                ),
                (
                    serde_json::json!({"before": 0}),
                    if tool == "context" { (31, 31) } else { (31, 51) },
                ),
                (
                    serde_json::json!({"after": 0}),
                    if tool == "context" { (31, 31) } else { (11, 31) },
                ),
                (serde_json::json!({"before": 2, "after": 2}), (29, 33)),
                (serde_json::json!({"until_type": "user"}), (31, 32)),
                (
                    serde_json::json!({"until_type": "user", "direction": "backward"}),
                    (30, 31),
                ),
                (serde_json::json!({"until_type": "system"}), (31, 31)),
                (serde_json::json!({"until_ref": "window-session:29"}), (29, 31)),
                (serde_json::json!({"until_ref": "window-session:33"}), (31, 33)),
                (serde_json::json!({"until_ref": "window-session:31"}), (31, 31)),
                (
                    serde_json::json!({"until_ref": "window-session:29", "types": "assistant"}),
                    (31, 31),
                ),
                (
                    serde_json::json!({"until_ref": "window-session:29", "pattern": "absent"}),
                    (31, 31),
                ),
                (
                    serde_json::json!({"before": 2, "after": 2, "pattern": "message-(29|33)", "regex": true}),
                    (29, 33),
                ),
            ];
            for (case, (mut params, (start, end))) in cases.into_iter().enumerate() {
                params["ref"] = serde_json::json!("window-session:31");
                params["project"] = serde_json::json!("project");
                params["output"] = serde_json::json!(root.join(format!("export-{tool}-{case}")));
                let result = if tool == "context" {
                    service
                        .history_context(
                            Parameters(serde_json::from_value(params.clone()).unwrap()),
                            test_context().await,
                        )
                        .await
                } else {
                    service
                        .history_trace(
                            Parameters(serde_json::from_value(params.clone()).unwrap()),
                            test_context().await,
                        )
                        .await
                }
                .unwrap();
                let wrapper = serde_json::to_value(result).unwrap();
                assert_ne!(wrapper["isError"], true, "{tool}/{case}: {wrapper}");
                let text = wrapper["content"][0]["text"].as_str().unwrap();
                assert!(text.len() <= 40000);
                assert!(!text.contains("fixture_secret"));
                let response: serde_json::Value = serde_json::from_str(text).unwrap();
                let expected = if params["regex"] == true {
                    vec![29, 31, 33]
                } else {
                    (start..=end).collect()
                };
                assert_eq!(
                    response["messages"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|message| message["ref"].as_str().unwrap().to_string())
                        .collect::<Vec<_>>(),
                    expected
                        .iter()
                        .map(|line| format!("window-s:{line}"))
                        .collect::<Vec<_>>(),
                    "{tool}/{case}"
                );
                let content = fs::read_to_string(response["output"]["content"].as_str().unwrap()).unwrap();
                assert!(!content.contains("fixture_secret"));
                assert_eq!(content.matches("[anchor]").count(), 1);
                assert!(content.contains("window-s:31"));
                assert_eq!(response["output"]["lines"], expected.len());
                let manifest: serde_json::Value =
                    serde_json::from_slice(&fs::read(response["output"]["manifest"].as_str().unwrap()).unwrap())
                        .unwrap();
                assert_eq!(manifest["complete"], true);
                assert_eq!(manifest["lines"], expected.len());
                fs::remove_dir_all(
                    std::path::Path::new(response["output"]["content"].as_str().unwrap())
                        .parent()
                        .unwrap(),
                )
                .unwrap();
            }
            for (until_ref, expected) in [
                ("invalid", "ref_invalid"),
                ("other-session:31", "ref_invalid"),
                ("window-session:0", "ref_invalid"),
                ("window-session:61", "ref_not_found"),
            ] {
                let params =
                    serde_json::json!({"ref": "window-session:31", "project": "project", "until_ref": until_ref});
                let result = if tool == "context" {
                    service
                        .history_context(
                            Parameters(serde_json::from_value(params).unwrap()),
                            test_context().await,
                        )
                        .await
                } else {
                    service
                        .history_trace(
                            Parameters(serde_json::from_value(params).unwrap()),
                            test_context().await,
                        )
                        .await
                }
                .unwrap();
                let wrapper = serde_json::to_value(result).unwrap();
                assert_eq!(wrapper["isError"], true);
                let error: serde_json::Value =
                    serde_json::from_str(wrapper["content"][0]["text"].as_str().unwrap()).unwrap();
                assert_eq!(error["error"], expected, "{tool}/{until_ref}");
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn queue_records_and_usage_counts_use_existing_tool_views() {
        use std::fs;
        let root = std::env::temp_dir().join(format!("history-queue-usage-{}", std::process::id()));
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let path = project.join("fixture-session.jsonl");
        let timestamp = "2026-01-01T00:00:00Z";
        let records = [
            serde_json::json!({"uuid":"a", "type":"assistant", "timestamp":timestamp, "message":{
                "role":"assistant", "content":"done", "usage":{
                    "input_tokens": 13, "output_tokens": 5, "cache_read_input_tokens": 4,
                    "cache_creation_input_tokens": "q7", "cache_creation":{"ephemeral_5m_input_tokens": 2},
                    "unrelated":{"input_tokens":9}
                }
            }}),
            serde_json::json!({"type":"attachment", "timestamp":timestamp, "attachment":{
                "type":"queued_command", "prompt":"queued attachment", "humanTurn":true, "origin":{"kind":"human"}
            }}),
            serde_json::json!({"type":"queue-operation", "operation":"enqueue", "timestamp":timestamp,
                "content":"queued entry", "ignored":"x".repeat(crate::utils::MAX_JSONL_LINE_BYTES)
            }),
            serde_json::json!({"type":"queue-operation", "operation":"remove", "timestamp":timestamp,
                "content":"queued ignored"
            }),
        ];
        fs::write(
            &path,
            records.iter().map(|record| format!("{record}\n")).collect::<String>(),
        )
        .unwrap();
        let source = path.canonicalize().unwrap();
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        let value = |result: CallToolResult| {
            let wrapper = serde_json::to_value(result).unwrap();
            assert_ne!(wrapper["isError"], true, "{wrapper}");
            serde_json::from_str::<serde_json::Value>(wrapper["content"][0]["text"].as_str().unwrap()).unwrap()
        };
        let result = value(
            service
                .history_search(
                    Parameters(
                        serde_json::from_value(serde_json::json!({
                            "source":source, "pattern":"queued", "types":"other", "structured":"preview"
                        }))
                        .unwrap(),
                    ),
                    test_context().await,
                )
                .await
                .unwrap(),
        );
        assert_eq!(result["stats"]["total_matches"], 2);
        assert_eq!(result["results"][0]["type"], "other");
        assert_eq!(result["results"][0]["line"], 2);
        assert_eq!(result["results"][1]["line"], 3);
        assert_eq!(result["results"][0]["source"], source.to_string_lossy().as_ref());
        for (line, text) in [(2, "queued attachment"), (3, "queued entry")] {
            let result = value(service.history_context(Parameters(serde_json::from_value(serde_json::json!({
                "source":source, "ref":format!("fixture-session:{line}"), "types":"user", "pattern":"unrelated",
                "before":0, "after":0
            })).unwrap()), test_context().await).await.unwrap());
            assert_eq!(result["messages"][0]["is_anchor"], true);
            assert_eq!(result["messages"][0]["type"], "other");
            assert_eq!(result["messages"][0]["content"], text);
        }
        for redaction in ["auto", "strict"] {
            let result = value(
                service
                    .history_get(
                        Parameters(
                            serde_json::from_value(serde_json::json!({
                                "source":source, "ref":"fixture-session:1", "view":"record", "redaction":redaction
                            }))
                            .unwrap(),
                        ),
                        test_context().await,
                    )
                    .await
                    .unwrap(),
            );
            let record: serde_json::Value = serde_json::from_str(result["content"].as_str().unwrap()).unwrap();
            let usage = &record["message"]["usage"];
            assert_eq!(usage["input_tokens"], 13);
            assert_eq!(usage["output_tokens"], 5);
            assert_eq!(usage["cache_read_input_tokens"], 4);
            assert_eq!(usage["cache_creation"]["ephemeral_5m_input_tokens"], 2);
            assert_eq!(usage["cache_creation_input_tokens"], "[redacted]");
            assert_eq!(usage["unrelated"]["input_tokens"], "[redacted]");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn unicode_escaped_keys_are_redacted_by_public_tools_and_exports() {
        use std::{fs, io::Write};
        let root = std::env::temp_dir().join(format!("mcp-history-public-unicode-{}", std::process::id()));
        let project = root.join("project");
        fs::create_dir_all(&project).unwrap();
        let body = format!("{{\"pass{}u0077ord\":\"fixture_secret\"}}", char::from(92));
        assert!(body.contains(&format!("pass{}u0077ord", char::from(92))));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&body).unwrap()["password"],
            "fixture_secret"
        );
        let text = format!("前缀 {body} 后缀");
        let embedded = serde_json::to_string(&serde_json::to_string(&body).unwrap()).unwrap();
        let mut file = fs::File::create(project.join("fixture-session.jsonl")).unwrap();
        for record in [
            serde_json::json!({"uuid": "human", "type": "user", "timestamp": "2026-01-01T00:00:00Z",
                "message": {"content": text}}),
            serde_json::json!({
                "uuid": "call",
                "type": "assistant",
                "timestamp": "2026-01-01T00:00:01Z",
                "message": {
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "call-1",
                            "name": "Bash",
                            "input": {
                                "command": embedded
                            }
                        }
                    ]
                }
            }),
            serde_json::json!({
                "uuid": "result",
                "parentUuid": "call",
                "type": "user",
                "timestamp": "2026-01-01T00:00:02Z",
                "message": {
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "call-1",
                            "content": [
                                {
                                    "type": "text",
                                    "text": body
                                }
                            ]
                        }
                    ]
                }
            }),
        ] {
            writeln!(file, "{record}").unwrap();
        }
        drop(file);
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        for mode in ["auto", "strict", "off"] {
            for tool in ["get", "search", "context", "trace", "sessions"] {
                for export in [false, true] {
                    if export && tool == "sessions" {
                        continue;
                    }
                    let mut params = serde_json::json!({"project": "project", "redaction": mode});
                    if tool == "get" || tool == "context" || tool == "trace" {
                        params["ref"] = serde_json::json!("fixture-session:1");
                    }
                    if tool == "context" || tool == "trace" {
                        params["before"] = serde_json::json!(0);
                        params["after"] = serde_json::json!(2);
                    }
                    if export {
                        params["output"] =
                            serde_json::json!(format!("tmp:unicode-public-{}-{mode}-{tool}", std::process::id()));
                    }
                    let result = match tool {
                        "get" => {
                            service
                                .history_get(
                                    Parameters(serde_json::from_value(params).unwrap()),
                                    test_context().await,
                                )
                                .await
                        }
                        "search" => {
                            service
                                .history_search(
                                    Parameters(serde_json::from_value(params).unwrap()),
                                    test_context().await,
                                )
                                .await
                        }
                        "context" => {
                            service
                                .history_context(
                                    Parameters(serde_json::from_value(params).unwrap()),
                                    test_context().await,
                                )
                                .await
                        }
                        "trace" => {
                            service
                                .history_trace(
                                    Parameters(serde_json::from_value(params).unwrap()),
                                    test_context().await,
                                )
                                .await
                        }
                        "sessions" => {
                            service
                                .history_sessions(
                                    Parameters(serde_json::from_value(params).unwrap()),
                                    test_context().await,
                                )
                                .await
                        }
                        _ => unreachable!(),
                    }
                    .unwrap();
                    let wrapper = serde_json::to_value(result).unwrap();
                    assert_ne!(wrapper["isError"], true, "{mode}/{tool}: {wrapper}");
                    let response = wrapper["content"][0]["text"].as_str().unwrap();
                    if !export {
                        assert_eq!(
                            response.contains("fixture_secret"),
                            mode == "off",
                            "{mode}/{tool}: {response}"
                        );
                        if mode != "off" {
                            assert!(response.contains("[redacted]"), "{mode}/{tool}: {response}");
                        }
                    }
                    let payload: serde_json::Value = serde_json::from_str(response).unwrap();
                    if export {
                        let output = &payload["output"];
                        let content = output[if tool == "search" { "results" } else { "content" }]
                            .as_str()
                            .unwrap();
                        let manifest = output["manifest"].as_str().unwrap();
                        let exported = fs::read_to_string(content).unwrap();
                        assert_eq!(
                            exported.contains("fixture_secret"),
                            mode == "off",
                            "{mode}/{tool} export"
                        );
                        let manifest: serde_json::Value = serde_json::from_slice(&fs::read(manifest).unwrap()).unwrap();
                        assert!(manifest["schema"].as_str().unwrap().ends_with(".v2"));
                        if mode != "off" {
                            assert!(manifest["redaction"]["redacted_count"].as_u64().unwrap() > 0);
                        }
                        fs::remove_dir_all(std::path::Path::new(content).parent().unwrap()).unwrap();
                    }
                }
            }
            let secret_start = text[..text.find("fixture_secret").unwrap()].chars().count();
            let result = service
                .history_get(
                    Parameters(
                        serde_json::from_value(serde_json::json!({
                            "project": "project", "redaction": mode, "ref": "fixture-session:1",
                            "range": format!("{}-{}", secret_start + 3, secret_start + 8)
                        }))
                        .unwrap(),
                    ),
                    test_context().await,
                )
                .await
                .unwrap();
            let wrapper = serde_json::to_value(result).unwrap();
            let payload: serde_json::Value =
                serde_json::from_str(wrapper["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(payload["content"], if mode == "off" { "ture_" } else { "[redacted]" });
            let result = service
                .history_get(
                    Parameters(
                        serde_json::from_value(serde_json::json!({
                            "project": "project", "redaction": mode, "ref": "fixture-session:3"
                        }))
                        .unwrap(),
                    ),
                    test_context().await,
                )
                .await
                .unwrap();
            assert_eq!(
                serde_json::to_string(&result).unwrap().contains("fixture_secret"),
                mode == "off"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn search_schema_describes_patterns_outputs_and_workflow_sources() {
        let schema = serde_json::to_value(schemars::schema_for!(SearchToolParams)).unwrap();
        let properties = &schema["properties"];
        for (name, term) in [
            ("pattern", "AND"),
            ("regex", "look-around"),
            ("output", "cwd:"),
            ("output_format", "jsonl"),
            ("subagents", "subagents/workflows/<run>/agent-<id>.jsonl"),
            ("project", "当前项目"),
            ("all", "所有项目"),
            ("sessions", "all=true"),
            ("since", "RFC3339"),
            ("until", "UTC"),
        ] {
            assert!(properties[name]["description"].as_str().unwrap().contains(term));
        }
    }

    #[tokio::test]
    async fn broad_normal_and_scan_preserve_filename_pattern_and_recent_date_filters() {
        use std::fs;
        let owner = format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(format!("history-broad-pattern-{owner}"));
        fs::create_dir(&root).unwrap();
        fs::write(root.join(".owner"), &owner).unwrap();
        let pattern = ".claude/skills/mrdr-optimize-analysis/SKILL.md";
        let cache = serde_json::json!({"type":"api-request-blob", "message":{"content":
            (0..2000)
                .map(|index| serde_json::json!({"index":index,"text":"synthetic ignored cache"}))
                .collect::<Vec<_>>()
        }})
        .to_string();
        for project in 0..4 {
            let directory = root.join(format!("project-{project}"));
            fs::create_dir_all(directory.join("session-main/subagents/workflows/run")).unwrap();
            for (index, relative) in [
                "session-main.jsonl",
                "session-main/subagents/agent-one.jsonl",
                "session-main/subagents/workflows/run/agent-two.jsonl",
            ]
            .iter()
            .enumerate()
            {
                let record = |uuid: &str, timestamp: &str, content: &str| {
                    serde_json::json!({
                        "type":"user","uuid":format!("{project}-{index}-{uuid}"),"timestamp":timestamp,
                        "message":{"role":"user","content":content}
                    })
                };
                fs::write(
                    directory.join(relative),
                    format!(
                        "{cache}\n{}\n{}\n{}\n",
                        record("old", "2026-10-01T00:00:00Z", pattern),
                        record("match", "2026-10-29T12:00:00Z", pattern),
                        record("other", "2026-10-29T12:00:00Z", "other text")
                    ),
                )
                .unwrap();
            }
        }
        let service = McpHistoryService {
            config: Config {
                projects_dir: root.clone(),
            },
            scans: crate::stream_scan::ScanStore::default(),
            tool_router: McpHistoryService::tool_router(),
        };
        let mut collections = Vec::new();
        for (mode, regex) in [("normal", false), ("normal", true), ("scan", false), ("scan", true)] {
            let started = std::time::Instant::now();
            let query_pattern = if regex {
                regex::escape(pattern)
            } else {
                pattern.to_string()
            };
            let mut query = serde_json::json!({"mode":mode,"all":true,"subagents":true,"pattern":query_pattern,"regex":regex,
                "since":"2026-10-28","until":"2026-10-30","types":"user","subtypes":"human",
                "limit":3,"max_content":100,"max_total":100000});
            if mode == "scan" {
                query["scan_bytes"] = serde_json::json!(16384);
            }
            let mut rows = std::collections::BTreeSet::new();
            let last = loop {
                let result = service
                    .history_search(Parameters(serde_json::from_value(query).unwrap()), test_context().await)
                    .await
                    .unwrap();
                let result = serde_json::to_value(result).unwrap();
                assert_ne!(result["isError"], true, "{result}");
                let body: serde_json::Value =
                    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
                for row in body["results"].as_array().unwrap() {
                    assert_eq!(row["line"], 3);
                    assert_eq!(row["content"], pattern);
                    assert_eq!(row["timestamp"], "2026-10-29T12:00:00Z");
                    assert!(
                        rows.insert(
                            serde_json::json!({"source":row["source"],"uuid":row["uuid"],"line":row["line"],
                        "type":row["type"],"subtype":row["subtype"],"content":row["content"]})
                            .to_string(),
                        )
                    );
                }
                if body["has_more"] == false {
                    break body;
                }
                query = body["next_query"].clone();
            };
            assert_eq!(rows.len(), 12);
            assert_eq!(last["stats"]["files_scanned"], 12);
            if mode == "scan" {
                assert_eq!(last["scan_complete"], true);
                assert_eq!(last["counts_exact"], true);
                let result = service
                    .history_scan_metadata(
                        Parameters(
                            serde_json::from_value(serde_json::json!({
                                "scan_id":last["scan_id"],"limit":100,"max_total":100000
                            }))
                            .unwrap(),
                        ),
                        test_context().await,
                    )
                    .await
                    .unwrap();
                let result = serde_json::to_value(result).unwrap();
                assert_ne!(result["isError"], true, "{result}");
                let metadata: serde_json::Value =
                    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
                assert_eq!(metadata["dimensions"]["files"]["returned"], 12);
                service.scans.release(last["scan_id"].as_str().unwrap()).unwrap();
            } else {
                assert_eq!(last["stats"]["total_matches_exact"], true);
            }
            println!(
                "{}",
                serde_json::json!({"mode":mode,"query_ms":started.elapsed().as_millis(),
                "files":12,"matches":rows.len(),"pattern":pattern})
            );
            collections.push(rows);
        }
        assert!(collections.iter().all(|rows| rows == &collections[0]));
        assert_eq!(fs::read_to_string(root.join(".owner")).unwrap(), owner);
        drop(service);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn get_schema_describes_output_roots() {
        let schema = serde_json::to_value(schemars::schema_for!(GetToolParams)).unwrap();
        let description = schema["properties"]["output"]["description"].as_str().unwrap();
        for term in ["tmp:", "cwd:", "相对路径默认 tmp:", "绝对路径仅允许", "实际 output"] {
            assert!(description.contains(term), "missing {term}: {description}");
        }
    }

    #[test]
    fn message_filter_schemas_describe_canonical_values() {
        for schema in [
            schemars::schema_for!(SearchToolParams),
            schemars::schema_for!(ContextToolParams),
            schemars::schema_for!(TraceToolParams),
        ] {
            let schema = serde_json::to_value(schema).unwrap();
            for (field, values) in [
                ("types", crate::utils::MESSAGE_TYPES),
                ("subtypes", crate::utils::MESSAGE_SUBTYPES),
            ] {
                let description = schema["properties"][field]["description"].as_str().unwrap();
                for &value in values {
                    assert!(description.contains(value), "{field} missing {value}: {description}");
                }
            }
            assert!(
                schema["properties"]["types"]["description"]
                    .as_str()
                    .unwrap()
                    .contains("history_sessions.title")
            );
        }
    }

    #[test]
    fn message_range_schemas_describe_offsets_and_filtered_counts() {
        let get = serde_json::to_value(schemars::schema_for!(GetToolParams)).unwrap();
        let range = get["properties"]["range"]["description"].as_str().unwrap();
        for term in ["start-end", "0-100000", "Unicode", "半开"] {
            assert!(range.contains(term), "missing {term}: {range}");
        }
        for schema in [
            schemars::schema_for!(ContextToolParams),
            schemars::schema_for!(TraceToolParams),
        ] {
            let schema = serde_json::to_value(schema).unwrap();
            for field in ["before", "after"] {
                let description = schema["properties"][field]["description"].as_str().unwrap();
                for term in ["types", "subtypes", "pattern", "匹配", "2,000", "被过滤"] {
                    assert!(description.contains(term), "{field} missing {term}: {description}");
                }
            }
        }
    }

    #[test]
    fn redaction_schema_lists_public_modes_and_legacy_aliases_still_parse() {
        let schema = serde_json::to_string(&schemars::schema_for!(SearchToolParams)).unwrap();
        for mode in ["auto", "strict", "off"] {
            assert!(schema.contains(&format!("\"{mode}\"")));
        }
        for alias in ["none", "raw"] {
            let input: SearchToolParams = serde_json::from_value(serde_json::json!({"redaction": alias})).unwrap();
            assert_eq!(
                parse_optional_redaction_mode_param(input.redaction.as_deref()).unwrap(),
                crate::utils::RedactionMode::Off
            );
        }
    }
}
