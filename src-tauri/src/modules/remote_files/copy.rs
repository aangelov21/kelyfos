//! Copying between this computer and a host, a file or a whole folder, in
//! either direction: the two sides of the Files tab.
//!
//! A copy walks its tree first, so progress has a total and a tree too big to
//! copy this way is refused before anything is written. Links to folders are
//! skipped rather than followed (a link back up the tree would never end);
//! links to files are copied as the file. A name from the server that cannot
//! be a name on this computer is skipped, never cleaned up into a different
//! one: a server picks the names it sends, and "..\x" is a name on Unix.

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::AtomicBool;

use super::sftp::{self, Sftp};

/// Files and folders one copy may hold. Past this it is a job for rsync or
/// scp in the terminal, and the walk alone (one round trip per remote
/// folder) would already keep the user waiting.
pub const MAX_ITEMS: usize = 50_000;

/// Skipped names kept for the message; the count covers the rest.
const MAX_SKIPPED_LISTED: usize = 20;

/// One thing to copy. `rel` is its path below the item being copied, empty
/// for the item itself.
struct Item<S> {
    src: S,
    rel: Vec<String>,
    is_dir: bool,
    size: u64,
}

#[derive(Debug, Default)]
pub struct Outcome {
    pub bytes: u64,
    pub files: u64,
    /// Paths below the copied item that were left out, and why they all
    /// were: links to folders, special files, names this side cannot use.
    pub skipped: Vec<String>,
    pub skipped_count: usize,
}

impl Outcome {
    fn skip(&mut self, rel: &[String], name: &str) {
        self.skipped_count += 1;
        if self.skipped.len() < MAX_SKIPPED_LISTED {
            let mut p = rel.join("/");
            if !p.is_empty() {
                p.push('/');
            }
            p.push_str(name);
            self.skipped.push(p);
        }
    }
}

fn too_many() -> String {
    format!("That is more than {MAX_ITEMS} files and folders. Copy it from the terminal instead (scp or rsync).")
}

pub fn local_err(e: std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::NotFound => "No such file or folder.".into(),
        std::io::ErrorKind::PermissionDenied => "Permission denied.".into(),
        std::io::ErrorKind::AlreadyExists => "Something with that name is already there.".into(),
        _ => format!("{e}."),
    }
}

/// Why a file could not be written here. A refusal names the folder and what
/// to do: the usual cause is a folder the system keeps for itself (`C:\`,
/// `Program Files`), which the left side happily lists.
fn write_err(target: &Path, e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::PermissionDenied {
        let dir = target.parent().map(|p| p.display().to_string()).unwrap_or_default();
        return format!(
            "This computer does not let Kelyfos write in {dir}. Open one of your own folders on the left (Downloads, Desktop, a project) and copy again."
        );
    }
    format!("{}: {}", target.display(), local_err(e))
}

/// Whether `name` can be one file's name here, as it is. Windows' rules are
/// checked on every platform when `windows` says so, which is how the tests
/// on macOS cover them.
fn safe_name(name: &str, windows: bool) -> bool {
    if name.is_empty() || name == "." || name == ".." || name.len() > 255 {
        return false;
    }
    if name.chars().any(|c| c.is_control() || c == '/') {
        return false;
    }
    if windows {
        if name.chars().any(|c| matches!(c, '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')) {
            return false;
        }
        // Windows drops these silently, so "a." would land as "a".
        if name.ends_with('.') || name.ends_with(' ') {
            return false;
        }
        let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
        let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || (stem.len() == 4
                && (stem.starts_with("COM") || stem.starts_with("LPT"))
                && stem.as_bytes()[3].is_ascii_digit());
        if device {
            return false;
        }
    }
    true
}

pub fn safe_local_name(name: &str) -> bool {
    if !safe_name(name, cfg!(windows)) {
        return false;
    }
    // And whatever this platform's own parser makes of it is one plain name.
    let mut parts = Path::new(name).components();
    matches!((parts.next(), parts.next()), (Some(Component::Normal(_)), None))
}

