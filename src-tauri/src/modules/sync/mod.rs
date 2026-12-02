//! Sync between computers through a folder the user already syncs (Google
//! Drive, OneDrive, Dropbox, iCloud): one encrypted file, `kelyfos-sync.bin`,
//! merged record by record. There is no server of ours and no account.
//!
//! What travels: hosts and snippets, plus tombstones so a deletion travels
//! too. Not spaces (their folders are this computer's), not terminals, and
//! never private keys: a host's key path is written as `~/...` when it is
//! under the home folder, which ssh expands on the other side, and the key
//! file itself stays where it is.
//!
//! The file: a fixed header (magic, format, Argon2id parameters, salt, nonce)
//! then XChaCha20-Poly1305 over the JSON, with the header as associated data,
//! so neither part can be swapped. The key comes from the sync passphrase by
//! Argon2id; the passphrase lives in the system keychain and nowhere else.
//! A wrong passphrase, or a file someone changed, fails to decrypt and nothing
//! is touched.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use chacha20poly1305::aead::rand_core::RngCore;
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use rusqlite::{params, Connection as SqlConnection};
use serde::{Deserialize, Serialize};

use crate::modules::models::{Connection, Snippet};
use crate::modules::storage::Db;

pub const SYNC_FILE: &str = "kelyfos-sync.bin";
const MAGIC: &[u8; 13] = b"KELYFOS-SYNC\n";
const FORMAT: u8 = 1;
/// Argon2id cost: 64 MiB, 3 passes, 1 lane. About half a second here, paid
/// once per sync, and enough to make guessing a passphrase expensive.
const M_KIB: u32 = 64 * 1024;
const T_COST: u32 = 3;
const P_COST: u32 = 1;
/// Tombstones older than this are dropped: every computer has seen them.
const TOMBSTONE_DAYS: i64 = 90;

