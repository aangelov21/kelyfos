//! Workspace import/export as versioned, standalone JSON files.
//! On import, connections are matched by host+port+username and reused;
//! otherwise they are created and reported back so the UI can prompt the user.

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::modules::models::*;
use crate::modules::storage::{self, Db};

pub const EXPORT_VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportedConnection {
    name: String,
    host: String,
    port: u16,
    username: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    icon: String,
    #[serde(default)]
    color: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    folder: String,
    auth_method: AuthMethod,
    #[serde(default)]
    key_path: Option<String>,
    /// Carried with the host: a forward is part of what the connection is for.
    /// The import preview lists them, since each one opens a port.
    #[serde(default)]
    forwards: Vec<PortForward>,
}

impl ExportedConnection {
    fn from(c: &Connection) -> Self {
        ExportedConnection {
            name: c.name.clone(),
            host: c.host.clone(),
            port: c.port,
            username: c.username.clone(),
            description: c.description.clone(),
            icon: c.icon.clone(),
            color: c.color.clone(),
            tags: c.tags.clone(),
            folder: c.folder.clone(),
            auth_method: c.auth_method,
            key_path: c.key_path.clone(),
            forwards: c.forwards.clone(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportedTerminal {
    title: String,
    /// Stable id so the exported layout JSON keeps referencing the right pane.
    id: String,
    connection: Option<ExportedConnection>,
    #[serde(default)]
    variables: std::collections::HashMap<String, String>,
    #[serde(default)]
    startup_tasks: Vec<StartupTask>,
    #[serde(default)]
    sort_order: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportedWorkspace {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    icon: String,
    /// Defaulted so exports written before tags existed still import.
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    variables: std::collections::HashMap<String, String>,
    /// The space's project folder; absent from exports made before spaces.
    #[serde(default)]
    folder: String,
    layout: serde_json::Value,
    terminals: Vec<ExportedTerminal>,
}

// Off the main thread, like import and duplicate: each reads or writes a
// whole workspace, its terminals and variables, one statement at a time.
#[tauri::command(async)]
pub fn workspace_export(db: tauri::State<Db>, id: String) -> Result<String, String> {
    let workspace = {
        let list = storage::workspaces_list(db.clone())?;
        list.into_iter().find(|w| w.id == id).ok_or("workspace not found")?
    };
    let terminals = storage::terminals_list(db.clone(), id.clone())?;

    let ws_vars: std::collections::HashMap<String, String> =
        storage::variables_for(&db, "workspace", Some(&id))
            .into_iter()
            .map(|v| (v.key, v.value))
            .collect();

    let mut exported_terminals = Vec::new();
    for t in &terminals {
        let connection = match &t.connection_id {
            Some(cid) => storage::get_connection(&db, cid).ok().map(|c| ExportedConnection::from(&c)),
            None => None,
        };
        let t_vars: std::collections::HashMap<String, String> =
            storage::variables_for(&db, "terminal", Some(&t.id))
                .into_iter()
                .map(|v| (v.key, v.value))
                .collect();
        exported_terminals.push(ExportedTerminal {
            title: t.title.clone(),
            id: t.id.clone(),
            connection,
            variables: t_vars,
            startup_tasks: t.startup_tasks.clone(),
            sort_order: t.sort_order,
        });
    }

    let exported = ExportedWorkspace {
        name: workspace.name,
        description: workspace.description,
        icon: workspace.icon,
        tags: workspace.tags,
        variables: ws_vars,
        folder: workspace.folder,
        layout: workspace.layout,
        terminals: exported_terminals,
    };

    serde_json::to_string_pretty(&json!({
        "version": EXPORT_VERSION,
        "workspace": exported,
    }))
    .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub workspace: Workspace,
}

#[tauri::command(async)]
pub fn workspace_import(db: tauri::State<Db>, json_text: String) -> Result<ImportResult, String> {
    let parsed: serde_json::Value =
        serde_json::from_str(&json_text).map_err(|e| format!("invalid JSON: {}", e))?;
    let version = parsed.get("version").and_then(|v| v.as_u64()).unwrap_or(0);
    if version == 0 || version > EXPORT_VERSION as u64 {
        return Err(format!("unsupported export version: {}", version));
    }
    let exported: ExportedWorkspace =
        serde_json::from_value(parsed.get("workspace").cloned().ok_or("missing workspace")?)
            .map_err(|e| format!("invalid workspace: {}", e))?;

    // Check every connection before writing anything. `connections_save` would
    // refuse a bad one anyway, but only after the workspace and the terminals
    // before it exist, leaving a half-imported workspace behind. Trimmed the
    // same way `connections_save` trims, so both agree on what passes.
    for ec in exported.terminals.iter().filter_map(|t| t.connection.as_ref()) {
        let key_path = match ec.auth_method {
            AuthMethod::Key => ec.key_path.as_deref().map(str::trim),
            AuthMethod::Password => None,
        };
        check_ssh_target(ec.username.trim(), ec.host.trim(), key_path)
            .map_err(|e| format!("Nothing was imported: connection \"{}\" is invalid. {e}", ec.name))?;
    }

    let existing_connections = storage::connections_list(db.clone())?;


    // Create the workspace first (empty layout; patched after terminal ids are mapped).
    let workspace = storage::workspaces_save(
        db.clone(),
        Workspace {
            id: String::new(),
            name: exported.name,
            description: exported.description,
            icon: exported.icon,
            tags: exported.tags,
            layout: serde_json::Value::Null,
            // Always a space: there is one hosts area, and an imported or
            // duplicated one would be a second.
            kind: crate::modules::models::WORKSPACE_KIND_SPACE.to_string(),
            folder: exported.folder,
            created_at: String::new(),
            updated_at: String::new(),
        },
    )?;

    for (k, v) in exported.variables {
        storage::variables_set(
            db.clone(),
            Variable {
                id: String::new(),
                scope: "workspace".into(),
                owner_id: Some(workspace.id.clone()),
                key: k,
                value: v,
            },
        )?;
    }

    let mut layout = exported.layout;
    // Old terminal id → the id of the terminal created for it.
    let mut new_ids = std::collections::HashMap::new();

    for et in exported.terminals {
        let connection_id = match &et.connection {
            Some(ec) => {
                let reuse = existing_connections.iter().find(|c| {
                    c.host == ec.host && c.port == ec.port && c.username == ec.username
                });
                match reuse {
                    Some(c) => Some(c.id.clone()),
                    None => {
                        let created = storage::connections_save(
                            db.clone(),
                            Connection {
                                id: String::new(),
                                name: ec.name.clone(),
                                host: ec.host.clone(),
                                port: ec.port,
                                username: ec.username.clone(),
                                description: ec.description.clone(),
                                icon: ec.icon.clone(),
                                color: ec.color.clone(),
                                tags: ec.tags.clone(),
                                folder: ec.folder.clone(),
                                auth_method: ec.auth_method,
                                key_path: ec.key_path.clone(),
                                // Not exported: it names a host by its id on
                                // the machine that wrote the file.
                                jump_host_id: None,
                                forwards: ec.forwards.clone(),
                                startup_tasks: vec![],
                                created_at: String::new(),
                                updated_at: String::new(),
                            },
                        )?;
                        Some(created.id)
                    }
                }
            }
            None => None,
        };

        let terminal = storage::terminals_save(
            db.clone(),
            TerminalDef {
                id: String::new(),
                workspace_id: workspace.id.clone(),
                connection_id,
                title: et.title,
                startup_tasks: et.startup_tasks,
                sort_order: et.sort_order,
                // Not exported: a shell path is machine-specific, so an
                // imported terminal falls back to the global shell setting.
                shell: String::new(),
            },
        )?;

        // An empty id names no tab, and must not be mapped: as a text replace
        // it matched between every character of the layout.
        if !et.id.is_empty() {
            new_ids.insert(et.id.clone(), terminal.id.clone());
        }

        for (k, v) in et.variables {
            storage::variables_set(
                db.clone(),
                Variable {
                    id: String::new(),
                    scope: "terminal".into(),
                    owner_id: Some(terminal.id.clone()),
                    key: k,
                    value: v,
                },
            )?;
        }
    }

    remap_tab_ids(&mut layout, &new_ids);
    let mut workspace = workspace;
    workspace.layout = layout;
    let workspace = storage::workspaces_save(db.clone(), workspace)?;

    Ok(ImportResult { workspace })
}

#[tauri::command(async)]
pub fn workspace_duplicate(db: tauri::State<Db>, id: String) -> Result<Workspace, String> {
    let exported = workspace_export(db.clone(), id)?;
    let mut result = workspace_import(db.clone(), exported)?;
    result.workspace.name = format!("{} (copy)", result.workspace.name);
    storage::workspaces_save(db, result.workspace)
}

/// Point an imported layout's tabs at the terminals created for them.
///
/// Only a tab node's own `id` is a terminal id. Rows and tabsets carry ids of
/// their own, and a tab name or anything else that happens to contain an old
/// id must stay as it is. The previous text replace over the serialised layout
/// could not tell these apart: an id that was a prefix of another, or empty,
/// rewrote the wrong strings, the result failed to parse, and the workspace
/// silently came in with no layout at all.
///
/// A tab whose terminal is not in the export keeps its old id; the frontend
/// prunes tabs that name no terminal, as it does for a deleted one.
fn remap_tab_ids(
    node: &mut serde_json::Value,
    new_ids: &std::collections::HashMap<String, String>,
) {
    match node {
        serde_json::Value::Object(map) => {
            if map.get("type").and_then(|t| t.as_str()) == Some("tab") {
                if let Some(serde_json::Value::String(id)) = map.get_mut("id") {
                    if let Some(new_id) = new_ids.get(id.as_str()) {
                        *id = new_id.clone();
                    }
                }
            }
            for child in map.values_mut() {
                remap_tab_ids(child, new_ids);
            }
        }
        serde_json::Value::Array(items) => {
            for child in items {
                remap_tab_ids(child, new_ids);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;

    fn ids(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    fn layout() -> serde_json::Value {
        json!({
            "global": {},
            "layout": {
                "type": "row",
                "id": "t1",
                "children": [{
                    "type": "tabset",
                    "id": "#tabset",
                    "children": [
                        { "type": "tab", "id": "t1", "name": "t1 logs", "component": "terminal" },
                        { "type": "tab", "id": "t10", "name": "other", "component": "terminal" }
                    ]
                }]
            }
        })
    }

    #[test]
    fn remaps_only_tab_ids() {
        let mut l = layout();
        remap_tab_ids(&mut l, &ids(&[("t1", "new-1"), ("t10", "new-10")]));
        let tabs = &l["layout"]["children"][0]["children"];
        assert_eq!(tabs[0]["id"], "new-1");
        assert_eq!(tabs[1]["id"], "new-10", "a prefix of another id must not leak into it");
        assert_eq!(tabs[0]["name"], "t1 logs", "names are not ids");
        assert_eq!(l["layout"]["id"], "t1", "a row's id is not a terminal's");
        assert_eq!(l["layout"]["children"][0]["id"], "#tabset");
    }

    /// The case that used to wipe the layout: a text replace of "" matches
    /// between every character.
    #[test]
    fn an_unmapped_layout_is_left_as_it_was() {
        let mut l = layout();
        remap_tab_ids(&mut l, &HashMap::new());
        assert_eq!(l, layout());
    }

    #[test]
    fn tabs_without_a_terminal_keep_their_id() {
        let mut l = layout();
        remap_tab_ids(&mut l, &ids(&[("t1", "new-1")]));
        assert_eq!(l["layout"]["children"][0]["children"][1]["id"], "t10");
    }
}
