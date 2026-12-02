pub mod migrations;

use rusqlite::{params, Connection as SqlConnection};
use std::path::PathBuf;
use std::sync::Mutex;

use crate::modules::models::*;

pub struct Db(pub Mutex<SqlConnection>);

fn db_path() -> PathBuf {
    let dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("kelyfos");
    std::fs::create_dir_all(&dir).ok();
    dir.join("app.db")
}

/// Opens the database and brings it to the schema this build expects. The
/// error is for the user to read: a migration that fails leaves the app with
/// no usable storage, and a message naming the backup beats a crash at launch.
pub fn init() -> Result<Db, String> {
    let path = db_path();
    let mut conn = SqlConnection::open(&path)
        .map_err(|e| format!("cannot open {}: {e}", path.display()))?;

    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")
        .map_err(|e| format!("cannot configure database: {e}"))?;

    migrations::apply(&mut conn, &|c| {
        crate::modules::backup::create_from_conn(c, Some("before-migration"))
    })?;

    Ok(Db(Mutex::new(conn)))
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

pub(crate) fn row_to_connection(row: &rusqlite::Row) -> rusqlite::Result<Connection> {
    Ok(Connection {
        id: row.get("id")?,
        name: row.get("name")?,
        host: row.get("host")?,
        port: row.get::<_, i64>("port")? as u16,
        username: row.get("username")?,
        description: row.get("description")?,
        icon: row.get("icon")?,
        color: row.get("color")?,
        tags: serde_json::from_str(&row.get::<_, String>("tags")?).unwrap_or_default(),
        folder: row.get("folder")?,
        auth_method: AuthMethod::from_str(&row.get::<_, String>("auth_method")?),
        key_path: row.get("key_path")?,
        jump_host_id: row.get("jump_host_id")?,
        forwards: serde_json::from_str(&row.get::<_, String>("forwards")?).unwrap_or_default(),
        startup_tasks: serde_json::from_str(&row.get::<_, String>("startup_tasks")?).unwrap_or_default(),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

/// Read one settings row from Rust. The frontend owns the settings store, but
/// the PTY layer needs a few of them before any window is talking to it.
pub fn get_setting(db: &Db, key: &str) -> Option<serde_json::Value> {
    let conn = db.0.lock().unwrap();
    let raw: String = conn
        .query_row("SELECT value FROM settings WHERE key = ?1", params![key], |r| r.get(0))
        .ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn get_connection(db: &Db, id: &str) -> Result<Connection, String> {
    let conn = db.0.lock().unwrap();
    conn.query_row("SELECT * FROM connections WHERE id = ?1", params![id], row_to_connection)
        .map_err(|e| e.to_string())
}

/// The hosts a connection is reached through, outermost first: the order
/// `ssh -J a,b` takes them in. Empty for a host that connects directly.
pub fn jump_chain(db: &Db, connection: &Connection) -> Result<Vec<Connection>, String> {
    let mut chain: Vec<Connection> = Vec::new();
    let mut next = connection.jump_host_id.clone();
    while let Some(id) = next {
        if id == connection.id || chain.iter().any(|c| c.id == id) {
            return Err(format!(
                "The jump hosts of \"{}\" loop back on themselves. Edit the host to fix it.",
                connection.name
            ));
        }
        if chain.len() == MAX_JUMPS {
            return Err(format!("More than {MAX_JUMPS} jump hosts in a row are not supported."));
        }
        let hop = get_connection(db, &id)
            .map_err(|_| format!("The jump host of \"{}\" no longer exists.", connection.name))?;
        next = hop.jump_host_id.clone();
        chain.push(hop);
    }
    chain.reverse();
    Ok(chain)
}

/// A jump host has to be another saved host, and following its own jump hosts
/// must never lead back here: ssh would be asked to reach a host through
/// itself. Checked on save so the dialog can say so, and again by
/// `jump_chain` on open for rows that never went through this.
fn check_jump_host(conn: &rusqlite::Connection, id: &str, jump: &str) -> Result<(), String> {
    if jump == id {
        return Err("A host cannot be its own jump host.".into());
    }
    let mut next = Some(jump.to_string());
    let mut hops = 0;
    while let Some(current) = next {
        if current == id {
            return Err("That jump host already connects through this one, which would make a loop.".into());
        }
        hops += 1;
        if hops > MAX_JUMPS {
            return Err(format!("More than {MAX_JUMPS} jump hosts in a row are not supported."));
        }
        next = conn
            .query_row(
                "SELECT jump_host_id FROM connections WHERE id = ?1",
                params![current],
                |r| r.get::<_, Option<String>>(0),
            )
            .map_err(|_| "The jump host no longer exists.".to_string())?;
    }
    Ok(())
}

// ---------- Connections ----------

#[tauri::command]
pub fn connections_list(db: tauri::State<Db>) -> Result<Vec<Connection>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT * FROM connections ORDER BY folder, name COLLATE NOCASE")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_connection)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn connections_save(db: tauri::State<Db>, mut connection: Connection) -> Result<Connection, String> {
    // A pasted host brings its trailing space or newline with it, and the
    // checks below refuse both; trimming is what the user meant. Every save
    // path ends here (dialog, workspace import, settings restore), so this is
    // the one gate a connection passes before its fields can be typed.
    connection.host = connection.host.trim().to_string();
    connection.username = connection.username.trim().to_string();
    if let Some(path) = connection.key_path.as_mut() {
        *path = path.trim().to_string();
    }
    connection.check_ssh_target()?;
    connection.check_forwards()?;
    // The dialog sends "" for "connect directly".
    connection.jump_host_id = connection.jump_host_id.take().filter(|j| !j.is_empty());

    let conn = db.0.lock().unwrap();
    if connection.id.is_empty() {
        connection.id = uuid::Uuid::new_v4().to_string();
        connection.created_at = now();
    }
    if let Some(jump) = &connection.jump_host_id {
        check_jump_host(&conn, &connection.id, jump)?;
    }
    connection.updated_at = now();
    if connection.created_at.is_empty() {
        connection.created_at = connection.updated_at.clone();
    }
    conn.execute(
        r#"INSERT INTO connections
            (id, name, host, port, username, description, icon, color, tags, folder,
             auth_method, key_path, created_at, updated_at, jump_host_id, forwards, startup_tasks)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)
           ON CONFLICT(id) DO UPDATE SET
             name=?2, host=?3, port=?4, username=?5, description=?6, icon=?7, color=?8,
             tags=?9, folder=?10, auth_method=?11, key_path=?12, updated_at=?14,
             jump_host_id=?15, forwards=?16, startup_tasks=?17"#,
        params![
            connection.id,
            connection.name,
            connection.host,
            connection.port as i64,
            connection.username,
            connection.description,
            connection.icon,
            connection.color,
            serde_json::to_string(&connection.tags).unwrap(),
            connection.folder,
            connection.auth_method.as_str(),
            connection.key_path,
            connection.created_at,
            connection.updated_at,
            connection.jump_host_id,
            serde_json::to_string(&connection.forwards).unwrap(),
            serde_json::to_string(&connection.startup_tasks).unwrap(),
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(connection)
}

#[tauri::command]
pub fn connections_delete(db: tauri::State<Db>, id: String) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    // A preset built on this connection has nothing left to open, so it goes
    // too (with its variables). Terminals keep their FK's SET NULL instead —
    // one already on screen must not disappear from under the user.
    conn.execute(
        "DELETE FROM variables WHERE scope='preset' AND owner_id IN
           (SELECT id FROM presets WHERE connection_id = ?1)",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM presets WHERE connection_id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM connections WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    crate::modules::sync::record_deletion(&conn, "connection", &id);
    // Its saved password goes with it; a failure here is not worth keeping
    // the host for.
    crate::modules::host_secrets::forget(&id).ok();
    Ok(())
}

// ---------- Workspaces ----------

fn row_to_workspace(row: &rusqlite::Row) -> rusqlite::Result<Workspace> {
    Ok(Workspace {
        id: row.get("id")?,
        name: row.get("name")?,
        description: row.get("description")?,
        icon: row.get("icon")?,
        tags: serde_json::from_str(&row.get::<_, String>("tags")?).unwrap_or_default(),
        layout: serde_json::from_str(&row.get::<_, String>("layout")?)
            .unwrap_or(serde_json::Value::Null),
        kind: row.get("kind")?,
        folder: row.get("folder")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

#[tauri::command]
pub fn workspaces_list(db: tauri::State<Db>) -> Result<Vec<Workspace>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT * FROM workspaces ORDER BY name COLLATE NOCASE")
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], row_to_workspace).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn workspaces_save(db: tauri::State<Db>, mut workspace: Workspace) -> Result<Workspace, String> {
    let conn = db.0.lock().unwrap();
    if workspace.id.is_empty() {
        workspace.id = uuid::Uuid::new_v4().to_string();
        workspace.created_at = now();
    }
    workspace.updated_at = now();
    if workspace.created_at.is_empty() {
        workspace.created_at = workspace.updated_at.clone();
    }
    if workspace.kind != WORKSPACE_KIND_HOSTS {
        workspace.kind = WORKSPACE_KIND_SPACE.to_string();
    }
    workspace.folder = workspace.folder.trim().to_string();
    conn.execute(
        r#"INSERT INTO workspaces (id, name, description, icon, tags, layout, created_at, updated_at, kind, folder)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
           ON CONFLICT(id) DO UPDATE SET
             name=?2, description=?3, icon=?4, tags=?5, layout=?6, updated_at=?8,
             kind=?9, folder=?10"#,
        params![
            workspace.id,
            workspace.name,
            workspace.description,
            workspace.icon,
            serde_json::to_string(&workspace.tags).unwrap(),
            serde_json::to_string(&workspace.layout).unwrap(),
            workspace.created_at,
            workspace.updated_at,
            workspace.kind,
            workspace.folder,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(workspace)
}

#[tauri::command]
pub fn workspaces_delete(db: tauri::State<Db>, id: String) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute("DELETE FROM workspaces WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM variables WHERE scope='workspace' AND owner_id = ?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- Terminals ----------

fn row_to_terminal(row: &rusqlite::Row) -> rusqlite::Result<TerminalDef> {
    Ok(TerminalDef {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        connection_id: row.get("connection_id")?,
        title: row.get("title")?,
        startup_tasks: serde_json::from_str(&row.get::<_, String>("startup_tasks")?)
            .unwrap_or_default(),
        sort_order: row.get("sort_order")?,
        shell: row.get("shell")?,
    })
}

#[tauri::command]
pub fn terminals_list(db: tauri::State<Db>, workspace_id: String) -> Result<Vec<TerminalDef>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT * FROM terminals WHERE workspace_id = ?1 ORDER BY sort_order")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![workspace_id], row_to_terminal)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn get_terminal(db: &Db, id: &str) -> Result<TerminalDef, String> {
    let conn = db.0.lock().unwrap();
    conn.query_row("SELECT * FROM terminals WHERE id = ?1", params![id], row_to_terminal)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn terminals_save(db: tauri::State<Db>, mut terminal: TerminalDef) -> Result<TerminalDef, String> {
    let conn = db.0.lock().unwrap();
    if terminal.id.is_empty() {
        terminal.id = uuid::Uuid::new_v4().to_string();
    }
    conn.execute(
        r#"INSERT INTO terminals (id, workspace_id, connection_id, title, startup_tasks, sort_order, shell)
           VALUES (?1,?2,?3,?4,?5,?6,?7)
           ON CONFLICT(id) DO UPDATE SET
             workspace_id=?2, connection_id=?3, title=?4, startup_tasks=?5, sort_order=?6, shell=?7"#,
        params![
            terminal.id,
            terminal.workspace_id,
            terminal.connection_id,
            terminal.title,
            serde_json::to_string(&terminal.startup_tasks).unwrap(),
            terminal.sort_order,
            terminal.shell,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(terminal)
}

#[tauri::command]
pub fn terminals_delete(db: tauri::State<Db>, id: String) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute("DELETE FROM terminals WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM variables WHERE scope='terminal' AND owner_id = ?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- Snippets ----------

pub(crate) fn row_to_snippet(row: &rusqlite::Row) -> rusqlite::Result<Snippet> {
    Ok(Snippet {
        id: row.get("id")?,
        name: row.get("name")?,
        command: row.get("command")?,
        description: row.get("description")?,
        tags: serde_json::from_str(&row.get::<_, String>("tags")?).unwrap_or_default(),
        targets: serde_json::from_str(&row.get::<_, String>("targets")?).unwrap_or_default(),
        sort_order: row.get("sort_order")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

#[tauri::command]
pub fn snippets_list(db: tauri::State<Db>) -> Result<Vec<Snippet>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT * FROM snippets ORDER BY sort_order, name COLLATE NOCASE")
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], row_to_snippet).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// The command is stored exactly as typed, trailing newline aside: it is the
/// user's own text, pasted into their own terminal, and nothing here runs it.
#[tauri::command]
pub fn snippets_save(db: tauri::State<Db>, mut snippet: Snippet) -> Result<Snippet, String> {
    snippet.name = snippet.name.trim().to_string();
    // A trailing newline would press Enter as the paste lands, which is what
    // "paste without running" promises not to do.
    snippet.command = snippet.command.trim_end_matches(['\r', '\n']).to_string();
    if snippet.command.trim().is_empty() {
        return Err("A snippet needs a command.".into());
    }
    if snippet.name.is_empty() {
        snippet.name = snippet.command.lines().next().unwrap_or_default().trim().to_string();
    }

    let conn = db.0.lock().unwrap();
    // Only hosts that exist, each once. A target that names nothing would
    // otherwise sit in the list as a run that silently does not happen.
    let mut targets: Vec<String> = Vec::new();
    for id in &snippet.targets {
        let exists = conn
            .query_row("SELECT 1 FROM connections WHERE id = ?1", params![id], |_| Ok(()))
            .is_ok();
        if exists && !targets.contains(id) {
            targets.push(id.clone());
        }
    }
    snippet.targets = targets;
    if snippet.id.is_empty() {
        snippet.id = uuid::Uuid::new_v4().to_string();
    }
    if snippet.created_at.is_empty() {
        snippet.created_at = now();
    }
    snippet.updated_at = now();
    conn.execute(
        r#"INSERT INTO snippets (id, name, command, description, tags, sort_order, created_at, updated_at, targets)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
           ON CONFLICT(id) DO UPDATE SET
             name=?2, command=?3, description=?4, tags=?5, sort_order=?6, updated_at=?8,
             targets=?9"#,
        params![
            snippet.id,
            snippet.name,
            snippet.command,
            snippet.description,
            serde_json::to_string(&snippet.tags).unwrap(),
            snippet.sort_order,
            snippet.created_at,
            snippet.updated_at,
            serde_json::to_string(&snippet.targets).unwrap(),
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(snippet)
}

#[tauri::command]
pub fn snippets_delete(db: tauri::State<Db>, id: String) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute("DELETE FROM snippets WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    crate::modules::sync::record_deletion(&conn, "snippet", &id);
    Ok(())
}

// ---------- Teams ----------

fn row_to_team(row: &rusqlite::Row) -> rusqlite::Result<Team> {
    Ok(Team {
        id: row.get("id")?,
        name: row.get("name")?,
        members: serde_json::from_str(&row.get::<_, String>("members")?).unwrap_or_default(),
        rules: serde_json::from_str(&row.get::<_, String>("rules")?).unwrap_or_default(),
        max_rounds: row.get("max_rounds")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

#[tauri::command]
pub fn teams_list(db: tauri::State<Db>) -> Result<Vec<Team>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT * FROM teams ORDER BY name COLLATE NOCASE")
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], row_to_team).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// What a team may be saved as: a name, each terminal once, rules only between
/// members and never from an agent to itself, and a bounded number of rounds.
fn normalize_team(team: &mut Team) -> Result<(), String> {
    team.name = team.name.trim().to_string();
    if team.name.is_empty() {
        return Err("A team needs a name.".into());
    }
    let mut seen = std::collections::HashSet::new();
    team.members.retain(|m| !m.terminal_id.is_empty() && seen.insert(m.terminal_id.clone()));
    for m in &mut team.members {
        m.role = m.role.trim().to_string();
    }
    let ids: std::collections::HashSet<_> = team.members.iter().map(|m| m.terminal_id.clone()).collect();
    let mut rules = Vec::new();
    for r in team.rules.drain(..) {
        if r.from != r.to && ids.contains(&r.from) && ids.contains(&r.to) && !rules.contains(&r) {
            rules.push(r);
        }
    }
    team.rules = rules;
    team.max_rounds = team.max_rounds.clamp(1, MAX_TEAM_ROUNDS);
    Ok(())
}

#[tauri::command]
pub fn teams_save(db: tauri::State<Db>, mut team: Team) -> Result<Team, String> {
    normalize_team(&mut team)?;
    let conn = db.0.lock().unwrap();
    if team.id.is_empty() {
        team.id = uuid::Uuid::new_v4().to_string();
        team.created_at = now();
    }
    team.updated_at = now();
    if team.created_at.is_empty() {
        team.created_at = team.updated_at.clone();
    }
    conn.execute(
        r#"INSERT INTO teams (id, name, members, rules, max_rounds, created_at, updated_at)
           VALUES (?1,?2,?3,?4,?5,?6,?7)
           ON CONFLICT(id) DO UPDATE SET
             name=?2, members=?3, rules=?4, max_rounds=?5, updated_at=?7"#,
        params![
            team.id,
            team.name,
            serde_json::to_string(&team.members).unwrap(),
            serde_json::to_string(&team.rules).unwrap(),
            team.max_rounds,
            team.created_at,
            team.updated_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(team)
}

#[tauri::command]
pub fn teams_delete(db: tauri::State<Db>, id: String) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute("DELETE FROM teams WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod team_tests {
    use super::normalize_team;
    use crate::modules::models::{Team, TeamMember, TeamRule, MAX_TEAM_ROUNDS};

    fn member(id: &str) -> TeamMember {
        TeamMember { terminal_id: id.into(), role: format!(" {id} role ") }
    }

    #[test]
    fn a_team_is_cleaned_before_it_is_saved() {
        let mut t = Team {
            id: String::new(),
            name: "  Port the cart  ".into(),
            members: vec![member("a"), member("b"), member("a"), member("")],
            rules: vec![
                TeamRule { from: "a".into(), to: "b".into() },
                TeamRule { from: "a".into(), to: "b".into() },
                TeamRule { from: "a".into(), to: "a".into() },
                TeamRule { from: "a".into(), to: "gone".into() },
            ],
            max_rounds: 500,
            created_at: String::new(),
            updated_at: String::new(),
        };
        normalize_team(&mut t).unwrap();
        assert_eq!(t.name, "Port the cart");
        assert_eq!(t.members.len(), 2);
        assert_eq!(t.members[0].role, "a role");
        assert_eq!(t.rules, vec![TeamRule { from: "a".into(), to: "b".into() }]);
        assert_eq!(t.max_rounds, MAX_TEAM_ROUNDS);
    }

    #[test]
    fn a_team_needs_a_name() {
        let mut t = Team {
            id: String::new(),
            name: "   ".into(),
            members: vec![],
            rules: vec![],
            max_rounds: 6,
            created_at: String::new(),
            updated_at: String::new(),
        };
        assert!(normalize_team(&mut t).is_err());
    }
}

// ---------- Presets ----------

fn row_to_preset(row: &rusqlite::Row) -> rusqlite::Result<Preset> {
    Ok(Preset {
        id: row.get("id")?,
        name: row.get("name")?,
        description: row.get("description")?,
        connection_id: row.get("connection_id")?,
        startup_tasks: serde_json::from_str(&row.get::<_, String>("startup_tasks")?)
            .unwrap_or_default(),
        shell: row.get("shell")?,
        color: row.get("color")?,
        tags: serde_json::from_str(&row.get::<_, String>("tags")?).unwrap_or_default(),
        sort_order: row.get("sort_order")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

#[tauri::command]
pub fn presets_list(db: tauri::State<Db>) -> Result<Vec<Preset>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT * FROM presets ORDER BY sort_order, name")
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], row_to_preset).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn presets_save(db: tauri::State<Db>, mut preset: Preset) -> Result<Preset, String> {
    let conn = db.0.lock().unwrap();
    if preset.id.is_empty() {
        preset.id = uuid::Uuid::new_v4().to_string();
    }
    if preset.created_at.is_empty() {
        preset.created_at = now();
    }
    preset.updated_at = now();
    conn.execute(
        r#"INSERT INTO presets (id, name, description, connection_id, startup_tasks, shell, color, tags, sort_order, created_at, updated_at)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
           ON CONFLICT(id) DO UPDATE SET
             name=?2, description=?3, connection_id=?4, startup_tasks=?5, shell=?6,
             color=?7, tags=?8, sort_order=?9, updated_at=?11"#,
        params![
            preset.id,
            preset.name,
            preset.description,
            preset.connection_id,
            serde_json::to_string(&preset.startup_tasks).unwrap(),
            preset.shell,
            preset.color,
            serde_json::to_string(&preset.tags).unwrap(),
            preset.sort_order,
            preset.created_at,
            preset.updated_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(preset)
}

#[tauri::command]
pub fn presets_delete(db: tauri::State<Db>, id: String) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute("DELETE FROM presets WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM variables WHERE scope='preset' AND owner_id = ?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Copies a preset's variables onto a freshly created terminal. Part of the
/// snapshot: the terminal owns them afterwards, so editing either side is safe.
#[tauri::command]
pub fn preset_copy_variables(
    db: tauri::State<Db>,
    preset_id: String,
    terminal_id: String,
) -> Result<(), String> {
    let vars = variables_for(&db, "preset", Some(&preset_id));
    let conn = db.0.lock().unwrap();
    for v in vars {
        conn.execute(
            r#"INSERT INTO variables (id, scope, owner_id, key, value)
               VALUES (?1,'terminal',?2,?3,?4)
               ON CONFLICT(scope, owner_id, key) DO UPDATE SET value=?4"#,
            params![uuid::Uuid::new_v4().to_string(), terminal_id, v.key, v.value],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---------- Variables ----------

fn row_to_variable(row: &rusqlite::Row) -> rusqlite::Result<Variable> {
    Ok(Variable {
        id: row.get("id")?,
        scope: row.get("scope")?,
        owner_id: row.get("owner_id")?,
        key: row.get("key")?,
        value: row.get("value")?,
    })
}

#[tauri::command]
pub fn variables_list(
    db: tauri::State<Db>,
    scope: String,
    owner_id: Option<String>,
) -> Result<Vec<Variable>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT * FROM variables WHERE scope = ?1 AND (owner_id = ?2 OR (?2 IS NULL AND owner_id IS NULL)) ORDER BY key")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![scope, owner_id], row_to_variable)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn variables_set(db: tauri::State<Db>, mut variable: Variable) -> Result<Variable, String> {
    let conn = db.0.lock().unwrap();
    if variable.id.is_empty() {
        variable.id = uuid::Uuid::new_v4().to_string();
    }
    conn.execute(
        r#"INSERT INTO variables (id, scope, owner_id, key, value)
           VALUES (?1,?2,?3,?4,?5)
           ON CONFLICT(scope, owner_id, key) DO UPDATE SET value=?5"#,
        params![variable.id, variable.scope, variable.owner_id, variable.key, variable.value],
    )
    .map_err(|e| e.to_string())?;
    Ok(variable)
}

#[tauri::command]
pub fn variables_delete(db: tauri::State<Db>, id: String) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute("DELETE FROM variables WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn variables_for(db: &Db, scope: &str, owner_id: Option<&str>) -> Vec<Variable> {
    let conn = db.0.lock().unwrap();
    let mut stmt = match conn.prepare(
        "SELECT * FROM variables WHERE scope = ?1 AND (owner_id = ?2 OR (?2 IS NULL AND owner_id IS NULL))",
    ) {
        Ok(s) => s,
        Err(_) => return vec![],
    };
    stmt.query_map(params![scope, owner_id], row_to_variable)
        .map(|rows| rows.filter_map(|r| r.ok()).collect())
        .unwrap_or_default()
}

// ---------- Settings & app state ----------

#[tauri::command]
pub fn settings_get_all(db: tauri::State<Db>) -> Result<serde_json::Value, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn.prepare("SELECT key, value FROM settings").map_err(|e| e.to_string())?;
    let mut map = serde_json::Map::new();
    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    for row in rows.flatten() {
        map.insert(row.0, serde_json::from_str(&row.1).unwrap_or(serde_json::Value::Null));
    }
    Ok(serde_json::Value::Object(map))
}

#[tauri::command]
pub fn settings_set(db: tauri::State<Db>, key: String, value: serde_json::Value) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=?2",
        params![key, serde_json::to_string(&value).unwrap()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn state_get(db: tauri::State<Db>, key: String) -> Result<Option<serde_json::Value>, String> {
    let conn = db.0.lock().unwrap();
    let result: Result<String, _> = conn.query_row(
        "SELECT value FROM app_state WHERE key = ?1",
        params![key],
        |row| row.get(0),
    );
    match result {
        Ok(v) => Ok(serde_json::from_str(&v).ok()),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn state_set(db: tauri::State<Db>, key: String, value: serde_json::Value) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute(
        "INSERT INTO app_state (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=?2",
        params![key, serde_json::to_string(&value).unwrap()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
