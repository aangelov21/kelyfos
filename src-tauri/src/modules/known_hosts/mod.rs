//! ~/.ssh/known_hosts, readable and prunable without a text editor.
//!
//! The file is OpenSSH's. Kelyfos lists it and removes the lines the user
//! picks, with the care `ssh-keygen -R` takes: the previous file is kept as
//! known_hosts.old, and the new one is written beside it and renamed into
//! place, so a crash leaves one whole file and never half of one. A line is
//! removed only if it still reads exactly as it did when it was listed, so a
//! file ssh appended to in the meantime is never cut in the wrong place.
//!
//! Hashed names (`|1|…`, HashKnownHosts) cannot be read back. Finding which
//! line belongs to a host is left to OpenSSH itself (`ssh-keygen -F`), which
//! knows how to hash a name the same way.

use std::collections::HashMap;
use std::path::PathBuf;

use base64::Engine;
use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHost {
    /// 1-based, as OpenSSH reports it.
    line: usize,
    /// The line as it is in the file; sent back on removal as a check.
    text: String,
    /// Names and addresses the key is for; empty when hashed.
    hosts: Vec<String>,
    hashed: bool,
    /// `@cert-authority` or `@revoked`, when the line has one.
    marker: Option<String>,
    key_type: String,
    /// `SHA256:…`, as `ssh` and `ssh-keygen -l` print it.
    fingerprint: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHostsFile {
    path: String,
    exists: bool,
    entries: Vec<KnownHost>,
    /// Lines that are not comments but could not be read.
    skipped: usize,
}

fn file() -> Result<PathBuf, String> {
    dirs::home_dir()
        .map(|h| h.join(".ssh").join("known_hosts"))
        .ok_or_else(|| "Your home folder could not be found.".to_string())
}

fn fingerprint(key_b64: &str) -> Option<String> {
    let key = base64::engine::general_purpose::STANDARD.decode(key_b64).ok()?;
    let digest = Sha256::digest(&key);
    Some(format!("SHA256:{}", base64::engine::general_purpose::STANDARD_NO_PAD.encode(digest)))
}

pub fn parse(text: &str) -> (Vec<KnownHost>, usize) {
    let mut entries = Vec::new();
    let mut skipped = 0;
    for (i, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let mut first = parts.next();
        let marker = match first {
            Some(m) if m.starts_with('@') => {
                first = parts.next();
                Some(m.to_string())
            }
            _ => None,
        };
        let parsed = (|| {
            let hosts_field = first?;
            let key_type = parts.next()?;
            let fingerprint = fingerprint(parts.next()?)?;
            let hashed = hosts_field.starts_with('|');
            Some(KnownHost {
                line: i + 1,
                text: raw.trim_end_matches('\r').to_string(),
                hosts: if hashed { Vec::new() } else { hosts_field.split(',').map(str::to_string).collect() },
                hashed,
                marker: marker.clone(),
                key_type: key_type.to_string(),
                fingerprint,
            })
        })();
        match parsed {
            Some(e) => entries.push(e),
            None => skipped += 1,
        }
    }
    (entries, skipped)
}

#[tauri::command(async)]
pub fn known_hosts_list() -> Result<KnownHostsFile, String> {
    let path = file()?;
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("Could not read {}: {e}.", path.display())),
    };
    let (entries, skipped) = parse(&text);
    Ok(KnownHostsFile { exists: path.exists(), path: path.to_string_lossy().into_owned(), entries, skipped })
}

/// The file without the given lines, or an error naming why not. Each line
/// must still read as it did; line endings are kept as they were.
pub fn without(text: &str, remove: &HashMap<usize, String>) -> Result<String, String> {
    let mut out = String::with_capacity(text.len());
    let mut found = 0;
    for (i, piece) in text.split_inclusive('\n').enumerate() {
        match remove.get(&(i + 1)) {
            Some(expected) => {
                if piece.trim_end_matches(['\r', '\n']) != expected {
                    return Err("known_hosts changed since it was listed. Look again, then remove.".into());
                }
                found += 1;
            }
            None => out.push_str(piece),
        }
    }
    if found != remove.len() {
        return Err("known_hosts changed since it was listed. Look again, then remove.".into());
    }
    Ok(out)
}

#[derive(serde::Deserialize)]
pub struct Removal {
    line: usize,
    text: String,
}

