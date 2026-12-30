mod config;
mod context;
mod get;
mod mcp_rmcp;
mod projects;
mod record_reader;
mod search;
mod session_files;
mod sessions;
mod stream_scan;
mod trace;
mod types;
mod utils;

use clap::{Parser, Subcommand};

use config::Config;
use context::{ContextParams, context};
use get::{GetParams, get};
use mcp_rmcp::run_mcp_server_rmcp;
use projects::list_projects;
use search::{SearchParams, search};
use sessions::list_sessions;
use trace::{TraceParams, trace};
use types::{BuildIdentity, ErrorResponse};
use utils::{
    parse_optional_line_ranges_param, parse_optional_message_slice_param, parse_optional_range_param,
    parse_optional_redaction_mode_param, parse_time_bounds, split_csv_param,
};

/// 把 domain Result<T, E> 序列化为 Result<String, String>:
///   - 成功 → Ok(json)
///   - 业务错误 → Err(json)
///   - 序列化失败（本地不可能,T/E 都 derive Serialize）→ Err(serde 错误描述)
fn serialize_result<T: serde::Serialize, E: serde::Serialize>(result: Result<T, E>) -> Result<String, String> {
    match result {
        Ok(v) => {
            let mut bytes = Vec::new();
            match record_reader::serialize_json(&mut bytes, &v, false) {
                Ok(_) => Ok(String::from_utf8(bytes).expect("JSON is UTF-8")),
                Err(error) => Err(serde_json::to_string(&error).unwrap_or_else(|failure| failure.to_string())),
            }
        }
        Err(e) => match serde_json::to_string(&e) {
            Ok(s) => Err(s),
            Err(serde_err) => Err(serde_err.to_string()),
        },
    }
}

#[derive(Parser)]
#[command(name = "claude-history")]
#[command(about = "Claude Code conversation history search tool")]
#[command(version)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    /// Run as MCP server
    #[arg(long)]
    mcp: bool,
}

#[derive(Subcommand)]
#[expect(
    clippy::large_enum_variant,
    reason = "CLI arguments are constructed once; named variants preserve the command schema"
)]
enum Commands {
    /// Search conversations
    Search {
        /// normal or scan; scan prints NDJSON result pages, then metadata pages, in this process
        #[arg(long, default_value = "normal")]
        mode: String,

        /// Enumerate sources and consume scan groups plus metadata in this process
        #[arg(long)]
        grouped: bool,

        /// With --mode sources, omit the executable scan query from each page
        #[arg(long, conflicts_with = "grouped")]
        sources_only: bool,

        #[arg(long)]
        sources: Vec<String>,

        /// File body preview (default) or full; independent from structured
        #[arg(long, default_value = "preview")]
        output_content: String,

        /// Cursors cannot be reused across CLI processes
        #[arg(long)]
        cursor: Option<String>,

        #[arg(long)]
        scan_bytes: Option<u64>,

        #[arg(long)]
        scan_ms: Option<u64>,

        /// preview or full; normal defaults to full, scan defaults to preview
        #[arg(long)]
        structured: Option<String>,

        /// Search pattern (empty for all)
        #[arg(default_value = "")]
        pattern: String,

        /// Project ID (default: current)
        #[arg(long)]
        project: Option<Vec<String>>,

        /// Search all projects
        #[arg(long)]
        all: bool,

        /// Session ID, 8-character ref prefix, or bare Agent ID with --subagents; repeat --sessions for multiple values
        #[arg(long)]
        sessions: Option<Vec<String>>,

        /// 精确 source，与显式项目和会话筛选取交集，子会话需要 --subagents
        #[arg(long)]
        source: Option<String>,

        /// Start time (ISO 8601)
        #[arg(long)]
        since: Option<String>,

        /// End time (ISO 8601)
        #[arg(long)]
        until: Option<String>,

        /// Message types (comma separated)
        #[arg(long, default_value = "assistant,user,summary")]
        types: String,

        /// Message subtype filter (comma separated). `human` means a user-shaped record, not verified human authorship.
        /// user subtypes: human, tool_result, meta;
        /// assistant subtypes: text, tool_use, thinking, empty; summary, system
        #[arg(long)]
        subtypes: Option<String>,

        /// MCP server names (comma separated)
        #[arg(long)]
        servers: Option<String>,

        /// Tool names (comma separated)
        #[arg(long)]
        tools: Option<String>,

        /// Return aggregation summary in stats
        #[arg(long)]
        summary: bool,

        /// Return full aggregation only, without result rows
        #[arg(long)]
        aggregate: bool,

        /// Only return failed tool_result messages
        #[arg(long)]
        failed_tool_results: bool,

        /// Only return tool_result messages whose JSON payload reports an error
        #[arg(long)]
        tool_payload_errors: bool,

        /// Preview scanned projects, sessions and files without reading message contents
        #[arg(long)]
        dry_run: bool,

        /// Export search results to an output directory or `.jsonl` file
        #[arg(long)]
        output: Option<String>,

        /// Replace an existing export bundle (requires --output)
        #[arg(long)]
        overwrite: bool,

        /// Output format for --output
        #[arg(long)]
        output_format: Option<String>,

        /// Export continuation snapshot from next_query
        #[arg(long)]
        export_snapshot: Option<String>,

        /// Redaction mode: auto, strict, off
        #[arg(long)]
        redaction: Option<String>,

        /// Line ranges (e.g., "1-100,200-300,!150-160")
        #[arg(long)]
        lines: Option<String>,

        /// Stop normal search at the last line allowed by a finite --lines range
        #[arg(long)]
        bounded_lines: bool,

        /// Use regex pattern
        #[arg(long)]
        regex: bool,

        /// Use case-sensitive search
        #[arg(long)]
        case_sensitive: bool,

        /// Include subagent sessions (sidechain) — same as MCP `subagents` parameter
        #[arg(long)]
        subagents: bool,

        /// Skip first N results
        #[arg(long, default_value = "0")]
        offset: usize,

        /// Max results
        #[arg(long)]
        limit: Option<usize>,

        /// Python-style message slice, e.g. [-10:] or [-10:-1]
        #[arg(long)]
        slice: Option<String>,

        /// Max chars per regular result
        #[arg(long, default_value_t = search::DEFAULT_MAX_CONTENT)]
        max_content: usize,

        /// Max chars per tool_result preview
        #[arg(long, default_value_t = search::DEFAULT_MAX_CONTENT_TOOL_RESULT)]
        max_content_tool_result: usize,

        /// Max compact response JSON bytes
        #[arg(long, default_value_t = search::DEFAULT_MAX_TOTAL)]
        max_total: usize,
    },

