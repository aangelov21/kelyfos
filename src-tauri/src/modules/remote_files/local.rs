//! The Files tab's other side: this computer's folders, listed the same way
//! as the host's so one view draws both.
//!
//! Only listing and making a folder. Renaming and deleting local files are
//! the system file manager's job, and a file browser that can delete on both
//! sides is one wrong pane away from deleting on the wrong one.

use std::path::{Path, PathBuf};

use super::copy::local_err;
use super::{FileEntry, FileListing};

/// Entries listed per folder, as on the server.
const MAX_ENTRIES: usize = super::sftp::MAX_ENTRIES;

/// `\\?\C:\x` (what canonicalize returns on Windows) as people write it,
/// `C:\x`; a network path keeps its `\\server\share` form.
fn plain(p: PathBuf) -> String {
    let s = p.to_string_lossy().into_owned();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    match s.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        _ => s,
    }
}

/// The drives, as a listing of folders. Listed at "" on Windows, which has
/// no single root; elsewhere "" is "/".
#[cfg(windows)]
fn roots() -> FileListing {
    // SAFETY: no arguments, returns a bitmask.
    let mask = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
    let entries = (0..26u8)
        .filter(|i| mask & (1 << i) != 0)
        .map(|i| {
            let letter = (b'A' + i) as char;
            FileEntry {
                name: format!("{letter}:"),
                path: format!(r"{letter}:\"),
                is_dir: true,
                is_link: false,
                hidden: false,
                size: None,
                modified: None,
            }
        })
        .collect();
    FileListing { path: String::new(), parent: None, entries, truncated: false }
}

#[cfg(windows)]
fn hidden(meta: &std::fs::Metadata) -> (bool, bool) {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    const SYSTEM: u32 = 0x4;
    let a = meta.file_attributes();
    (a & HIDDEN != 0, a & HIDDEN != 0 && a & SYSTEM != 0)
}

#[cfg(not(windows))]
fn hidden(_meta: &std::fs::Metadata) -> (bool, bool) {
    (false, false)
}

fn secs(t: std::io::Result<std::time::SystemTime>) -> Option<u32> {
    let d = t.ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    u32::try_from(d.as_secs()).ok()
}

/// A folder here: `None` is the home folder, `""` the drives (Windows) or
/// "/". Folders first, then by name, as on the host's side.
#[tauri::command(async)]
pub fn local_files_list(path: Option<String>) -> Result<FileListing, String> {
    let dir = match path.as_deref() {
        None => dirs::home_dir().ok_or("This computer has no home folder.")?,
        #[cfg(windows)]
        Some("") => return Ok(roots()),
        #[cfg(not(windows))]
        Some("") => PathBuf::from("/"),
        Some(p) => {
            // "C:" alone means "wherever C: last was" to Windows; here it is
            // the drive.
            let p = if p.len() == 2 && p.ends_with(':') { format!(r"{p}\") } else { p.to_string() };
            PathBuf::from(p)
        }
    };
    if !dir.is_absolute() {
        return Err("Type a full path, starting from a drive or /.".into());
    }
    let dir = std::fs::canonicalize(&dir).map_err(local_err)?;
    let read = std::fs::read_dir(&dir).map_err(local_err)?;

    let mut entries = Vec::new();
    let mut truncated = false;
    for entry in read.flatten() {
        if entries.len() >= MAX_ENTRIES {
            truncated = true;
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(meta) = entry.metadata() else { continue };
        let (is_hidden, protected) = hidden(&meta);
        // What Explorer hides even with hidden files shown: the system's own
        // (the "Application Data" style links in a home folder, all of them
        // refusing to open).
        if protected {
            continue;
        }
        let is_link = meta.file_type().is_symlink();
        let target = if is_link { std::fs::metadata(entry.path()).ok() } else { None };
        let is_dir = target.as_ref().map_or(meta.is_dir(), |m| m.is_dir());
        let size = if is_dir { None } else { Some(target.as_ref().map_or(meta.len(), |m| m.len())) };
        entries.push(FileEntry {
            path: plain(dir.join(&name)),
            hidden: is_hidden || name.starts_with('.'),
            name,
            is_dir,
            is_link,
            size,
            modified: secs(meta.modified()),
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));

    let parent = match dir.parent() {
        Some(p) => Some(plain(p.to_path_buf())),
        // A drive's root: up from there is the list of drives.
        None if cfg!(windows) => Some(String::new()),
        None => None,
    };
    Ok(FileListing { path: plain(dir), parent, entries, truncated })
}

#[tauri::command(async)]
pub fn local_files_mkdir(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.is_absolute() || p.file_name().is_none() {
        return Err("That is not a folder on this computer.".into());
    }
    std::fs::create_dir(p).map_err(local_err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verbatim_paths_read_as_people_write_them() {
        assert_eq!(plain(PathBuf::from(r"\\?\C:\Users\x")), r"C:\Users\x");
        assert_eq!(plain(PathBuf::from(r"\\?\UNC\server\share\x")), r"\\server\share\x");
        assert_eq!(plain(PathBuf::from("/home/x")), "/home/x");
    }

    #[test]
    fn lists_a_folder_folders_first() {
        let d = std::env::temp_dir().join(format!("kelyfos-local-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(d.join("b-dir")).unwrap();
        std::fs::write(d.join("a.txt"), b"hi").unwrap();
        std::fs::write(d.join(".env"), b"x").unwrap();
        let l = local_files_list(Some(d.to_string_lossy().into_owned())).unwrap();
        let names: Vec<_> = l.entries.iter().map(|e| (e.name.as_str(), e.is_dir, e.size, e.hidden)).collect();
        assert_eq!(names, vec![("b-dir", true, None, false), (".env", false, Some(1), true), ("a.txt", false, Some(2), false)]);
        assert!(l.parent.is_some());
        assert!(!l.path.starts_with(r"\\?\"));

        local_files_mkdir(d.join("new").to_string_lossy().into_owned()).unwrap();
        assert!(d.join("new").is_dir());
        assert_eq!(local_files_mkdir(d.join("new").to_string_lossy().into_owned()).unwrap_err(), "Something with that name is already there.");
        assert!(local_files_list(Some("relative".into())).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn home_and_the_top() {
        assert!(local_files_list(None).is_ok());
        let top = local_files_list(Some(String::new())).unwrap();
        assert!(!top.entries.is_empty());
        assert!(top.parent.is_none());
    }
}
