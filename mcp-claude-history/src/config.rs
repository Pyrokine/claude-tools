use crate::types::ErrorResponse;
use crate::utils::project_id_to_display_path;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectDisplayPath {
    pub path: String,
    pub approximate: bool,
}

pub fn project_path_to_id(path: &str) -> String {
    path.chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character
            } else {
                '-'
            }
        })
        .collect()
}

/// 配置
#[derive(Debug, Clone)]
pub struct Config {
    pub projects_dir: PathBuf,
}

impl Config {
    pub fn from_env() -> Self {
        let claude_dir = dirs::home_dir()
            .map(|h| h.join(".claude"))
            .unwrap_or_else(|| PathBuf::from(".claude"));

        Self {
            projects_dir: claude_dir.join("projects"),
        }
    }

    /// 获取当前项目 ID（从 CWD 推断）
    pub fn current_project_id(&self) -> Option<String> {
        let cwd = env::current_dir().ok()?;
        let project_id = self.normalize_project_id(&cwd.to_string_lossy()).ok()?;
        if self.projects_dir.join(&project_id).is_dir() {
            Some(project_id)
        } else {
            None
        }
    }

    /// 获取项目目录，允许传 project id；普通路径只会被归一化为已存在的唯一 project id
    pub fn project_dir(&self, project_id: &str) -> Result<PathBuf, ErrorResponse> {
        let project_id = self.normalize_project_id(project_id)?;
        Ok(self.projects_dir.join(project_id))
    }

    pub fn normalize_project_id(&self, raw: &str) -> Result<String, ErrorResponse> {
        if validate_project_id(raw).is_ok() && self.projects_dir.join(raw).is_dir() {
            return Ok(raw.to_string());
        }

        let requested_path = normalize_input_path(raw);
        let normalized = project_path_to_id(&requested_path);
        let candidates: Vec<_> = self
            .list_project_dirs()
            .map_err(|error| ErrorResponse {
                error: "io_error".to_string(),
                message: format!("无法读取项目目录: {error}"),
                available: None,
            })?
            .into_iter()
            .filter_map(|(id, _)| {
                let display = self.project_display_path(&id);
                let id_matches = if cfg!(windows) || looks_like_windows_path(raw) {
                    id.eq_ignore_ascii_case(&normalized) || id.eq_ignore_ascii_case(raw)
                } else {
                    id == normalized || id == raw
                };
                let path_matches =
                    !display.approximate && paths_equal(&display.path, &requested_path, looks_like_windows_path(raw));
                if id_matches || path_matches {
                    Some(serde_json::json!({
                        "id": id,
                        "path": display.path,
                        "path_approximate": display.approximate,
                    }))
                } else {
                    None
                }
            })
            .collect();

        if candidates.len() == 1
            && let Some(id) = candidates[0].get("id").and_then(|v| v.as_str())
        {
            return Ok(id.to_string());
        }

        if candidates.is_empty() && validate_project_id(raw).is_ok() {
            return Ok(raw.to_string());
        }

        let ambiguous = candidates.len() > 1;
        let mut available = serde_json::Map::new();
        available.insert(
            "candidate_project_id".to_string(),
            serde_json::Value::String(normalized),
        );
        available.insert("candidates".to_string(), serde_json::Value::Array(candidates));
        available.insert(
            "examples".to_string(),
            serde_json::json!(["project=<project-id>", "project=<absolute-project-path>"]),
        );

        Err(ErrorResponse {
            error: if ambiguous {
                "project_ambiguous"
            } else {
                "invalid_project_id"
            }
            .to_string(),
            message: format!("project 不能唯一映射到已存在 project: {raw}"),
            available: Some(serde_json::Value::Object(available)),
        })
    }

    pub fn project_display_path(&self, project_id: &str) -> ProjectDisplayPath {
        if let Some(path) = resolve_existing_project_path(project_id) {
            return ProjectDisplayPath {
                path: path.to_string_lossy().to_string(),
                approximate: false,
            };
        }
        ProjectDisplayPath {
            path: project_id_to_display_path(project_id),
            approximate: true,
        }
    }

