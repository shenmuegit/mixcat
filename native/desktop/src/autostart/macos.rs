use super::{Entry, Login, Registration};
use plist::{Dictionary, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Component, PathBuf},
};

const LABEL: &str = "app.mixcat.engine";
const FILE_NAME: &str = "app.mixcat.engine.plist";

pub struct LaunchAgent {
    directory: PathBuf,
}
impl LaunchAgent {
    pub fn new(directory: PathBuf) -> Result<Self, String> {
        if !directory.is_absolute()
            || directory
                .components()
                .any(|part| part == Component::ParentDir)
        {
            return Err("登录启动目录必须是绝对路径。".into());
        }
        Ok(Self { directory })
    }

    fn document(login: &Login) -> Result<Value, String> {
        let arguments = login.arguments();
        if arguments
            .iter()
            .any(|argument| argument.is_empty() || argument.contains(['\0', '\r', '\n']))
        {
            return Err("登录启动路径无效。".into());
        }
        let mut entry = Dictionary::new();
        entry.insert("Label".into(), Value::String(LABEL.into()));
        entry.insert(
            "ProgramArguments".into(),
            Value::Array(
                arguments
                    .into_iter()
                    .map(|argument| Value::String(argument.into()))
                    .collect(),
            ),
        );
        entry.insert("RunAtLoad".into(), Value::Boolean(true));
        Ok(Value::Dictionary(entry))
    }
}

impl Registration for LaunchAgent {
    fn entry(&self, login: &Login) -> Result<Entry, String> {
        let mut owner = login.clone();
        owner.codex = None;
        let expected = Self::document(&owner)?;
        let file = match File::open(self.directory.join(FILE_NAME)) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Entry::Absent),
            Err(error) => return Err(format!("无法读取引擎登录启动项：{error}")),
        };
        let mut actual =
            Value::from_reader(file).map_err(|error| format!("无法读取引擎登录启动项：{error}"))?;
        if let Some(args) = actual
            .as_dictionary_mut()
            .and_then(|dict| dict.get_mut("ProgramArguments"))
            .and_then(Value::as_array_mut)
        {
            if args.len() == 6
                && args[4].as_string() == Some("--codex")
                && args[5].as_string().is_some_and(Login::valid_cli)
            {
                args.truncate(4);
            }
        }
        Ok(if actual == expected {
            Entry::Enabled
        } else {
            Entry::Different
        })
    }

    fn install(&self, login: &Login) -> Result<(), String> {
        let mut body = Vec::new();
        Self::document(login)?
            .to_writer_xml(&mut body)
            .map_err(|error| format!("无法生成引擎登录启动项：{error}"))?;
        fs::create_dir_all(&self.directory)
            .map_err(|error| format!("无法创建登录启动目录：{error}"))?;
        let path = self.directory.join(FILE_NAME);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&path)
            .map_err(|error| format!("无法登记引擎登录启动项：{error}"))?;
        if let Err(error) = file.write_all(&body).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(format!("无法登记引擎登录启动项：{error}"));
        }
        Ok(())
    }

    fn remove(&self) -> Result<(), String> {
        match fs::remove_file(self.directory.join(FILE_NAME)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("无法注销引擎登录启动项：{error}")),
        }
    }
}
