use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// JSONL 中的消息记录
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRecord {
    pub uuid: String,
    #[serde(rename = "type")]
    pub msg_type: String,
    pub timestamp: String,
    #[serde(default)]
    pub message: Option<serde_json::Value>,
    /// 上下文压缩产生的摘要消息（raw type 为 user，但逻辑类型应为 summary）
    #[serde(default)]
    pub is_compact_summary: bool,
    /// CLI 命令产生的 meta 消息
    #[serde(default)]
    pub is_meta: bool,
    #[serde(default, rename = "parentUuid")]
    pub parent_uuid: Option<String>,
    #[serde(default, rename = "sourceToolAssistantUUID", alias = "sourceToolAssistantUuid")]
    pub source_tool_assistant_uuid: Option<String>,
}

/// 搜索结果中的单条消息
#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub r#ref: String,
    pub session: String,
    pub line: usize,
    pub uuid: String,
    pub r#type: String,
    pub subtype: String,
    pub timestamp: String,
    pub content: String,
    pub content_size: usize,
    pub truncated: bool,
    pub image_count: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ImageInfo>,
    pub project: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata_incomplete_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_input_redacted: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_result_redacted: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_result_is_error: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_result_has_error_payload: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_available: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redacted: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub matched_filters: Vec<String>,
    /// 匹配位置（字符偏移），用于截断时居中显示上下文
    #[serde(skip)]
    pub match_pos: Option<usize>,
    #[serde(skip)]
    pub(crate) locator: Option<SearchSourceLocator>,
}

