//! Directory reads stay on the approved local volume. Never resolve a child
//! against a pathname after opening its parent, even for ignore files.
use crate::{Request, Result, fs::Identity};
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io,
    mem::{offset_of, size_of_val},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::{Component, Path, Prefix},
    ptr::null_mut,
};
use windows_sys::{
    Wdk::{
        Foundation::OBJECT_ATTRIBUTES,
        Storage::FileSystem::{
            FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN_REPARSE_POINT,
            FILE_SYNCHRONOUS_IO_NONALERT, NtOpenFile,
        },
    },
    Win32::{
        Foundation::{
            ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_FILES, OBJ_DONT_REPARSE, RtlNtStatusToDosError,
            STATUS_ACCESS_DENIED, STATUS_FILE_IS_A_DIRECTORY, STATUS_NOT_A_DIRECTORY,
            STATUS_REPARSE, STATUS_REPARSE_POINT_ENCOUNTERED, UNICODE_STRING,
        },
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_ATTRIBUTE_TAG_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_FULL_DIR_INFO, FILE_ID_BOTH_DIR_INFO, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES,
            FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
            FileAttributeTagInfo, FileFullDirectoryInfo, FileIdBothDirectoryInfo,
            GetFileInformationByHandle, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
            GetVolumeInformationByHandleW, SYNCHRONIZE, VOLUME_NAME_NT,
        },
        System::IO::IO_STATUS_BLOCK,
    },
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum FileType {
    Directory,
    RegularFile,
    Symlink,
    Unknown,
}

// IsReparseTagNameSurrogate: only these tags redirect a name. A cloud
// placeholder or deduplicated file still has an ordinary directory entry.
fn kind(attrs: u32, tag: u32) -> FileType {
    if attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 && tag & 0x2000_0000 != 0 {
        FileType::Symlink
    } else if attrs & FILE_ATTRIBUTE_DIRECTORY != 0 {
        FileType::Directory
    } else {
        FileType::RegularFile
    }
}

fn changed() -> io::Error {
    io::Error::other("Search entry changed or redirected")
}

fn unsupported_reparse() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "Cannot safely open a non-link reparse point",
    )
}

// A query on an already opened handle gives only a Win32 error, not
// the original NT status. Error 5 cannot prove an ordinary ACL denial.
fn handle_error(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::PermissionDenied {
        io::Error::other(error)
    } else {
        error
    }
}

// Only directory/search requests use this hint. An expected identity with
// no hint always needs stable IDs, including requests from earlier hosts.
#[derive(serde::Deserialize)]
pub struct ReadIdentity {
    #[serde(flatten)]
    id: Identity,
    #[serde(default, rename = "withinRoot")]
    within_root: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Listing {
    WithIds,
    Names,
}

fn listing(ntfs: bool, expected: Option<&ReadIdentity>) -> Result<Listing> {
    if ntfs {
        Ok(Listing::WithIds)
    } else if expected.is_none_or(|id| id.within_root) {
        // Legacy hosts and personal Files don't send an identity. The caller
        // has already constrained their target with paths::existing.
        Ok(Listing::Names)
    } else {
        Err(crate::Error::new(
            "READ_IDENTITY_UNSUPPORTED",
            "Cross-root reads require stable file IDs",
        ))
    }
}

fn identity(file: &File) -> io::Result<(FileType, u64)> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is borrowed for the call and info is a fixed-size output.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(handle_error(io::Error::last_os_error()));
    }
    let id = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    if id == 0 && is_ntfs(file)? {
        return Err(changed());
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        let mut tag = FILE_ATTRIBUTE_TAG_INFO::default();
        // SAFETY: a fixed-size output and the same live, no-follow handle.
        if unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileAttributeTagInfo,
                (&raw mut tag).cast(),
                size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
            )
        } == 0
        {
            return Err(handle_error(io::Error::last_os_error()));
        }
        if kind(tag.FileAttributes, tag.ReparseTag) != FileType::Symlink {
            return Err(unsupported_reparse());
        }
        return Ok((FileType::Symlink, id));
    }
    Ok((kind(info.dwFileAttributes, 0), id))
}

