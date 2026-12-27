use crate::{
    Error, Request, Result,
    fs::{Version, opened_version, version},
    paths,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
};

pub(crate) const CHUNK: usize = 32 * 1024;
pub(crate) const MAX_SCAN: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    root: PathBuf,
    path: PathBuf,
    mode: String,
    expected: Option<Version>,
    expected_device_inode: Option<Identity>,
    #[serde(default)]
    no_follow: bool,
    offset: Option<u64>,
    limit: Option<u64>,
    preview_budget: Option<u64>,
    start_line: Option<u64>,
    line_limit: Option<u64>,
    byte_limit: Option<u64>,
    partial: Option<bool>,
}

#[derive(Deserialize)]
pub(crate) struct Identity {
    pub dev: String,
    pub ino: String,
}

fn conflict() -> Error {
    Error::new("VERSION_CONFLICT", "File changed while reading")
}
fn cursor() -> Error {
    Error::new("INVALID_CURSOR", "Invalid read cursor")
}

impl Input {
    fn open(&self) -> Result<(File, Version)> {
        let path = paths::existing(&self.root, &self.path)?;
        if (self.no_follow || self.expected_device_inode.is_some())
            && self.path.symlink_metadata()?.is_symlink()
        {
            return Err(Error::new("ELOOP", "Expected a non-symlink file"));
        }
        let before = path.metadata()?;
        if !before.is_file() {
            return Err(Error::new(
                if before.is_dir() { "EISDIR" } else { "EINVAL" },
                "Expected a regular file",
            ));
        }
        let mut options = File::options();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
        }
        let file = options.open(&path)?;
        let actual = opened_version(&file)?;
        if !file.metadata()?.is_file()
            || actual != version(&path, &before)?
            || self
                .expected
                .as_ref()
                .is_some_and(|expected| *expected != actual)
            || self
                .expected_device_inode
                .as_ref()
                .is_some_and(|id| id.dev != actual[0] || id.ino != actual[1])
        {
            return Err(conflict());
        }
        Ok((file, actual))
    }

    fn start(&self, file: &mut File, size: u64) -> Result<u64> {
        let offset = self.offset.unwrap_or(0);
        if self.mode != "lines"
            && (self.start_line.is_some()
                || self.line_limit.is_some()
                || self.byte_limit.is_some()
                || self.partial.is_some())
        {
            return Err(Error::invalid());
        }
        match self.mode.as_str() {
            "lines" => {
                if self.line_limit.unwrap_or(0) == 0 || self.byte_limit.unwrap_or(0) == 0 {
                    return Err(Error::invalid());
                }
                match (self.start_line, self.offset, self.partial) {
                    (Some(1..), None, None) => (),
                    (None, Some(pos), Some(partial))
                        if pos > 0 && pos < size && self.expected.is_some() =>
                    {
                        let mut bytes = [0; 2];
                        file.seek(SeekFrom::Start(pos - 1))?;
                        file.read_exact(&mut bytes)?;
                        if bytes[1] & 0xc0 == 0x80
                            || bytes == *b"\r\n"
                            || partial == (bytes[0] == b'\n')
                        {
                            return Err(cursor());
                        }
                    }
                    _ => return Err(cursor()),
                }
            }
            "bytes" if offset <= size && self.limit.is_some() => (),
            "writeTarget" if offset == 0 && self.preview_budget.is_some() => (),
            _ => return Err(Error::invalid()),
        }
        file.seek(SeekFrom::Start(offset))?;
        Ok(offset)
    }
}

pub(crate) fn check_sample(bytes: &[u8]) -> Result<()> {
    let sample = &bytes[..bytes.len().min(4096)];
    let controls = sample
        .iter()
        .filter(|&&b| b < 7 || (15..32).contains(&b))
        .count();
    if controls * 10 > sample.len() * 3 {
        return Err(Error::new("BINARY_FILE", "Binary file"));
    }
    Ok(())
}

// Return a complete prefix; at most one partial code point or CR is carried
// into the next read. A page boundary never splits a UTF-8 character or CRLF.
pub(crate) fn text_prefix(bytes: &[u8], eof: bool) -> Result<usize> {
    if bytes.contains(&0) {
        return Err(Error::new("BINARY_FILE", "Unexpected NUL in text"));
    }
    match std::str::from_utf8(bytes) {
        Ok(_) => Ok(bytes.len() - usize::from(!eof && bytes.last() == Some(&b'\r'))),
        Err(e) if !eof && e.error_len().is_none() => Ok(e.valid_up_to()),
        Err(_) => Err(Error::new("EINVAL", "File is not valid UTF-8")),
    }
}

