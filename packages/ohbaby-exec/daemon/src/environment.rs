use serde_json::{Value, json};
use std::{env, path::PathBuf};

#[cfg(unix)]
fn shell() -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    ["/bin/bash", "/usr/bin/bash", "/bin/sh"]
        .into_iter()
        .map(PathBuf::from)
        .find(|p| {
            p.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}

#[cfg(windows)]
fn shell() -> Option<PathBuf> {
    let path = env::var_os("PATH")?;
    ["pwsh.exe", "powershell.exe", "cmd.exe"]
        .iter()
        .find_map(|name| {
            env::split_paths(&path)
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join(name))
                .find(|p| p.is_file())
        })
}

pub fn platform_arch() -> (&'static str, &'static str) {
    let platform = match env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    (platform, arch)
}

pub fn hello(ohbaby_home: Option<&std::path::Path>) -> Value {
    let (platform, arch) = platform_arch();
    let home = env::home_dir().filter(|p| p.is_absolute());
    let shell = shell();
    let mut caps = vec![
        "fs.path",
        "fs.targetPaths",
        "fs.stat",
        "fs.pathStat",
        "fs.mkdir",
        "fs.readdir",
        "fs.read",
        "fs.writeAtomic",
        "fs.parentIdentity",
        "search.grep",
        "search.glob",
        "fs.readIdentity",
        "search.partial",
    ];
    #[cfg(target_os = "linux")]
    caps.push("fs.readSnapshot");
    if shell.is_some() {
        caps.push("exec");
    }
    let mut info = json!({
        "protocol":1, "executorVersion":env!("CARGO_PKG_VERSION"),
        "platform":platform, "arch":arch, "home":home, "caseSensitive":cfg!(target_os="linux"),
        "shellPath":shell, "cleanupMode":crate::process::cleanup_mode(),"capabilities":caps,
        "writeWindowBytes":crate::upload::WINDOW,"heartbeatMs":crate::HEARTBEAT.as_millis()
    });
    // Only managed installs have an authoritative data directory. A standalone
    // executor cannot infer a remote session root from the account's HOME.
    if let Some(path) = ohbaby_home.and_then(|p| p.canonicalize().ok())
        && let Ok(home) = crate::paths::text(&path)
    {
        info["ohbabyHome"] = json!(home);
    }
    info
}