fn is_ntfs(file: &File) -> io::Result<bool> {
    let mut fs = [0u16; 32];
    // SAFETY: fs is writable for the supplied number of WCHARs.
    if unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            null_mut(),
            fs.as_mut_ptr(),
            fs.len() as u32,
        )
    } == 0
    {
        return Err(handle_error(io::Error::last_os_error()));
    }
    Ok(fs[..5].iter().copied().eq("NTFS\0".encode_utf16()))
}

// This handle anchors drive-letter resolution. It has no list permission
// unless the approved directory is itself the drive root.
fn volume(letter: u8, list: bool) -> io::Result<File> {
    let root = File::options()
        .access_mode(
            FILE_READ_ATTRIBUTES
                | if list {
                    FILE_LIST_DIRECTORY
                } else {
                    FILE_TRAVERSE
                },
        )
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(format!("{}:\\", char::from(letter)))?;
    let mut path = [0u16; 128];
    // SAFETY: path is writable for the supplied number of WCHARs.
    let n = unsafe {
        GetFinalPathNameByHandleW(
            root.as_raw_handle(),
            path.as_mut_ptr(),
            path.len() as u32,
            VOLUME_NAME_NT,
        )
    } as usize;
    let local = path.get(..n).is_some_and(|name| {
        let name = String::from_utf16_lossy(name);
        name.strip_prefix(r"\Device\HarddiskVolume")
            .and_then(|tail| tail.strip_suffix('\\'))
            .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
    });
    if !local {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Expected a local volume",
        ));
    }
    if identity(&root)?.0 != FileType::Directory {
        return Err(changed());
    }
    Ok(root)
}

fn open_error(status: i32) -> io::Error {
    // Several NT errors, including DELETE_PENDING and FILE_IS_A_DIRECTORY,
    // map to access denied. Only a confirmed ACL refusal can be skipped.
    if matches!(
        status,
        STATUS_REPARSE
            | STATUS_REPARSE_POINT_ENCOUNTERED
            | STATUS_FILE_IS_A_DIRECTORY
            | STATUS_NOT_A_DIRECTORY
    ) {
        return changed();
    }
    let error = io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32);
    if status != STATUS_ACCESS_DENIED && error.kind() == io::ErrorKind::PermissionDenied {
        return changed();
    }
    error
}

fn relative(parent: &File, name: &OsStr, access: u32, options: u32) -> io::Result<File> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name
            .as_encoded_bytes()
            .iter()
            .any(|c| matches!(c, 0 | b'/' | b':' | b'\\'))
    {
        return Err(changed());
    }
    let mut words: Vec<_> = name.encode_wide().collect();
    let bytes = u16::try_from(size_of_val(words.as_slice())).map_err(|_| changed())?;
    let unicode = UNICODE_STRING {
        Length: bytes,
        MaximumLength: bytes,
        Buffer: words.as_mut_ptr(),
    };
    let attrs = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.as_raw_handle(),
        ObjectName: &unicode,
        Attributes: OBJ_DONT_REPARSE,
        ..Default::default()
    };
    let mut handle = null_mut();
    // SAFETY: NtOpenFile borrows one component and a live parent. Only a
    // successful synchronous open transfers a new handle to File.
    let status = unsafe {
        NtOpenFile(
            &mut handle,
            FILE_READ_ATTRIBUTES | SYNCHRONIZE | access,
            &attrs,
            &mut IO_STATUS_BLOCK::default(),
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            options | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
        )
    };
    if status < 0 || status == STATUS_REPARSE {
        return Err(open_error(status));
    }
    // SAFETY: the successful NtOpenFile returned an owned file handle.
    Ok(unsafe { File::from_raw_handle(handle) })
}