pub fn run(ctx: &Request, params: Value) -> Result<Value> {
    let opts: Input = serde_json::from_value(params).map_err(|_| Error::invalid())?;
    let (mut file, observed) = opts.open()?;
    let size = file.metadata()?.len();
    if size > crate::protocol::MAX_ID {
        return Err(Error::new(
            "LIMIT_EXCEEDED",
            "File size exceeds safe integer range",
        ));
    }
    let offset = opts.start(&mut file, size)?;
    let lines = opts.mode == "lines";
    let preview = opts.mode == "writeTarget";
    let omit = preview && size > opts.preview_budget.unwrap_or(0);
    let budget = if lines {
        opts.byte_limit.unwrap()
    } else if preview {
        size
    } else {
        opts.limit.unwrap()
    };
    let mut skip = opts.start_line.unwrap_or(1) - 1;
    let mut skipped_ending = None;
    let mut remain = opts.line_limit.unwrap_or(u64::MAX);
    let mut pos = offset;
    let mut start = offset;
    let mut count = 0u64;
    let mut last_lf = true;
    let mut bom = false;
    let mut block = vec![0; CHUNK + 4];
    let mut carry = 0;
    while pos < size && remain > 0 && pos - start < budget {
        ctx.check()?;
        let mut wanted = (size - pos - carry as u64).min(CHUNK as u64);
        if lines {
            wanted = wanted.min(MAX_SCAN.saturating_sub(pos + carry as u64 - offset));
            if wanted == 0 {
                return Err(Error::new(
                    "LIMIT_EXCEEDED",
                    "Read scan limit (64 MiB) exceeded",
                ));
            }
        } else if !preview {
            wanted = wanted.min(budget - (pos - start));
        }
        let len = carry + wanted as usize;
        file.read_exact(&mut block[carry..len])?;
        let bytes = &block[..len];
        if pos == 0 && (lines || preview) {
            bom = bytes.starts_with(&[0xef, 0xbb, 0xbf]);
            check_sample(bytes)?;
        }
        let end = if lines || preview {
            text_prefix(bytes, pos + len as u64 == size)?
        } else {
            len
        };
        let mut from = 0;
        let mut to = end;
        if lines {
            for (i, &byte) in bytes[..end].iter().enumerate() {
                if skip == 0 && pos + i as u64 - start >= budget {
                    to = text_prefix(&bytes[..i], false)?;
                    break;
                }
                if byte == b'\n' {
                    count += 1;
                    if skip > 0 {
                        // text_prefix keeps CRLF together at a block boundary.
                        let ending = if i > 0 && bytes[i - 1] == b'\r' {
                            "CRLF"
                        } else {
                            "LF"
                        };
                        skipped_ending = Some(match skipped_ending {
                            Some(prev) if prev != ending => "mixed",
                            _ => ending,
                        });
                        skip -= 1;
                        from = i + 1;
                        start = pos + from as u64;
                    } else {
                        remain -= 1;
                        if remain == 0 {
                            to = i + 1;
                            break;
                        }
                    }
                }
            }
            if skip > 0 {
                from = to
            }
            if from > 0 {
                start = pos + from as u64
            }
            if to > 0 {
                last_lf = bytes[to - 1] == b'\n'
            }
        }
        if from < to && !omit {
            ctx.blocking_event(
                "fileChunk",
                json!({"offset":pos+from as u64,"base64":STANDARD.encode(&bytes[from..to])}),
            )?;
        }
        pos += to as u64;
        if to < end {
            break;
        }
        carry = len - end;
        block.copy_within(end..len, 0);
    }
    ctx.check()?;
    let path = paths::existing(&opts.root, &opts.path)?;
    if opened_version(&file)? != observed || version(&path, &path.metadata()?)? != observed {
        return Err(conflict());
    }
    let sent = if omit { 0 } else { pos - start };
    if lines && sent == 0 && pos < size {
        return Err(Error::new(
            "LIMIT_EXCEEDED",
            "Page cannot hold the next character",
        ));
    }
    let mut result = json!({"version":observed,"startByte":start,"sizeBytes":sent,"eof":pos==size});
    if preview {
        result["bom"] = json!(bom)
    }
    if lines {
        result["lineCount"] = json!(count + u64::from(!(last_lf || bom && size == 3)));
        if let Some(ending) = skipped_ending {
            result["skippedLineEnding"] = json!(ending);
        }
    }
    Ok(result)
}
