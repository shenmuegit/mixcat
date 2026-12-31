use std::path::{Component, Path, PathBuf};
#[cfg(any(target_os = "macos", test))]
#[cfg_attr(all(test, not(target_os = "macos")), allow(dead_code))]
#[path = "autostart/macos.rs"]
pub mod macos;
#[cfg(windows)]
#[path = "autostart/windows.rs"]
pub mod windows;

#[cfg(windows)]
pub fn system() -> Result<windows::WindowsRegistration<windows::CurrentUserRun>, String> {
    Ok(windows::WindowsRegistration::new(windows::CurrentUserRun))
}
#[cfg(target_os = "macos")]
pub fn system() -> Result<macos::LaunchAgent, String> {
    let home = std::env::var_os("HOME").ok_or("无法确定当前用户的登录启动目录。")?;
    macos::LaunchAgent::new(PathBuf::from(home).join("Library/LaunchAgents"))
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Login {
    pub engine: PathBuf,
    pub workspace: PathBuf,
    pub codex: Option<PathBuf>,
}
#[derive(PartialEq, Eq)]
pub enum Entry {
    Absent,
    Enabled,
    Different,
}
pub trait Registration {
    fn entry(&self, login: &Login) -> Result<Entry, String>;
    fn install(&self, login: &Login) -> Result<(), String>;
    fn remove(&self) -> Result<(), String>;
}
impl Login {
    pub fn for_desktop(workspace: PathBuf, current_exe: &Path) -> Result<Self, String> {
        // Windows canonicalize returns a verbatim path. The engine accepts the
        // drive-letter form used by the ordinary desktop launch.
        #[cfg(windows)]
        let (workspace, current_exe) = {
            fn local(path: &Path) -> Result<&Path, String> {
                let text = path.to_str().ok_or("登录启动路径无效。")?;
                Ok(Path::new(text.strip_prefix(r"\\?\").unwrap_or(text)))
            }
            (local(&workspace)?.to_path_buf(), local(current_exe)?)
        };
        if [&workspace, current_exe].iter().any(|path| {
            !path.is_absolute() || path.components().any(|part| part == Component::ParentDir)
        }) {
            return Err("登录启动需要绝对的安装与工作区路径。".into());
        }
        let directory = current_exe.parent().ok_or("无法确定引擎安装目录。")?;
        Ok(Self {
            codex: mixcat_connection::codex_executable()
                .map(|path| dunce::simplified(&path).to_owned()),
            engine: directory.join(if cfg!(windows) {
                "mixcat-engine.exe"
            } else {
                "mixcat-engine"
            }),
            workspace,
        })
    }
    fn base_arguments(&self) -> [&str; 4] {
        [
            self.engine.to_str().unwrap_or_default(),
            "--workbench",
            self.workspace.to_str().unwrap_or_default(),
            "--background",
        ]
    }
    #[cfg(any(target_os = "macos", test))]
    #[cfg_attr(all(test, not(target_os = "macos")), allow(dead_code))]
    pub fn arguments(&self) -> Vec<&str> {
        let mut args = self.base_arguments().to_vec();
        if let Some(cli) = &self.codex {
            args.extend(["--codex", cli.to_str().unwrap_or_default()]);
        }
        args
    }
    // A new login can lack the desktop's original PATH. Match the installed
    // engine and workspace independently of the currently discoverable CLI.
    fn valid_cli(value: &str) -> bool {
        Path::new(value).is_absolute()
            && !value.contains(['\r', '\n', '\0'])
            && Path::new(value).file_name().is_some()
    }
    pub fn enabled(&self, system: &impl Registration) -> Result<bool, String> {
        match system.entry(self)? {
            Entry::Absent => Ok(false),
            Entry::Enabled => Ok(true),
            Entry::Different => {
                Err("系统登录项已指向其他路径，请核对 Mixcat 安装位置和工作台目录。".into())
            }
        }
    }
    pub fn set(&self, system: &impl Registration, enabled: bool) -> Result<bool, String> {
        if self.enabled(system)? == enabled {
            return Ok(enabled);
        }
        if enabled {
            system.install(self)?;
        } else {
            system.remove()?;
        }
        let current = self.enabled(system)?;
        if current != enabled {
            return Err("系统未保存引擎登录启动设置。".into());
        }
        Ok(current)
    }
    fn windows_base(&self) -> Result<String, String> {
        let [exe, flag, workbench, background] = self.base_arguments();
        if [exe, workbench]
            .iter()
            .any(|p| p.is_empty() || p.contains(['"', '\r', '\n', '\0']))
        {
            return Err("登录启动路径无效。".into());
        }
        let suffix = "\\".repeat(workbench.len() - workbench.trim_end_matches('\\').len());
        Ok(format!(
            r#""{exe}" {flag} "{workbench}{suffix}" {background}"#
        ))
    }
    fn valid_windows_cli(path: &str) -> bool {
        Self::valid_cli(path) && !path.contains('"') && !path.ends_with('\\')
    }
    pub fn windows_command(&self) -> Result<String, String> {
        let mut command = self.windows_base()?;
        if let Some(path) = &self.codex {
            let cli = path.to_str().ok_or("登录启动路径无效。")?;
            if !Self::valid_windows_cli(cli) {
                return Err("登录启动路径无效。".into());
            }
            command.push_str(&format!(r#" --codex "{cli}""#));
        }
        if command.encode_utf16().count() > 260 {
            return Err("登录启动命令过长，请缩短安装、工作区或 Codex 路径。".into());
        }
        Ok(command)
    }
}
