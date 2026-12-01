//! Reads the user's `~/.ssh/config` so its hosts can be imported as saved
//! connections. Read-only: the file is the user's, and nothing here writes it.
//!
//! An imported host keeps its `Host` alias as the address, not its
//! `HostName`. ssh resolves the alias through this same file when the
//! connection is opened, so everything the app has no field for (ProxyJump,
//! IdentityFile, ForwardAgent, …) keeps working exactly as it does in a
//! terminal. HostName, User and Port are read only to show the user what they
//! are importing and to fill the fields the app does have.
//!
//! The parser covers what an import needs and no more: `Host` blocks with
//! their glob patterns, the global section, `Include` (inlined, globs in the
//! last path component), `key value` and `key=value`, quotes and comments.
//! `Match` blocks are skipped, since whether one applies depends on runtime
//! conditions this cannot evaluate.

use std::path::{Path, PathBuf};

use serde::Serialize;

/// Deep enough for any real layout of Includes, shallow enough that a file
/// including itself ends quickly.
const MAX_INCLUDE_DEPTH: usize = 8;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigHost {
    /// The `Host` pattern itself, which is what gets saved as the address.
    pub alias: String,
    pub host_name: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigScan {
    /// Where the file was looked for, shown either way so a user whose config
    /// lives elsewhere can tell why nothing was found.
    pub path: String,
    pub found: bool,
    pub hosts: Vec<ConfigHost>,
    /// The name ssh logs in as when a host sets no `User`: the local account.
    /// The app needs a username on every connection, so an import fills it in.
    pub local_user: Option<String>,
}

/// Hosts in the user's ssh config. A missing file is an ordinary answer
/// (`found: false`), not an error; an unreadable one is.
#[tauri::command]
pub fn ssh_config_hosts() -> Result<ConfigScan, String> {
    let ssh_dir = dirs::home_dir()
        .ok_or("Could not find your home directory.")?
        .join(".ssh");
    let path = ssh_dir.join("config");
    let local_user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .ok()
        .filter(|u| !u.is_empty());

    if !path.is_file() {
        return Ok(ConfigScan {
            path: path.display().to_string(),
            found: false,
            hosts: vec![],
            local_user,
        });
    }
    let mut lines = Vec::new();
    read_with_includes(&path, &ssh_dir, 0, &mut lines)
        .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    Ok(ConfigScan {
        path: path.display().to_string(),
        found: true,
        hosts: hosts_from(&lines),
        local_user,
    })
}

/// The file's lines with every `Include` replaced by the lines it names, which
/// is where ssh reads them too.
fn read_with_includes(
    path: &Path,
    ssh_dir: &Path,
    depth: usize,
    out: &mut Vec<String>,
) -> std::io::Result<()> {
    let text = std::fs::read_to_string(path)?;
    for line in text.lines() {
        let words = split_line(line);
        if depth < MAX_INCLUDE_DEPTH
            && words.first().is_some_and(|k| k.eq_ignore_ascii_case("include"))
        {
            for pattern in &words[1..] {
                for file in expand_include(pattern, ssh_dir) {
                    // An unreadable included file is skipped, as ssh does,
                    // rather than failing the whole import.
                    read_with_includes(&file, ssh_dir, depth + 1, out).ok();
                }
            }
        } else {
            out.push(line.to_string());
        }
    }
    Ok(())
}

/// Files an `Include` argument names: relative to `~/.ssh`, `~` expanded, and
/// a glob allowed in the last component, matches in sorted order.
fn expand_include(pattern: &str, ssh_dir: &Path) -> Vec<PathBuf> {
    let expanded = match pattern.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().map(|h| h.join(rest)),
        None => Some(PathBuf::from(pattern)),
    };
    let Some(mut full) = expanded else { return vec![] };
    if full.is_relative() {
        full = ssh_dir.join(full);
    }
    let name = full.file_name().map(|n| n.to_string_lossy().into_owned());
    match (name, full.parent()) {
        (Some(name), Some(dir)) if name.contains(['*', '?']) => {
            let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
                .map(|entries| {
                    entries
                        .filter_map(|e| e.ok())
                        .filter(|e| glob_match(&name, &e.file_name().to_string_lossy()))
                        .map(|e| e.path())
                        .filter(|p| p.is_file())
                        .collect()
                })
                .unwrap_or_default();
            files.sort();
            files
        }
        _ => vec![full],
    }
}

