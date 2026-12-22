use crate::{Error, Request, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;
use std::sync::atomic::Ordering;
use tokio::sync::mpsc;

pub const WINDOW: u64 = 256 * 1024;

// Only the dispatcher owns the sender. Dropping it wakes a blocked write when
// cancellation arrives or the channel goes away, even before the first chunk.
pub struct Upload {
    sender: mpsc::Sender<Vec<u8>>,
    size: u64,
    received: u64,
}
pub type Chunks = mpsc::Receiver<Vec<u8>>;

impl Upload {
    pub fn open(params: &mut Value) -> Result<(Self, Chunks)> {
        let size = params["sizeBytes"]
            .as_u64()
            .filter(|n| *n <= crate::protocol::MAX_ID)
            .ok_or_else(Error::invalid)?;
        let inline = params
            .as_object_mut()
            .ok_or_else(Error::invalid)?
            .remove("base64");
        // Capacity is allocated on demand. A valid chunk consumes at least one
        // byte of credit, so even one-byte chunks cannot exceed this bound.
        let (sender, rx) = mpsc::channel(WINDOW as usize);
        let mut received = 0;
        if let Some(encoded) = inline {
            let bytes = decode(&encoded)?;
            if bytes.len() as u64 != size {
                return Err(Error::invalid());
            }
            sender.try_send(bytes).map_err(|_| Error::invalid())?;
            received = size;
        } else if size == 0 {
            return Err(Error::invalid());
        }
        Ok((
            Self {
                sender,
                size,
                received,
            },
            rx,
        ))
    }

    pub fn push(&mut self, ctx: &Request, data: &Value) -> Result<()> {
        if self.sender.is_closed() {
            return Ok(());
        }
        if data["offset"].as_u64() != Some(self.received) {
            return Err(Error::invalid());
        }
        let bytes = decode(&data["base64"])?;
        let end = self.received + bytes.len() as u64;
        if bytes.is_empty() || end > self.size {
            return Err(Error::invalid());
        }
        if end > ctx.written.load(Ordering::Acquire) + WINDOW {
            return Err(Error::new("LIMIT_EXCEEDED", "Write window exceeded"));
        }
        self.sender.try_send(bytes).map_err(|_| Error::invalid())?;
        self.received = end;
        Ok(())
    }
}
fn decode(value: &Value) -> Result<Vec<u8>> {
    STANDARD
        .decode(value.as_str().ok_or_else(Error::invalid)?)
        .map_err(|_| Error::invalid())
}
