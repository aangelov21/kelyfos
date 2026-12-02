//! Schema versioning.
//!
//! `PRAGMA user_version` is the single source of truth for what shape the file
//! on disk has. Two paths bring a database up to date and they serve different
//! installs: `SCHEMA` below creates everything from nothing (fresh install),
//! `MIGRATIONS` transforms what is already there (existing install). A new
//! column has to appear in both — see the migration notes in README.md.

use rusqlite::{Connection as SqlConnection, Transaction};

/// The schema as this build expects it. `IF NOT EXISTS` throughout, because it
/// also runs on databases that already hold most of these tables.
const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  username TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT 'server',
  color TEXT NOT NULL DEFAULT '#6ea8fe',
  tags TEXT NOT NULL DEFAULT '[]',
  folder TEXT NOT NULL DEFAULT '',
  auth_method TEXT NOT NULL DEFAULT 'password',
  key_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  jump_host_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  forwards TEXT NOT NULL DEFAULT '[]',
  startup_tasks TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT 'layout',
  tags TEXT NOT NULL DEFAULT '[]',
  layout TEXT NOT NULL DEFAULT '{}',
  kind TEXT NOT NULL DEFAULT 'space',
  folder TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS terminals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  startup_tasks TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0,
  shell TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  startup_tasks TEXT NOT NULL DEFAULT '[]',
  shell TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#a78bfa',
  tags TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Saved commands. A table that is new as a whole needs no migration step:
-- this batch runs on every launch, existing installs included, and
-- IF NOT EXISTS creates it there too. Only a column added to a table that
-- already exists has to be a step.
CREATE TABLE IF NOT EXISTS snippets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  command TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  targets TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Agent teams. New as a whole, so SCHEMA alone creates it everywhere.
-- Members and rules are JSON: they name terminals, and a terminal deleted
-- later simply stops matching, as a snippet's deleted target does.
CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  members TEXT NOT NULL DEFAULT '[]',
  rules TEXT NOT NULL DEFAULT '[]',
  max_rounds INTEGER NOT NULL DEFAULT 6,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Deletions to pass on to other computers through sync. New as a whole, so
-- SCHEMA alone creates it.
CREATE TABLE IF NOT EXISTS sync_tombstones (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  PRIMARY KEY (kind, id)
);

CREATE TABLE IF NOT EXISTS variables (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  owner_id TEXT,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  UNIQUE(scope, owner_id, key)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
"#;

pub struct Migration {
    pub version: u32,
    /// Shown in the error message when the step fails, so make it say what it
    /// was trying to do.
    pub name: &'static str,
    /// A whole function, not a SQL string: a step may need to re-encode a JSON
    /// blob or backfill from another table, which SQL alone cannot express.
    pub run: fn(&Transaction) -> rusqlite::Result<()>,
}

/// Ordered by version, ascending. **A shipped migration is immutable** —
/// editing one leaves every user who already ran it on the old behaviour.
///
/// Version 0 is the baseline: the `SCHEMA` the first release shipped with.
/// Every step from 1 on changes a database that already exists, and the
/// column it adds is in `SCHEMA` too, for fresh installs. The three steps
/// that used to live here were pre-release archaeology — two of them (add
/// `connections.error_patterns`, then drop it again) cancelled out exactly, and
/// the third only added columns `SCHEMA` already declares. Collapsing them was
/// safe precisely once, before the first public release; from the first tagged
/// build onward the immutability rule above applies and a change goes in as a
/// new step, never by editing `SCHEMA` alone.
const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "add connections.jump_host_id",
        run: add_jump_host_id,
    },
    Migration {
        version: 2,
        name: "add connections.forwards",
        run: add_forwards,
    },
    Migration {
        version: 3,
        name: "add snippets.targets",
        run: add_snippet_targets,
    },
    Migration {
        version: 4,
        name: "add workspaces.kind and workspaces.folder",
        run: add_workspace_kind_and_folder,
    },
    Migration {
        version: 5,
        name: "add connections.startup_tasks",
        run: add_connection_startup_tasks,
    },
];

