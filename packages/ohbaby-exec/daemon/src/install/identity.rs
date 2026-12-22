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
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
        || info.nNumberOfLinks != 1
    {
        return Err(invalid());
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
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        Storage::FileSystem::{GetFinalPathNameByHandleW, VOLUME_NAME_NT},
        System::{ProcessStatus::K32GetMappedFileNameW, Threading::GetCurrentProcess},
    };
    id(file)?;
    // Compare the kernel device path of the mapped image with that of the
    // fixed file. Both APIs take buffer capacities in UTF-16 code units.
    let mut mapped = vec![0u16; 32768];
    let mut fixed = vec![0u16; 32768];
    unsafe {
        let n = K32GetMappedFileNameW(
            GetCurrentProcess(),
            executable as *const std::ffi::c_void,
            mapped.as_mut_ptr(),
            mapped.len() as u32,
        ) as usize;
        let m = GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            fixed.as_mut_ptr(),
            fixed.len() as u32,
            VOLUME_NAME_NT,
        ) as usize;
        if n == 0 || n >= mapped.len() || n != m || mapped[..n] != fixed[..m] {
            return Err(invalid());
        }
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub(super) fn executable(_: &File) -> Result<()> {
    Err(invalid())
}
