use crate::protocol::{Incoming, encode, read};
use crate::upload::{Chunks, Upload};
use crate::{Error, HEARTBEAT, Output, Result, SHUTDOWN, broken, process, terminal};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use std::{collections::HashMap, io};
use tokio::{
    io::AsyncRead,
    sync::{Semaphore, watch},
    task::JoinSet,
    time::timeout,
};

const MAX_REQUESTS: usize = 32;
// Two incomplete uploads must not starve short reads or command startup.
static WRITERS: Semaphore = Semaphore::const_new(2);
static SEARCHES: Semaphore = Semaphore::const_new(2);
// Leave room in Tokio's blocking pool for stdin/stdout even on a stuck filesystem.
const WORKER_COUNT: u32 = 5;
static WORKERS: Semaphore = Semaphore::const_new(WORKER_COUNT as usize);

#[derive(Clone)]
pub struct Request {
    pub(crate) id: u64,
    pub(crate) out: Output,
    stop: watch::Sender<Option<Error>>,
    pub(crate) written: Arc<AtomicU64>,
}

impl Request {
    #[cfg(test)]
    pub fn test_channel() -> (Self, tokio::sync::mpsc::Receiver<Vec<u8>>) {
        let (out, rx) = tokio::sync::mpsc::channel(1);
        (
            Self {
                id: 2,
                out,
                stop: watch::Sender::new(None),
                written: Arc::default(),
            },
            rx,
        )
    }

    #[cfg(all(unix, test))]
    pub fn cancel_for_test(&self) {
        self.stop.send_replace(Some(Error::cancelled()));
    }

    pub fn check(&self) -> Result<()> {
        self.stop.borrow().clone().map_or(Ok(()), Err)
    }
    pub async fn cancelled(&self) {
        let mut rx = self.stop.subscribe();
        let _ = rx.wait_for(Option::is_some).await;
    }
    pub async fn blocking<T: Send + 'static>(
        &self,
        job: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let permit = tokio::select! {
            biased;
            _ = self.cancelled()=>return Err(Error::cancelled()),
            result=WORKERS.acquire()=>result.map_err(|_|Error::cancelled())?,
        };
        let ctx = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            ctx.check()?;
            job()
        })
        .await
        .map_err(|_| Error::new("INTERNAL", "Worker failed"))?
    }

    pub fn blocking_event(&self, kind: &str, data: Value) -> Result<()> {
        self.check()?;
        let frame = encode(json!({"type":"event","id":self.id,"kind":kind,"data":data}))?;
        self.out
            .blocking_send(frame)
            .map_err(|_| Error::cancelled())
    }

    pub fn progress(&self, n: u64) -> Result<()> {
        self.written.store(n, Ordering::Release);
        self.blocking_event("writeProgress", json!({"writtenBytes":n}))
    }

    async fn run(&self, op: String, params: Value, chunks: Option<Chunks>) -> Result<Value> {
        self.check()?;
        if op == "exec" {
            return process::run(self.clone(), params).await;
        }
        let limit = if chunks.is_some() {
            Some(&WRITERS)
        } else if op.starts_with("search.") {
            Some(&SEARCHES)
        } else {
            None
        };
        let _slot = if let Some(limit) = limit {
            tokio::select! {
                biased;
                _=self.cancelled()=>return Err(Error::cancelled()),
                slot=limit.acquire()=>Some(slot.map_err(|_|Error::cancelled())?),
            }
        } else {
            None
        };
        let ctx = self.clone();
        self.blocking(move || match chunks {
            Some(chunks) => crate::write::run(&ctx, params, chunks),
            None if op.starts_with("search.") => crate::search::run(&ctx, &op, params),
            None => crate::fs::run(&ctx, &op, params),
        })
        .await
    }

    pub async fn event(&self, kind: &str, data: Value) -> Result<()> {
        // Already-started commands may write from their signal handlers.
        // Closing a pipe at cancellation would interrupt that cleanup.
        let frame = encode(json!({"type":"event","id":self.id,"kind":kind,"data":data}))?;
        self.out.send(frame).await.map_err(|_| Error::cancelled())
    }
}

#[derive(Default)]
pub struct Dispatcher {
    active: HashMap<u64, Request>,
    uploads: HashMap<u64, Upload>,
    jobs: JoinSet<u64>,
}

