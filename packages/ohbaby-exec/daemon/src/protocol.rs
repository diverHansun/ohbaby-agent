use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, ErrorKind};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const MAX_ID: u64 = (1 << 53) - 1;
const MAX_BODY: usize = 1024 * 1024;
pub const SEND_LIMIT: usize = 64 * 1024;

#[derive(Clone, Debug)]
pub struct Error {
    pub code: String,
    pub message: String,
    origin: Option<&'static str>,
}
pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
            origin: None,
        }
    }
    pub fn constraint(message: &str) -> Self {
        Self {
            origin: Some("constraint"),
            ..Self::new("EACCES", message)
        }
    }
    pub fn os(code: &str, error: io::Error) -> Self {
        Self {
            origin: Some("os"),
            ..Self::new(code, error.to_string())
        }
    }
    pub fn invalid() -> Self {
        Self::new("EINVAL", "Invalid operation parameters")
    }
    pub fn cancelled() -> Self {
        Self::new("CANCELLED", "Operation cancelled")
    }
    pub fn fields(self) -> Value {
        let mut fields = json!({"code":self.code,"message":self.message});
        if let Some(origin) = self.origin {
            fields["origin"] = json!(origin);
        }
        fields
    }
    pub fn frame(self, id: u64) -> Value {
        let mut frame = self.fields();
        frame["type"] = json!("error");
        frame["id"] = json!(id);
        frame
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        let code = match error.kind() {
            ErrorKind::NotFound => "ENOENT",
            ErrorKind::PermissionDenied => "EACCES",
            ErrorKind::AlreadyExists => "EEXIST",
            ErrorKind::NotADirectory => "ENOTDIR",
            ErrorKind::IsADirectory => "EISDIR",
            ErrorKind::InvalidInput | ErrorKind::InvalidData => "EINVAL",
            ErrorKind::StorageFull => "ENOSPC",
            ErrorKind::ReadOnlyFilesystem => "EROFS",
            ErrorKind::Unsupported => "UNSUPPORTED",
            ErrorKind::WouldBlock | ErrorKind::ResourceBusy => "BUSY",
            #[cfg(unix)]
            _ if error.raw_os_error() == Some(libc::ELOOP) => "ELOOP",
            _ => "EIO",
        };
        Self::os(code, error)
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Incoming {
    Request { id: u64, op: String, params: Value },
    Cancel { id: u64 },
    Event { id: u64, kind: String, data: Value },
    Ping,
}

fn invalid_frame() -> io::Error {
    io::Error::new(ErrorKind::InvalidData, "Invalid execution protocol frame")
}

pub async fn read(input: &mut (impl AsyncRead + Unpin)) -> io::Result<Incoming> {
    let len = input.read_u32().await? as usize;
    if !(1..=MAX_BODY).contains(&len) {
        return Err(invalid_frame());
    }
    let mut bytes = vec![0; len];
    input.read_exact(&mut bytes).await?;
    let msg: Incoming = serde_json::from_slice(&bytes).map_err(|_| invalid_frame())?;
    match &msg {
        Incoming::Ping => (),
        Incoming::Request { id, .. } | Incoming::Cancel { id } | Incoming::Event { id, .. }
            if (1..=MAX_ID).contains(id) => {}
        _ => return Err(invalid_frame()),
    }
    Ok(msg)
}

pub fn encode(value: Value) -> Result<Vec<u8>> {
    let mut frame = vec![0; 4];
    serde_json::to_writer(&mut frame, &value).map_err(|_| Error::invalid())?;
    if frame.len() > SEND_LIMIT {
        return Err(Error::new(
            "LIMIT_EXCEEDED",
            "Frame exceeds the send budget",
        ));
    }
    let len = (frame.len() - 4) as u32;
    frame[..4].copy_from_slice(&len.to_be_bytes());
    Ok(frame)
}

pub async fn write(output: &mut (impl AsyncWrite + Unpin), bytes: &[u8]) -> io::Result<()> {
    output.write_all(bytes).await?;
    output.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_code_distinguishes_constraint_from_io_without_guessing() {
        let os = Error::from(io::Error::from(ErrorKind::PermissionDenied)).frame(2);
        let constraint = Error::constraint("outside root").frame(3);
        assert_eq!(os["code"], "EACCES");
        assert_eq!(constraint["code"], os["code"]);
        assert_eq!(os["origin"], "os");
        assert_eq!(constraint["origin"], "constraint");
        assert!(
            Error::new("EACCES", "other")
                .frame(4)
                .get("origin")
                .is_none()
        );
    }

    #[tokio::test]
    async fn checks_length_direction_and_ids_before_dispatch() {
        for bad in [0_u32, MAX_BODY as u32 + 1] {
            assert_eq!(
                read(&mut bad.to_be_bytes().as_slice())
                    .await
                    .unwrap_err()
                    .kind(),
                ErrorKind::InvalidData
            );
        }
        for msg in [
            json!({"type":"result","id":1}),
            json!({"type":"cancel","id":0}),
            json!({"type":"cancel","id":MAX_ID+1}),
        ] {
            assert!(read(&mut encode(msg).unwrap().as_slice()).await.is_err());
        }
        let frame = encode(json!({"type":"ping"})).unwrap();
        assert!(matches!(
            read(&mut frame.as_slice()).await,
            Ok(Incoming::Ping)
        ));
        assert!(read(&mut &frame[..frame.len() - 1]).await.is_err());
        assert_eq!(
            encode(json!({"path":"x".repeat(SEND_LIMIT)}))
                .unwrap_err()
                .code,
            "LIMIT_EXCEEDED"
        );
    }
}