const KEYRING_SERVICE: &str = "io.github.aangelov21.kelyfos.sync";
const KEYRING_USER: &str = "passphrase";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tombstone {
    pub kind: String,
    pub id: String,
    pub deleted_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bundle {
    pub format: u32,
    #[serde(default)]
    pub connections: Vec<Connection>,
    #[serde(default)]
    pub snippets: Vec<Snippet>,
    #[serde(default)]
    pub tombstones: Vec<Tombstone>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    /// Records this computer took from the file (new, newer, or deleted).
    pub received: usize,
    /// Whether the file had anything this computer did not (it was rewritten).
    pub wrote: bool,
    pub hosts: usize,
    pub snippets: usize,
}

// ---------- crypto ----------

fn derive(passphrase: &str, salt: &[u8], m: u32, t: u32, p: u32) -> Result<Key, String> {
    let params = Params::new(m, t, p, Some(32)).map_err(|e| e.to_string())?;
    let mut key = [0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|e| e.to_string())?;
    Ok(*Key::from_slice(&key))
}

fn header(m: u32, t: u32, p: u32, salt: &[u8; 16], nonce: &[u8]) -> Vec<u8> {
    let mut h = Vec::with_capacity(MAGIC.len() + 1 + 12 + 16 + 24);
    h.extend_from_slice(MAGIC);
    h.push(FORMAT);
    h.extend_from_slice(&m.to_le_bytes());
    h.extend_from_slice(&t.to_le_bytes());
    h.extend_from_slice(&p.to_le_bytes());
    h.extend_from_slice(salt);
    h.extend_from_slice(nonce);
    h
}

pub fn seal(passphrase: &str, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
    let head = header(M_KIB, T_COST, P_COST, &salt, &nonce);
    let cipher = XChaCha20Poly1305::new(&derive(passphrase, &salt, M_KIB, T_COST, P_COST)?);
    let body = cipher
        .encrypt(&nonce, Payload { msg: plaintext, aad: &head })
        .map_err(|_| "Encryption failed.".to_string())?;
    let mut out = head;
    out.extend_from_slice(&body);
    Ok(out)
}

pub fn open(passphrase: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let head_len = MAGIC.len() + 1 + 12 + 16 + 24;
    if data.len() < head_len || &data[..MAGIC.len()] != MAGIC {
        return Err("This is not a Kelyfos sync file.".into());
    }
    if data[MAGIC.len()] != FORMAT {
        return Err("This sync file was written by a newer Kelyfos. Update this one.".into());
    }
    let u32_at = |i: usize| u32::from_le_bytes(data[i..i + 4].try_into().unwrap());
    let base = MAGIC.len() + 1;
    let (m, t, p) = (u32_at(base), u32_at(base + 4), u32_at(base + 8));
    // Bounds, so a crafted header cannot ask for gigabytes or hours.
    if !(8 * 1024..=1024 * 1024).contains(&m) || !(1..=10).contains(&t) || !(1..=8).contains(&p) {
        return Err("This sync file asks for key settings Kelyfos will not use.".into());
    }
    let salt = &data[base + 12..base + 28];
    let nonce = XNonce::from_slice(&data[base + 28..head_len]);
    let cipher = XChaCha20Poly1305::new(&derive(passphrase, salt, m, t, p)?);
    cipher
        .decrypt(nonce, Payload { msg: &data[head_len..], aad: &data[..head_len] })
        .map_err(|_| "The sync passphrase is wrong, or the file was changed by something other than Kelyfos.".into())
}

// ---------- merge ----------

fn ts(s: &str) -> chrono::DateTime<chrono::FixedOffset> {
    chrono::DateTime::parse_from_rfc3339(s).unwrap_or_else(|_| chrono::DateTime::UNIX_EPOCH.into())
}

/// Union by id: the newer of two copies wins, and a tombstone newer than a
/// record removes it (a record edited after its deletion elsewhere survives,
/// and its tombstone goes). Kept generic so hosts and snippets merge alike.
fn merge_kind<T: Clone>(
    kind: &str,
    local: &[T],
    remote: &[T],
    tombstones: &HashMap<(String, String), String>,
    id: impl Fn(&T) -> String,
    updated: impl Fn(&T) -> String,
) -> Vec<T> {
    let mut by_id: HashMap<String, T> = HashMap::new();
    for item in local.iter().chain(remote) {
        let key = id(item);
        match by_id.get(&key) {
            Some(existing) if ts(&updated(existing)) >= ts(&updated(item)) => {}
            _ => {
                by_id.insert(key, item.clone());
            }
        }
    }
    let mut out: Vec<T> = by_id
        .into_values()
        .filter(|item| match tombstones.get(&(kind.to_string(), id(item))) {
            Some(deleted_at) => ts(&updated(item)) > ts(deleted_at),
            None => true,
        })
        .collect();
    out.sort_by_key(|item| id(item));
    out
}

pub fn merge(local: &Bundle, remote: &Bundle, now: chrono::DateTime<chrono::Utc>) -> Bundle {
    let cutoff = now - chrono::Duration::days(TOMBSTONE_DAYS);
    let mut stones: HashMap<(String, String), String> = HashMap::new();
    for t in local.tombstones.iter().chain(&remote.tombstones) {
        if ts(&t.deleted_at) < cutoff {
            continue;
        }
        let key = (t.kind.clone(), t.id.clone());
        match stones.get(&key) {
            Some(existing) if ts(existing) >= ts(&t.deleted_at) => {}
            _ => {
                stones.insert(key, t.deleted_at.clone());
            }
        }
    }
    let connections = merge_kind("connection", &local.connections, &remote.connections, &stones, |c| c.id.clone(), |c| c.updated_at.clone());
    let snippets = merge_kind("snippet", &local.snippets, &remote.snippets, &stones, |s| s.id.clone(), |s| s.updated_at.clone());
    // A tombstone stays only while it still outranks a record, or there is none.
    let alive = |kind: &str, id: &str| match kind {
        "connection" => connections.iter().any(|c| c.id == id),
        "snippet" => snippets.iter().any(|s| s.id == id),
        _ => false,
    };
    let mut tombstones: Vec<Tombstone> = stones
        .into_iter()
        .filter(|((kind, id), _)| !alive(kind, id))
        .map(|((kind, id), deleted_at)| Tombstone { kind, id, deleted_at })
        .collect();
    tombstones.sort_by(|a, b| (&a.kind, &a.id).cmp(&(&b.kind, &b.id)));
    Bundle { format: FORMAT as u32, connections, snippets, tombstones }
}

// ---------- local database ----------

/// The home folder as `~`, so a key path means the same on another computer.
fn portable_key_path(path: &str) -> String {
    if let Some(home) = dirs::home_dir() {
        let home = home.to_string_lossy().replace('\\', "/");
        let norm = path.replace('\\', "/");
        if let Some(rest) = norm.strip_prefix(&home) {
            return format!("~{rest}");
        }
    }
    path.to_string()
}

fn local_bundle(conn: &SqlConnection) -> Result<Bundle, String> {
    let mut connections: Vec<Connection> = {
        let mut stmt = conn.prepare("SELECT * FROM connections").map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], crate::modules::storage::row_to_connection)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    for c in &mut connections {
        c.key_path = c.key_path.as_deref().map(portable_key_path);
    }
    let snippets: Vec<Snippet> = {
        let mut stmt = conn.prepare("SELECT * FROM snippets").map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], crate::modules::storage::row_to_snippet)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    let tombstones: Vec<Tombstone> = {
        let mut stmt = conn
            .prepare("SELECT kind, id, deleted_at FROM sync_tombstones")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok(Tombstone { kind: r.get(0)?, id: r.get(1)?, deleted_at: r.get(2)? }))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    Ok(Bundle { format: FORMAT as u32, connections, snippets, tombstones })
}

