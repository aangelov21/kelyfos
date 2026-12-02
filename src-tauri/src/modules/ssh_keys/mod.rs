//! "Make a key for me": a new ed25519 key in ~/.ssh, made by OpenSSH's own
//! ssh-keygen, for a host that is first reached with a password.
//!
//! Kelyfos only asks ssh-keygen for the key and reads back the public half.
//! Putting that half on the server is done in the host's first session, by a
//! command typed once the user has logged in with their password (see the
//! frontend's openFirstConnection); the password itself never passes through
//! here.

use std::path::PathBuf;

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedKey {
    pub private_path: String,
    pub public_key: String,
}

/// A name part from free text: letters, digits, dot, dash and underscore,
/// anything else as a dash, and never empty.
fn slug(text: &str) -> String {
    let s: String = text
        .trim()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '-' })
        .collect();
    let s = s.trim_matches('-').to_lowercase();
    if s.is_empty() { "host".into() } else { s.chars().take(40).collect() }
}

/// ssh-keygen writes the public half next to the key with ".pub" appended.
/// Not with_extension: a host name with dots would lose its last part to it.
fn pub_path(path: &std::path::Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".pub");
    PathBuf::from(s)
}

/// The first file name of the form kelyfos_<host>_ed25519[_N] that is free,
/// so an existing key is never overwritten.
fn free_path(dir: &std::path::Path, host: &str) -> PathBuf {
    let base = format!("kelyfos_{}_ed25519", slug(host));
    let mut path = dir.join(&base);
    let mut n = 2;
    while path.exists() || pub_path(&path).exists() {
        path = dir.join(format!("{base}_{n}"));
        n += 1;
    }
    path
}

/// Make the key. It has no passphrase: the point is to stop typing one. The
/// comment names this computer, so the server's authorized_keys says where
/// the key came from.
#[tauri::command(async)]
pub fn ssh_generate_key(host: String) -> Result<GeneratedKey, String> {
    let dir = dirs::home_dir().ok_or("Your home folder was not found.")?.join(".ssh");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create ~/.ssh: {e}"))?;
    let path = free_path(&dir, &host);
    let computer = slug(&std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_default());
    let out = crate::modules::process::command("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", &format!("kelyfos@{computer}"), "-f"])
        .arg(&path)
        .output()
        .map_err(|_| "ssh-keygen was not found. It comes with OpenSSH, which Kelyfos uses to connect.".to_string())?;
    if !out.status.success() {
        return Err(format!(
            "ssh-keygen could not make the key: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let public_key = std::fs::read_to_string(pub_path(&path))
        .map_err(|e| format!("The key was made but its public half could not be read: {e}"))?
        .trim()
        .to_string();
    Ok(GeneratedKey { private_path: path.to_string_lossy().into_owned(), public_key })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_safe_and_never_reuse_a_file() {
        assert_eq!(slug("Web 01.example.com"), "web-01.example.com");
        assert_eq!(slug("../../etc"), "..-..-etc".trim_matches('-'));
        assert_eq!(slug("  "), "host");
        let dir = std::env::temp_dir().join(format!("kelyfos-keys-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = free_path(&dir, "web-01");
        assert!(first.ends_with("kelyfos_web-01_ed25519"));
        std::fs::write(&first, "x").unwrap();
        assert!(free_path(&dir, "web-01").ends_with("kelyfos_web-01_ed25519_2"));
        assert!(pub_path(&dir.join("kelyfos_a.example.com_ed25519")).ends_with("kelyfos_a.example.com_ed25519.pub"));
        std::fs::remove_dir_all(&dir).ok();
    }
}