// ---------- this computer → the host ----------

fn walk_local(root: &Path, out: &mut Outcome) -> Result<Vec<Item<PathBuf>>, String> {
    // The item itself is followed if it is a link: the user picked it.
    let meta = std::fs::metadata(root).map_err(local_err)?;
    if !meta.is_dir() {
        return Ok(vec![Item { src: root.to_path_buf(), rel: vec![], is_dir: false, size: meta.len() }]);
    }
    let mut items = vec![Item { src: root.to_path_buf(), rel: vec![], is_dir: true, size: 0 }];
    let mut stack = vec![(root.to_path_buf(), Vec::<String>::new())];
    while let Some((dir, rel)) = stack.pop() {
        let read = std::fs::read_dir(&dir).map_err(|e| format!("{}: {}", dir.display(), local_err(e)))?;
        for entry in read {
            let entry = entry.map_err(local_err)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                out.skip(&rel, &name);
                continue;
            };
            let mut child = rel.clone();
            child.push(name.clone());
            if kind.is_dir() {
                items.push(Item { src: path.clone(), rel: child.clone(), is_dir: true, size: 0 });
                stack.push((path, child));
            } else {
                // A link to a file is copied as the file; to a folder, skipped.
                match std::fs::metadata(&path) {
                    Ok(m) if m.is_file() => items.push(Item { src: path, rel: child, is_dir: false, size: m.len() }),
                    _ => out.skip(&rel, &name),
                }
            }
            if items.len() > MAX_ITEMS {
                return Err(too_many());
            }
        }
    }
    Ok(items)
}

fn ensure_remote_dir(sftp: &Sftp, path: &str) -> Result<(), String> {
    match sftp.mkdir(path) {
        Ok(()) => Ok(()),
        Err(_) if sftp.stat(path).map(|a| a.is_dir()).unwrap_or(false) => Ok(()),
        Err(e) => Err(format!("{path}: {e}")),
    }
}

/// Copy `local` (a file or a folder) into `remote_dir` on the host, under its
/// own name. `progress` is told bytes done and the total.
pub fn upload(
    sftp: &Sftp,
    local: &Path,
    remote_dir: &str,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<Outcome, String> {
    let name = local
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or("Pick a file or a folder, not a whole drive.")?;
    let mut out = Outcome::default();
    let items = walk_local(local, &mut out)?;
    let total: u64 = items.iter().map(|i| i.size).sum();
    let base = sftp::join(remote_dir, &name);
    for item in &items {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(sftp::CANCELLED.into());
        }
        let target = item.rel.iter().fold(base.clone(), |p, n| sftp::join(&p, n));
        if item.is_dir {
            ensure_remote_dir(sftp, &target)?;
            continue;
        }
        let mut file = std::fs::File::open(&item.src).map_err(|e| format!("{}: {}", item.src.display(), local_err(e)))?;
        let handle = sftp.create(&target).map_err(|e| format!("{target}: {e}"))?;
        let before = out.bytes;
        let copied = sftp.upload(&handle, &mut file, cancel, |d| progress(before + d, total));
        let closed = sftp.close(&handle);
        match copied.and_then(|n| closed.map(|_| n)) {
            Ok(n) => {
                out.bytes = before + n;
                out.files += 1;
            }
            Err(e) => {
                // A half-written file looks like a whole one later.
                let _ = sftp.remove(&target);
                return Err(if e == sftp::CANCELLED { e } else { format!("{target}: {e}") });
            }
        }
    }
    Ok(out)
}

// ---------- the host → this computer ----------

