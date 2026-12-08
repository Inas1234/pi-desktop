//! A minimal Windows pseudoconsole (ConPTY) wrapper.
//!
//! This is written directly against `windows-sys`, which the app already
//! depends on for Job Objects, instead of pulling in `portable-pty` and its
//! transitive crates (`winapi`, `filedescriptor`, `serial2`, `shared_library`,
//! ...). It also lets us create the shell suspended, place it in a Job Object,
//! and only then resume it, so no grandchild can escape the job.

use std::{io, path::Path};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PtySize {
    pub cols: u16,
    pub rows: u16,
}

/// Build a Windows command line from a program path and simple arguments.
/// Arguments come from a fixed allow-list in `terminal.rs`, so they never
/// contain quotes; the program path may contain spaces.
pub fn command_line(program: &Path, args: &[&str]) -> String {
    let mut line = format!("\"{}\"", program.display());
    for arg in args {
        line.push(' ');
        if arg.contains(' ') {
            line.push('"');
            line.push_str(arg);
            line.push('"');
        } else {
            line.push_str(arg);
        }
    }
    line
}

#[cfg(windows)]
mod platform {
    use std::{
        ffi::c_void,
        fs::File,
        io, mem,
        os::windows::{ffi::OsStrExt, io::FromRawHandle},
        path::Path,
        ptr,
    };