/// A line's words: `key value…` or `key=value`, double quotes grouping, `#`
/// starting a comment outside quotes.
fn split_line(line: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quoted = false;
    let mut first = true;
    for c in line.trim().chars() {
        match c {
            '"' => quoted = !quoted,
            '#' if !quoted => break,
            // The `=` form is only a separator after the keyword.
            '=' if !quoted && first => {
                if !word.is_empty() {
                    words.push(std::mem::take(&mut word));
                    first = false;
                }
            }
            c if c.is_whitespace() && !quoted => {
                if !word.is_empty() {
                    words.push(std::mem::take(&mut word));
                    first = false;
                }
            }
            c => word.push(c),
        }
    }
    if !word.is_empty() {
        words.push(word);
    }
    words
}

enum Section {
    /// Before the first Host or Match: applies to every host.
    Global,
    Host(Vec<String>),
    /// Skipped: its condition cannot be evaluated here.
    Match,
}

struct Block {
    section: Section,
    settings: Vec<(String, String)>,
}

fn hosts_from(lines: &[String]) -> Vec<ConfigHost> {
    let mut blocks = vec![Block { section: Section::Global, settings: vec![] }];
    for line in lines {
        let words = split_line(line);
        let Some((key, args)) = words.split_first() else { continue };
        let key = key.to_ascii_lowercase();
        match key.as_str() {
            "host" => blocks.push(Block { section: Section::Host(args.to_vec()), settings: vec![] }),
            "match" => blocks.push(Block { section: Section::Match, settings: vec![] }),
            _ => {
                if let (Some(block), Some(value)) = (blocks.last_mut(), args.first()) {
                    block.settings.push((key, value.clone()));
                }
            }
        }
    }

    // Every concrete alias, once, in file order. A pattern with a wildcard or
    // a negation names a set of hosts rather than one host to import.
    let mut aliases: Vec<String> = Vec::new();
    for block in &blocks {
        if let Section::Host(patterns) = &block.section {
            for p in patterns {
                if !p.contains(['*', '?', '!']) && !aliases.contains(p) {
                    aliases.push(p.clone());
                }
            }
        }
    }

    aliases
        .into_iter()
        .map(|alias| {
            // ssh's rule: blocks are read top to bottom, and for each option
            // the first value from any block that applies wins.
            let lookup = |option: &str| {
                blocks
                    .iter()
                    .filter(|b| applies(&b.section, &alias))
                    .flat_map(|b| b.settings.iter())
                    .find(|(k, _)| k == option)
                    .map(|(_, v)| v.clone())
            };
            ConfigHost {
                host_name: lookup("hostname"),
                user: lookup("user"),
                port: lookup("port").and_then(|p| p.parse().ok()),
                alias,
            }
        })
        .collect()
}

fn applies(section: &Section, alias: &str) -> bool {
    match section {
        Section::Global => true,
        Section::Match => false,
        Section::Host(patterns) => {
            // A negated pattern that matches rules the block out outright.
            if patterns
                .iter()
                .filter_map(|p| p.strip_prefix('!'))
                .any(|p| glob_match(p, alias))
            {
                return false;
            }
            patterns
                .iter()
                .filter(|p| !p.starts_with('!'))
                .any(|p| glob_match(p, alias))
        }
    }
}

