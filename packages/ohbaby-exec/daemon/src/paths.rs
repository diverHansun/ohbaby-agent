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
    let root = root.canonicalize()?;
    let target = path.canonicalize()?;
    within(&root, target)
}

pub fn within(root: &Path, path: PathBuf) -> Result<PathBuf> {
    if !path.starts_with(root) {
        return Err(Error::new("EACCES", "Path outside the allowed root"));
    }
    Ok(path)
}