fn target(
    path: &Path,
    wanted: FileType,
    expected: Option<&ReadIdentity>,
) -> Result<(File, Listing)> {
    let mut parts = path.components().peekable();
    let Some(Component::Prefix(prefix)) = parts.next() else {
        return Err(changed().into());
    };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
        return Err(changed().into());
    };
    if parts.next() != Some(Component::RootDir) {
        return Err(changed().into());
    }
    let at_root = parts.peek().is_none();
    if at_root && wanted != FileType::Directory {
        return Err(changed().into());
    }
    let mut file = volume(letter, at_root)?;
    let listing = listing(is_ntfs(&file)?, expected)?;
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(changed().into());
        };
        let leaf = parts.peek().is_none();
        let (access, options) = if !leaf {
            (FILE_TRAVERSE, FILE_DIRECTORY_FILE)
        } else if wanted == FileType::Directory {
            (FILE_LIST_DIRECTORY, FILE_DIRECTORY_FILE)
        } else {
            (FILE_READ_DATA, FILE_NON_DIRECTORY_FILE)
        };
        file = relative(&file, name, access, options)?;
        let kind = if leaf { wanted } else { FileType::Directory };
        if identity(&file)?.0 != kind {
            return Err(changed().into());
        }
    }
    if let Some(expected) = expected {
        expected.id.check(&file)?;
    }
    Ok((file, listing))
}

pub fn open(path: &Path, expected: Option<&ReadIdentity>) -> Result<(File, Listing)> {
    target(path, FileType::Directory, expected)
}

pub fn open_file(path: &Path, expected: Option<&ReadIdentity>) -> Result<File> {
    Ok(target(path, FileType::RegularFile, expected)?.0)
}

pub struct Entry {
    pub name: OsString,
    pub kind: FileType,
    id: u64,
    reparse: bool,
}

impl Entry {
    fn listed(name: OsString, item: &FILE_ID_BOTH_DIR_INFO) -> Self {
        // MS-FSCC FileIdBothDirectoryInformation uses EaSize as the tag
        // when FILE_ATTRIBUTE_REPARSE_POINT is set.
        Self {
            name,
            kind: kind(item.FileAttributes, item.EaSize),
            id: item.FileId as u64,
            reparse: item.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0,
        }
    }

    // Resolve a filtered name when the directory record has no file ID.
    pub fn at(parent: &File, name: &OsStr) -> io::Result<Self> {
        let (kind, id) = identity(&relative(parent, name, 0, 0)?)?;
        Ok(Self {
            name: name.to_owned(),
            kind,
            id,
            reparse: false,
        })
    }

    pub fn open(&self, parent: &File) -> io::Result<File> {
        if self.reparse {
            return Err(unsupported_reparse());
        }
        let (access, flags) = match self.kind {
            FileType::Directory => (FILE_LIST_DIRECTORY, FILE_DIRECTORY_FILE),
            FileType::RegularFile => (FILE_READ_DATA, FILE_NON_DIRECTORY_FILE),
            _ => return Err(changed()),
        };
        let file = relative(parent, &self.name, access, flags)?;
        if identity(&file)? != (self.kind, self.id) {
            return Err(changed());
        }
        Ok(file)
    }
}