/// v1: hosts reached through another saved host (`ssh -J`). The reference
/// clears itself when that host is deleted, so a host never points at nothing;
/// it then simply connects directly. Appended by ALTER TABLE, so on an
/// upgraded install it is the last column rather than where SCHEMA puts it;
/// rows are read by name, so the order is never seen.
fn add_jump_host_id(tx: &Transaction) -> rusqlite::Result<()> {
    if !has_column(tx, "connections", "jump_host_id")? {
        tx.execute_batch(
            "ALTER TABLE connections ADD COLUMN jump_host_id TEXT \n             REFERENCES connections(id) ON DELETE SET NULL",
        )?;
    }
    Ok(())
}

/// v2: port forwarding rules per host, a JSON array like `tags`. Every
/// existing host starts with none.
fn add_forwards(tx: &Transaction) -> rusqlite::Result<()> {
    if !has_column(tx, "connections", "forwards")? {
        tx.execute_batch("ALTER TABLE connections ADD COLUMN forwards TEXT NOT NULL DEFAULT '[]'")?;
    }
    Ok(())
}

/// v3: hosts a snippet can be run on. The snippets table itself needed no
/// step (SCHEMA creates it everywhere), but a column on it does: an install
/// that already has the table never gets one from CREATE TABLE IF NOT EXISTS.
fn add_snippet_targets(tx: &Transaction) -> rusqlite::Result<()> {
    if !has_column(tx, "snippets", "targets")? {
        tx.execute_batch("ALTER TABLE snippets ADD COLUMN targets TEXT NOT NULL DEFAULT '[]'")?;
    }
    Ok(())
}

/// v4: workspaces become spaces (projects, with a folder) plus one hosts
/// area. Every existing workspace stays what it was to the user, so it is a
/// space; the hosts area is created the first time a host is opened.
fn add_workspace_kind_and_folder(tx: &Transaction) -> rusqlite::Result<()> {
    if !has_column(tx, "workspaces", "kind")? {
        tx.execute_batch("ALTER TABLE workspaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'space'")?;
    }
    if !has_column(tx, "workspaces", "folder")? {
        tx.execute_batch("ALTER TABLE workspaces ADD COLUMN folder TEXT NOT NULL DEFAULT ''")?;
    }
    Ok(())
}

/// v5: a host's own startup commands, which presets used to carry. Presets
/// stay as they are; nothing is moved, so no host gains commands it did not
/// have.
fn add_connection_startup_tasks(tx: &Transaction) -> rusqlite::Result<()> {
    if !has_column(tx, "connections", "startup_tasks")? {
        tx.execute_batch("ALTER TABLE connections ADD COLUMN startup_tasks TEXT NOT NULL DEFAULT '[]'")?;
    }
    Ok(())
}

