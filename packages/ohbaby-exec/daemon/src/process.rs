use crate::{Error, Request, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio::time::{Duration, Instant, sleep, timeout};

#[cfg(target_os = "linux")]
mod supervisor;
#[cfg(target_os = "linux")]
pub use supervisor::supervise;
#[cfg(not(target_os = "linux"))]
pub fn supervise() {}

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as platform;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;

pub fn cleanup_mode() -> &'static str {
    #[cfg(target_os = "linux")]
    if supervisor::active() {
        return "linuxSupervisor";
    }
    platform::MODE
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Exec {
    root: PathBuf,
    file: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    #[serde(default)]
    env: HashMap<String, Option<String>>,
}

impl Exec {
    fn command(self) -> Result<Command> {
        if !self.file.is_absolute()
            || self
                .env
                .keys()
                .any(|k| k.is_empty() || k.contains(['=', '\0']))
        {
            return Err(Error::new(
                "EINVAL",
                "invalid executable or environment key",
            ));
        }
        let cwd = crate::paths::existing(&self.root, &self.cwd)?;
        let mut cmd = Command::new(self.file);
        cmd.current_dir(cwd)
            .args(self.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // Start with the executor's environment, not the host's. Omit runtime
        // state and shell startup overrides before applying the approved delta.
        for (key, _) in std::env::vars_os() {
            let name = key.to_string_lossy().to_ascii_uppercase();
            if name.starts_with("OHBABY_")
                || matches!(
                    name.as_str(),
                    "BASH_ENV" | "ENV" | "PWD" | "OLDPWD" | "SSH_AUTH_SOCK" | "SSH_AGENT_PID"
                )
                || ["_API_KEY", "_TOKEN", "_PASSWORD", "_SECRET"]
                    .iter()
                    .any(|s| name.ends_with(s))
            {
                cmd.env_remove(key);
            }
        }
        for (name, value) in self.env {
            match value {
                Some(value) => cmd.env(name, value),
                None => cmd.env_remove(name),
            };
        }
        Ok(cmd)
    }
}

pub async fn run(ctx: Request, params: Value) -> Result<Value> {
    let exec: Exec = serde_json::from_value(params)
        .map_err(|_| Error::new("EINVAL", "invalid exec parameters"))?;
    let mut cmd = ctx.blocking(move || exec.command()).await?;
    ctx.check()?;
    let (mut child, mut group) =
        platform::spawn(&mut cmd).map_err(|err| Error::new("SPAWN_ERROR", err.to_string()))?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let (start_cleanup, deadline) = watch::channel(false);

    // Pipe EOF and command exit can arrive in either order. In particular,
    // a background child can keep pipes open long after its parent has exited.
    let output = async {
        let complete = read_output(&ctx, stdout, stderr, deadline).await;
        ctx.event("outputClosed", json!({"outputComplete":complete}))
            .await?;
        Ok::<_, Error>(complete)
    };
    let lifecycle = async {
        let (code, signal) = wait_for_exit(&ctx, &mut child, start_cleanup).await;
        let exit = ctx.event("exit", json!({"exitCode":code, "signal":signal}));
        // A blocked writer must never prevent termination of descendants.
        let (reported, cleanup) = tokio::join!(exit, finish_group(&mut group));
        reported?;
        Ok::<_, Error>((code, signal, cleanup))
    };
    let (status, output) = tokio::join!(lifecycle, output);
    let (code, signal, (confirmed, terminated)) = status?;
    let complete = output?;
    Ok(json!({
        "exitCode":code, "signal":signal, "outputComplete":complete,
        "cleanup": if confirmed { "confirmed" } else { "unconfirmed" },
        "terminatedChildren":terminated
    }))
}

const GRACE: Duration = Duration::from_millis(150);
const DRAIN: Duration = Duration::from_millis(1_400);

async fn wait_for_exit(
    ctx: &Request,
    child: &mut Child,
    start_cleanup: watch::Sender<bool>,
) -> (Option<i32>, Option<&'static str>) {
    let status = tokio::select! {
        result = child.wait() => Some(result),
        _ = ctx.cancelled() => None,
    };
    start_cleanup.send_replace(true);
    let status = match status {
        Some(status) => status,
        None => {
            platform::terminate_main(child);
            match timeout(GRACE, child.wait()).await {
                Ok(status) => status,
                Err(_) => {
                    let _ = child.start_kill();
                    match timeout(GRACE, child.wait()).await {
                        Ok(status) => status,
                        Err(_) => return (None, None),
                    }
                }
            }
        }
    };
    match status {
        Ok(status) => (status.code(), platform::signal(&status)),
        Err(_) => (None, None),
    }
}

// Only probe/signal this command's group. Once empty, never address its ID again.
async fn finish_group(group: &mut platform::Group) -> (bool, bool) {
    let mut terminated = false;
    for attempt in 0..3 {
        if group.empty() {
            return (true, terminated);
        }
        if attempt > 0 {
            terminated |= group.terminate(attempt == 2);
        }
        let deadline = Instant::now()
            + if attempt == 0 {
                Duration::from_millis(40)
            } else {
                GRACE
            };
        while Instant::now() < deadline {
            sleep(Duration::from_millis(10)).await;
            if group.empty() {
                return (true, terminated);
            }
        }
    }
    (false, terminated)
}

async fn read_output(
    ctx: &Request,
    stdout: impl AsyncRead + Unpin,
    stderr: impl AsyncRead + Unpin,
    cleanup: watch::Receiver<bool>,
) -> bool {
    async fn pump(
        ctx: &Request,
        kind: &str,
        mut pipe: impl AsyncRead + Unpin,
        mut cleanup: watch::Receiver<bool>,
    ) -> Result<()> {
        let mut buf = vec![0u8; 32 * 1024];
        // Count only time spent reading a pipe after exit. A healthy, slow
        // transport must not consume the deadline while sending queued bytes.
        let mut remaining = DRAIN;
        let mut draining = false;
        loop {
            let n = if draining {
                if remaining.is_zero() {
                    return Err(Error::cancelled());
                }
                let start = Instant::now();
                let n = timeout(remaining, pipe.read(&mut buf))
                    .await
                    .map_err(|_| Error::cancelled())??;
                remaining = remaining.saturating_sub(start.elapsed());
                n
            } else {
                tokio::select! {
                    biased;
                    _=cleanup.changed()=>{draining=true;continue}
                    n=pipe.read(&mut buf)=>n?,
                }
            };
            if n == 0 {
                return Ok(());
            }
            ctx.event(kind, json!({"base64":STANDARD.encode(&buf[..n])}))
                .await?;
        }
    }
    let (out, err) = tokio::join!(
        pump(ctx, "stdout", stdout, cleanup.clone()),
        pump(ctx, "stderr", stderr, cleanup)
    );
    out.is_ok() && err.is_ok()
}

#[cfg(all(test, unix))]
mod tests;