#[derive(Debug, Clone)]
pub(crate) struct SearchSourceLocator {
    pub span: crate::record_reader::SourceSpan,
    pub metadata: std::sync::Arc<std::fs::Metadata>,
    pub fingerprint: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchCoverage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<String>,
    pub projects: Vec<String>,
    pub sessions: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub searched_files: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct SearchSummary {
    pub by_project: Vec<SummaryBucket>,
    pub by_session: Vec<SummaryBucket>,
    pub by_type: Vec<SummaryBucket>,
    pub by_server: Vec<SummaryBucket>,
    pub by_tool: Vec<SummaryBucket>,
    pub by_day: Vec<SummaryBucket>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchSliceInfo {
    pub raw: String,
    pub start: usize,
    pub end: usize,
    pub total_before_slice: usize,
    pub total_after_slice: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct SummaryBucket {
    pub key: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchMetadataDimension {
    pub total: usize,
    pub returned: usize,
    pub omitted: usize,
}

/// 图片信息
#[derive(Debug, Clone, Serialize)]
pub struct ImageInfo {
    pub index: usize,
    pub size: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
}

fn is_zero(value: &usize) -> bool {
    *value == 0
}

/// 搜索统计
#[derive(Debug, Clone, Serialize)]
pub struct SearchStats {
    pub files_scanned: usize,
    pub lines_scanned: usize,
    pub records_in_scope: usize,
    #[serde(skip_serializing_if = "is_zero")]
    pub skipped_invalid_timestamps: usize,
    pub total_matches: usize,
    pub returned_count: usize,
    pub time_ms: u64,
    pub total_matches_exact: bool,
    pub incomplete: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub incomplete_reasons: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attribution_incomplete_reasons: Vec<String>,
    pub coverage: SearchCoverage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<SearchSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slice: Option<SearchSliceInfo>,
    pub effective_filters: EffectiveFilters,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ignored_keys: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub metadata_dimensions: std::collections::BTreeMap<String, SearchMetadataDimension>,
    /// 是否触发了全局命中硬上限截断（GLOBAL_RESULT_CAP）；
    /// 客户端看到 has_more=false + truncated_global=true 应理解为"翻完但被截，需缩小搜索"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated_global: Option<bool>,
}

/// 搜索响应
#[derive(Debug, Clone, Serialize)]
pub struct SearchResponse {
    pub stats: SearchStats,
    pub results: Vec<SearchResult>,
    pub has_more: bool,
    pub next_offset: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_query: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<SearchOutputInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    pub serialized_bytes: usize,
    pub max_total_bytes: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub limits_applied: Vec<String>,
    pub complete: bool,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct EffectiveFilters {
    pub pattern: String,
    pub projects: Vec<String>,
    pub all_projects: bool,
    pub sessions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<String>,
    pub output_content: String,
    pub subagents: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until: Option<String>,
    pub types: Vec<String>,
    pub subtypes: Vec<String>,
    pub servers: Vec<String>,
    pub tools: Vec<String>,
    pub tool_payload_errors: bool,
    pub regex: bool,
    pub case_sensitive: bool,
}

pub const TEMP_OUTPUT_RETENTION: &str =
    "受控临时会话创建超过 24 小时、所属进程已退出后，后续启动时会清理；长期保留请使用 cwd: 输出";

#[derive(Debug, Clone, Serialize)]
pub struct SearchOutputInfo {
    pub results: PathBuf,
    pub manifest: PathBuf,
    pub format: String,
    pub export_scope: String,
    pub total_matches: usize,
    pub written_count: usize,
    pub content_truncated_count: usize,
    pub complete: bool,
    pub sample_kind: String,
    pub bytes: u64,
    pub lines: usize,
    pub redacted_count: usize,
    pub cap_reasons: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_record: Option<serde_json::Value>,
    pub redaction: RedactionInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retention: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RedactionInfo {
    pub mode: String,
    pub enabled: bool,
    pub rules: Vec<String>,
    pub redacted_count: usize,
    pub raw_available: bool,
}

/// Get 响应
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum GetResponse {
    Success {
        r#ref: String,
        r#type: String,
        content: String,
        content_size: usize,
        image_count: usize,
    },
    TooLarge {
        error: String,
        r#ref: String,
        size: usize,
        content_size: usize,
        valid_range: String,
        suggestion: String,
        truncation_reason: String,
        output_suggestion: String,
        range_suggestion: String,
        parsed_range: Option<RangeInfo>,
        head: String,
        tail: String,
    },
    Output {
        r#ref: String,
        output: OutputInfo,
        content_size: usize,
        original_content_size: usize,
        image_count: usize,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct RangeInfo {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutputInfo {
    pub content: PathBuf,
    pub manifest: PathBuf,
    pub images: Vec<PathBuf>,
    pub bytes: u64,
    pub lines: usize,
    pub schema: String,
    pub complete: bool,
    pub sample_kind: String,
    pub redaction: RedactionInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retention: Option<String>,
}

/// Context 响应
#[derive(Debug, Clone, Serialize)]
pub struct ContextResponse {
    pub anchor_ref: String,
    pub messages: Vec<ContextMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<OutputInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ContextMessage {
    pub r#ref: String,
    pub r#type: String,
    pub subtype: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_anchor: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TraceResponse {
    pub anchor_ref: String,
    pub project: String,
    pub session: String,
    pub messages: Vec<TraceMessage>,
    pub tool_calls: Vec<TraceToolCall>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub association_issues: Vec<TraceAssociationIssue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<OutputInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TraceMessage {
    pub r#ref: String,
    pub r#type: String,
    pub subtype: String,
    pub timestamp: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_anchor: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TraceToolCall {
    pub r#ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    pub status: String,
    pub match_method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_preview: Option<String>,
    #[serde(skip)]
    pub redacted_count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct TraceAssociationIssue {
    pub result_ref: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    pub pending_count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct BuildIdentity {
    pub package_version: String,
    pub commit: String,
    pub target: String,
    pub profile: String,
    pub build_timestamp_utc: String,
    pub source_fingerprint: String,
    pub dirty: bool,
    pub reproducible: bool,
}

impl BuildIdentity {
    pub fn current() -> Self {
        let commit = env!("MCP_HISTORY_BUILD_COMMIT").to_string();
        let build_timestamp_utc = env!("MCP_HISTORY_BUILD_TIMESTAMP").to_string();
        let dirty = env!("MCP_HISTORY_BUILD_DIRTY") == "true";
        Self {
            package_version: env!("CARGO_PKG_VERSION").to_string(),
            target: env!("MCP_HISTORY_BUILD_TARGET").to_string(),
            profile: env!("MCP_HISTORY_BUILD_PROFILE").to_string(),
            source_fingerprint: env!("MCP_HISTORY_SOURCE_FINGERPRINT").to_string(),
            reproducible: commit != "unknown" && build_timestamp_utc != "unknown" && !dirty,
            commit,
            build_timestamp_utc,
            dirty,
        }
    }
}

/// 项目信息
#[derive(Debug, Clone, Serialize)]
pub struct ProjectInfo {
    pub id: String,
    pub path: String,
    pub path_approximate: bool,
    pub session_count: usize,
    pub last_activity: String,
}

/// 项目列表响应
#[derive(Debug, Clone, Serialize)]
pub struct ProjectsResponse {
    pub projects: Vec<ProjectInfo>,
}

/// 会话信息
#[derive(Debug, Clone, Serialize)]
pub struct SessionInfo {
    pub id: String,
    pub ref_prefix: String,
    pub line_count: usize,
    pub start_time: String,
    pub end_time: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "is_zero")]
    pub title_redacted_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(skip_serializing_if = "is_zero")]
    pub topic_redacted_count: usize,
    #[serde(skip_serializing_if = "is_zero")]
    pub skipped_oversized_lines: usize,
}

/// 会话列表响应
#[derive(Debug, Clone, Serialize)]
pub struct SessionsResponse {
    pub project: String,
    pub sessions: Vec<SessionInfo>,
    pub redaction: RedactionInfo,
}

/// 错误响应
#[derive(Debug, Clone, Serialize)]
pub struct ErrorResponse {
    pub error: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available: Option<serde_json::Value>,
}

impl ErrorResponse {
    pub(crate) fn details_mut(&mut self) -> &mut serde_json::Map<String, serde_json::Value> {
        let available = self.available.get_or_insert_with(|| serde_json::json!({}));
        if !available.is_object() {
            *available = serde_json::json!({ "details": available.take() });
        }
        available.as_object_mut().expect("normalized error details")
    }
}

/// Ref 解析结果
#[derive(Debug, Clone)]
pub struct ParsedRef {
    pub session_prefix: String,
    pub line: usize,
}

impl ParsedRef {
    pub fn parse(s: &str) -> Option<Self> {
        let (session_prefix, line) = s.split_once(':')?;
        if session_prefix.is_empty() || line.is_empty() || line.contains(':') {
            return None;
        }
        let line = line.parse::<usize>().ok()?;
        (line > 0).then(|| Self {
            session_prefix: session_prefix.to_string(),
            line,
        })
    }
}

/// 范围
#[derive(Debug, Clone)]
pub struct Range {
    pub start: Option<usize>,
    pub end: Option<usize>,
    pub exclude: bool,
}

impl Range {
    /// 判断数值是否在区间内（纯粹的区间判断，不考虑 exclude）
    pub fn in_range(&self, n: usize) -> bool {
        match (self.start, self.end) {
            (Some(s), Some(e)) => n >= s && n <= e,
            (Some(s), None) => n >= s,
            (None, Some(e)) => n <= e,
            (None, None) => true,
        }
    }
}

/// 检查行号是否在范围内
pub fn line_in_ranges(line: usize, ranges: &[Range]) -> bool {
    let mut has_inclusion = false;
    let mut included = false;
    for range in ranges {
        if range.exclude {
            if range.in_range(line) {
                return false;
            }
        } else {
            has_inclusion = true;
            included |= range.in_range(line);
        }
    }
    !has_inclusion || included
}

#[cfg(test)]
mod tests {
    use super::ParsedRef;

    #[test]
    fn parsed_ref_requires_nonempty_prefix_and_positive_line() {
        assert!(ParsedRef::parse("session:1").is_some());
        assert!(ParsedRef::parse(":1").is_none());
        assert!(ParsedRef::parse("session:0").is_none());
        assert!(ParsedRef::parse("session:1:2").is_none());
    }
}