/// The idiom every step uses: checking first is what makes a step safe to
/// re-run against a database that already has the column.
pub fn has_column(tx: &Transaction, table: &str, column: &str) -> rusqlite::Result<bool> {
    let mut stmt = tx.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, String>(1)? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Called with the open connection just before the first step runs. Returns
/// the path of the snapshot it wrote.
pub type BackupFn<'a> = dyn Fn(&SqlConnection) -> Result<String, String> + 'a;

/// Brings `conn` to the schema this build expects, or fails without having
/// changed anything the caller cannot recover from.
pub fn apply(conn: &mut SqlConnection, backup: &BackupFn) -> Result<(), String> {
    apply_steps(conn, MIGRATIONS, backup)
}

/// Schema version this build produces. Derived rather than written down twice,
/// so adding a migration cannot leave a stale constant behind.
pub fn latest_version() -> u32 {
    MIGRATIONS.iter().map(|m| m.version).max().unwrap_or(0)
}

fn apply_steps(
    conn: &mut SqlConnection,
    steps: &[Migration],
    backup: &BackupFn,
) -> Result<(), String> {
    let latest = steps.iter().map(|m| m.version).max().unwrap_or(0);
    let current = user_version(conn)?;

    // A newer build wrote this file. Opening it anyway — even read-only — is
    // how columns this binary does not know about get dropped on the next
    // write, so stop at the door.
    if current > latest {
        return Err(format!(
            "This database was created by a newer version of Kelyfos \
             (schema version {current}; this build understands {latest}). \
             Update Kelyfos to open it."
        ));
    }

    // A brand-new file and an existing one at the baseline both report version
    // 0, and only the emptiness of sqlite_master tells them apart. A fresh
    // database is born at the latest version, so no step ever runs against it.
    let fresh = is_empty(conn)?;

    // Taken before anything is written, and required: migrating with no way
    // back is worse than not starting.
    let snapshot = if !fresh && current < latest {
        Some(backup(conn).map_err(|e| {
            format!("Refusing to migrate — the backup taken first could not be written. {e}")
        })?)
    } else {
        None
    };

    create_schema(conn)?;

    match snapshot {
        Some(path) => run_steps(conn, steps, current, &path),
        // A fresh database is born at the latest version; an up-to-date one
        // was already there.
        None => {
            if fresh {
                set_user_version(conn, latest)?;
            }
            Ok(())
        }
    }
}

fn create_schema(conn: &SqlConnection) -> Result<(), String> {
    conn.execute_batch(SCHEMA)
        .map_err(|e| format!("failed to create schema: {e}"))
}

fn run_steps(
    conn: &mut SqlConnection,
    steps: &[Migration],
    current: u32,
    backup_path: &str,
) -> Result<(), String> {
    for m in steps.iter().filter(|m| m.version > current) {
        let tx = conn
            .transaction()
            .map_err(|e| format!("cannot begin migration {}: {e}", m.version))?;

        // The version bump rides in the same transaction as the change, so a
        // crash between the two is not representable.
        (m.run)(&tx)
            .and_then(|_| tx.pragma_update(None, "user_version", m.version))
            .map_err(|e| {
                format!(
                    "Migration {} ({}) failed: {e}\n\nThe database was left as it was. \
                     A backup taken before migrating is at {backup_path}",
                    m.version, m.name
                )
            })?;

        tx.commit()
            .map_err(|e| format!("cannot commit migration {}: {e}", m.version))?;
    }
    Ok(())
}

fn user_version(conn: &SqlConnection) -> Result<u32, String> {
    conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
        .map(|v| v.max(0) as u32)
        .map_err(|e| format!("cannot read schema version: {e}"))
}

fn set_user_version(conn: &SqlConnection, v: u32) -> Result<(), String> {
    conn.pragma_update(None, "user_version", v)
        .map_err(|e| format!("cannot set schema version: {e}"))
}

fn is_empty(conn: &SqlConnection) -> Result<bool, String> {
    conn.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        [],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n == 0)
    .map_err(|e| format!("cannot inspect database: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use std::cell::RefCell;
    use std::path::{Path, PathBuf};

    /// A directory that deletes itself, so tests can use real files (WAL,
    /// `VACUUM INTO` and `PRAGMA user_version` on a shared `:memory:` handle
    /// are not the thing we ship).
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("kelyfos-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            TempDir(p)
        }
        fn db(&self) -> PathBuf {
            self.0.join("app.db")
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Records how often a backup was requested; writes a real snapshot so the
    /// path in an error message is a path that exists.
    struct SpyBackup {
        dir: PathBuf,
        calls: RefCell<usize>,
    }

    impl SpyBackup {
        fn new(dir: &Path) -> Self {
            SpyBackup { dir: dir.to_path_buf(), calls: RefCell::new(0) }
        }
        fn f(&self) -> impl Fn(&SqlConnection) -> Result<String, String> + '_ {
            move |conn: &SqlConnection| {
                let mut n = self.calls.borrow_mut();
                *n += 1;
                let target = self.dir.join(format!("snapshot-{n}.sqlite3"));
                conn.execute("VACUUM INTO ?1", [target.to_string_lossy().as_ref()])
                    .map_err(|e| e.to_string())?;
                Ok(target.to_string_lossy().to_string())
            }
        }
        fn calls(&self) -> usize {
            *self.calls.borrow()
        }
    }

    fn open(path: &Path) -> SqlConnection {
        let conn = SqlConnection::open(path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn
    }

    fn tables(conn: &SqlConnection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    /// The connections table as version 0 shipped it, before `jump_host_id`.
    /// Kept verbatim: it is what every existing install still has on disk.
    const V0_CONNECTIONS: &str = r#"
        CREATE TABLE connections (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          host TEXT NOT NULL,
          port INTEGER NOT NULL DEFAULT 22,
          username TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          icon TEXT NOT NULL DEFAULT 'server',
          color TEXT NOT NULL DEFAULT '#6ea8fe',
          tags TEXT NOT NULL DEFAULT '[]',
          folder TEXT NOT NULL DEFAULT '',
          auth_method TEXT NOT NULL DEFAULT 'password',
          key_path TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );"#;

    /// An existing database sitting at the baseline, as every install before
    /// v1 is: the version 0 tables, with rows in them, `user_version` 0. Not
    /// empty, so `apply_steps` treats it as an upgrade rather than a birth.
    /// The connections table goes in first in its v0 shape; the schema batch
    /// after it then leaves it alone, exactly as on a real upgrade.
    fn seed_baseline(conn: &SqlConnection) {
        conn.execute_batch(V0_CONNECTIONS).unwrap();
        create_schema(conn).unwrap();
        conn.execute_batch(
            r#"
            INSERT INTO workspaces (id, name, description, icon, layout, created_at, updated_at)
              VALUES ('w1', 'Prod', 'the real one', 'layout', '{"kind":"row"}', 't0', 't1');
            INSERT INTO connections (id, name, host, username, created_at, updated_at)
              VALUES ('c1', 'web01', 'example.test', 'root', 't0', 't1');
            INSERT INTO terminals (id, workspace_id, connection_id, title, sort_order)
              VALUES ('t1', 'w1', 'c1', 'logs', 3);
            "#,
        )
        .unwrap();
    }

    #[test]
    fn fresh_database_lands_at_latest_without_backup() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());

        apply(&mut conn, &spy.f()).unwrap();

        assert_eq!(user_version(&conn).unwrap(), latest_version());
        assert_eq!(
            tables(&conn),
            vec![
                "app_state",
                "connections",
                "presets",
                "settings",
                "snippets",
                "sync_tombstones",
                "teams",
                "terminals",
                "variables",
                "workspaces"
            ]
        );
        assert_eq!(spy.calls(), 0, "a new database has nothing to snapshot");
    }

    /// Every install from before v1: it is snapshotted once, migrated, and loses
    /// nothing. The row assertions are the real point — every column `row_to_*`
    /// reads must be present, because one missing column fails the whole list
    /// query and empties the sidebar rather than blanking a field.
    #[test]
    fn baseline_database_upgrades_and_keeps_its_rows() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());
        seed_baseline(&conn);
        assert_eq!(user_version(&conn).unwrap(), 0);

        apply(&mut conn, &spy.f()).unwrap();

        assert_eq!(user_version(&conn).unwrap(), latest_version());
        assert_eq!(spy.calls(), 1, "an upgrade is snapshotted before its first step");
        assert!(tables(&conn).contains(&"presets".to_string()));
        assert!(
            tables(&conn).contains(&"snippets".to_string()),
            "a new table reaches an existing install through SCHEMA alone"
        );

        let ws = conn
            .query_row("SELECT * FROM workspaces WHERE id='w1'", [], super::super::row_to_workspace)
            .unwrap();
        assert_eq!(ws.name, "Prod");
        assert_eq!(ws.description, "the real one");
        assert!(ws.tags.is_empty());
        assert_eq!(ws.layout["kind"], "row");

        let t = conn
            .query_row("SELECT * FROM terminals WHERE id='t1'", [], super::super::row_to_terminal)
            .unwrap();
        assert_eq!(t.title, "logs");
        assert_eq!(t.sort_order, 3);
        assert_eq!(t.shell, "");

        let c = conn
            .query_row("SELECT * FROM connections WHERE id='c1'", [], super::super::row_to_connection)
            .unwrap();
        assert_eq!(c.host, "example.test");
        assert_eq!(c.jump_host_id, None, "added by v1, empty for existing hosts");
        assert!(c.forwards.is_empty(), "added by v2, empty for existing hosts");

        // The whole point: the list queries the UI runs must not error.
        let mut stmt = conn.prepare("SELECT * FROM presets").unwrap();
        assert_eq!(stmt.query_map([], super::super::row_to_preset).unwrap().count(), 0);
    }

    #[test]
    fn current_database_runs_nothing() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());
        seed_baseline(&conn);
        apply(&mut conn, &spy.f()).unwrap();
        // The upgrade itself is snapshotted; what follows is an ordinary launch.
        let after_upgrade = spy.calls();

        // A step that would blow up proves no step is reached the second time.
        let landmine = [Migration {
            version: latest_version(),
            name: "must not run",
            run: |_| Err(rusqlite::Error::InvalidQuery),
        }];
        apply_steps(&mut conn, &landmine, &spy.f()).unwrap();

        assert_eq!(user_version(&conn).unwrap(), latest_version());
        assert_eq!(spy.calls(), after_upgrade, "no snapshot on an ordinary launch");
    }

    /// v1 on its own terms: the column arrives on an existing table, running
    /// the step again is harmless, and deleting a jump host leaves the hosts
    /// that used it connecting directly instead of pointing at nothing.
    #[test]
    fn jump_host_column_is_added_and_cleared_on_delete() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());
        seed_baseline(&conn);
        apply(&mut conn, &spy.f()).unwrap();

        let tx = conn.transaction().unwrap();
        assert!(has_column(&tx, "connections", "jump_host_id").unwrap());
        add_jump_host_id(&tx).unwrap();
        tx.commit().unwrap();

        conn.execute_batch(
            "INSERT INTO connections (id, name, host, username, created_at, updated_at, jump_host_id)
               VALUES ('c2', 'inner', '10.0.0.2', 'root', 't0', 't1', 'c1');
             DELETE FROM terminals WHERE connection_id = 'c1';
             DELETE FROM connections WHERE id = 'c1';",
        )
        .unwrap();
        let jump: Option<String> = conn
            .query_row("SELECT jump_host_id FROM connections WHERE id = 'c2'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(jump, None);
    }

    #[test]
    fn failing_step_rolls_back_and_holds_the_version() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());
        seed_baseline(&conn);
        apply(&mut conn, &spy.f()).unwrap();

        // Every shipped step has already run, so only this one is left.
        let steps = [Migration {
            version: latest_version() + 1,
            name: "half a change",
            run: |tx| {
                tx.execute("INSERT INTO settings (key, value) VALUES ('half', '1')", [])?;
                tx.execute_batch("ALTER TABLE workspaces ADD COLUMN tags TEXT")?; // already there
                Ok(())
            },
        }];

        let err = apply_steps(&mut conn, &steps, &spy.f()).unwrap_err();
        assert!(
            err.contains(&format!("Migration {} (half a change) failed", latest_version() + 1)),
            "{err}"
        );
        assert!(err.contains("backup taken before migrating is at"), "{err}");

        assert_eq!(
            user_version(&conn).unwrap(),
            latest_version(),
            "version must not advance"
        );
        let half: i64 = conn
            .query_row("SELECT count(*) FROM settings WHERE key='half'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(half, 0, "the step's earlier statement was rolled back");
        let name: String = conn
            .query_row("SELECT name FROM workspaces WHERE id='w1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(name, "Prod", "pre-existing data untouched");
    }

    /// A real transformation — new column, backfilled from an existing one —
    /// to show a step can do more than DDL. Test-local on purpose: it is not
    /// part of what ships.
    #[test]
    fn a_step_can_transform_data() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());
        seed_baseline(&conn);
        conn.execute(
            "INSERT INTO workspaces (id, name, created_at, updated_at) VALUES ('w2','Staging','t0','t1')",
            [],
        )
        .unwrap();

        let steps = [Migration {
            version: 2,
            name: "nickname backfilled from name",
            run: |tx| {
                tx.execute_batch(
                    "ALTER TABLE workspaces ADD COLUMN nickname TEXT NOT NULL DEFAULT ''",
                )?;
                let rows: Vec<(String, String)> = tx
                    .prepare("SELECT id, name FROM workspaces")?
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                for (id, name) in rows {
                    tx.execute(
                        "UPDATE workspaces SET nickname = ?2 WHERE id = ?1",
                        params![id, name.to_lowercase()],
                    )?;
                }
                Ok(())
            },
        }];

        apply_steps(&mut conn, &steps, &spy.f()).unwrap();

        assert_eq!(user_version(&conn).unwrap(), 2);
        let nick: String = conn
            .query_row("SELECT nickname FROM workspaces WHERE id='w2'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(nick, "staging");
    }

    #[test]
    fn database_from_the_future_is_refused() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());
        apply(&mut conn, &spy.f()).unwrap();
        set_user_version(&conn, 99).unwrap();

        let err = apply(&mut conn, &spy.f()).unwrap_err();
        assert!(err.contains("newer version of Kelyfos"), "{err}");
        assert_eq!(user_version(&conn).unwrap(), 99, "left alone");
        assert_eq!(spy.calls(), 0);
    }

    /// `run_steps` bumps the version inside the step's own transaction, which
    /// is only atomic if the pragma itself rolls back. Pin that assumption.
    #[test]
    fn user_version_is_transactional() {
        let dir = TempDir::new();
        let mut conn = open(&dir.db());
        let tx = conn.transaction().unwrap();
        tx.pragma_update(None, "user_version", 7u32).unwrap();
        tx.rollback().unwrap();
        assert_eq!(user_version(&conn).unwrap(), 0);
    }

    /// Guards the invariant `run_steps` relies on to apply steps in order.
    /// Passes vacuously while `MIGRATIONS` is empty — it is here for the first
    /// step that gets added back, which must start at 1 because 0 is the
    /// baseline every install is already stamped with.
    #[test]
    fn shipped_migrations_are_sorted_and_unique() {
        let versions: Vec<u32> = MIGRATIONS.iter().map(|m| m.version).collect();
        let mut sorted = versions.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(versions, sorted, "steps must be ascending with no duplicates");
        if let Some(first) = versions.first() {
            assert_eq!(*first, 1, "version 0 is the baseline, so steps start at 1");
        }
    }

    /// v3: an install that got the snippets table before targets existed has
    /// it without the column; the step adds it and keeps the rows.
    #[test]
    fn snippet_targets_column_reaches_an_existing_table() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());
        conn.execute_batch(
            "CREATE TABLE snippets (
               id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT NOT NULL,
               description TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
               sort_order INTEGER NOT NULL DEFAULT 0,
               created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
             INSERT INTO snippets (id, name, command, created_at, updated_at)
               VALUES ('s1', 'disk', 'df -h', 't0', 't1');",
        )
        .unwrap();
        seed_baseline(&conn);
        apply(&mut conn, &spy.f()).unwrap();

        let tx = conn.transaction().unwrap();
        assert!(has_column(&tx, "snippets", "targets").unwrap());
        drop(tx);
        let targets: String = conn
            .query_row("SELECT targets FROM snippets WHERE id = 's1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(targets, "[]");
    }

    /// v5: hosts from before it have no startup commands, and still read.
    #[test]
    fn existing_hosts_gain_empty_startup_commands() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());
        seed_baseline(&conn);
        apply(&mut conn, &spy.f()).unwrap();
        let c = conn
            .query_row("SELECT * FROM connections WHERE id='c1'", [], super::super::row_to_connection)
            .unwrap();
        assert_eq!(c.name, "web01");
        assert!(c.startup_tasks.is_empty());
    }

    /// v4: workspaces from before it are spaces with no folder, rows kept.
    #[test]
    fn existing_workspaces_become_spaces() {
        let dir = TempDir::new();
        let spy = SpyBackup::new(&dir.0);
        let mut conn = open(&dir.db());
        seed_baseline(&conn);
        apply(&mut conn, &spy.f()).unwrap();

        let w = conn
            .query_row("SELECT * FROM workspaces WHERE id='w1'", [], super::super::row_to_workspace)
            .unwrap();
        assert_eq!(w.kind, "space");
        assert_eq!(w.folder, "");
    }
}
