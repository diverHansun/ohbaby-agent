//! The installation lock protects one read, compare and atomic replacement.
//! Usage locks have separate lifetimes. Never wait for a user under this lock.
use super::{PROGRAM, decode, exclusive, hex, invalid, present};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::File;
use std::io::{Result, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

const MAX_RECORD: u64 = 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Entry {
    pub id: String,
    pub version: String,
    platform: String,
    arch: String,
    path: String,
    sha256: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Record {
    format: u32,
    #[serde(deserialize_with = "Option::deserialize")]
    pub current: Option<Entry>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub previous: Option<Entry>,
    pub pending_cleanup: Vec<String>,
}

// Match the host's three decimal release components. Do not accept an
// unknown version syntax and then rewrite or collect parts of its record.
fn release(version: &str) -> bool {
    let mut parts = version.split('.');
    for _ in 0..3 {
        let Some(part) = parts.next() else {
            return false;
        };
        if !(1..=9).contains(&part.len())
            || (part.len() > 1 && part.starts_with('0'))
            || !part.bytes().all(|c| c.is_ascii_digit())
        {
            return false;
        }
    }
    parts.next().is_none()
}

impl Record {
    fn validate(&self) -> Result<()> {
        if self.format != 1 || self.current.is_none() && self.previous.is_some() {
            return Err(invalid());
        }
        let mut ids = HashSet::new();
        for entry in self.current.iter().chain(&self.previous) {
            if !hex(&entry.id, 32)
                || !ids.insert(&entry.id)
                || entry.path != format!("copies/{}/{PROGRAM}", entry.id)
                || !hex(&entry.sha256, 64)
                || !release(&entry.version)
                || (entry.platform.as_str(), entry.arch.as_str())
                    != crate::environment::platform_arch()
            {
                return Err(invalid());
            }
        }
        for id in &self.pending_cleanup {
            if !hex(id, 32) || !ids.insert(id) {
                return Err(invalid());
            }
        }
        Ok(())
    }
}

pub(super) struct Transaction {
    _lock: File,
    path: PathBuf,
    pub record: Record,
}

impl Transaction {
    pub fn begin(root: &Path) -> Result<Option<Self>> {
        let lock = root.join("install.lock");
        present(&lock, false)?;
        // This stable lock is the only lock the executor may create.
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock)?;
        let Some(guard) = exclusive(file, &lock)? else {
            return Ok(None);
        };
        let path = root.join("install.json");
        let record: Record = if present(&path, false)? {
            decode(File::open(&path)?, MAX_RECORD)?
        } else {
            Record {
                format: 1,
                current: None,
                previous: None,
                pending_cleanup: Vec::new(),
            }
        };
        record.validate()?;
        Ok(Some(Self {
            _lock: guard,
            path,
            record,
        }))
    }

    pub fn commit(&self) -> Result<()> {
        self.record.validate()?;
        let bytes = serde_json::to_vec(&self.record)?;
        if bytes.len() as u64 > MAX_RECORD {
            return Err(invalid());
        }
        let mut temp = NamedTempFile::new_in(self.path.parent().ok_or_else(invalid)?)?;
        temp.write_all(&bytes)?;
        temp.as_file().sync_all()?;
        // Close the writer and clear Windows' temporary attribute. Unlike
        // tempfile::persist, std::fs::rename can use FileRenameInfoEx when
        // another host still has the old record open with delete sharing.
        let staged = temp.into_temp_path().keep().map_err(|e| e.error)?;
        std::fs::rename(&staged, &self.path).inspect_err(|_| {
            let _ = std::fs::remove_file(&staged);
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    #[test]
    fn killing_the_writer_leaves_a_complete_record_and_releases_the_lock() {
        const ID: &str = "1234567890abcdef1234567890abcdef";
        const STEP: &str = "OHBABY_TEST_KILL_RECORD_WRITER";
        if let Ok(step) = std::env::var(STEP) {
            // This test binary is also the subprocess fixture. Pause with the
            // real transaction still locked, immediately before or after rename.
            let mut tx = Transaction::begin(Path::new(".")).unwrap().unwrap();
            tx.record.pending_cleanup.push(ID.into());
            if step == "after" {
                tx.commit().unwrap();
            }
            println!("ready");
            std::io::stdin().read_line(&mut String::new()).unwrap();
            return;
        }

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        Transaction::begin(root).unwrap().unwrap().commit().unwrap();
        for step in ["before", "after"] {
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["--nocapture", "killing_the_writer_leaves_a_complete_record"])
                .env(STEP, step)
                .current_dir(root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let reader = BufReader::new(child.stdout.take().unwrap());
            assert!(reader.lines().any(|line| line.unwrap().ends_with("ready")));
            assert!(Transaction::begin(root).unwrap().is_none());
            child.kill().unwrap();
            child.wait().unwrap();
            let tx = Transaction::begin(root).unwrap().unwrap();
            assert_eq!(
                tx.record.pending_cleanup,
                if step == "before" { vec![] } else { vec![ID] }
            );
        }
    }
}
