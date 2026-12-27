#[cfg_attr(windows, path = "directory_windows.rs")]
mod directory;
mod dispatch;
mod environment;
mod fs;
mod install;
mod paths;
mod process;
mod protocol;
mod read_file;
mod search;
#[cfg(any(target_os = "linux", all(unix, test)))]
mod snapshot;
mod upload;
mod write;
use dispatch::Request;

use protocol::{Error, Incoming, Result, encode, read, write};
use serde_json::{Value, json};
use std::{io, time::Duration};
use tokio::{io::BufReader, sync::mpsc, time::timeout};

const HEARTBEAT: Duration = Duration::from_secs(5);
const SHUTDOWN: Duration = Duration::from_secs(3);
type Output = mpsc::Sender<Vec<u8>>;

fn main() -> io::Result<()> {
    // The parent must own the actual reader, not a supervisor process.
    #[cfg(target_os = "linux")]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--read-snapshot")) {
        return snapshot::worker();
    }
    install::run(execute)
}

fn execute(home: Option<&std::path::Path>) -> io::Result<()> {
    process::supervise();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(8)
        .build()?;
    let result = rt.block_on(serve(home));
    // stdin may still be waiting in a blocking system read after a lost heartbeat.
    rt.shutdown_timeout(Duration::from_millis(150));
    result
}

#[cfg(unix)]
async fn interrupted() {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut term), Ok(mut hup), Ok(mut interrupt)) = (
        signal(SignalKind::terminate()),
        signal(SignalKind::hangup()),
        signal(SignalKind::interrupt()),
    ) else {
        return;
    };
    tokio::select! {
        _ = term.recv() => (),
        _ = hup.recv() => (),
        _ = interrupt.recv() => (),
    }
}

#[cfg(windows)]
async fn interrupted() {
    let _ = tokio::signal::ctrl_c().await;
}

async fn serve(home: Option<&std::path::Path>) -> io::Result<()> {
    let mut input = BufReader::new(tokio::io::stdin());
    let mut output = tokio::io::stdout();
    let handshake = async {
        let Incoming::Request { id: 1, op, params } = read(&mut input).await? else {
            return Err(broken());
        };
        if op != "hello" {
            return Err(broken());
        }
        if params["protocol"].as_u64() != Some(1) {
            let err = json!({"id":1,"type":"error","code":"PROTOCOL_MISMATCH",
                "message":"Expected protocol v1","protocol":1});
            write(&mut output, &encode(err).map_err(|_| broken())?).await?;
            return Ok(None);
        }
        let info = environment::hello(home);
        let frame = encode(json!({"id":1, "type":"result", "value":info})).map_err(|_| broken())?;
        write(&mut output, &frame).await?;
        Ok(Some(info))
    };
    let Some(hello) = timeout(Duration::from_secs(10), handshake).await?? else {
        return Ok(());
    };

    // Bound output by frame count * the encoded send limit. A blocked writer
    // cannot prevent delivery of cancellations or liveness checks.
    let (out, mut frames) = mpsc::channel::<Vec<u8>>(8);
    let writer = async {
        let ping = encode(json!({"type":"ping"})).map_err(|_| broken())?;
        loop {
            let frame = match timeout(HEARTBEAT, frames.recv()).await {
                Ok(None) => return Ok(()),
                Ok(Some(frame)) => frame,
                Err(_) => ping.clone(),
            };
            timeout(HEARTBEAT * 3, write(&mut output, &frame)).await??;
        }
    };
    let mut jobs = dispatch::Dispatcher::default();
    let result = tokio::select! {
        result = jobs.serve(&mut input,out,&hello)=>result,
        result = writer=>result,
        _ = interrupted()=>Ok(()),
    };
    drop(frames);
    jobs.shutdown().await;
    result
}

fn broken() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Execution protocol violation")
}

fn terminal(id: u64, result: Result<Value>) -> Vec<u8> {
    let value = match result {
        Ok(value) => json!({"id":id,"type":"result","value":value}),
        Err(error) => error.frame(id),
    };
    encode(value).unwrap_or_else(|_| {
        encode(Error::new("LIMIT_EXCEEDED", "Result too large").frame(id)).unwrap()
    })
}
