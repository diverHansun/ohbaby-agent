//! Compare open files and the actual loaded image after obtaining the lock.
//! The launch path alone can point at a replacement by this time.
use super::{invalid, present};
use std::fs::File;
use std::io::Result;
use std::path::Path;

#[cfg(unix)]
fn id(file: &File) -> Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let stat = file.metadata()?;
    if stat.nlink() != 1 {
        return Err(invalid());
    }
    Ok((stat.dev(), stat.ino()))
}

#[cfg(windows)]
fn id(file: &File) -> Result<(u32, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The file handle and output buffer stay valid for the synchronous call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    if info.nNumberOfLinks != 1 {
        return Err(std::io::Error::other(
            "Expected a single installation file link",
        ));
    }
    Ok((
        info.dwVolumeSerialNumber,
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

pub(super) fn lock(file: &File, path: &Path) -> Result<()> {
    if !present(path.parent().ok_or_else(invalid)?, true)?
        || !present(path, false)?
        || id(file)? != id(&File::open(path)?)?
    {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn executable(file: &File) -> Result<()> {
    if id(file)? != id(&File::open("/proc/self/exe")?)? {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn executable(file: &File) -> Result<()> {
    // Ask the kernel for the vnode backing this function's mapped code.
    let mut info = std::mem::MaybeUninit::<libc::proc_regionwithpathinfo>::uninit();
    let len = size_of_val(&info) as i32;
    unsafe {
        if libc::proc_pidinfo(
            libc::getpid(),
            libc::PROC_PIDREGIONPATHINFO,
            executable as *const () as u64,
            info.as_mut_ptr().cast(),
            len,
        ) != len
        {
            return Err(invalid());
        }
        let stat = info.assume_init().prp_vip.vip_vi.vi_stat;
        if id(file)? != (u64::from(stat.vst_dev), stat.vst_ino) {
            return Err(invalid());
        }
    }
    Ok(())
}

#[cfg(windows)]
pub(super) fn executable(file: &File) -> Result<()> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::{
        ProcessStatus::K32GetMappedFileNameW, Threading::GetCurrentProcess,
    };

    // The mapped image name can use short names or different casing. Open
    // that kernel device path and compare file identities, not path spelling.
    let mut mapped = vec![0u16; 32768];
    // The address belongs to this image and the capacity is in UTF-16 units.
    let n = unsafe {
        K32GetMappedFileNameW(
            GetCurrentProcess(),
            executable as *const std::ffi::c_void,
            mapped.as_mut_ptr(),
            mapped.len() as u32,
        )
    } as usize;
    if n == 0 {
        return Err(std::io::Error::last_os_error());
    }
    if n >= mapped.len() || mapped[0] != u16::from(b'\\') {
        return Err(std::io::Error::other("Invalid mapped executor name"));
    }
    let mut path = OsString::from(r"\\?\GLOBALROOT");
    path.push(OsString::from_wide(&mapped[..n]));
    let image = File::open(path).map_err(|e| {
        std::io::Error::new(e.kind(), format!("Cannot open mapped executor image: {e}"))
    })?;
    if id(file)? != id(&image)? {
        return Err(std::io::Error::other("Mapped executor identity changed"));
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub(super) fn executable(_: &File) -> Result<()> {
    Err(invalid())
}
