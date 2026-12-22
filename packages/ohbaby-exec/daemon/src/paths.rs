use crate::{Error, Result};
use std::path::{Component, Path, PathBuf};

pub fn check(root: &Path, path: &Path) -> Result<()> {
    if !root.is_absolute()
        || !path.is_absolute()
        || root
            .components()
            .chain(path.components())
            .any(|c| c == Component::ParentDir)
    {
        return Err(Error::invalid());
    }
    Ok(())
}

pub fn existing(root: &Path, path: &Path) -> Result<PathBuf> {
    check(root, path)?;
    let root = canonical_root(root)?;
    let target = path.canonicalize()?;
    within(&root, target)
}

pub fn within(root: &Path, path: PathBuf) -> Result<PathBuf> {
    if !path.starts_with(root) {
        return Err(Error::new("EACCES", "Path outside the allowed root"));
    }
    Ok(path)
}

// Resolve the nearest existing ancestor once, retaining every missing segment.
// A dangling symlink is not a missing directory.
pub fn target(root: &Path, path: &Path) -> Result<PathBuf> {
    check(root, path)?;
    let root = canonical_root(root)?;
    let mut cursor = path;
    loop {
        match cursor.canonicalize() {
            Ok(real) => {
                let real = within(&root, real)?;
                if cursor == path {
                    return Ok(real);
                }
                if !real.is_dir() {
                    return Err(Error::new("ENOTDIR", "Parent is not a directory"));
                }
                return Ok(real.join(path.strip_prefix(cursor).map_err(|_| Error::invalid())?));
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if cursor.symlink_metadata().is_ok() {
                    return Err(err.into());
                }
                cursor = cursor.parent().ok_or(err)?;
            }
            Err(err) => return Err(err.into()),
        }
    }
}

pub fn normalized(path: &Path) -> &Path {
    #[cfg(windows)]
    let path = dunce::simplified(path);
    path
}

pub fn text(path: &Path) -> Result<&str> {
    normalized(path)
        .to_str()
        .ok_or_else(|| Error::new("EINVAL", "Path is not valid UTF-8"))
}
pub fn key(path: &Path) -> Result<String> {
    let s = text(path)?;
    Ok(if cfg!(target_os = "linux") {
        s.to_owned()
    } else {
        s.to_lowercase()
    })
}

pub fn canonical_root(root: &Path) -> Result<PathBuf> {
    let canonical = root.canonicalize()?;
    // Bindings carry a canonical root. Never silently follow a replaced root.
    if normalized(root) != normalized(&canonical) {
        return Err(Error::new("EACCES", "Workspace root changed"));
    }
    Ok(canonical)
}
