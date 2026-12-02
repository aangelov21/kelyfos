//! Mods: folders under `<data dir>/kelyfos/mods`, each with a `mod.json`.
//!
//! This side only finds them and hands over the two files a manifest may name,
//! a stylesheet and a script. Running them is the frontend's job, and it runs
//! the script in a Web Worker with no access to the app (see src/lib/mods.ts):
//! nothing here executes mod code. Which mods are on, and with which
//! permissions, is the user's choice and lives in the settings.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Permissions a mod can ask for. Anything else makes the mod unusable rather
/// than quietly ignored, so a manifest cannot slip a new power past the prompt.
pub const KNOWN_PERMISSIONS: &[&str] = &["agents:read", "agents:message", "spaces:read"];

/// The largest script or stylesheet read. A mod bigger than this is not the
/// kind of small addition the API is for.
const MAX_FILE_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    name: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    main: Option<String>,
    #[serde(default)]
    style: Option<String>,
    #[serde(default)]
    permissions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModInfo {
    /// The folder's name: what settings remember the mod by.
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub has_script: bool,
    pub has_style: bool,
    pub permissions: Vec<String>,
    /// Why the mod cannot be used, written for the user; None when it can.
    pub error: Option<String>,
}

pub fn mods_dir() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join("kelyfos").join("mods"))
}

/// A file a manifest names, inside the mod's own folder and nowhere else.
fn mod_file(dir: &Path, name: &str) -> Result<PathBuf, String> {
    let rel = Path::new(name);
    if rel.is_absolute() || rel.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
        return Err(format!("\"{name}\" must be a file inside the mod's folder."));
    }
    let full = dir.join(rel);
    if !full.is_file() {
        return Err(format!("\"{name}\" is named in mod.json but is not there."));
    }
    Ok(full)
}

fn read_mod(dir: &Path) -> Option<ModInfo> {
    let id = dir.file_name()?.to_string_lossy().into_owned();
    let mut info = ModInfo {
        id: id.clone(),
        name: id.clone(),
        version: String::new(),
        description: String::new(),
        has_script: false,
        has_style: false,
        permissions: vec![],
        error: None,
    };
    let text = match std::fs::read_to_string(dir.join("mod.json")) {
        Ok(t) => t,
        Err(_) => {
            info.error = Some("No mod.json in this folder.".into());
            return Some(info);
        }
    };
    let manifest: Manifest = match serde_json::from_str(&text) {
        Ok(m) => m,
        Err(e) => {
            info.error = Some(format!("mod.json is not valid: {e}"));
            return Some(info);
        }
    };
    info.name = if manifest.name.trim().is_empty() { id } else { manifest.name.trim().to_string() };
    info.version = manifest.version;
    info.description = manifest.description;
    info.permissions = manifest.permissions.clone();
    let unknown: Vec<_> = manifest
        .permissions
        .iter()
        .filter(|p| !KNOWN_PERMISSIONS.contains(&p.as_str()))
        .cloned()
        .collect();
    let files: Result<(), String> = (|| {
        if let Some(main) = &manifest.main {
            mod_file(dir, main)?;
            info.has_script = true;
        }
        if let Some(style) = &manifest.style {
            mod_file(dir, style)?;
            info.has_style = true;
        }
        Ok(())
    })();
    info.error = if !unknown.is_empty() {
        Some(format!("Asks for permissions Kelyfos does not have: {}.", unknown.join(", ")))
    } else if let Err(e) = files {
        Some(e)
    } else if !info.has_script && !info.has_style {
        Some("mod.json names neither a script (\"main\") nor a stylesheet (\"style\").".into())
    } else {
        None
    };
    Some(info)
}

fn list_in(root: &Path) -> Vec<ModInfo> {
    let Ok(entries) = std::fs::read_dir(root) else { return vec![] };
    let mut mods: Vec<ModInfo> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter_map(|e| read_mod(&e.path()))
        .collect();
    mods.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    mods
}

/// The mods found, in name order. The folder is created on first look, so
/// "Open mods folder" always has somewhere to go.
#[tauri::command(async)]
pub fn mods_list() -> Vec<ModInfo> {
    let Some(root) = mods_dir() else { return vec![] };
    std::fs::create_dir_all(&root).ok();
    list_in(&root)
}

/// The script or stylesheet of one mod, as text. Only the file its manifest
/// names, only inside its folder, and only up to MAX_FILE_BYTES.
#[tauri::command(async)]
pub fn mod_read(id: String, which: String) -> Result<String, String> {
    if id.is_empty() || id.contains(['/', '\\']) || id == "." || id == ".." {
        return Err("Not a mod.".into());
    }
    let dir = mods_dir().ok_or("The mods folder was not found.")?.join(&id);
    let text = std::fs::read_to_string(dir.join("mod.json")).map_err(|_| "This mod has no mod.json.".to_string())?;
    let manifest: Manifest = serde_json::from_str(&text).map_err(|e| format!("mod.json is not valid: {e}"))?;
    let name = match which.as_str() {
        "main" => manifest.main,
        "style" => manifest.style,
        _ => None,
    }
    .ok_or("mod.json does not name that file.")?;
    let file = mod_file(&dir, &name)?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    if len > MAX_FILE_BYTES {
        return Err(format!("\"{name}\" is larger than 1 MB."));
    }
    std::fs::read_to_string(&file).map_err(|e| e.to_string())
}

/// Show the mods folder in the system's file manager.
#[tauri::command]
pub fn mods_open_folder(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let root = mods_dir().ok_or("The mods folder was not found.")?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(root.to_string_lossy(), None::<&str>)
        .map_err(|e| format!("Could not open it: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kelyfos-mods-{name}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_good_mod_and_the_ways_one_can_be_broken() {
        let root = temp("list");
        let ok = root.join("hello");
        std::fs::create_dir_all(&ok).unwrap();
        std::fs::write(ok.join("mod.json"), r#"{"name":"Hello","main":"main.js","permissions":["agents:read"]}"#).unwrap();
        std::fs::write(ok.join("main.js"), "kelyfos.notify('hi')").unwrap();

        let greedy = root.join("greedy");
        std::fs::create_dir_all(&greedy).unwrap();
        std::fs::write(greedy.join("mod.json"), r#"{"name":"Greedy","style":"s.css","permissions":["terminals:write"]}"#).unwrap();
        std::fs::write(greedy.join("s.css"), "body{}").unwrap();

        let escape = root.join("escape");
        std::fs::create_dir_all(&escape).unwrap();
        std::fs::write(escape.join("mod.json"), r#"{"name":"Escape","main":"../hello/main.js"}"#).unwrap();

        let none = root.join("empty");
        std::fs::create_dir_all(&none).unwrap();

        let mods = list_in(&root);
        let by = |id: &str| mods.iter().find(|m| m.id == id).unwrap().clone();
        assert_eq!(by("hello").error, None);
        assert!(by("hello").has_script);
        assert!(by("greedy").error.unwrap().contains("terminals:write"));
        assert!(by("escape").error.unwrap().contains("inside the mod's folder"));
        assert_eq!(by("empty").error.as_deref(), Some("No mod.json in this folder."));
        std::fs::remove_dir_all(&root).ok();
    }
}
