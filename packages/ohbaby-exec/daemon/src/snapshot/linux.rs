use super::{Page, lines, model};
use crate::{
    Error, Result, paths,
    read_file::{Identity, MAX_SCAN},
};
use serde::Deserialize;
use std::{
    ffi::CString,
    fs::{File, Metadata},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    root: PathBuf,
    path: PathBuf,
    expected_device_inode: Identity,
    start_line: u64,
    line_limit: u64,
}

fn unsupported() -> Error {
    Error::new("UNSUPPORTED", "Not a supported Linux text snapshot")
}

#[derive(PartialEq, Debug)]
enum Kind {
    Cpu,
    Temperature,
    Model,
}

fn classify(path: &Path) -> Result<Kind> {
    match paths::text(path)? {
        "/proc/cpuinfo" => Ok(Kind::Cpu),
        "/sys/firmware/devicetree/base/model" => Ok(Kind::Model),
        p if p.starts_with("/sys/devices/") && p.ends_with("/temp") => {
            let zone = path
                .parent()
                .and_then(Path::file_name)
                .and_then(|s| s.to_str())
                .ok_or_else(unsupported)?;
            let n = zone.strip_prefix("thermal_zone").ok_or_else(unsupported)?;
            if n.is_empty()
                || !n.bytes().all(|b| b.is_ascii_digit())
                || Path::new("/sys/class/thermal")
                    .join(zone)
                    .join("temp")
                    .canonicalize()?
                    != path
            {
                return Err(unsupported());
            }
            Ok(Kind::Temperature)
        }
        _ => Err(unsupported()),
    }
}

fn verify(meta: &Metadata, expected: &Identity) -> Result<()> {
    if !meta.is_file()
        || meta.dev().to_string() != expected.dev
        || meta.ino().to_string() != expected.ino
    {
        return Err(Error::new("VERSION_CONFLICT", "Snapshot target changed"));
    }
    Ok(())
}

fn descriptor_path(file: &File) -> String {
    format!("/proc/self/fd/{}", file.as_raw_fd())
}

fn check_mount(file: &File, kind: &Kind) -> Result<()> {
    // Linux before 3.12 rejects fstatfs on O_PATH. Follow the pinned handle
    // through procfs, just as we do to open it, never the original path.
    let path = CString::new(descriptor_path(file)).map_err(|_| Error::invalid())?;
    let mut stat = std::mem::MaybeUninit::uninit();
    // statfs writes the structure on success. The descriptor remains open.
    let magic = unsafe {
        if libc::statfs(path.as_ptr(), stat.as_mut_ptr()) != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        stat.assume_init().f_type
    };
    let wanted = if *kind == Kind::Cpu {
        libc::PROC_SUPER_MAGIC
    } else {
        libc::SYSFS_MAGIC
    };
    // musl exposes f_type as unsigned, glibc as signed.
    if i128::from(magic) != i128::from(wanted) {
        return Err(unsupported());
    }
    Ok(())
}

pub(super) fn read(input: Input) -> Result<Page> {
    let Input {
        root,
        path,
        expected_device_inode: id,
        start_line,
        line_limit,
    } = input;
    if root != path
        || !(1..=crate::protocol::MAX_ID).contains(&start_line)
        || !(1..=20_000).contains(&line_limit)
    {
        return Err(Error::invalid());
    }
    let kind = classify(&path)?;
    paths::existing(&root, &path)?;
    verify(&path.symlink_metadata()?, &id)?;
    // Pin the object without opening a device or starting a consuming read.
    let pinned = File::options()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(&path)?;
    let fd = descriptor_path(&pinned);
    verify(&std::fs::metadata(&fd)?, &id)?;
    check_mount(&pinned, &kind)?;
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(fd)?;
    verify(&file.metadata()?, &id)?;
    check_mount(&file, &kind)?;
    let result = if kind == Kind::Model {
        model(&file)?
    } else {
        lines(&file, start_line, line_limit, MAX_SCAN)?
    };
    verify(&file.metadata()?, &id)?;
    paths::existing(&root, &path)?;
    verify(&path.symlink_metadata()?, &id)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_wrong_filesystems_and_identity_but_ignore_length() {
        let mut file = tempfile::tempfile().unwrap();
        let meta = file.metadata().unwrap();
        let id = Identity {
            dev: meta.dev().to_string(),
            ino: meta.ino().to_string(),
        };
        assert_eq!(
            check_mount(&file, &Kind::Cpu).unwrap_err().code,
            "UNSUPPORTED"
        );
        assert_eq!(
            check_mount(&file, &Kind::Model).unwrap_err().code,
            "UNSUPPORTED"
        );
        std::io::Write::write_all(&mut file, b"now longer").unwrap();
        verify(&file.metadata().unwrap(), &id).unwrap();
        assert_eq!(
            verify(&tempfile::tempfile().unwrap().metadata().unwrap(), &id)
                .unwrap_err()
                .code,
            "VERSION_CONFLICT"
        );
        for name in [
            "/proc/uptime",
            "/tmp/cpuinfo",
            "/sys/devices/virtual/thermal/thermal_zoneX/temp",
            "/sys/firmware/devicetree/base/other",
        ] {
            assert!(classify(Path::new(name)).is_err());
        }
    }
}