    /// 列出所有项目目录
    pub fn list_project_dirs(&self) -> std::io::Result<Vec<(String, PathBuf)>> {
        let mut dirs = Vec::new();
        for entry in fs::read_dir(&self.projects_dir)? {
            crate::record_reader::check_work().map_err(|error| std::io::Error::other(error.message))?;
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                let id = entry.file_name().to_string_lossy().to_string();
                dirs.push((id, entry.path()));
            }
        }
        dirs.sort();
        Ok(dirs)
    }

    /// 列出可用项目（用于错误提示）
    pub fn available_projects_json(&self) -> serde_json::Value {
        let projects: Vec<_> = self
            .list_project_dirs()
            .unwrap_or_default()
            .into_iter()
            .map(|(id, _)| {
                let display = self.project_display_path(&id);
                serde_json::json!({
                    "id": id,
                    "path": display.path,
                    "path_approximate": display.approximate,
                })
            })
            .collect();
        serde_json::json!(projects)
    }
}

fn looks_like_windows_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with("\\\\")
        || path.starts_with("//")
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

fn normalize_input_path(raw: &str) -> String {
    let path = if looks_like_windows_path(raw) {
        let path = raw.replace('/', "\\");
        if path
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("\\\\?\\UNC\\"))
        {
            format!("\\\\{}", &path[8..])
        } else {
            path.strip_prefix("\\\\?\\").unwrap_or(&path).to_string()
        }
    } else {
        raw.to_string()
    };
    let canonical = fs::canonicalize(&path)
        .map(|canonical| canonical.to_string_lossy().to_string())
        .unwrap_or(path);
    if let Some(rest) = canonical.strip_prefix("\\\\?\\") {
        if rest.get(..4).is_some_and(|prefix| prefix.eq_ignore_ascii_case("UNC\\")) {
            return format!("\\\\{}", &rest[4..]);
        }
        return rest.to_string();
    }
    canonical
}

fn paths_equal(left: &str, right: &str, windows_path: bool) -> bool {
    let left = normalize_input_path(left);
    let right = normalize_input_path(right);
    if !windows_path {
        return left == right;
    }
    if left.eq_ignore_ascii_case(&right) {
        return true;
    }
    #[cfg(windows)]
    {
        same_local_windows_directory(&left, &right)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(windows)]
fn same_local_windows_directory(left: &str, right: &str) -> bool {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use std::path::{Component, Prefix};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_INFO, FILE_READ_ATTRIBUTES, FileIdInfo, GetDriveTypeW,
        GetFileInformationByHandleEx,
    };

    const DRIVE_FIXED: u32 = 3;
    let (drive, unc) = if left.starts_with(r"\\") {
        (right, left)
    } else {
        (left, right)
    };
    let [letter, b':', b'\\', ..] = drive.as_bytes() else {
        return false;
    };
    if !letter.is_ascii_alphabetic()
        || !matches!(Path::new(unc).components().next(), Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::UNC(host, _) if host.eq_ignore_ascii_case("localhost")))
    {
        return false;
    }
    let root = [u16::from(*letter), u16::from(b':'), u16::from(b'\\'), 0];
    // 文件身份只在同一台电脑内比较，避免把其他 SMB 主机或映射网络盘当作本机卷
    if unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {
        return false;
    }

    let identity = |path: &str| {
        let directory = fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .ok()?;
        let mut info = FILE_ID_INFO::default();
        // 句柄在查询期间保持打开，输出结构与 FileIdInfo 对应
        let success = unsafe {
            GetFileInformationByHandleEx(
                directory.as_raw_handle(),
                FileIdInfo,
                std::ptr::from_mut(&mut info).cast(),
                std::mem::size_of::<FILE_ID_INFO>() as u32,
            )
        } != 0;
        (success && info.FileId.Identifier != [0; 16]).then_some((info.VolumeSerialNumber, info.FileId.Identifier))
    };
    identity(drive).is_some_and(|id| identity(unc) == Some(id))
}