    /// Get full content by ref
    Get {
        /// content (default), tool_input, tool_result, or record (normalized, redacted JSON object)
        #[arg(long)]
        view: Option<String>,

        /// Original content array index for a tool view; not accepted with record
        #[arg(long)]
        block: Option<usize>,

        /// Reference (session_prefix:line)
        #[arg(long)]
        r#ref: String,

        /// Exact source returned by search or scan metadata
        #[arg(long)]
        source: Option<String>,

        /// Char range for chunked reading (start-end)
        #[arg(long)]
        range: Option<String>,

        /// Output file or directory; relative paths default to temporary storage, cwd: uses the process working directory
        #[arg(long)]
        output: Option<String>,

        #[arg(long)]
        overwrite: bool,

        /// Project ID
        #[arg(long)]
        project: Option<String>,

        /// Redaction mode: auto, strict, off
        #[arg(long)]
        redaction: Option<String>,
    },

    /// Get context around a message
    Context {
        /// Reference (session_prefix:line)
        #[arg(long)]
        r#ref: String,

        /// Exact source returned by search or scan metadata
        #[arg(long)]
        source: Option<String>,

        /// Lines before anchor (counts only messages matching both --types and --pattern)
        #[arg(long)]
        before: Option<usize>,

        /// Lines after anchor (counts only messages matching both --types and --pattern)
        #[arg(long)]
        after: Option<usize>,

        /// Expand until message type
        #[arg(long)]
        until_type: Option<String>,

        /// Direction for until_type (forward/backward)
        #[arg(long, default_value = "forward")]
        direction: String,

        /// Message types to include (comma separated)
        #[arg(long)]
        types: Option<String>,

        /// Message subtypes to include (comma separated)
        #[arg(long)]
        subtypes: Option<String>,

        /// Filter pattern for counting and returned messages
        #[arg(long)]
        pattern: Option<String>,

        /// Use regex for pattern matching
        #[arg(long)]
        regex: bool,

        /// Case-sensitive pattern matching
        #[arg(long)]
        case_sensitive: bool,

        /// Project ID
        #[arg(long)]
        project: Option<String>,

        /// Max chars per message
        #[arg(long, default_value = "4000")]
        max_content: usize,

        /// Expand until another ref (session:line), range from anchor to that ref inclusive
        #[arg(long)]
        until_ref: Option<String>,

        /// Export context to output directory (supports tmp:/cwd: prefix)
        #[arg(long)]
        output: Option<String>,

        #[arg(long)]
        overwrite: bool,

        /// Redaction mode: auto, strict, off
        #[arg(long)]
        redaction: Option<String>,

        /// Max UTF-8 bytes of the complete compact JSON response
        #[arg(long, default_value = "40000")]
        max_total: usize,
    },