/// Make the local database what the merge says, timestamps kept as they are
/// (a save would stamp "now", and the copy would then look newer everywhere).
/// One transaction: a failure part way leaves this computer as it was.
fn apply(conn: &mut SqlConnection, merged: &Bundle, local: &Bundle) -> Result<usize, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut changed = 0;
    let local_c: HashMap<_, _> = local.connections.iter().map(|c| (c.id.clone(), c.updated_at.clone())).collect();
    let local_s: HashMap<_, _> = local.snippets.iter().map(|s| (s.id.clone(), s.updated_at.clone())).collect();

    // Hosts that arrive or changed. A host that fails the checks a save would
    // make is left out rather than trusted because it came from the file.
    let incoming: Vec<&Connection> = merged
        .connections
        .iter()
        .filter(|c| local_c.get(&c.id) != Some(&c.updated_at))
        .filter(|c| c.check_ssh_target().is_ok() && c.check_forwards().is_ok())
        .collect();
    // Two passes for the jump-host reference, whose target may arrive later.
    for c in &incoming {
        tx.execute(
            r#"INSERT INTO connections (id, name, host, port, username, description, icon, color, tags, folder,
                 auth_method, key_path, created_at, updated_at, jump_host_id, forwards, startup_tasks)
               VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,NULL,?15,?16)
               ON CONFLICT(id) DO UPDATE SET name=?2, host=?3, port=?4, username=?5, description=?6,
                 icon=?7, color=?8, tags=?9, folder=?10, auth_method=?11, key_path=?12,
                 created_at=?13, updated_at=?14, forwards=?15, startup_tasks=?16"#,
            params![
                c.id, c.name, c.host, c.port, c.username, c.description, c.icon, c.color,
                serde_json::to_string(&c.tags).unwrap(), c.folder, c.auth_method.as_str(), c.key_path,
                c.created_at, c.updated_at, serde_json::to_string(&c.forwards).unwrap(),
                serde_json::to_string(&c.startup_tasks).unwrap(),
            ],
        )
        .map_err(|e| e.to_string())?;
        changed += 1;
    }
    for c in &incoming {
        tx.execute(
            "UPDATE connections SET jump_host_id = (SELECT id FROM connections WHERE id = ?2) WHERE id = ?1",
            params![c.id, c.jump_host_id],
        )
        .map_err(|e| e.to_string())?;
    }
    for s in merged.snippets.iter().filter(|s| local_s.get(&s.id) != Some(&s.updated_at)) {
        tx.execute(
            r#"INSERT INTO snippets (id, name, command, description, tags, targets, sort_order, created_at, updated_at)
               VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
               ON CONFLICT(id) DO UPDATE SET name=?2, command=?3, description=?4, tags=?5, targets=?6,
                 sort_order=?7, created_at=?8, updated_at=?9"#,
            params![
                s.id, s.name, s.command, s.description, serde_json::to_string(&s.tags).unwrap(),
                serde_json::to_string(&s.targets).unwrap(), s.sort_order, s.created_at, s.updated_at,
            ],
        )
        .map_err(|e| e.to_string())?;
        changed += 1;
    }
    // Deletions: whatever is here but not in the merge was tombstoned.
    for id in local_c.keys().filter(|id| !merged.connections.iter().any(|c| &c.id == *id)) {
        tx.execute("DELETE FROM presets WHERE connection_id = ?1", params![id]).map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM connections WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
        changed += 1;
    }
    for id in local_s.keys().filter(|id| !merged.snippets.iter().any(|s| &s.id == *id)) {
        tx.execute("DELETE FROM snippets WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
        changed += 1;
    }
    tx.execute("DELETE FROM sync_tombstones", []).map_err(|e| e.to_string())?;
    for t in &merged.tombstones {
        tx.execute(
            "INSERT INTO sync_tombstones (kind, id, deleted_at) VALUES (?1,?2,?3)",
            params![t.kind, t.id, t.deleted_at],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed)
}

/// Remember a deletion, so it reaches the other computers. Called by the
/// storage delete commands for the kinds that sync.
pub fn record_deletion(conn: &SqlConnection, kind: &str, id: &str) {
    conn.execute(
        "INSERT INTO sync_tombstones (kind, id, deleted_at) VALUES (?1,?2,?3)
         ON CONFLICT(kind, id) DO UPDATE SET deleted_at = ?3",
        params![kind, id, chrono::Utc::now().to_rfc3339()],
    )
    .ok();
}

// ---------- commands ----------

fn keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(|e| e.to_string())
}