fn walk_remote(sftp: &Sftp, root: &str, out: &mut Outcome) -> Result<Vec<Item<String>>, String> {
    let attrs = sftp.stat(root)?;
    if !attrs.is_dir() {
        return Ok(vec![Item { src: root.to_string(), rel: vec![], is_dir: false, size: attrs.size.unwrap_or(0) }]);
    }
    let mut items = vec![Item { src: root.to_string(), rel: vec![], is_dir: true, size: 0 }];
    let mut stack = vec![(root.to_string(), Vec::<String>::new())];
    while let Some((dir, rel)) = stack.pop() {
        let (entries, truncated) = sftp.read_dir(&dir).map_err(|e| format!("{dir}: {e}"))?;
        if truncated {
            return Err(too_many());
        }
        for e in entries {
            if !safe_local_name(&e.name) {
                out.skip(&rel, &e.name);
                continue;
            }
            let full = sftp::join(&dir, &e.name);
            let mut child = rel.clone();
            child.push(e.name.clone());
            if e.attrs.is_link() {
                match sftp.stat(&full) {
                    Ok(a) if a.is_file() => items.push(Item { src: full, rel: child, is_dir: false, size: a.size.unwrap_or(0) }),
                    _ => out.skip(&rel, &e.name),
                }
            } else if e.attrs.is_dir() {
                items.push(Item { src: full.clone(), rel: child.clone(), is_dir: true, size: 0 });
                stack.push((full, child));
            } else if e.attrs.is_file() {
                items.push(Item { src: full, rel: child, is_dir: false, size: e.attrs.size.unwrap_or(0) });
            } else {
                out.skip(&rel, &e.name);
            }
            if items.len() > MAX_ITEMS {
                return Err(too_many());
            }
        }
    }
    Ok(items)
}