    /// Trace nearby messages and tool call/result pairs
    Trace {
        /// Reference (session_prefix:line)
        #[arg(long)]
        r#ref: String,

        /// Exact source returned by search or scan metadata
        #[arg(long)]
        source: Option<String>,

        /// Messages before anchor (counts only matching --types and --pattern; default: 20)
        #[arg(long)]
        before: Option<usize>,

        /// Messages after anchor (counts only matching --types and --pattern; default: 20)
        #[arg(long)]
        after: Option<usize>,

        /// Project ID
        #[arg(long)]
        project: Option<String>,

        /// Max chars per message
        #[arg(long, default_value = "4000")]
        max_content: usize,

        /// Max UTF-8 bytes of the complete compact JSON response
        #[arg(long, default_value = "40000")]
        max_total: usize,

        /// Message types to include (comma separated)
        #[arg(long)]
        types: Option<String>,

        /// Message subtypes to include (comma separated)
        #[arg(long)]
        subtypes: Option<String>,

        /// Filter pattern for counting and returned messages
        #[arg(long)]
        pattern: Option<String>,

        /// Use regex for pattern matching
        #[arg(long)]
        regex: bool,

        /// Case-sensitive pattern matching
        #[arg(long)]
        case_sensitive: bool,

        /// Filter tool_calls by server name (comma separated)
        #[arg(long)]
        servers: Option<String>,

        /// Filter tool_calls by tool name (comma separated)
        #[arg(long)]
        tools: Option<String>,

        /// Expand until message type
        #[arg(long)]
        until_type: Option<String>,

        /// Expand until another ref (session:line)
        #[arg(long)]
        until_ref: Option<String>,

        /// Direction for until_type (forward/backward)
        #[arg(long, default_value = "forward")]
        direction: String,

        /// Export trace to output directory (supports tmp:/cwd: prefix)
        #[arg(long)]
        output: Option<String>,

        #[arg(long)]
        overwrite: bool,

        /// Redaction mode: auto, strict, off
        #[arg(long)]
        redaction: Option<String>,
    },

    /// Show the running binary build identity
    BuildInfo,

    /// List all projects
    Projects,

    /// List sessions in a project
    Sessions {
        /// Project ID (default: current)
        #[arg(long)]
        project: Option<String>,

        /// Redaction mode: auto, strict, off
        #[arg(long)]
        redaction: Option<String>,
    },
}

fn print_scan_page(text: &str, group: Option<usize>, kind: &str) -> Result<(), ErrorResponse> {
    use std::io::Write;
    let mut output = std::io::stdout().lock();
    if let Some(group) = group {
        let mut page: serde_json::Value = serde_json::from_str(text)
            .map_err(|error| record_reader::reader_error("serialize_error", error.to_string()))?;
        page["group"] = serde_json::json!(group);
        page["kind"] = serde_json::json!(kind);
        writeln!(output, "{page}")
    } else {
        writeln!(output, "{text}")
    }
    .and_then(|_| output.flush())
    .map_err(|error| record_reader::reader_error("io_error", error.to_string()))
}

