use std::{
    collections::BTreeMap,
    ffi::OsStr,
    fs::{File, OpenOptions},
    io,
    mem::{size_of, size_of_val},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess,
        InitializeProcThreadAttributeList, UpdateProcThreadAttribute, WaitForSingleObject,
        CREATE_NEW_PROCESS_GROUP, CREATE_UNICODE_ENVIRONMENT, DETACHED_PROCESS,
        EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    },
};

pub(crate) struct Child {
    process: OwnedHandle,
}
impl Child {
    pub(crate) fn try_wait(&mut self) -> io::Result<Option<()>> {
        // The owned process handle remains valid throughout the nonblocking wait.
        match unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) } {
            WAIT_OBJECT_0 => Ok(Some(())),
            WAIT_TIMEOUT => Ok(None),
            _ => Err(io::Error::last_os_error()),
        }
    }
}
fn inherited(file: &File) -> Result<OwnedHandle, String> {
    let mut handle: HANDLE = null_mut();
    // Duplicate only this already-verified file; no parent handle flags change.
    if unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            file.as_raw_handle(),
            GetCurrentProcess(),
            &mut handle,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        )
    } == 0
    {
        return Err("Could not prepare engine standard handles".into());
    }
    // DuplicateHandle returned a new, independently owned handle.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}
fn quoted(value: &OsStr) -> Vec<u16> {
    let mut output = vec![b'"' as u16];
    let mut slashes = 0;
    for unit in value.encode_wide() {
        if unit == b'\\' as u16 {
            slashes += 1;
            continue;
        }
        output.extend(std::iter::repeat_n(
            b'\\' as u16,
            if unit == b'"' as u16 {
                slashes * 2 + 1
            } else {
                slashes
            },
        ));
        output.push(unit);
        slashes = 0;
    }
    output.extend(std::iter::repeat_n(b'\\' as u16, slashes * 2));
    output.push(b'"' as u16);
    output
}
fn environment(temporary: &Path) -> Vec<u16> {
    let mut values = BTreeMap::new();
    for (name, value) in std::env::vars_os() {
        let normalized = name.to_string_lossy().to_uppercase();
        if normalized != "MIXCAT_ENGINE_READY" {
            values.insert(normalized, (name, value));
        }
    }
    for name in ["TEMP", "TMP", "TMPDIR", "XDG_CACHE_HOME"] {
        values.insert(name.into(), (name.into(), temporary.as_os_str().to_owned()));
    }
    let mut block = Vec::new();
    for (_, (name, value)) in values {
        block.extend(name.encode_wide());
        block.push(b'=' as u16);
        block.extend(value.encode_wide());
        block.push(0);
    }
    block.push(0);
    block
}
struct Attributes {
    storage: Vec<usize>,
    initialized: bool,
}
impl Attributes {
    fn pointer(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }
    fn new(handles: &[HANDLE]) -> Result<Self, String> {
        let mut bytes = 0;
        // First call obtains the allocation size; the buffer is word-aligned.
        unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut bytes) };
        if bytes == 0 {
            return Err("Could not allocate engine process attributes".into());
        }
        let mut attributes = Self {
            storage: vec![0; bytes.div_ceil(size_of::<usize>())],
            initialized: false,
        };
        if unsafe { InitializeProcThreadAttributeList(attributes.pointer(), 1, 0, &mut bytes) } == 0
        {
            return Err("Could not initialize engine process attributes".into());
        }
        attributes.initialized = true;
        // Keep these handles and this stable allocation alive through CreateProcessW.
        if unsafe {
            UpdateProcThreadAttribute(
                attributes.pointer(),
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                handles.as_ptr().cast(),
                size_of_val(handles),
                null_mut(),
                null(),
            )
        } == 0
        {
            return Err("Could not restrict engine handle inheritance".into());
        }
        Ok(attributes)
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        if self.initialized {
            unsafe { DeleteProcThreadAttributeList(self.pointer()) };
        }
    }
}

pub(crate) fn spawn(
    root: &Path,
    executable: &Path,
    log: &File,
    temporary: &Path,
) -> Result<Child, String> {
    let null_file = OpenOptions::new()
        .read(true)
        .write(true)
        .open("NUL")
        .map_err(|_| "Could not detach engine standard input and output")?;
    let null_handle = inherited(&null_file)?;
    let error_handle = inherited(log)?;
    let handles = [null_handle.as_raw_handle(), error_handle.as_raw_handle()];
    let mut attributes = Attributes::new(&handles)?;
    let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = null_handle.as_raw_handle();
    startup.StartupInfo.hStdOutput = null_handle.as_raw_handle();
    startup.StartupInfo.hStdError = error_handle.as_raw_handle();
    startup.lpAttributeList = attributes.pointer();
    let application = executable
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let directory = root
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let mut command = Vec::new();
    for value in [
        executable.as_os_str(),
        OsStr::new("--workbench"),
        root.as_os_str(),
        OsStr::new("--background"),
    ] {
        if !command.is_empty() {
            command.push(b' ' as u16);
        }
        command.extend(quoted(value));
    }
    command.push(0);
    let environment = environment(temporary);
    let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    // The whitelist contains only NUL and the project log. In particular, captured
    // desktop stdout/stderr, readiness pipes and workspace locks are not inherited.
    let success = unsafe {
        CreateProcessW(
            application.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_NEW_PROCESS_GROUP
                | CREATE_UNICODE_ENVIRONMENT
                | DETACHED_PROCESS
                | EXTENDED_STARTUPINFO_PRESENT,
            environment.as_ptr().cast(),
            directory.as_ptr(),
            &startup.StartupInfo,
            &mut process,
        )
    };
    if success == 0 {
        return Err("Could not start the independent engine".into());
    }
    // Windows owns the new process; closing our handles does not terminate it.
    let thread = unsafe { OwnedHandle::from_raw_handle(process.hThread) };
    drop(thread);
    Ok(Child {
        process: unsafe { OwnedHandle::from_raw_handle(process.hProcess) },
    })
}