fn resolve_existing_project_path(project_id: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    if let Some(unc) = project_id.strip_prefix("--") {
        let parts: Vec<_> = unc.split('-').collect();
        let mut matches = Vec::new();
        for server_end in 1..parts.len() {
            let server = parts[..server_end].join("-");
            if server.len() > 253 {
                break;
            }
            for share_end in server_end + 1..=parts.len() {
                let share = parts[server_end..share_end].join("-");
                if share.len() > 255 {
                    break;
                }
                let root = PathBuf::from(format!(r"\\{server}\{share}"));
                if root.is_dir() {
                    if share_end == parts.len() {
                        matches.push(root);
                    } else {
                        resolve_path_components(&root, &parts[share_end..].join("-"), &mut matches);
                    }
                }
                if matches.len() > 1 {
                    return None;
                }
            }
        }
        return (matches.len() == 1).then(|| matches.remove(0));
    }
    let (root, remaining) = project_root_and_remaining(project_id)?;
    if remaining.is_empty() {
        return None;
    }
    let mut matches = Vec::new();
    resolve_path_components(&root, remaining, &mut matches);
    (matches.len() == 1).then(|| matches.remove(0))
}

fn resolve_path_components(current: &Path, remaining: &str, matches: &mut Vec<PathBuf>) {
    if matches.len() > 1 {
        return;
    }
    let Ok(entries) = fs::read_dir(current) else {
        return;
    };
    for entry in entries.flatten() {
        let candidate = entry.path();
        if !candidate.is_dir() {
            continue;
        }
        let encoded_name = project_path_to_id(&entry.file_name().to_string_lossy());
        if encoded_name.is_empty() {
            continue;
        }
        let same_name = if cfg!(windows) {
            remaining.eq_ignore_ascii_case(&encoded_name)
        } else {
            remaining == encoded_name
        };
        let next_remaining = if same_name {
            Some("")
        } else if cfg!(windows)
            && remaining.len() > encoded_name.len()
            && remaining
                .get(..encoded_name.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(&encoded_name))
        {
            remaining[encoded_name.len()..].strip_prefix('-')
        } else {
            remaining
                .strip_prefix(&encoded_name)
                .and_then(|suffix| suffix.strip_prefix('-'))
        };
        let Some(next_remaining) = next_remaining else {
            continue;
        };
        if next_remaining.is_empty() {
            matches.push(candidate);
        } else {
            resolve_path_components(&candidate, next_remaining, matches);
        }
        if matches.len() > 1 {
            return;
        }
    }
}

#[cfg(unix)]
fn project_root_and_remaining(project_id: &str) -> Option<(PathBuf, &str)> {
    Some((PathBuf::from("/"), project_id.strip_prefix('-')?))
}

#[cfg(windows)]
fn project_root_and_remaining(project_id: &str) -> Option<(PathBuf, &str)> {
    let bytes = project_id.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || &bytes[1..3] != b"--" {
        return None;
    }
    Some((PathBuf::from(format!("{}:\\", &project_id[..1])), &project_id[3..]))
}

#[cfg(not(any(unix, windows)))]
fn project_root_and_remaining(_: &str) -> Option<(PathBuf, &str)> {
    None
}