impl Dispatcher {
    pub async fn shutdown(mut self) {
        for (_, request) in self.active.drain() {
            request.stop.send_replace(Some(Error::cancelled()));
        }
        self.uploads.clear();
        let _ = timeout(SHUTDOWN, async {
            while self.jobs.join_next().await.is_some() {}
        })
        .await;
    }

    pub async fn serve(
        &mut self,
        input: &mut (impl AsyncRead + Unpin),
        out: Output,
        hello: &Value,
    ) -> io::Result<()> {
        let mut last = 1;
        loop {
            // Never restart a partially consumed read when a job finishes.
            let next = timeout(3 * HEARTBEAT, read(input));
            tokio::pin!(next);
            let msg = loop {
                tokio::select! {
                    biased;
                    Some(done)=self.jobs.join_next(), if !self.jobs.is_empty()=>{
                        let id=done.map_err(|_|broken())?;
                        self.active.remove(&id);
                        self.uploads.remove(&id);
                    }
                    result=&mut next=>break match result? {
                        Err(e) if e.kind()==io::ErrorKind::UnexpectedEof=>return Ok(()),
                        other=>other?,
                    },
                }
            };
            match msg {
                Incoming::Ping => (),
                Incoming::Request { id, op, mut params } if id > last && op != "hello" => {
                    last = id;
                    if self.active.len() >= MAX_REQUESTS {
                        out.try_send(terminal(id, Err(Error::new("BUSY", "Too many requests"))))
                            .map_err(|_| broken())?;
                        continue;
                    }
                    let ctx = Request {
                        id,
                        out: out.clone(),
                        stop: watch::Sender::new(None),
                        written: Arc::default(),
                    };
                    self.active.insert(id, ctx.clone());
                    let available = hello["capabilities"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|name| name == &op);
                    let chunks = if op == "fs.writeAtomic" {
                        Upload::open(&mut params).map(|(upload, chunks)| {
                            self.uploads.insert(id, upload);
                            Some(chunks)
                        })
                    } else {
                        Ok(None)
                    };
                    self.jobs.spawn(async move {
                        let result = match chunks {
                            _ if !available => {
                                Err(Error::new("UNSUPPORTED", "Operation not available"))
                            }
                            Err(e) => Err(e),
                            _ if !params.is_object() => Err(Error::invalid()),
                            #[cfg(target_os = "linux")]
                            Ok(_) if op == "fs.readSnapshot" => {
                                match crate::snapshot::run(&ctx, params).await {
                                    Ok(()) => return id, // Includes the terminal frame.
                                    Err(error) => Err(error),
                                }
                            }
                            Ok(chunks) => ctx.run(op, params, chunks).await,
                        };
                        // A malformed upload wakes the waiting worker as a cancellation.
                        // Preserve the specific cause until the request has really stopped.
                        let result = match result {
                            Err(e) if e.code == "CANCELLED" => {
                                Err(ctx.stop.borrow().clone().unwrap_or(e))
                            }
                            other => other,
                        };
                        let _ = ctx.out.send(terminal(id, result)).await;
                        id
                    });
                }
                Incoming::Cancel { id } if id <= last => {
                    if let Some(request) = self.active.get(&id)
                        && request.check().is_ok()
                    {
                        request.stop.send_replace(Some(Error::cancelled()));
                        self.uploads.remove(&id);
                    }
                }
                Incoming::Event { id, kind, data } if id <= last && kind == "writeChunk" => {
                    if let Some(request) = self.active.get(&id)
                        && let Some(upload) = self.uploads.get_mut(&id)
                        && let Err(error) = upload.push(request, &data)
                    {
                        request.stop.send_replace(Some(error));
                        self.uploads.remove(&id);
                    }
                }
                _ => return Err(broken()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn waiting_for_a_worker_is_cancellable() {
        let permits = WORKERS.acquire_many(WORKER_COUNT).await.unwrap();
        let (out, _) = tokio::sync::mpsc::channel(1);
        let ctx = Request {
            id: 2,
            out,
            stop: watch::Sender::new(None),
            written: Arc::default(),
        };
        let pending = ctx.blocking(|| -> Result<()> { panic!("cancelled work started") });
        tokio::pin!(pending);
        tokio::select! {biased; _=&mut pending=>panic!("work started without permit"), _=tokio::task::yield_now()=>{}}
        ctx.stop.send_replace(Some(Error::cancelled()));
        assert_eq!(
            timeout(std::time::Duration::from_secs(1), pending)
                .await
                .unwrap()
                .unwrap_err()
                .code,
            "CANCELLED"
        );
        drop(permits);
    }
}
