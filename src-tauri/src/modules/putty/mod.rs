//! PuTTY's saved sessions, read so they can be imported as hosts.
//!
//! PuTTY keeps each session as a registry key under
//! HKCU\Software\SimonTatham\PuTTY\Sessions. They are read with `reg query`,
//! Windows' own tool: one read-only look does not justify a registry crate,
//! and nothing here ever writes to PuTTY's settings.
//!
//! Only what OpenSSH can use comes across: address, port, user, and a key
//! file if it is not PuTTY's own .ppk format (OpenSSH cannot read those; the
//! import says how to convert one). Saved passwords are not part of PuTTY's
//! sessions, and proxies and tunnels are left for the user to set up again.

use std::collections::HashMap;

use serde::Serialize;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PuttySession {
    name: String,
    host: String,
    port: u16,
    username: Option<String>,
    key_file: Option<String>,
}

/// PuTTY escapes a session name's unsafe characters as %XX.
fn unescape(name: &str) -> String {
    let bytes = name.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| (b as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `reg query … /s` output → sessions. Each key line starts with HKEY_, its
/// values follow indented as `Name    TYPE    data`.
pub fn parse(output: &str) -> Vec<PuttySession> {
    let mut sessions = Vec::new();
    let mut current: Option<(String, HashMap<String, String>)> = None;
    let finish = |cur: Option<(String, HashMap<String, String>)>, out: &mut Vec<PuttySession>| {
        if let Some((name, values)) = cur {
            if let Some(s) = session(name, &values) {
                out.push(s);
            }
        }
    };
    for line in output.lines() {
        if line.starts_with("HKEY_") {
            finish(current.take(), &mut sessions);
            current = line
                .rsplit_once("\\Sessions\\")
                .map(|(_, name)| (unescape(name.trim()), HashMap::new()));
            continue;
        }
        let Some((_, values)) = current.as_mut() else { continue };
        let t = line.trim_start();
        let Some((key, rest)) = t.split_once("    ") else { continue };
        let rest = rest.trim_start();
        let (kind, data) = rest.split_once("    ").unwrap_or((rest.trim(), ""));
        let value = if kind == "REG_DWORD" {
            u32::from_str_radix(data.trim().trim_start_matches("0x"), 16)
                .map(|n| n.to_string())
                .unwrap_or_default()
        } else {
            data.trim().to_string()
        };
        values.insert(key.to_string(), value);
    }
    finish(current.take(), &mut sessions);
    sessions
}

fn session(name: String, v: &HashMap<String, String>) -> Option<PuttySession> {
    // PuTTY's default protocol is ssh; telnet, serial and raw sessions are not
    // hosts this app can open.
    if v.get("Protocol").map_or(false, |p| !p.is_empty() && p != "ssh") {
        return None;
    }
    let raw = v.get("HostName").map(|h| h.trim()).filter(|h| !h.is_empty())?;
    // "user@host" in the host field is how PuTTY users often save the user.
    let (user_in_host, host) = match raw.rsplit_once('@') {
        Some((u, h)) => (Some(u.to_string()), h.to_string()),
        None => (None, raw.to_string()),
    };
    let username = v
        .get("UserName")
        .filter(|u| !u.is_empty())
        .cloned()
        .or(user_in_host);
    let port = v.get("PortNumber").and_then(|p| p.parse().ok()).filter(|p| *p > 0).unwrap_or(22);
    let key_file = v.get("PublicKeyFile").filter(|k| !k.is_empty()).cloned();
    Some(PuttySession { name, host, port, username, key_file })
}

/// Every PuTTY session that is ssh to a host. Empty when PuTTY was never used
/// here, and always empty off Windows.
#[tauri::command(async)]
pub fn putty_sessions() -> Result<Vec<PuttySession>, String> {
    #[cfg(windows)]
    {
        let out = crate::modules::process::command("reg")
            .args(["query", r"HKCU\Software\SimonTatham\PuTTY\Sessions", "/s"])
            .output()
            .map_err(|e| format!("Could not read PuTTY's sessions: {e}."))?;
        if !out.status.success() {
            // No such key: PuTTY has no saved sessions on this account.
            return Ok(Vec::new());
        }
        Ok(parse(&String::from_utf8_lossy(&out.stdout)))
    }
    #[cfg(not(windows))]
    {
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_ssh_sessions_and_skips_the_rest() {
        let out = "\r\nHKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Default%20Settings\r\n    HostName    REG_SZ    \r\n    Protocol    REG_SZ    ssh\r\n\r\n\
HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Web%20prod\r\n    HostName    REG_SZ    web-01.example.com\r\n    PortNumber    REG_DWORD    0x8ae\r\n    UserName    REG_SZ    deploy\r\n    Protocol    REG_SZ    ssh\r\n    PublicKeyFile    REG_SZ    C:\\Keys\\web prod.ppk\r\n\r\n\
HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\db\r\n    HostName    REG_SZ    postgres@10.0.4.12\r\n    PortNumber    REG_DWORD    0x16\r\n\r\n\
HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\router\r\n    HostName    REG_SZ    192.168.1.1\r\n    Protocol    REG_SZ    telnet\r\n";
        assert_eq!(
            parse(out),
            vec![
                PuttySession {
                    name: "Web prod".into(),
                    host: "web-01.example.com".into(),
                    port: 2222,
                    username: Some("deploy".into()),
                    key_file: Some(r"C:\Keys\web prod.ppk".into()),
                },
                PuttySession {
                    name: "db".into(),
                    host: "10.0.4.12".into(),
                    port: 22,
                    username: Some("postgres".into()),
                    key_file: None,
                },
            ]
        );
    }

    #[test]
    fn unescapes_names() {
        assert_eq!(unescape("My%20Server%2Fprod"), "My Server/prod");
        assert_eq!(unescape("100%"), "100%");
        assert_eq!(unescape("a%zzb"), "a%zzb");
    }
}