/// 校验 project_id 字符白名单,拒绝路径注入字符
fn validate_project_id(project_id: &str) -> Result<(), ErrorResponse> {
    if project_id.is_empty() {
        return Err(ErrorResponse {
            error: "invalid_project_id".to_string(),
            message: "project_id 不能为空".to_string(),
            available: None,
        });
    }
    if project_id.starts_with('.') {
        return Err(ErrorResponse {
            error: "invalid_project_id".to_string(),
            message: format!("project_id 不允许以 `.` 开头: {project_id}"),
            available: None,
        });
    }
    let allowed = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    if !project_id.chars().all(allowed) {
        return Err(ErrorResponse {
            error: "invalid_project_id".to_string(),
            message: format!("project_id 仅允许字母、数字、`-`、`_`,实际值: {project_id}"),
            available: None,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process;

    #[test]
    fn resolves_existing_project_paths_without_losing_punctuation() {
        let temp_root = env::temp_dir().join(format!("mcp-project-path-test-{}", process::id()));
        fs::remove_dir_all(&temp_root).ok();
        let project_path = temp_root.join("claude-tools").join("dev_foo").join(".local");
        fs::create_dir_all(&project_path).unwrap();
        let project_path = PathBuf::from(normalize_input_path(&project_path.to_string_lossy()));
        let project_id = project_path_to_id(&project_path.to_string_lossy());
        let projects_dir = temp_root.join("projects");
        fs::create_dir_all(projects_dir.join(&project_id)).unwrap();
        let config = Config { projects_dir };

        let display = config.project_display_path(&project_id);
        assert_eq!(display.path, project_path.to_string_lossy());
        assert!(!display.approximate);
        assert_eq!(
            config.normalize_project_id(&project_path.to_string_lossy()).unwrap(),
            project_id
        );
        assert_eq!(project_path_to_id("/home/a_b/.cache/x y"), "-home-a-b--cache-x-y");

        fs::remove_dir_all(&temp_root).ok();
    }

    #[test]
    fn marks_nonexistent_project_paths_as_approximate() {
        let config = Config {
            projects_dir: env::temp_dir(),
        };
        let project_id = format!("-mcp-missing-project-path-{}", process::id());
        let display = config.project_display_path(&project_id);
        assert!(display.approximate);
        assert_eq!(display.path, project_id_to_display_path(&project_id));
    }

    #[test]
    fn windows_path_aliases_match_existing_ids_and_reject_ambiguity() {
        let root = env::temp_dir().join(format!("mcp-project-alias-test-{}", process::id()));
        fs::create_dir_all(&root).unwrap();
        let config = Config {
            projects_dir: root.clone(),
        };
        fs::create_dir_all(root.join("C--Work-Repo")).unwrap();
        fs::create_dir_all(root.join("--Server-Share-Repo")).unwrap();
        assert_eq!(config.normalize_project_id(r"c:\work\repo").unwrap(), "C--Work-Repo");
        assert_eq!(
            config.normalize_project_id("//server/share/repo").unwrap(),
            "--Server-Share-Repo"
        );
        assert_eq!(
            config.normalize_project_id(r"\\?\UNC\SERVER\SHARE\REPO").unwrap(),
            "--Server-Share-Repo"
        );

        match fs::create_dir(root.join("c--work-repo")) {
            Ok(()) => assert_eq!(
                config.normalize_project_id(r"c:\work\repo").unwrap_err().error,
                "project_ambiguous"
            ),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                assert_eq!(config.list_project_dirs().unwrap().len(), 2);
                assert_eq!(config.normalize_project_id(r"c:\work\repo").unwrap(), "C--Work-Repo");
            }
            Err(error) => panic!("failed to create case-variant project: {error}"),
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn existing_alias_is_canonicalized_before_project_lookup() {
        let root = env::temp_dir().join(format!("mcp-project-canonical-test-{}", process::id()));
        fs::create_dir_all(root.join("real")).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("alias")).unwrap();
        let id = project_path_to_id(&root.join("real").to_string_lossy());
        fs::create_dir_all(root.join("projects").join(&id)).unwrap();
        let config = Config {
            projects_dir: root.join("projects"),
        };
        assert_eq!(
            config
                .normalize_project_id(&root.join("alias").to_string_lossy())
                .unwrap(),
            id
        );
        let alias_id = project_path_to_id(&root.join("alias").to_string_lossy());
        assert_ne!(alias_id, id);
        fs::create_dir(config.projects_dir.join(&alias_id)).unwrap();
        let error = config
            .normalize_project_id(&root.join("real").to_string_lossy())
            .unwrap_err();
        assert_eq!(error.error, "project_ambiguous");
        assert_eq!(error.available.unwrap()["candidates"].as_array().unwrap().len(), 2);
        fs::remove_dir_all(root).unwrap();
    }
}
