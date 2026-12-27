use crate::{
    Error, Request, Result,
    protocol::encode,
    read_file::{CHUNK, check_sample},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use std::{io::Read, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
    time::Instant,
};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(test)]
mod tests;

const MAX_OUTPUT: usize = 50 * 1024;
const MAX_FRAMES: u64 = 80 * 1024; // Base64 plus two chunk headers and one receipt.
const DEADLINE: Duration = Duration::from_secs(5);

#[derive(Debug)]
struct Page {
    start: u64,
    scanned: u64,
    bytes: Vec<u8>,
    reason: &'static str,
}

fn limit() -> Error {
    Error::new("LIMIT_EXCEEDED", "Snapshot exceeds the read limit")
}

fn text_prefix(bytes: &[u8], eof: bool) -> Result<usize> {
    crate::read_file::text_prefix(bytes, eof)
        .map_err(|_| Error::new("BINARY_FILE", "Snapshot is not UTF-8 text"))
}

// A model is transported whole, including the terminator. The host selects
// lines only after independently validating the complete property.
fn model(input: impl Read) -> Result<Page> {
    let mut bytes = Vec::new();
    input.take(MAX_OUTPUT as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_OUTPUT {
        return Err(limit());
    }
    let text = bytes.strip_suffix(&[0]).unwrap_or(&bytes);
    if text.is_empty() {
        return Err(Error::new("BINARY_FILE", "Missing device model"));
    }
    text_prefix(text, true)?;
    check_sample(text)?;
    Ok(Page {
        start: 0,
        scanned: bytes.len() as u64,
        bytes,
        reason: "eof",
    })
}

// Read one chunk beyond a completed selection when necessary to distinguish
// an exact fit from truncation. Count all bytes read, including skipped lines.
fn lines(
    mut input: impl Read,
    start_line: u64,
    mut remaining: u64,
    scan_limit: u64,
) -> Result<Page> {
    let mut page = Page {
        start: 0,
        scanned: 0,
        bytes: Vec::new(),
        reason: "byteLimit",
    };
    let mut skip = start_line - 1;
    let mut block = vec![0; CHUNK + 4];
    let mut carry = 0;
    let mut sample = Vec::new();
    'scan: while page.scanned < scan_limit {
        let wanted = (scan_limit - page.scanned).min(CHUNK as u64) as usize;
        let n = input.read(&mut block[carry..carry + wanted])?;
        let end = carry + n;
        page.scanned += n as u64;
        sample.extend_from_slice(&block[carry..end.min(carry + 4096 - sample.len())]);
        let valid = text_prefix(&block[..end], n == 0)?;
        for &byte in &block[..valid] {
            if skip > 0 {
                page.start += 1;
                skip -= u64::from(byte == b'\n');
            } else if remaining == 0 {
                page.reason = "lineLimit";
                break 'scan;
            } else if page.bytes.len() == MAX_OUTPUT {
                break 'scan;
            } else {
                page.bytes.push(byte);
                remaining -= u64::from(byte == b'\n');
            }
        }
        if n == 0 {
            page.reason = "eof";
            break;
        }
        carry = end - valid;
        block.copy_within(valid..end, 0);
    }
    check_sample(&sample)?;
    if page.reason != "eof" {
        let valid = text_prefix(&page.bytes, false)?;
        page.bytes.truncate(valid);
        if page.bytes.is_empty() {
            return Err(limit());
        }
    }
    Ok(page)
}

fn frames(id: u64, page: Result<Page>) -> Vec<u8> {
    let mut output = Vec::new();
    let result = page.and_then(|page| {
        let mut offset = page.start;
        for chunk in page.bytes.chunks(CHUNK) {
            output.extend(encode(json!({"id":id,"type":"event","kind":"fileChunk",
                "data":{"offset":offset,"base64":STANDARD.encode(chunk)}}))?);
            offset += chunk.len() as u64;
        }
        Ok(json!({"startByte":page.start,"sizeBytes":page.bytes.len(),
            "scannedBytes":page.scanned,"stopReason":page.reason}))
    });
    if result.is_err() {
        output.clear();
    }
    output.extend(crate::terminal(id, result));
    output
}

#[cfg(target_os = "linux")]
pub fn worker() -> std::io::Result<()> {
    use std::io::{self, Write};
    let id = std::env::args()
        .nth(2)
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|id| (1..=crate::protocol::MAX_ID).contains(id))
        .ok_or_else(crate::broken)?;
    let input = io::stdin().lock().take(crate::protocol::SEND_LIMIT as u64);
    let page = serde_json::from_reader(input)
        .map_err(|_| Error::invalid())
        .and_then(linux::read);
    io::stdout().lock().write_all(&frames(id, page))
}

#[cfg(target_os = "linux")]
pub async fn run(ctx: &Request, params: serde_json::Value) -> Result<()> {
    static SLOT: Semaphore = Semaphore::const_new(1);
    let mut command = Command::new("/proc/self/exe");
    command.arg("--read-snapshot").arg(ctx.id.to_string());
    deliver(
        ctx,
        &SLOT,
        &mut command,
        params.to_string().as_bytes(),
        DEADLINE,
    )
    .await
}

fn timeout() -> Error {
    Error::new("TIMEOUT", "Snapshot timed out")
}

// The reader has only private pipes. A single queue reservation publishes all
// validated frames, so backpressure cannot split cancellation and delivery.
async fn deliver(
    ctx: &Request,
    slot: &'static Semaphore,
    command: &mut Command,
    input: &[u8],
    duration: Duration,
) -> Result<()> {
    let deadline = Instant::now() + duration;
    let permit = until(ctx, deadline, async {
        slot.acquire().await.map_err(|_| Error::cancelled())
    })
    .await?;
    ctx.check()?;
    if Instant::now() >= deadline {
        return Err(timeout());
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| Error::new("UNSUPPORTED", "Snapshot reader unavailable"))?;
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap().take(MAX_FRAMES + 1);
    let mut bytes = Vec::new();
    let collect = async {
        stdin.write_all(input).await?;
        drop(stdin);
        stdout.read_to_end(&mut bytes).await?;
        if bytes.len() as u64 > MAX_FRAMES {
            return Err(limit());
        }
        child.wait().await.map_err(Error::from)
    };
    let result = until(ctx, deadline, collect).await;
    match result {
        Err(error) => {
            let _ = child.start_kill();
            // A kill request alone does not prove the reader has exited.
            tokio::spawn(async move {
                if child.wait().await.is_err() {
                    permit.forget();
                }
            });
            return Err(error);
        }
        Ok(status) if !status.success() || bytes.is_empty() => {
            return Err(Error::new("EIO", "Snapshot reader failed"));
        }
        _ => drop(permit),
    }
    let send = until(ctx, deadline, async {
        ctx.out.reserve().await.map_err(|_| Error::cancelled())
    })
    .await?;
    ctx.check()?;
    if Instant::now() >= deadline {
        return Err(timeout());
    }
    send.send(bytes);
    Ok(())
}

async fn until<T>(
    ctx: &Request,
    deadline: Instant,
    work: impl Future<Output = Result<T>>,
) -> Result<T> {
    tokio::select! {
        biased;
        _ = ctx.cancelled() => Err(Error::cancelled()),
        _ = tokio::time::sleep_until(deadline) => Err(timeout()),
        result = work => result,
    }
}