pub fn entries(
    ctx: &Request,
    dir: &File,
    listing: Listing,
    mut visit: impl FnMut(&OsStr, FileType, Option<Entry>) -> Result<()>,
) -> Result<()> {
    // Both formats advance the same directory handle. FileFullDirectoryInfo
    // has no FileId. As on Unix, look up those children only after filtering.
    let (class, header) = match listing {
        Listing::WithIds => (
            FileIdBothDirectoryInfo,
            offset_of!(FILE_ID_BOTH_DIR_INFO, FileName),
        ),
        Listing::Names => (
            FileFullDirectoryInfo,
            offset_of!(FILE_FULL_DIR_INFO, FileName),
        ),
    };
    // Records are aligned on 8-byte boundaries.
    let mut buf = vec![0u64; 8192];
    let mut first = true;
    loop {
        ctx.check()?;
        let size = size_of_val(buf.as_slice());
        // SAFETY: buf provides size initialized bytes, aligned for the records.
        if unsafe {
            GetFileInformationByHandleEx(
                dir.as_raw_handle(),
                class,
                buf.as_mut_ptr().cast(),
                size as u32,
            )
        } == 0
        {
            let error = io::Error::last_os_error();
            // An empty FAT root has no dot entries. The first query on the
            // open handle can report FILE_NOT_FOUND instead of NO_MORE_FILES.
            let code = error.raw_os_error();
            if code == Some(ERROR_NO_MORE_FILES as i32)
                || (first && code == Some(ERROR_FILE_NOT_FOUND as i32))
            {
                return Ok(());
            }
            return Err(handle_error(error).into());
        }
        first = false;
        let mut offset = 0;
        loop {
            ctx.check()?;
            if offset + header + 2 > size {
                return Err(changed().into());
            }
            // SAFETY: offset is aligned and the fixed record is within buf.
            let ptr = unsafe { buf.as_ptr().byte_add(offset) };
            // Both records have the same prefix through EaSize.
            let item = unsafe { &*ptr.cast::<FILE_FULL_DIR_INFO>() };
            let next = item.NextEntryOffset as usize;
            let end = if next == 0 { size } else { offset + next };
            let start = offset + header;
            let len = item.FileNameLength as usize;
            if end > size
                || !next.is_multiple_of(8)
                || len == 0
                || !len.is_multiple_of(2)
                || start + len > end
            {
                return Err(changed().into());
            }
            // SAFETY: the byte span of the UTF-16 name is inside this record.
            let words = unsafe {
                std::slice::from_raw_parts(buf.as_ptr().byte_add(start).cast::<u16>(), len / 2)
            };
            let name = OsString::from_wide(words);
            if name != "." && name != ".." {
                let entry = (listing == Listing::WithIds).then(|| {
                    // SAFETY: the class selects the longer header, and a
                    // complete name of at least one WCHAR was checked above.
                    Entry::listed(name.clone(), unsafe {
                        &*ptr.cast::<FILE_ID_BOTH_DIR_INFO>()
                    })
                });
                visit(&name, kind(item.FileAttributes, item.EaSize), entry)?;
            }
            if next == 0 {
                break;
            }
            offset = end;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn windows_requires_stable_ids_only_outside_the_original_root() {
        let mut expected: ReadIdentity = serde_json::from_str(r#"{"dev":"1","ino":"42"}"#).unwrap();
        assert_eq!(listing(false, None).unwrap(), Listing::Names);
        assert_eq!(
            listing(false, Some(&expected)).unwrap_err().code,
            "READ_IDENTITY_UNSUPPORTED"
        );
        assert_eq!(listing(true, Some(&expected)).unwrap(), Listing::WithIds);
        expected.within_root = true;
        assert_eq!(listing(false, Some(&expected)).unwrap(), Listing::Names);
        assert_eq!(listing(true, Some(&expected)).unwrap(), Listing::WithIds);
    }

    #[test]
    fn windows_keeps_open_directory_and_rejects_replaced_children() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let path = root.join("approved");
        let old = root.join("old");
        fs::create_dir(&path).unwrap();
        fs::write(path.join("marker"), "approved").unwrap();
        fs::create_dir(path.join("sub")).unwrap();
        let (dir, listing) = open(&path, None).unwrap();
        let [dev, ino, ..] = crate::fs::opened_version(&dir).unwrap();
        let expected = ReadIdentity {
            id: Identity { dev, ino },
            within_root: true,
        };
        fs::rename(&path, &old).unwrap();
        fs::create_dir(&path).unwrap();
        fs::write(path.join("marker"), "replacement").unwrap();
        assert_eq!(
            open(&path, Some(&expected)).unwrap_err().code,
            "VERSION_CONFLICT"
        );
        let (ctx, _rx) = Request::test_channel();
        let mut seen = Vec::new();
        entries(&ctx, &dir, listing, |name, _, entry| {
            seen.push(entry.map_or_else(|| Entry::at(&dir, name), Ok)?);
            Ok(())
        })
        .unwrap();
        fs::remove_dir_all(&path).unwrap();
        fs::rename(&old, &path).unwrap();
        assert_eq!(seen.len(), 2);
        for entry in seen {
            let original = entry.open(&dir).unwrap();
            if entry.kind == FileType::RegularFile {
                assert_eq!(io::read_to_string(original).unwrap(), "approved");
            } else {
                drop(original);
            }
            let child = path.join(&entry.name);
            fs::rename(&child, root.join(&entry.name)).unwrap();
            if entry.kind == FileType::Directory {
                fs::create_dir(&child).unwrap();
            } else {
                fs::write(&child, "replacement").unwrap();
            }
            assert!(entry.open(&dir).is_err());
            if entry.kind == FileType::RegularFile {
                fs::remove_file(&child).unwrap();
                fs::create_dir(&child).unwrap();
                assert_ne!(
                    entry.open(&dir).unwrap_err().kind(),
                    io::ErrorKind::PermissionDenied
                );
            }
        }
    }

    #[test]
    fn windows_enumerates_multiple_pages_of_unicode_names() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().canonicalize().unwrap();
        let mut expected = Vec::new();
        for i in 0..600 {
            let name = OsString::from(format!("多页-{i:04}-🌲.txt"));
            fs::write(path.join(&name), "ok").unwrap();
            expected.push(name);
        }
        for listing in [Listing::WithIds, Listing::Names] {
            let (dir, mode) = open(&path, None).unwrap();
            if listing == Listing::WithIds && mode == Listing::Names {
                continue;
            }
            let (ctx, _rx) = Request::test_channel();
            let mut found = Vec::new();
            entries(&ctx, &dir, listing, |name, _, entry| {
                assert_eq!(entry.is_some(), listing == Listing::WithIds);
                let child = entry.map_or_else(|| Entry::at(&dir, name), Ok)?;
                assert_eq!(io::read_to_string(child.open(&dir)?)?, "ok");
                found.push(name.to_owned());
                Ok(())
            })
            .unwrap();
            found.sort();
            assert_eq!(found, expected);
        }
    }

    #[test]
    fn windows_only_permission_denials_allow_partial_search() {
        use windows_sys::Win32::Foundation::{STATUS_DELETE_PENDING, STATUS_SHARING_VIOLATION};
        let denied = io::Error::from_raw_os_error(
            windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED as i32,
        );
        assert_eq!(handle_error(denied).kind(), io::ErrorKind::Other);
        assert_eq!(
            open_error(STATUS_ACCESS_DENIED).kind(),
            io::ErrorKind::PermissionDenied
        );
        for status in [
            STATUS_DELETE_PENDING,
            STATUS_SHARING_VIOLATION,
            STATUS_FILE_IS_A_DIRECTORY,
            STATUS_REPARSE_POINT_ENCOUNTERED,
        ] {
            assert_ne!(open_error(status).kind(), io::ErrorKind::PermissionDenied);
        }
    }

    #[test]
    fn windows_rejects_reparse_points_and_non_component_names() {
        let temp = tempfile::tempdir().unwrap();
        let (dir, _) = open(&temp.path().canonicalize().unwrap(), None).unwrap();
        for tag in [0xa000_000c, 0xa000_0003] {
            // symlink and mount point
            assert!(kind(FILE_ATTRIBUTE_REPARSE_POINT, tag) == FileType::Symlink);
        }
        for tag in [0x9000_001a, 0x8000_0013] {
            // cloud and dedup
            for flags in [0, FILE_ATTRIBUTE_DIRECTORY] {
                let entry = Entry::listed(
                    "placeholder".into(),
                    &FILE_ID_BOTH_DIR_INFO {
                        FileAttributes: flags | FILE_ATTRIBUTE_REPARSE_POINT,
                        EaSize: tag,
                        FileId: 1,
                        ..Default::default()
                    },
                );
                assert!(entry.kind == kind(flags, 0));
                assert_eq!(
                    entry.open(&dir).unwrap_err().kind(),
                    io::ErrorKind::Unsupported
                );
            }
        }
        for name in ["", ".", "..", r"a\b", "a/b", "file:stream", "a\0b"] {
            assert!(Entry::at(&dir, name.as_ref()).is_err());
        }
        assert!(open(Path::new(r"\\server\share\project"), None).is_err());
    }
}