fn passphrase() -> Result<String, String> {
    keyring_entry()?
        .get_password()
        .map_err(|_| "No sync passphrase is saved on this computer. Set it in Settings → Sync.".to_string())
}

/// Save the passphrase in the system keychain (Windows Credential Manager,
/// macOS Keychain). Never written anywhere else, never returned to the page.
#[tauri::command(async)]
pub fn sync_set_passphrase(passphrase: String) -> Result<(), String> {
    if passphrase.chars().count() < 12 {
        return Err("Use at least 12 characters: the passphrase is all that protects the file.".into());
    }
    keyring_entry()?.set_password(&passphrase).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn sync_forget_passphrase() -> Result<(), String> {
    match keyring_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
pub fn sync_has_passphrase() -> bool {
    keyring_entry().map(|e| e.get_password().is_ok()).unwrap_or(false)
}

/// Read the file (if any), merge, make this computer match, write the file.
#[tauri::command(async)]
pub fn sync_now(db: tauri::State<Db>, folder: String) -> Result<SyncReport, String> {
    let folder = PathBuf::from(folder.trim());
    if folder.as_os_str().is_empty() || !folder.is_dir() {
        return Err("Pick a sync folder that exists, in Settings → Sync.".into());
    }
    let pass = passphrase()?;
    sync_in(&db, &folder, &pass)
}

fn sync_in(db: &Db, folder: &Path, pass: &str) -> Result<SyncReport, String> {
    let file = folder.join(SYNC_FILE);
    let remote: Bundle = if file.exists() {
        let data = std::fs::read(&file).map_err(|e| format!("Could not read the sync file: {e}"))?;
        serde_json::from_slice(&open(pass, &data)?).map_err(|e| format!("The sync file could not be read: {e}"))?
    } else {
        Bundle::default()
    };
    let mut conn = db.0.lock().unwrap();
    let local = local_bundle(&conn)?;
    let merged = merge(&local, &remote, chrono::Utc::now());
    let received = apply(&mut conn, &merged, &local)?;
    drop(conn);

    let plain = serde_json::to_vec(&merged).map_err(|e| e.to_string())?;
    let remote_same = serde_json::to_vec(&Bundle { format: FORMAT as u32, ..remote.clone() })
        .map(|r| r == plain)
        .unwrap_or(false);
    if !remote_same || !file.exists() {
        let tmp = folder.join(format!("{SYNC_FILE}.tmp"));
        std::fs::write(&tmp, seal(pass, &plain)?).map_err(|e| format!("Could not write the sync file: {e}"))?;
        std::fs::rename(&tmp, &file).map_err(|e| format!("Could not replace the sync file: {e}"))?;
    }
    Ok(SyncReport {
        received,
        wrote: !remote_same,
        hosts: merged.connections.len(),
        snippets: merged.snippets.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::models::AuthMethod;

    fn host(id: &str, updated: &str) -> Connection {
        Connection {
            id: id.into(),
            name: id.into(),
            host: format!("{id}.example.com"),
            port: 22,
            username: "deploy".into(),
            description: String::new(),
            icon: "server".into(),
            color: String::new(),
            tags: vec![],
            folder: String::new(),
            auth_method: AuthMethod::Password,
            key_path: None,
            jump_host_id: None,
            forwards: vec![],
            startup_tasks: vec![],
            created_at: "2026-12-01T00:00:00+00:00".into(),
            updated_at: updated.into(),
        }
    }

    #[test]
    fn sealed_data_opens_with_the_passphrase_and_nothing_else() {
        let data = seal("correct horse battery", b"{\"format\":1}").unwrap();
        assert_eq!(open("correct horse battery", &data).unwrap(), b"{\"format\":1}");
        assert!(open("wrong horse battery", &data).is_err());
        let mut tampered = data.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert!(open("correct horse battery", &tampered).is_err());
        assert!(open("correct horse battery", b"not a sync file at all, sorry").is_err());
    }

    #[test]
    fn newer_copies_win_and_deletions_travel() {
        let now = chrono::Utc::now();
        let recent = (now - chrono::Duration::hours(1)).to_rfc3339();
        let older = (now - chrono::Duration::hours(2)).to_rfc3339();
        let newest = now.to_rfc3339();

        let local = Bundle {
            format: 1,
            connections: vec![host("a", &older), host("b", &recent)],
            snippets: vec![],
            tombstones: vec![],
        };
        let mut a_newer = host("a", &recent);
        a_newer.name = "renamed elsewhere".into();
        let remote = Bundle {
            format: 1,
            connections: vec![a_newer, host("c", &recent)],
            snippets: vec![],
            // b was deleted elsewhere after its last edit here.
            tombstones: vec![Tombstone { kind: "connection".into(), id: "b".into(), deleted_at: newest.clone() }],
        };
        let merged = merge(&local, &remote, now);
        let ids: Vec<_> = merged.connections.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["a", "c"]);
        assert_eq!(merged.connections[0].name, "renamed elsewhere");
        assert_eq!(merged.tombstones.len(), 1);

        // Edited after the deletion: the edit wins and the tombstone goes.
        let local2 = Bundle { connections: vec![host("b", &(now + chrono::Duration::hours(1)).to_rfc3339())], ..Default::default() };
        let merged2 = merge(&local2, &remote, now);
        assert!(merged2.connections.iter().any(|c| c.id == "b"));
        assert!(merged2.tombstones.is_empty());
    }

    fn computer() -> Db {
        let mut conn = SqlConnection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        crate::modules::storage::migrations::apply(&mut conn, &|_| Ok(String::new())).unwrap();
        Db(std::sync::Mutex::new(conn))
    }

    fn rows(db: &Db, sql: &str) -> Vec<String> {
        let conn = db.0.lock().unwrap();
        let mut stmt = conn.prepare(sql).unwrap();
        let out = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap().map(|r| r.unwrap()).collect();
        out
    }

    /// Two computers sharing a folder: what one adds, renames and deletes
    /// reaches the other, and both end up the same.
    #[test]
    fn two_computers_converge_through_the_file() {
        let folder = std::env::temp_dir().join(format!("kelyfos-sync-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let pass = "a long enough test passphrase";
        let (a, b) = (computer(), computer());
        let t0 = "2026-12-01T10:00:00+00:00";
        a.0.lock().unwrap().execute_batch(&format!(
            "INSERT INTO connections (id, name, host, username, created_at, updated_at)
               VALUES ('h1', 'web', 'web.example.com', 'deploy', '{t0}', '{t0}');
             INSERT INTO snippets (id, name, command, created_at, updated_at)
               VALUES ('s1', 'disk', 'df -h', '{t0}', '{t0}');"
        )).unwrap();

        sync_in(&a, &folder, pass).unwrap();
        let got = sync_in(&b, &folder, pass).unwrap();
        assert_eq!(got.received, 2);
        assert_eq!(rows(&b, "SELECT name FROM connections"), ["web"]);

        // B deletes the snippet; A renames the host.
        {
            let conn = b.0.lock().unwrap();
            conn.execute("DELETE FROM snippets WHERE id = 's1'", []).unwrap();
            record_deletion(&conn, "snippet", "s1");
        }
        a.0.lock().unwrap().execute(
            "UPDATE connections SET name = 'web-renamed', updated_at = ?1 WHERE id = 'h1'",
            params![chrono::Utc::now().to_rfc3339()],
        ).unwrap();

        sync_in(&b, &folder, pass).unwrap();
        sync_in(&a, &folder, pass).unwrap();
        sync_in(&b, &folder, pass).unwrap();

        for db in [&a, &b] {
            assert_eq!(rows(db, "SELECT name FROM connections"), ["web-renamed"]);
            assert!(rows(db, "SELECT name FROM snippets").is_empty());
        }
        // The wrong passphrase reads nothing and changes nothing.
        assert!(sync_in(&a, &folder, "not the passphrase at all").is_err());
        assert_eq!(rows(&a, "SELECT name FROM connections"), ["web-renamed"]);
        std::fs::remove_dir_all(&folder).ok();
    }

    #[test]
    fn old_tombstones_are_forgotten() {
        let now = chrono::Utc::now();
        let ancient = (now - chrono::Duration::days(TOMBSTONE_DAYS + 1)).to_rfc3339();
        let remote = Bundle {
            tombstones: vec![Tombstone { kind: "snippet".into(), id: "x".into(), deleted_at: ancient }],
            ..Default::default()
        };
        assert!(merge(&Bundle::default(), &remote, now).tombstones.is_empty());
    }
}