/// ssh's pattern language: `*` for any run, `?` for one character, nothing
/// else special. Case-insensitive, as host names are.
fn glob_match(pattern: &str, text: &str) -> bool {
    fn go(p: &[char], t: &[char]) -> bool {
        match (p.first(), t.first()) {
            (None, None) => true,
            (Some('*'), _) => go(&p[1..], t) || (!t.is_empty() && go(p, &t[1..])),
            (Some('?'), Some(_)) => go(&p[1..], &t[1..]),
            (Some(a), Some(b)) => a.eq_ignore_ascii_case(b) && go(&p[1..], &t[1..]),
            _ => false,
        }
    }
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    go(&p, &t)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Vec<ConfigHost> {
        let lines: Vec<String> = text.lines().map(String::from).collect();
        hosts_from(&lines)
    }

    fn host(alias: &str, host_name: Option<&str>, user: Option<&str>, port: Option<u16>) -> ConfigHost {
        ConfigHost {
            alias: alias.into(),
            host_name: host_name.map(String::from),
            user: user.map(String::from),
            port,
        }
    }

    #[test]
    fn reads_concrete_hosts_with_their_options() {
        let hosts = parse(
            "Host web-01\n  HostName 10.0.4.21\n  User deploy\n  Port 2222\n\n\
             Host db\n  hostname=db.internal\n",
        );
        assert_eq!(
            hosts,
            [
                host("web-01", Some("10.0.4.21"), Some("deploy"), Some(2222)),
                host("db", Some("db.internal"), None, None),
            ]
        );
    }

    /// The common shape: specific hosts first, defaults in `Host *` last.
    /// The specific value wins because it comes first, not because it is
    /// more specific.
    #[test]
    fn first_value_wins_across_matching_blocks() {
        let hosts = parse("Host a\n  User alice\nHost b\nHost *\n  User fallback\n  Port 22\n");
        assert_eq!(hosts[0].user.as_deref(), Some("alice"));
        assert_eq!(hosts[1].user.as_deref(), Some("fallback"));
    }

    #[test]
    fn global_section_applies_to_every_host() {
        let hosts = parse("User everyone\nHost a\n");
        assert_eq!(hosts[0].user.as_deref(), Some("everyone"));
    }

    #[test]
    fn skips_patterns_and_negations_but_applies_them() {
        let hosts = parse(
            "Host *.prod !bastion.prod\n  User ops\nHost web.prod bastion.prod\nHost *\n",
        );
        let aliases: Vec<&str> = hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, ["web.prod", "bastion.prod"]);
        assert_eq!(hosts[0].user.as_deref(), Some("ops"));
        assert_eq!(hosts[1].user, None, "the negation rules bastion out");
    }

    #[test]
    fn several_aliases_on_one_line_share_the_block() {
        let hosts = parse("Host one two\n  User shared\n");
        assert_eq!(hosts.len(), 2);
        assert!(hosts.iter().all(|h| h.user.as_deref() == Some("shared")));
    }

    #[test]
    fn match_blocks_are_ignored() {
        let hosts = parse("Host a\nMatch host a exec \"true\"\n  User fromMatch\n");
        assert_eq!(hosts[0].user, None);
    }

    #[test]
    fn handles_comments_quotes_and_case() {
        let hosts = parse("# a comment\nHOST \"quoted\" # trailing\n  USER \"x y\"\n  PORT notanumber\n");
        assert_eq!(hosts, [host("quoted", None, Some("x y"), None)]);
    }

    #[test]
    fn glob_matching() {
        assert!(glob_match("*.prod", "web.PROD"));
        assert!(glob_match("web-0?", "web-01"));
        assert!(!glob_match("web-0?", "web-010"));
        assert!(glob_match("*", ""));
    }

    #[test]
    fn inlines_includes_with_globs() {
        let dir = std::env::temp_dir().join(format!("kelyfos-sshcfg-{}", std::process::id()));
        let conf_d = dir.join("conf.d");
        std::fs::create_dir_all(&conf_d).unwrap();
        std::fs::write(conf_d.join("b.conf"), "Host b\n").unwrap();
        std::fs::write(conf_d.join("a.conf"), "Host a\n  User fromA\n").unwrap();
        std::fs::write(conf_d.join("ignored.txt"), "Host nope\n").unwrap();
        let main = dir.join("config");
        // Includes itself as well: the depth limit has to end that.
        std::fs::write(&main, "Include conf.d/*.conf\nInclude config\nHost c\n").unwrap();

        let mut lines = Vec::new();
        read_with_includes(&main, &dir, 0, &mut lines).unwrap();
        let aliases: Vec<String> = hosts_from(&lines).into_iter().map(|h| h.alias).collect();
        std::fs::remove_dir_all(&dir).ok();

        assert_eq!(aliases, ["a", "b", "c"]);
    }
}