    use parking_lot::Mutex;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0},
        System::{
            Console::{COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON, ResizePseudoConsole},
            Pipes::CreatePipe,
            Threading::{
                CREATE_SUSPENDED, CreateProcessW, DeleteProcThreadAttributeList,
                EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess, INFINITE,
                InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION, ResumeThread,
                STARTF_USESTDHANDLES, STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute,
                WaitForSingleObject,
            },
        },
    };

    use super::{PtySize, command_line};
    use crate::windows_job::JobGuard;

    struct OwnedHandle(HANDLE);

    // SAFETY: Windows kernel handles may be used from any thread.
    unsafe impl Send for OwnedHandle {}
    unsafe impl Sync for OwnedHandle {}

    impl OwnedHandle {
        fn into_file(self) -> File {
            let handle = self.0;
            mem::forget(self);
            // SAFETY: the handle is a valid, exclusively owned pipe end.
            unsafe { File::from_raw_handle(handle as _) }
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    fn coord(size: PtySize) -> COORD {
        COORD {
            X: size.cols.min(i16::MAX as u16) as i16,
            Y: size.rows.min(i16::MAX as u16) as i16,
        }
    }

    fn hresult(result: i32) -> io::Result<()> {
        if result < 0 {
            Err(io::Error::from_raw_os_error(result))
        } else {
            Ok(())
        }
    }

    fn pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
        let mut read = ptr::null_mut();
        let mut write = ptr::null_mut();
        // SAFETY: out-pointers are valid; default security, no inheritance.
        if unsafe { CreatePipe(&mut read, &mut write, ptr::null(), 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((OwnedHandle(read), OwnedHandle(write)))
    }

    /// The pseudoconsole handle. Closing it is idempotent and may be requested
    /// both by the exit watcher and by an explicit close.
    pub struct PseudoConsole(Mutex<HPCON>);

    impl PseudoConsole {
        pub fn resize(&self, size: PtySize) -> io::Result<()> {
            // Hold the lock across the call so `close` cannot free the handle
            // while it is in use.
            let handle = self.0.lock();
            if *handle == 0 {
                return Ok(());
            }
            // SAFETY: the handle is live while it is stored in the mutex.
            hresult(unsafe { ResizePseudoConsole(*handle, coord(size)) })
        }

        /// Close the pseudoconsole. On older Windows builds this blocks until
        /// the output pipe has been drained, so it must never run on a thread
        /// that the output reader depends on.
        pub fn close(&self) {
            let handle = mem::replace(&mut *self.0.lock(), 0);
            if handle != 0 {
                // SAFETY: the handle was taken out of the mutex exactly once.
                unsafe { ClosePseudoConsole(handle) };
            }
        }
    }

    impl Drop for PseudoConsole {
        fn drop(&mut self) {
            self.close();
        }
    }

    pub struct ChildProcess {
        process: OwnedHandle,
        job: JobGuard,
    }

    impl ChildProcess {
        /// Block until the shell exits and return its exit code.
        pub fn wait(&self) -> Option<u32> {
            // SAFETY: the process handle is valid for the lifetime of self.
            unsafe {
                if WaitForSingleObject(self.process.0, INFINITE) != WAIT_OBJECT_0 {
                    return None;
                }
                let mut code = 0;
                (GetExitCodeProcess(self.process.0, &mut code) != 0).then_some(code)
            }
        }

        /// Kill the shell and every process it started.
        pub fn terminate(&self) {
            self.job.terminate(1);
        }

        #[cfg(test)]
        pub fn in_job(&self) -> bool {
            self.job.contains(self.process.0)
        }
    }

    pub struct SpawnedPty {
        pub console: PseudoConsole,
        pub input: File,
        pub output: File,
        pub child: ChildProcess,
    }

    fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn spawn(
        program: &Path,
        args: &[&str],
        cwd: &Path,
        size: PtySize,
    ) -> io::Result<SpawnedPty> {
        let (input_read, input_write) = pipe()?;
        let (output_read, output_write) = pipe()?;

        let mut handle: HPCON = 0;
        // SAFETY: pipe handles are valid; ConPTY duplicates them internally.
        hresult(unsafe {
            CreatePseudoConsole(coord(size), input_read.0, output_write.0, 0, &mut handle)
        })?;
        let console = PseudoConsole(Mutex::new(handle));
        // The pseudoconsole owns duplicates of these ends. Keeping ours open
        // would prevent the reader from ever observing end-of-file.
        drop(input_read);
        drop(output_write);

        let mut attribute_size = 0usize;
        // SAFETY: the first call only queries the required buffer size.
        unsafe { InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut attribute_size) };
        // u64 storage keeps the opaque attribute list suitably aligned.
        let mut attribute_storage = vec![0u64; attribute_size.div_ceil(8).max(1)];
        let attributes = attribute_storage.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
        // SAFETY: the buffer is at least `attribute_size` bytes.
        if unsafe { InitializeProcThreadAttributeList(attributes, 1, 0, &mut attribute_size) } == 0
        {
            return Err(io::Error::last_os_error());
        }

        let spawned = (|| {
            // SAFETY: for PSEUDOCONSOLE the value is the HPCON itself.
            let updated = unsafe {
                UpdateProcThreadAttribute(
                    attributes,
                    0,
                    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                    handle as *const c_void,
                    mem::size_of::<HPCON>(),
                    ptr::null_mut(),
                    ptr::null(),
                )
            };
            if updated == 0 {
                return Err(io::Error::last_os_error());
            }

            // SAFETY: STARTUPINFOEXW is a plain C struct; zero is valid.
            let mut startup: STARTUPINFOEXW = unsafe { mem::zeroed() };
            startup.StartupInfo.cb = mem::size_of::<STARTUPINFOEXW>() as u32;
            // Without explicit invalid std handles the shell can inherit the
            // GUI process's redirected handles instead of the pseudoconsole.
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
            startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
            startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
            startup.lpAttributeList = attributes;

            let mut line = wide(command_line(program, args).as_ref());
            let directory = wide(cwd.as_os_str());
            // SAFETY: PROCESS_INFORMATION is a plain C struct; zero is valid.
            let mut info: PROCESS_INFORMATION = unsafe { mem::zeroed() };
            // SAFETY: all pointers reference live, NUL-terminated buffers.
            let created = unsafe {
                CreateProcessW(
                    ptr::null(),
                    line.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    0,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
                    ptr::null(),
                    directory.as_ptr(),
                    &startup.StartupInfo,
                    &mut info,
                )
            };
            if created == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(info)
        })();
        // SAFETY: the list was initialized above.
        unsafe { DeleteProcThreadAttributeList(attributes) };
        let info = spawned?;

        let process = OwnedHandle(info.hProcess);
        let thread = OwnedHandle(info.hThread);
        // Assign the still-suspended shell before it can start any children.
        let job = match JobGuard::attach(info.dwProcessId) {
            Ok(job) => job,
            Err(error) => {
                // SAFETY: we own the process handle.
                unsafe { TerminateProcess(process.0, 1) };
                return Err(error);
            }
        };
        // SAFETY: we own the primary thread handle.
        if unsafe { ResumeThread(thread.0) } == u32::MAX {
            let error = unsafe { GetLastError() };
            job.terminate(1);
            return Err(io::Error::from_raw_os_error(error as i32));
        }
        drop(thread);

        Ok(SpawnedPty {
            console,
            input: input_write.into_file(),
            output: output_read.into_file(),
            child: ChildProcess { process, job },
        })
    }
}

#[cfg(not(windows))]
mod platform {
    use std::{fs::File, io, path::Path};

    use super::PtySize;

    pub struct PseudoConsole;

    impl PseudoConsole {
        pub fn resize(&self, _size: PtySize) -> io::Result<()> {
            Ok(())
        }

        pub fn close(&self) {}
    }

    pub struct ChildProcess;

    impl ChildProcess {
        pub fn wait(&self) -> Option<u32> {
            None
        }

        pub fn terminate(&self) {}
    }

    pub struct SpawnedPty {
        pub console: PseudoConsole,
        pub input: File,
        pub output: File,
        pub child: ChildProcess,
    }

    pub fn spawn(
        _program: &Path,
        _args: &[&str],
        _cwd: &Path,
        _size: PtySize,
    ) -> io::Result<SpawnedPty> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "The embedded terminal requires Windows",
        ))
    }
}

pub use platform::{ChildProcess, PseudoConsole, SpawnedPty};

pub fn spawn(program: &Path, args: &[&str], cwd: &Path, size: PtySize) -> io::Result<SpawnedPty> {
    platform::spawn(program, args, cwd, size)
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::command_line;

    #[test]
    fn command_line_quotes_program_and_spaced_arguments() {
        let line = command_line(
            Path::new(r"C:\Program Files\Git\bin\bash.exe"),
            &["--login", "-i", "a b"],
        );
        assert_eq!(
            line,
            r#""C:\Program Files\Git\bin\bash.exe" --login -i "a b""#
        );
    }
}
