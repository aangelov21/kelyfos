//! A space's project folder, read for the Changes and Files panels: its git
//! status, the diff of one file, the entries of one directory, and opening a
//! file in the program the system uses for it.
//!
//! Every command takes a space id, never a path to start from. The folder is
//! looked up in the database and every path the frontend names is resolved
//! inside it, so these commands can only ever see the projects the user made
//! spaces for; a relative path that climbs out (`..`, a symlink) is refused.

use std::path::{Path, PathBuf};

use rusqlite::params;
use serde::Serialize;

use crate::modules::storage::Db;

/// Status lines read at most. A repository with more changes than this is
/// mid-merge or mid-generate, and the panel shows the first ones and says so.
const MAX_CHANGES: usize = 1_000;
/// Diff output kept at most; past this the panel says it was cut.
const MAX_DIFF_BYTES: usize = 512 * 1024;
/// An untracked file is shown as all-new lines, from at most this much of it.
const MAX_NEW_FILE_BYTES: u64 = 256 * 1024;
/// Entries listed for one directory at most (node_modules has tens of thousands).
const MAX_DIR_ENTRIES: usize = 2_000;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitChange {
    pub path: String,
    /// git's two status letters: staged (X) and in the working tree (Y);
    /// "??" for an untracked file.
    pub index: String,
    pub worktree: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    /// None when the folder is not a git repository.
    pub branch: Option<String>,
    pub changes: Vec<GitChange>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub is_dir: bool,
}

/// The space's folder, canonical. Errors are for the user to read.
fn space_root(db: &Db, space_id: &str) -> Result<PathBuf, String> {
    let folder: String = {
        let conn = db.0.lock().unwrap();
        conn.query_row(
            "SELECT folder FROM workspaces WHERE id = ?1 AND kind = 'space'",
            params![space_id],
            |r| r.get(0),
        )
        .map_err(|_| "That space no longer exists.".to_string())?
    };
    if folder.is_empty() {
        return Err("This space has no folder. Pick one in its settings.".into());
    }
    PathBuf::from(&folder)
        .canonicalize()
        .map_err(|_| format!("The space's folder is not there any more: {folder}"))
}

/// `rel` inside `root`, existing, and still inside once links are followed.
fn resolve(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim_start_matches(['/', '\\']);
    let candidate = Path::new(rel);
    if candidate.is_absolute() || candidate.components().any(|c| matches!(c, std::path::Component::Prefix(_))) {
        return Err("Only paths inside the space's folder can be opened.".into());
    }
    let full = root
        .join(candidate)
        .canonicalize()
        .map_err(|_| format!("Not found: {rel}"))?;
    if !full.starts_with(root) {
        return Err("Only paths inside the space's folder can be opened.".into());
    }
    Ok(full)
}

fn git(root: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    crate::modules::process::command("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .map_err(|_| "git was not found on this computer.".to_string())
}

/// `git status --porcelain=v1 -z`: "XY path" entries separated by NUL, a
/// rename or copy followed by one more entry holding the original path.
fn parse_status(out: &[u8]) -> (Vec<GitChange>, bool) {
    let text = String::from_utf8_lossy(out);
    let mut parts = text.split('\0').filter(|p| !p.is_empty());
    let mut changes = Vec::new();
    let mut truncated = false;
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let (x, y) = (&entry[0..1], &entry[1..2]);
        if x == "R" || x == "C" || y == "R" || y == "C" {
            parts.next(); // the original path; the new one is what is shown
        }
        if changes.len() == MAX_CHANGES {
            truncated = true;
            break;
        }
        changes.push(GitChange { path: entry[3..].to_string(), index: x.into(), worktree: y.into() });
    }
    (changes, truncated)
}