fn run_scan_group(
    scans: &stream_scan::ScanStore,
    config: &Config,
    params: SearchParams,
    scan_bytes: Option<u64>,
    scan_ms: Option<u64>,
    group: Option<usize>,
) -> Result<(), ErrorResponse> {
    let max_total = params.max_total;
    let limit = params.limit;
    let sources = params.sources.clone();
    let mut restart_query = search::build_next_query(&params, 0);
    restart_query["mode"] = serde_json::json!("scan");
    if let Some(bytes) = scan_bytes {
        restart_query["scan_bytes"] = serde_json::json!(bytes);
    }
    if let Some(ms) = scan_ms {
        restart_query["scan_ms"] = serde_json::json!(ms);
    }
    let mut request = stream_scan::ScanRequest {
        params,
        cursor: None,
        scan_bytes,
        scan_ms,
        explicit_filters: serde_json::json!({}),
    };
    let mut id = None;
    let mut body_rows = 0usize;
    let mut pages = 0usize;
    let result = (|| {
        loop {
            let page = match record_reader::WorkControl::default()
                .run(|| scans.search(config, request, std::sync::Arc::new(|| false)))
            {
                Ok(page) => page,
                Err(error) => {
                    if let Some(scan_id) = error.available.as_ref().and_then(|value| value["scan_id"].as_str()) {
                        id = Some(scan_id.to_string());
                    }
                    return Err(error);
                }
            };
            let value: serde_json::Value = serde_json::from_str(&page)
                .map_err(|error| record_reader::reader_error("serialize_error", error.to_string()))?;
            id = value["scan_id"].as_str().map(str::to_string);
            print_scan_page(&page, group, "body")?;
            pages += 1;
            body_rows += value["results"].as_array().map_or(0, Vec::len);
            if value["has_more"] == false {
                break;
            }
            request = stream_scan::ScanRequest {
                params: SearchParams {
                    max_total,
                    limit,
                    ..SearchParams::default()
                },
                cursor: value["next_query"]["cursor"].as_str().map(str::to_string),
                scan_bytes,
                scan_ms,
                explicit_filters: serde_json::json!({}),
            };
        }
        Ok(())
    })();
    let mut result = result;
    let mut released = true;
    if let Some(scan_id) = &id
        && !result
            .as_ref()
            .err()
            .is_some_and(|error| error.available.as_ref().is_some_and(|value| value["released"] == true))
    {
        let metadata = (|| {
            let mut cursor = None;
            loop {
                let page = record_reader::WorkControl::default().run(|| {
                    scans.metadata(stream_scan::MetadataRequest {
                        scan_id: scan_id.clone(),
                        cursor: cursor.clone(),
                        limit: limit.unwrap_or(100),
                        max_total,
                        release: false,
                    })
                })?;
                print_scan_page(&page, group, "metadata")?;
                let value: serde_json::Value = serde_json::from_str(&page)
                    .map_err(|error| record_reader::reader_error("serialize_error", error.to_string()))?;
                if value["has_more"] == false {
                    return Ok::<_, ErrorResponse>(());
                }
                cursor = value["next_query"]["cursor"].as_str().map(str::to_string);
            }
        })();
        if let Err(mut error) = metadata {
            if let Some(serde_json::Value::Object(details)) = &mut error.available {
                for field in ["next_query", "metadata_query", "release_query"] {
                    details.remove(field);
                }
            }
            if let Err(primary) = &mut result {
                primary
                    .details_mut()
                    .insert("metadata_error".into(), serde_json::json!(error));
            } else {
                result = Err(error);
            }
        }
        if let Err(error) = scans.release(scan_id) {
            released = false;
            if let Err(primary) = &mut result {
                primary
                    .details_mut()
                    .insert("release_error".into(), serde_json::json!(error));
            } else {
                result = Err(error);
            }
        }
    }
    result.map_err(|mut error: ErrorResponse| {
        let values = error.details_mut();
        if let Some(maximum) = values.get("next_query").and_then(|query| query["max_total"].as_u64()) {
            restart_query["max_total"] = serde_json::json!(maximum.min(search::MAX_TOTAL_LIMIT as u64));
        }
        for field in ["next_query", "metadata_query", "release_query"] {
            values.remove(field);
        }
        values.insert("released".into(), serde_json::json!(released));
        values.insert("resume_possible".into(), serde_json::json!(false));
        values.insert("restart_query".into(), restart_query);
        values.insert("body_pages_returned".into(), serde_json::json!(pages));
        values.insert("body_rows_returned".into(), serde_json::json!(body_rows));
        values.insert("failed_group_sources".into(), serde_json::json!(sources));
        values.insert("group".into(), serde_json::json!(group));
        error
    })
}