/// Copy `remote` (a file or a folder) into `local_dir`, under its own name.
pub fn download(
    sftp: &Sftp,
    remote: &str,
    local_dir: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<Outcome, String> {
    let name = remote.trim_end_matches('/').rsplit('/').next().unwrap_or_default();
    if name.is_empty() {
        return Err("Pick a file or a folder, not the whole server.".into());
    }
    if !safe_local_name(name) {
        return Err(format!("\"{name}\" cannot be a file name on this computer. Rename it on the server first."));
    }
    let mut out = Outcome::default();
    let items = walk_remote(sftp, remote, &mut out)?;
    let total: u64 = items.iter().map(|i| i.size).sum();
    let base = local_dir.join(name);
    for item in &items {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(sftp::CANCELLED.into());
        }
        let target = item.rel.iter().fold(base.clone(), |p, n| p.join(n));
        if item.is_dir {
            std::fs::create_dir_all(&target).map_err(|e| write_err(&target, e))?;
            continue;
        }
        let mut file = std::fs::File::create(&target).map_err(|e| write_err(&target, e))?;
        let before = out.bytes;
        let copied = sftp
            .download(&item.src, &mut file, cancel, |d| progress(before + d, total))
            .and_then(|n| file.sync_all().map(|_| n).map_err(local_err));
        match copied {
            Ok(n) => {
                out.bytes = before + n;
                out.files += 1;
            }
            Err(e) => {
                drop(file);
                let _ = std::fs::remove_file(&target);
                return Err(if e == sftp::CANCELLED { e } else { format!("{}: {e}", item.src) });
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_from_a_server_are_one_plain_name() {
        for ok in ["index.php", ".env", "a b", "ναι.txt", "console.log"] {
            assert!(safe_name(ok, true), "{ok}");
            assert!(safe_name(ok, false), "{ok}");
        }
        for bad in ["", ".", "..", "a/b", "a\0b", "a\nb"] {
            assert!(!safe_name(bad, true), "{bad:?}");
            assert!(!safe_name(bad, false), "{bad:?}");
        }
        // Fine on Unix, not a name (or not the same name) on Windows.
        for windows_only in ["..\\x", "a:b", "what?", "trailing.", "trailing ", "CON", "nul.txt", "COM1", "lpt9.log"] {
            assert!(!safe_name(windows_only, true), "{windows_only}");
            assert!(safe_name(windows_only, false), "{windows_only}");
        }
        assert!(safe_name("COM10", true));
        assert!(!safe_local_name(".."));
        assert!(safe_local_name("app.css"));
    }

    /// A folder goes up and comes back whole, against OpenSSH's own server.
    #[test]
    fn a_folder_goes_up_and_comes_back_the_same() {
        use crate::modules::remote_files::sftp::tests::{connect, remote, tempdir};
        let Some((sftp, mut child, _children)) = connect() else {
            eprintln!("no sftp-server here; skipped");
            return;
        };
        let work = tempdir("copy");
        let src = work.join("site");
        std::fs::create_dir_all(src.join("css").join("empty")).unwrap();
        std::fs::write(src.join("index.php"), b"<?php echo 1;").unwrap();
        let big: Vec<u8> = (0..(sftp::CHUNK * 40 + 7)).map(|i| (i * 7 % 253) as u8).collect();
        std::fs::write(src.join("css").join("app.bin"), &big).unwrap();
        let up = work.join("server");
        std::fs::create_dir_all(&up).unwrap();

        let never = AtomicBool::new(false);
        let mut last = (0, 0);
        let o = upload(&sftp, &src, &remote(&up), &never, |d, t| last = (d, t)).unwrap();
        assert_eq!(o.files, 2);
        assert_eq!(o.bytes as usize, big.len() + 13);
        assert_eq!(last, (o.bytes, o.bytes));
        assert_eq!(std::fs::read(up.join("site").join("css").join("app.bin")).unwrap(), big);
        assert!(up.join("site").join("css").join("empty").is_dir());

        // Again over itself: folders already there are fine, files replaced.
        upload(&sftp, &src, &remote(&up), &never, |_, _| {}).unwrap();

        let down = work.join("back");
        std::fs::create_dir_all(&down).unwrap();
        let o = download(&sftp, &remote(&up.join("site")), &down, &never, |_, _| {}).unwrap();
        assert_eq!((o.files, o.skipped_count), (2, 0));
        assert_eq!(std::fs::read(down.join("site").join("index.php")).unwrap(), b"<?php echo 1;");
        assert_eq!(std::fs::read(down.join("site").join("css").join("app.bin")).unwrap(), big);
        assert!(down.join("site").join("css").join("empty").is_dir());

        // One file on its own, and a cancelled copy leaves nothing half done.
        let o = download(&sftp, &remote(&up.join("site").join("index.php")), &work, &never, |_, _| {}).unwrap();
        assert_eq!(o.files, 1);
        assert!(work.join("index.php").is_file());
        let gone = work.join("gone");
        std::fs::create_dir_all(&gone).unwrap();
        let err = download(&sftp, &remote(&up.join("site")), &gone, &AtomicBool::new(true), |_, _| {}).unwrap_err();
        assert_eq!(err, sftp::CANCELLED);

        let _ = child.kill();
        let _ = std::fs::remove_dir_all(&work);
    }

    #[test]
    fn a_refused_folder_says_where_to_go_instead() {
        let target = Path::new("/").join("system").join("a.png");
        let denied = write_err(&target, std::io::ErrorKind::PermissionDenied.into());
        assert!(denied.starts_with("This computer does not let Kelyfos write in "), "{denied}");
        assert!(denied.contains("system"), "{denied}");
        assert!(denied.contains("Downloads"), "{denied}");
        let other = write_err(&target, std::io::ErrorKind::NotFound.into());
        assert!(other.ends_with("No such file or folder."), "{other}");
    }

    #[test]
    fn skipped_paths_are_listed_up_to_a_limit() {
        let mut o = Outcome::default();
        for i in 0..(MAX_SKIPPED_LISTED + 5) {
            o.skip(&["a".into(), "b".into()], &format!("f{i}"));
        }
        o.skip(&[], "top");
        assert_eq!(o.skipped_count, MAX_SKIPPED_LISTED + 6);
        assert_eq!(o.skipped.len(), MAX_SKIPPED_LISTED);
        assert_eq!(o.skipped[0], "a/b/f0");
    }
}