/// An untracked file as a diff of all-new lines, so the panel reads one way.
fn new_file_diff(rel: &str, bytes: &[u8]) -> String {
    if bytes.contains(&0) {
        return format!("New file {rel} (binary, not shown)");
    }
    let text = String::from_utf8_lossy(bytes);
    let mut out = format!("New file {rel}\n");
    for line in text.lines() {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    out
}

fn cap(mut text: String) -> String {
    if text.len() > MAX_DIFF_BYTES {
        let mut cut = MAX_DIFF_BYTES;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str("\n[diff cut here: it is longer than the panel shows]");
    }
    text
}

#[tauri::command(async)]
pub fn space_git_status(db: tauri::State<Db>, space_id: String) -> Result<GitStatus, String> {
    let root = space_root(&db, &space_id)?;
    let branch = git(&root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    if branch.is_none() {
        return Ok(GitStatus { branch: None, changes: vec![], truncated: false });
    }
    let out = git(&root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let (changes, truncated) = parse_status(&out.stdout);
    Ok(GitStatus { branch, changes, truncated })
}

/// The diff of one changed file: staged or not as asked; an untracked file
/// shown whole, as new lines.
#[tauri::command(async)]
pub fn space_git_diff(db: tauri::State<Db>, space_id: String, path: String, staged: bool) -> Result<String, String> {
    let root = space_root(&db, &space_id)?;
    // A deleted file no longer exists, so it cannot be resolved; its name is
    // still checked for climbing out before git sees it.
    if Path::new(&path).is_absolute() || path.split(['/', '\\']).any(|p| p == "..") {
        return Err("Only paths inside the space's folder can be shown.".into());
    }
    let mut args = vec!["diff", "--no-color", "--no-ext-diff"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    args.push(&path);
    let out = git(&root, &args)?;
    let diff = String::from_utf8_lossy(&out.stdout).to_string();
    if !diff.trim().is_empty() || staged {
        return Ok(cap(diff));
    }
    // Nothing from git diff: an untracked file, shown whole.
    let full = resolve(&root, &path)?;
    if full.is_dir() {
        return Ok(format!("New folder {path}"));
    }
    let mut bytes = Vec::new();
    use std::io::Read;
    std::fs::File::open(&full)
        .and_then(|f| f.take(MAX_NEW_FILE_BYTES).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    Ok(cap(new_file_diff(&path, &bytes)))
}

/// One directory of the space, folders first. `.git` is left out: nothing in
/// it is meant to be opened by hand.
#[tauri::command(async)]
pub fn space_list_dir(db: tauri::State<Db>, space_id: String, rel: String) -> Result<Vec<DirEntry>, String> {
    let root = space_root(&db, &space_id)?;
    let dir = resolve(&root, &rel)?;
    let mut entries: Vec<DirEntry> = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name() != ".git")
        .take(MAX_DIR_ENTRIES)
        .map(|e| DirEntry {
            name: e.file_name().to_string_lossy().into_owned(),
            is_dir: e.file_type().map(|t| t.is_dir()).unwrap_or(false),
        })
        .collect();
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(entries)
}

/// Open a file of the space in the program the system uses for its type.
#[tauri::command(async)]
pub fn space_open_file(app: tauri::AppHandle, db: tauri::State<Db>, space_id: String, rel: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let root = space_root(&db, &space_id)?;
    let full = resolve(&root, &rel)?;
    app.opener()
        .open_path(full.to_string_lossy(), None::<&str>)
        .map_err(|e| format!("Could not open it: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_entries_renames_and_untracked() {
        let out = b" M src/app.ts\0R  new.ts\0old.ts\0?? notes.md\0A  added.ts\0";
        let (changes, truncated) = parse_status(out);
        assert!(!truncated);
        let paths: Vec<_> = changes.iter().map(|c| (c.index.as_str(), c.worktree.as_str(), c.path.as_str())).collect();
        assert_eq!(
            paths,
            vec![(" ", "M", "src/app.ts"), ("R", " ", "new.ts"), ("?", "?", "notes.md"), ("A", " ", "added.ts")]
        );
    }

    #[test]
    fn new_files_read_as_added_lines_and_binaries_are_named_only() {
        assert_eq!(new_file_diff("a.txt", b"one\ntwo\n"), "New file a.txt\n+one\n+two\n");
        assert_eq!(new_file_diff("img.png", b"\x89PNG\0\0"), "New file img.png (binary, not shown)");
    }

    #[test]
    fn paths_cannot_leave_the_folder() {
        let dir = std::env::temp_dir().join(format!("kelyfos-space-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("a.txt"), "x").unwrap();
        let root = dir.canonicalize().unwrap();
        assert!(resolve(&root, "src/a.txt").is_ok());
        assert!(resolve(&root, "").is_ok());
        assert!(resolve(&root, "../").is_err());
        assert!(resolve(&root, "src/../../").is_err());
        let outside = std::env::temp_dir().canonicalize().unwrap();
        assert!(resolve(&root, outside.to_str().unwrap()).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }
}