fn run_scan_cli(
    config: &Config,
    params: SearchParams,
    cursor: Option<String>,
    scan_bytes: Option<u64>,
    scan_ms: Option<u64>,
) -> Result<(), ErrorResponse> {
    if cursor.is_some() {
        return Err(utils::invalid_arguments(
            "CLI cursor 不能跨进程使用；scan 在同一进程消费所有批次",
        ));
    }
    run_scan_group(
        &stream_scan::ScanStore::default(),
        config,
        params,
        scan_bytes,
        scan_ms,
        None,
    )
}

fn run_sources_cli(
    config: &Config,
    params: SearchParams,
    cursor: Option<String>,
    scan_bytes: Option<u64>,
    scan_ms: Option<u64>,
    grouped: bool,
) -> Result<(), ErrorResponse> {
    if cursor.is_some() {
        return Err(utils::invalid_arguments("CLI 来源目录 cursor 不能跨进程使用"));
    }
    if !grouped && (scan_bytes.is_some() || scan_ms.is_some()) {
        return Err(utils::invalid_arguments(
            "来源枚举不使用 scan 预算；正文分组使用 --mode scan --grouped",
        ));
    }
    let scans = stream_scan::ScanStore::default();
    let mut cursor = None;
    let mut release_cursor = None;
    let mut completed_groups = 0usize;
    let result = (|| {
        loop {
            let mut catalog_params = params.clone();
            catalog_params.limit = if grouped { Some(128) } else { params.limit };
            let page = record_reader::WorkControl::default().run(|| {
                scans.sources(
                    config,
                    stream_scan::SourcesRequest {
                        params: catalog_params,
                        cursor: cursor.clone(),
                        release: false,
                        explicit_filters: serde_json::json!({}),
                    },
                )
            })?;
            let value: serde_json::Value = serde_json::from_str(&page)
                .map_err(|error| record_reader::reader_error("serialize_error", error.to_string()))?;
            release_cursor = value["release_query"]["cursor"].as_str().map(str::to_string);
            print_scan_page(&page, Some(completed_groups), "sources")?;
            if grouped {
                let sources = value["scan_query"]["sources"]
                    .as_array()
                    .map(|values| {
                        values
                            .iter()
                            .filter_map(|value| value.as_str().map(str::to_string))
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let mut groups = std::collections::VecDeque::from([sources]);
                while let Some(sources) = groups.pop_front() {
                    if sources.is_empty() {
                        continue;
                    }
                    let mut group_params = params.clone();
                    group_params.source = None;
                    group_params.sources = sources.clone();
                    match run_scan_group(
                        &scans,
                        config,
                        group_params,
                        scan_bytes,
                        scan_ms,
                        Some(completed_groups),
                    ) {
                        Ok(()) => completed_groups += 1,
                        Err(error)
                            if error.error == "scan_metadata_quota"
                                && error.available.as_ref().is_some_and(|value| {
                                    value["body_rows_returned"] == 0 && value["scan_phase"] == "enumeration"
                                })
                                && sources.len() > 1 =>
                        {
                            let middle = sources.len() / 2;
                            groups.push_front(sources[middle..].to_vec());
                            groups.push_front(sources[..middle].to_vec());
                        }
                        Err(mut error) => {
                            let available = error.details_mut();
                            available.insert("completed_groups".into(), serde_json::json!(completed_groups));
                            available.insert("unconsumed_groups".into(), serde_json::json!(groups));
                            available.insert("unconsumed_sources_query".into(), serde_json::Value::Null);
                            return Err(error);
                        }
                    }
                }
            }
            if value["has_more"] == false {
                break;
            }
            cursor = value["next_query"]["cursor"].as_str().map(str::to_string);
        }
        Ok(())
    })();
    let mut result = result;
    let mut released = true;
    if let Some(cursor) = release_cursor
        && let Err(error) = scans.sources(
            config,
            stream_scan::SourcesRequest {
                params: SearchParams::default(),
                cursor: Some(cursor),
                release: true,
                explicit_filters: serde_json::json!({}),
            },
        )
    {
        released = false;
        if let Err(primary) = &mut result {
            primary
                .details_mut()
                .insert("catalog_release_error".into(), serde_json::json!(error));
        } else {
            result = Err(error);
        }
    }
    result.map_err(|mut error| {
        let available = error.details_mut();
        for field in ["next_query", "release_query", "unconsumed_sources_query"] {
            available.remove(field);
        }
        available.insert("catalog_released".into(), serde_json::json!(released));
        let mut restart = search::build_next_query(&params, 0);
        restart["mode"] = serde_json::json!("sources");
        if params.sources_only {
            restart["sources_only"] = serde_json::json!(true);
        }
        if grouped {
            restart["limit"] = serde_json::json!(128);
            available.insert("completed_groups".into(), serde_json::json!(completed_groups));
        }
        available.insert("restart_sources_query".into(), restart);
        error
    })
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();

    // MCP 服务器模式（用 rmcp SDK 替代手写 JSON-RPC）
    if cli.mcp {
        return run_mcp_server_rmcp().await;
    }

    let config = Config::from_env();

    // 无子命令时默认 MCP 模式
    let command = match cli.command {
        Some(cmd) => cmd,
        None => {
            return run_mcp_server_rmcp().await;
        }
    };

    let result: Result<String, String> = match command {
        Commands::Search {
            mode,
            grouped,
            sources_only,
            sources,
            output_content,
            cursor,
            scan_bytes,
            scan_ms,
            structured,
            pattern,
            project,
            all,
            sessions,
            source,
            since,
            until,
            types,
            subtypes,
            servers,
            tools,
            summary,
            aggregate,
            failed_tool_results,
            tool_payload_errors,
            dry_run,
            output,
            overwrite,
            output_format,
            export_snapshot,
            redaction,
            lines,
            bounded_lines,
            regex,
            case_sensitive,
            subagents,
            offset,
            limit,
            slice,
            max_content,
            max_content_tool_result,
            max_total,
        } => {
            let parsed: Result<SearchParams, ErrorResponse> = (|| {
                if sources_only && mode != "sources" {
                    return Err(utils::invalid_arguments("--sources-only 需要 --mode sources"));
                }
                let (since, until) = parse_time_bounds(since.as_deref(), until.as_deref())?;
                Ok(SearchParams {
                    pattern,
                    projects: project.unwrap_or_default(),
                    all_projects: all,
                    sessions: sessions.unwrap_or_default(),
                    source,
                    sources,
                    sources_only,
                    output_content,
                    since,
                    until,
                    types: split_csv_param(Some(types.as_str())),
                    subtypes: split_csv_param(subtypes.as_deref()),
                    servers: split_csv_param(servers.as_deref()),
                    tools: split_csv_param(tools.as_deref()),
                    lines: parse_optional_line_ranges_param(lines.as_deref())?,
                    bounded_lines,
                    use_regex: regex,
                    case_sensitive,
                    offset,
                    limit,
                    slice: parse_optional_message_slice_param(slice.as_deref())?,
                    max_content,
                    max_content_tool_result,
                    max_total,
                    summary,
                    aggregate,
                    failed_tool_results,
                    tool_payload_errors,
                    dry_run,
                    redaction: parse_optional_redaction_mode_param(redaction.as_deref())?,
                    ignored_keys: Vec::new(),
                    warnings: Vec::new(),
                    output,
                    overwrite,
                    output_format,
                    export_snapshot,
                    subagents,
                    structured,
                })
            })();

            match parsed {
                Ok(params) if (mode == "scan" && grouped) || mode == "sources" => {
                    match run_sources_cli(&config, params, cursor, scan_bytes, scan_ms, grouped) {
                        Ok(()) => Ok(String::new()),
                        Err(error) => serialize_result::<serde_json::Value, _>(Err(error)),
                    }
                }
                Ok(params) if mode == "scan" => match run_scan_cli(&config, params, cursor, scan_bytes, scan_ms) {
                    Ok(()) => Ok(String::new()),
                    Err(error) => serialize_result::<serde_json::Value, _>(Err(error)),
                },
                Ok(params)
                    if mode == "normal"
                        && !grouped
                        && cursor.is_none()
                        && scan_bytes.is_none()
                        && scan_ms.is_none() =>
                {
                    record_reader::WorkControl::default().run(|| serialize_result(search(&config, params)))
                }
                Ok(_) => serialize_result::<serde_json::Value, _>(Err(utils::invalid_arguments(
                    "mode 仅支持 normal 或 scan；cursor 和 scan 预算需要 mode=scan",
                ))),
                Err(e) => serialize_result::<serde_json::Value, _>(Err(e)),
            }
        }

        Commands::Get {
            r#ref,
            source,
            view,
            block,
            range,
            output,
            overwrite,
            project,
            redaction,
        } => match parse_optional_range_param(range.as_deref()) {
            Ok(range) => {
                let params = parse_optional_redaction_mode_param(redaction.as_deref()).map(|redaction| GetParams {
                    r#ref,
                    source,
                    view,
                    block,
                    range,
                    output,
                    overwrite,
                    project,
                    redaction,
                });
                match params {
                    Ok(params) => record_reader::WorkControl::default().run(|| serialize_result(get(&config, params))),
                    Err(e) => serialize_result::<serde_json::Value, _>(Err(e)),
                }
            }
            Err(e) => serialize_result::<serde_json::Value, _>(Err(e)),
        },

        Commands::Context {
            r#ref,
            source,
            before,
            after,
            until_type,
            until_ref,
            direction,
            types,
            subtypes,
            pattern,
            regex,
            case_sensitive,
            project,
            max_content,
            max_total,
            output,
            overwrite,
            redaction,
        } => match parse_optional_redaction_mode_param(redaction.as_deref()) {
            Ok(redaction) => {
                let params = ContextParams {
                    r#ref,
                    source,
                    before,
                    after,
                    until_type,
                    until_ref,
                    direction,
                    project,
                    types: split_csv_param(types.as_deref()),
                    subtypes: split_csv_param(subtypes.as_deref()),
                    max_content,
                    max_total,
                    pattern,
                    regex,
                    case_sensitive,
                    output,
                    overwrite,
                    redaction,
                };

                record_reader::WorkControl::default().run(|| serialize_result(context(&config, params)))
            }
            Err(e) => serialize_result::<serde_json::Value, _>(Err(e)),
        },

        Commands::Trace {
            r#ref,
            source,
            before,
            after,
            project,
            max_content,
            max_total,
            types,
            subtypes,
            pattern,
            regex,
            case_sensitive,
            servers,
            tools,
            until_type,
            until_ref,
            direction,
            output,
            overwrite,
            redaction,
        } => match parse_optional_redaction_mode_param(redaction.as_deref()) {
            Ok(redaction) => {
                let params = TraceParams {
                    r#ref,
                    source,
                    before,
                    after,
                    project,
                    max_content,
                    max_total,
                    types: split_csv_param(types.as_deref()),
                    subtypes: split_csv_param(subtypes.as_deref()),
                    pattern,
                    regex,
                    case_sensitive,
                    servers: split_csv_param(servers.as_deref()),
                    tools: split_csv_param(tools.as_deref()),
                    until_type,
                    until_ref,
                    direction,
                    output,
                    overwrite,
                    redaction,
                };
                record_reader::WorkControl::default().run(|| serialize_result(trace(&config, params)))
            }
            Err(e) => serialize_result::<serde_json::Value, _>(Err(e)),
        },

        Commands::BuildInfo => serialize_result::<_, ErrorResponse>(Ok(BuildIdentity::current())),

        Commands::Projects => record_reader::WorkControl::default().run(|| serialize_result(list_projects(&config))),

        Commands::Sessions { project, redaction } => match parse_optional_redaction_mode_param(redaction.as_deref()) {
            Ok(redaction) => record_reader::WorkControl::default()
                .run(|| serialize_result(list_sessions(&config, project.as_deref(), redaction))),
            Err(e) => serialize_result::<serde_json::Value, _>(Err(e)),
        },
    };

    match result {
        Ok(output) => {
            if !output.is_empty() {
                println!("{output}");
            }
            Ok(())
        }
        Err(output) => {
            eprintln!("{output}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::error::ErrorKind;

    #[test]
    fn repair_h05_scan_preserves_body_budget_error_and_progress() {
        let root = std::env::temp_dir().join(format!("history-cli-repair-{}", std::process::id()));
        let project = root.join("fixture");
        std::fs::create_dir_all(&project).unwrap();
        let source = project.join("fixture-session.jsonl");
        std::fs::write(
            &source,
            format!(
                "{}\n",
                serde_json::json!({
                    "type": "user",
                    "uuid": "fixture",
                    "timestamp": "2026-10-01T00:00:00Z",
                    "message": {
                        "content": "x".repeat(10000)
                    }
                })
            ),
        )
        .unwrap();
        let error = run_scan_group(
            &stream_scan::ScanStore::default(),
            &Config {
                projects_dir: root.clone(),
            },
            SearchParams {
                projects: vec!["fixture".into()],
                sources: vec![source.to_string_lossy().to_string()],
                max_content: 10000,
                max_total: 2000,
                ..SearchParams::default()
            },
            None,
            None,
            Some(3),
        )
        .unwrap_err();
        assert_eq!(error.error, "response_too_large");
        let available = error.available.unwrap();
        assert!(available["required_bytes"].as_u64().unwrap() > 2000);
        assert_eq!(available["body_rows_returned"], 0);
        assert_eq!(available["group"], 3);
        assert_eq!(available["released"], true);
        assert_eq!(available["resume_possible"], false);
        assert!(available["next_query"].is_null());
        assert!(available["restart_query"]["cursor"].is_null());
        assert_eq!(
            available["restart_query"]["sources"][0],
            source.to_string_lossy().as_ref()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cli_catalog_restart_preserves_sources_only() {
        let root = std::env::temp_dir().join(format!("history-cli-sources-restart-{}", std::process::id()));
        let project = root.join("fixture");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("fixture-session.jsonl"), "{}\n").unwrap();
        let config = Config {
            projects_dir: root.clone(),
        };
        for sources_only in [false, true] {
            let error = run_sources_cli(
                &config,
                SearchParams {
                    projects: vec!["fixture".into()],
                    sources_only,
                    max_total: 512,
                    ..SearchParams::default()
                },
                None,
                None,
                None,
                false,
            )
            .unwrap_err();
            assert_eq!(error.error, "response_too_large");
            let details = error.available.unwrap();
            assert_eq!(details["catalog_released"], true);
            let restart = &details["restart_sources_query"];
            assert_eq!(restart["mode"], "sources");
            assert_eq!(
                restart.get("sources_only").and_then(serde_json::Value::as_bool),
                sources_only.then_some(true)
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cli_source_is_available_for_all_reference_readers() {
        for command in ["search", "get", "context", "trace"] {
            let mut args = vec![
                "claude-history",
                command,
                "--source",
                "/fixture/project/agent-same.jsonl",
            ];
            if command != "search" {
                args.extend(["--ref", "agent-same:1"]);
            }
            let parsed = Cli::try_parse_from(args).unwrap();
            let source = match parsed.command.unwrap() {
                Commands::Search { source, .. }
                | Commands::Get { source, .. }
                | Commands::Context { source, .. }
                | Commands::Trace { source, .. } => source,
                _ => panic!("unexpected command"),
            };
            assert_eq!(source.as_deref(), Some("/fixture/project/agent-same.jsonl"));
        }
    }

    #[test]
    fn cli_help_identifies_repeatable_session_filters() {
        let help = Cli::try_parse_from(["claude-history", "search", "--help"])
            .err()
            .unwrap();
        assert_eq!(help.kind(), ErrorKind::DisplayHelp);
        assert!(help.to_string().contains("repeat --sessions for multiple values"));

        let cli = Cli::try_parse_from([
            "claude-history",
            "search",
            "--sessions",
            "session-one",
            "--sessions",
            "session-two",
        ])
        .unwrap();
        let Some(Commands::Search { sessions, .. }) = cli.command else {
            panic!("expected search command");
        };
        assert_eq!(sessions.unwrap(), ["session-one", "session-two"]);
    }

    #[test]
    fn cli_context_and_trace_help_describe_utf8_response_bytes() {
        for command in ["context", "trace"] {
            let help = Cli::try_parse_from(["claude-history", command, "--help"])
                .err()
                .unwrap();
            assert_eq!(help.kind(), ErrorKind::DisplayHelp);
            assert!(
                help.to_string()
                    .contains("Max UTF-8 bytes of the complete compact JSON response"),
                "{command} --max-total must describe the complete compact JSON byte budget"
            );
        }
    }

    #[test]
    fn cli_version_and_build_info_are_available() {
        assert_eq!(
            Cli::try_parse_from(["claude-history", "--version"])
                .err()
                .unwrap()
                .kind(),
            ErrorKind::DisplayVersion
        );
        assert!(matches!(
            Cli::try_parse_from(["claude-history", "build-info"]).unwrap().command,
            Some(Commands::BuildInfo)
        ));
    }
}
