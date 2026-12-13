use super::{Entry, Login, Registration};
use std::io;
use winreg::{
    enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE},
    RegKey,
};

const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const VALUE_NAME: &str = "Mixcat Engine";

pub trait RunValue {
    fn read(&self) -> Result<Option<String>, String>;
    fn write(&self, command: &str) -> Result<(), String>;
    fn delete(&self) -> Result<(), String>;
}

impl<R: RunValue + ?Sized> RunValue for &R {
    fn read(&self) -> Result<Option<String>, String> {
        (**self).read()
    }
    fn write(&self, command: &str) -> Result<(), String> {
        (**self).write(command)
    }
    fn delete(&self) -> Result<(), String> {
        (**self).delete()
    }
}

pub struct WindowsRegistration<R: RunValue> {
    store: R,
}
impl<R: RunValue> WindowsRegistration<R> {
    pub fn new(store: R) -> Self {
        Self { store }
    }
}
impl<R: RunValue> Registration for WindowsRegistration<R> {
    fn entry(&self, login: &Login) -> Result<Entry, String> {
        let Some(command) = self.store.read()? else {
            return Ok(Entry::Absent);
        };
        let base = login.windows_base()?;
        let cli = command
            .strip_prefix(&base)
            .and_then(|tail| tail.strip_prefix(" --codex \""))
            .and_then(|path| path.strip_suffix('"'));
        Ok(
            if command == base || cli.is_some_and(Login::valid_windows_cli) {
                Entry::Enabled
            } else {
                Entry::Different
            },
        )
    }
    fn install(&self, login: &Login) -> Result<(), String> {
        self.store.write(&login.windows_command()?)
    }
    fn remove(&self) -> Result<(), String> {
        self.store.delete()
    }
}

pub struct CurrentUserRun;
impl RunValue for CurrentUserRun {
    fn read(&self) -> Result<Option<String>, String> {
        let key = match RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(RUN_KEY, KEY_QUERY_VALUE)
        {
            Ok(key) => key,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("无法读取引擎登录启动项：{error}")),
        };
        match key.get_value(VALUE_NAME) {
            Ok(command) => Ok(Some(command)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("无法读取引擎登录启动项：{error}")),
        }
    }
    fn write(&self, command: &str) -> Result<(), String> {
        let (key, _) = RegKey::predef(HKEY_CURRENT_USER)
            .create_subkey_with_flags(RUN_KEY, KEY_SET_VALUE)
            .map_err(|error| format!("无法登记引擎登录启动项：{error}"))?;
        key.set_value(VALUE_NAME, &command)
            .map_err(|error| format!("无法登记引擎登录启动项：{error}"))
    }
    fn delete(&self) -> Result<(), String> {
        let key = match RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(RUN_KEY, KEY_SET_VALUE)
        {
            Ok(key) => key,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(format!("无法注销引擎登录启动项：{error}")),
        };
        match key.delete_value(VALUE_NAME) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("无法注销引擎登录启动项：{error}")),
        }
    }
}