/// Remove lines, keeping the previous file as known_hosts.old. Returns how
/// many were removed.
#[tauri::command(async)]
pub fn known_hosts_remove(lines: Vec<Removal>) -> Result<usize, String> {
    if lines.is_empty() {
        return Ok(0);
    }
    let path = file()?;
    let text = std::fs::read_to_string(&path).map_err(|e| format!("Could not read {}: {e}.", path.display()))?;
    let remove: HashMap<usize, String> = lines.into_iter().map(|r| (r.line, r.text)).collect();
    let kept = without(&text, &remove)?;

    let old = path.with_file_name("known_hosts.old");
    std::fs::copy(&path, &old).map_err(|e| format!("Could not keep a copy as {}: {e}.", old.display()))?;
    let tmp = path.with_file_name("known_hosts.kelyfos-tmp");
    std::fs::write(&tmp, kept).map_err(|e| format!("Could not write {}: {e}.", tmp.display()))?;
    if let Ok(meta) = std::fs::metadata(&path) {
        let _ = std::fs::set_permissions(&tmp, meta.permissions());
    }
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not replace {}: {e}.", path.display())
    })?;
    Ok(remove.len())
}

/// The name OpenSSH files a host under: bare on port 22, `[host]:port`
/// otherwise.
fn lookup_name(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

/// Which lines are for this host, hashed or not, as OpenSSH sees it.
#[tauri::command(async)]
pub fn known_hosts_find(host: String, port: u16) -> Result<Vec<usize>, String> {
    let host = host.trim();
    if host.is_empty() || host.starts_with('-') || host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That is not a host name.".into());
    }
    let path = file()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let out = crate::modules::process::command("ssh-keygen")
        .arg("-F")
        .arg(lookup_name(host, port))
        .arg("-f")
        .arg(&path)
        .output()
        .map_err(|_| "OpenSSH's ssh-keygen was not found.".to_string())?;
    Ok(found_lines(&String::from_utf8_lossy(&out.stdout)))
}

/// `# Host example.com found: line 12` → 12.
fn found_lines(output: &str) -> Vec<usize> {
    output
        .lines()
        .filter_map(|l| l.strip_prefix("# Host ")?.rsplit_once("found: line ")?.1.trim().parse().ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIMkpBVA2p3RulyCBqOkJArsXQK1eMNQx6813CmkUSeWX";

    #[test]
    fn reads_plain_hashed_and_marked_lines() {
        let text = format!(
            "# a comment\n\nweb-01.example.com,10.0.0.5 ssh-ed25519 {KEY}\n|1|c2FsdA==|aGFzaA== ssh-ed25519 {KEY}\r\n@cert-authority *.example.com ssh-ed25519 {KEY} ca\nbroken line\n"
        );
        let (entries, skipped) = parse(&text);
        assert_eq!(skipped, 1);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].line, 3);
        assert_eq!(entries[0].hosts, ["web-01.example.com", "10.0.0.5"]);
        assert!(entries[1].hashed && entries[1].hosts.is_empty());
        assert_eq!(entries[1].text, format!("|1|c2FsdA==|aGFzaA== ssh-ed25519 {KEY}"));
        assert_eq!(entries[2].marker.as_deref(), Some("@cert-authority"));
        assert_eq!(entries[2].hosts, ["*.example.com"]);
        // What `ssh-keygen -lf` prints for this key.
        assert_eq!(entries[0].fingerprint, "SHA256:oQFrrEip2h5IlrWc94THkT6xZ+otnAsTs9oaWr0LVsA");
    }

    #[test]
    fn removes_only_lines_that_still_match() {
        let text = "a ssh-ed25519 K1\r\nb ssh-ed25519 K2\r\nc ssh-ed25519 K3\r\n";
        let mut remove = HashMap::new();
        remove.insert(2, "b ssh-ed25519 K2".to_string());
        assert_eq!(without(text, &remove).unwrap(), "a ssh-ed25519 K1\r\nc ssh-ed25519 K3\r\n");
        remove.insert(3, "c ssh-ed25519 OTHER".to_string());
        assert!(without(text, &remove).is_err());
        let mut gone = HashMap::new();
        gone.insert(9, "x".to_string());
        assert!(without(text, &gone).is_err());
    }

    #[test]
    fn port_22_is_filed_bare_and_others_bracketed() {
        assert_eq!(lookup_name("web", 22), "web");
        assert_eq!(lookup_name("web", 2222), "[web]:2222");
        assert_eq!(found_lines("# Host web found: line 3\nweb ssh-ed25519 K\n# Host web found: line 7\n"), [3, 7]);
    }
}
