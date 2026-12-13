use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

const CORRUPT: &str = "供应商凭据文件损坏，无法读取。";
const REVISION: &str = "连接修订已变更，请重新载入。";
const DECRYPT: &str = "系统凭据无法解密，请在设置中重新绑定 Key。";
const ENCRYPT: &str = "系统凭据加密失败。";
const PREFIX: &[u8] = b"Mixcat-provider-v1\0";

fn text(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.is_empty()
            && s.encode_utf16().count() <= max
            && !s.chars().any(|c| c <= '\x1f' || c == '\x7f')
    })
}

fn profile(input: &Value, existing: bool) -> Result<Value, String> {
    let invalid = "连接配置格式不正确。";
    let name = text(&input["name"], 100).ok_or(invalid)?;
    let protocol = input["protocol"]
        .as_str()
        .filter(|value| matches!(*value, "ark" | "minimax-cn" | "minimax-global" | "vidu"))
        .ok_or(invalid)?;
    let address = url::Url::parse(text(&input["baseUrl"], 8192).ok_or(invalid)?)
        .map_err(|_| "API 基址格式不正确。")?;
    if !matches!(address.scheme(), "http" | "https")
        || !address.username().is_empty()
        || address.password().is_some()
        || address.query().is_some()
        || address.fragment().is_some()
    {
        return Err("API 基址只能是无凭据、查询或片段的 HTTP(S) 地址。".into());
    }
    if !existing && address.scheme() == "http" && input["allowInsecureHttp"] != true {
        return Err("使用 HTTP 连接需要明确确认。".into());
    }
    let models = input["models"]
        .as_object()
        .filter(|models| {
            models.iter().all(|(kind, model)| {
                matches!(kind.as_str(), "text" | "image" | "video") && text(model, 512).is_some()
            })
        })
        .ok_or("模型 ID 格式不正确。")?;
    let mut result =
        json!({"name":name,"protocol":protocol,"baseUrl":address.as_str(),"models":models});
    if let Some(api) = input.get("videoApi") {
        if !matches!(protocol, "minimax-cn" | "minimax-global")
            || !matches!(api.as_str(), Some("v1" | "v2"))
        {
            return Err("MiniMax 视频版本格式不正确。".into());
        }
        result["videoApi"] = api.clone();
    }
    Ok(result)
}

#[cfg(windows)]
fn crypt(data: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let error = if encrypt { ENCRYPT } else { DECRYPT };
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).map_err(|_| error)?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // DPAPI borrows the input during the call. The successful result is allocated
    // by Windows and must be copied before LocalFree releases that allocation.
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 || out.pbData.is_null() {
            return Err(error.into());
        }
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(bytes)
    }
}

#[cfg(target_os = "macos")]
fn crypt(data: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
    use security_framework::passwords::{get_generic_password, set_generic_password};
    const SERVICE: &str = "Mixcat Provider Vault";
    const ACCOUNT: &str = "local-v1";
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "系统凭据加密不可用。")?;
    let error = if encrypt { ENCRYPT } else { DECRYPT };
    let secret = match get_generic_password(SERVICE, ACCOUNT) {
        Ok(key) => key,
        Err(e) if encrypt && e.code() == -25300 => {
            let mut key = vec![0; 32];
            getrandom::fill(&mut key).map_err(|_| error)?;
            set_generic_password(SERVICE, ACCOUNT, &key).map_err(|_| error)?;
            key
        }
        Err(_) => return Err(error.into()),
    };
    let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &secret).map_err(|_| error)?);
    let aad = Aad::from(PREFIX);
    if encrypt {
        let mut nonce = [0; 12];
        getrandom::fill(&mut nonce).map_err(|_| error)?;
        let mut ciphertext = data.to_vec();
        key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), aad, &mut ciphertext)
            .map_err(|_| error)?;
        Ok([nonce.as_slice(), ciphertext.as_slice()].concat())
    } else {
        let (nonce, ciphertext) = data.split_at_checked(12).ok_or(error)?;
        let mut buf = ciphertext.to_vec();
        key.open_in_place(
            Nonce::try_assume_unique_for_key(nonce).map_err(|_| error)?,
            aad,
            &mut buf,
        )
        .map(|v| v.to_vec())
        .map_err(|_| error.to_owned())
    }
}
#[cfg(not(any(windows, target_os = "macos")))]
fn crypt(_: &[u8], _: bool) -> Result<Vec<u8>, String> {
    Err("系统凭据加密不可用。".into())
}

fn seal(p: &Value, key: &str) -> Result<String, String> {
    let bytes=serde_json::to_vec(&json!({"id":p["id"],"protocol":p["protocol"],"baseUrl":p["baseUrl"],"credentialRevision":p["credentialRevision"],"key":key})).map_err(|_|ENCRYPT)?;
    Ok(STANDARD.encode([PREFIX, crypt(&bytes, true)?.as_slice()].concat()))
}

fn ciphertext(entry: &Value) -> &Value {
    entry
        .get("nativeCiphertext")
        .unwrap_or(&entry["ciphertext"])
}

fn open(entry: &Value) -> Result<Value, String> {
    let data = STANDARD
        .decode(ciphertext(entry).as_str().ok_or(DECRYPT)?)
        .map_err(|_| DECRYPT)?;
    let decoded = crypt(data.strip_prefix(PREFIX).ok_or(DECRYPT)?, false)?;
    let value: Value = serde_json::from_slice(&decoded).map_err(|_| DECRYPT)?;
    if ["id", "protocol", "baseUrl", "credentialRevision"]
        .iter()
        .any(|field| value[*field] != entry["profile"][*field])
        || text(&value["key"], 16384).is_none()
    {
        return Err(DECRYPT.into());
    }
    Ok(json!({"profile":entry["profile"],"key":value["key"]}))
}

pub struct Vault {
    root: PathBuf,
    active: Mutex<HashMap<String, usize>>,
}

impl Vault {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.into(),
            active: Default::default(),
        }
    }
    fn directory(&self) -> PathBuf {
        self.root.join(".mixcat").join("comfy")
    }
    fn read(&self) -> Result<Vec<Value>, String> {
        crate::paths::check_root(&self.root)?;
        let path = self.directory().join("providers.json");
        let Some(file) = crate::files::checked_file(&path, false)? else {
            return Ok(vec![]);
        };
        let data: Value = serde_json::from_reader(file).map_err(|_| CORRUPT)?;
        let mut ids = HashSet::new();
        let mut entries = vec![];
        if data["version"] != 1 {
            return Err(CORRUPT.into());
        }
        for entry in data["entries"]
            .as_array()
            .filter(|e| e.len() <= 1000)
            .ok_or(CORRUPT)?
        {
            let saved = &entry["profile"];
            let id = text(&saved["id"], 128).ok_or(CORRUPT)?;
            if !ids.insert(id)
                || !entry["ciphertext"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && STANDARD.decode(s).is_ok())
            {
                return Err(CORRUPT.into());
            }
            let mut p = profile(saved, true).map_err(|_| CORRUPT)?;
            p["id"] = json!(id);
            let configured = STANDARD
                .decode(ciphertext(entry).as_str().ok_or(CORRUPT)?)
                .map_err(|_| CORRUPT)?
                .starts_with(PREFIX);
            if entry.get("nativeCiphertext").is_some() && !configured {
                return Err(CORRUPT.into());
            }
            p["configured"] = json!(configured);
            for field in ["revision", "credentialRevision"] {
                p[field] = json!(saved[field]
                    .as_u64()
                    .filter(|n| *n > 0 && *n <= 9007199254740991)
                    .ok_or(CORRUPT)?);
            }
            let mut stored = json!({"profile":p,"ciphertext":entry["ciphertext"]});
            if let Some(native) = entry.get("nativeCiphertext") {
                stored["nativeCiphertext"] = native.clone();
            }
            entries.push(stored);
        }
        Ok(entries)
    }
    fn write(&self, entries: Vec<Value>) -> Result<(), String> {
        if entries.len() > 1000 {
            return Err("供应商连接数量已达 1000 上限，请先移除不用的连接。".into());
        }
        let directory = self.directory();
        crate::deletion::require_project_directory_writable(&self.root)?;
        crate::paths::check_path(&directory)?;
        fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
        let path = directory.join("providers.json");
        let tmp = directory.join(format!("providers-{}.tmp", crate::registration::id()?));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp).map_err(|_| "供应商配置目录无法写入。")?;
        let result = (|| {
            let bytes =
                serde_json::to_vec(&json!({"version":1,"entries":entries})).map_err(|_| ENCRYPT)?;
            file.write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(|_| ENCRYPT)?;
            drop(file);
            crate::files::checked_file(&path, false)?;
            crate::deletion::require_project_directory_writable(&self.root)?;
            fs::rename(&tmp, &path)
                .map_err(|_| "供应商凭据未保存，请核对项目状态后重试。".to_owned())
        })();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result
    }
    pub fn profiles(&self) -> Result<Value, String> {
        Ok(Value::Array(
            self.read()?
                .into_iter()
                .map(|mut e| e["profile"].take())
                .collect(),
        ))
    }
    pub fn handle(
        &self,
        cmd: &Value,
        guard: impl Fn(&str, u64) -> Result<(), String>,
    ) -> Result<Value, String> {
        if cmd["op"] == "list" {
            return self.profiles();
        }
        let active = self.active.lock().map_err(|_| "供应商设置正在关闭。")?;
        let original = self.read()?;
        let mut entries = original.clone();
        // A legacy profile is still referenced by its original jobs. Bind the
        // user-supplied original key without replacing the profile or bumping
        // either revision. Normal edits and deletions remain fenced.
        if cmd["op"] == "restore" {
            if !cmd.as_object().is_some_and(|obj| {
                obj.keys().all(|k| {
                    matches!(
                        k.as_str(),
                        "op" | "projectId"
                            | "id"
                            | "protocol"
                            | "baseUrl"
                            | "expectedRevision"
                            | "credentialRevision"
                            | "key"
                            | "allowInsecureHttp"
                    )
                })
            }) {
                return Err("旧版连接恢复参数不正确。".into());
            }
            let id = text(&cmd["id"], 128).ok_or(REVISION)?;
            let entry = entries
                .iter_mut()
                .find(|e| e["profile"]["id"] == id)
                .ok_or(REVISION)?;
            let p = &entry["profile"];
            if active.contains_key(id)
                || p["configured"] != false
                || p["revision"] != cmd["expectedRevision"]
                || ["protocol", "baseUrl", "credentialRevision"]
                    .iter()
                    .any(|field| p[*field] != cmd[*field])
            {
                return Err(REVISION.into());
            }
            if p["baseUrl"]
                .as_str()
                .is_some_and(|addr| addr.starts_with("http:"))
                && cmd["allowInsecureHttp"] != true
            {
                return Err("使用 HTTP 连接需要明确确认。".into());
            }
            let key = text(&cmd["key"], 16384).ok_or("请填写原连接的 API Key。")?;
            let protected = seal(p, key)?;
            entry["nativeCiphertext"] = json!(protected);
            entry["profile"]["configured"] = json!(true);
            if self.read()? != original {
                return Err(REVISION.into());
            }
            self.write(entries)?;
            return self.profiles();
        }
        let input = &cmd["input"];
        let remove = cmd["op"] == "remove";
        if !remove
            && (cmd["op"] != "save"
                || !input.as_object().is_some_and(|items| {
                    items.keys().all(|k| {
                        matches!(
                            k.as_str(),
                            "name"
                                | "id"
                                | "key"
                                | "protocol"
                                | "baseUrl"
                                | "models"
                                | "allowInsecureHttp"
                                | "videoApi"
                        )
                    })
                }))
        {
            return Err("连接配置格式不正确。".into());
        }
        let id = if remove {
            Some(text(&cmd["id"], 128).ok_or(REVISION)?)
        } else {
            input
                .get("id")
                .map(|v| text(v, 128).ok_or(REVISION))
                .transpose()?
        };
        let expected = cmd["expectedRevision"]
            .as_u64()
            .filter(|v| *v < 9007199254740991)
            .ok_or(REVISION)?;
        let old = if let Some(id) = id {
            let index = entries
                .iter()
                .position(|e| e["profile"]["id"] == id && e["profile"]["revision"] == expected)
                .ok_or(REVISION)?;
            if active.contains_key(id) {
                return Err("连接仍被活动任务引用，暂不能修改或移除。".into());
            }
            guard(id, expected)?;
            Some(entries.remove(index))
        } else if expected != 0 {
            return Err(REVISION.into());
        } else {
            None
        };
        if !remove {
            let mut next = profile(input, false)?;
            let key = input
                .get("key")
                .filter(|k| **k != "")
                .map(|key| text(key, 16384).ok_or("API Key 格式不正确。"))
                .transpose()?;
            let credential = old
                .as_ref()
                .and_then(|e| e["profile"]["credentialRevision"].as_u64())
                .unwrap_or(0);
            next["credentialRevision"] = json!(credential + u64::from(key.is_some()));
            next["id"] = json!(match id {
                Some(id) => id.to_owned(),
                None => crate::registration::id()?,
            });
            next["revision"] = json!(expected + 1);
            next["configured"] = json!(true);
            let ciphertext = if let Some(key) = key {
                seal(&next, key)?
            } else {
                let prior = old.as_ref().ok_or("请填写 API Key。")?;
                if prior["profile"]["baseUrl"] != next["baseUrl"]
                    || prior["profile"]["protocol"] != next["protocol"]
                {
                    return Err("更换 API 基址或协议后必须重新填写 Key。".into());
                }
                open(prior)?;
                ciphertext(prior).as_str().unwrap().into()
            };
            entries.push(json!({"profile":next,"ciphertext":ciphertext}));
        }
        if original != self.read()? {
            return Err(REVISION.into());
        }
        if let Some(id) = id {
            guard(id, expected)?;
        }
        self.write(entries)?;
        self.profiles()
    }
    pub fn with_credential(
        &self,
        id: &str,
        revision: u64,
        action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
    ) -> Result<Value, Value> {
        let failure = |message: &str| json!({"code":"configuration","message":message,"outcome":"not_submitted"});
        let entry = {
            let mut active = self.active.lock().map_err(|_| failure(REVISION))?;
            let entry = self
                .read()
                .map_err(|e| failure(&e))?
                .into_iter()
                .find(|e| e["profile"]["id"] == id && e["profile"]["revision"] == revision)
                .ok_or_else(|| failure(REVISION))?;
            *active.entry(id.into()).or_default() += 1;
            entry
        };
        let result = open(&entry)
            .map_err(|e| failure(&e))
            .and_then(|connection| action(&connection));
        if let Ok(mut active) = self.active.lock() {
            if let Some(count) = active.get_mut(id) {
                *count -= 1;
                if *count == 0 {
                    active.remove(id);
                }
            }
        }
        result
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    fn directory() -> PathBuf {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join(".runtime/verification/providers")
            .join(crate::registration::id().unwrap());
        crate::paths::check_root(&root).unwrap();
        fs::create_dir_all(&root).unwrap();
        root
    }
    fn save() -> Value {
        json!({"op":"save","expectedRevision":0,"input":{"name":"Fixture","protocol":"ark","baseUrl":"https://mock.invalid/api","models":{"text":"model"},"key":"synthetic-local-value"}})
    }

    #[test]
    fn invalid_addresses_and_unconfirmed_http_are_rejected_before_encryption() {
        let vault = Vault::new(&directory());
        for url in [
            "file:///tmp",
            "https://name@mock.invalid",
            "https://mock.invalid/#fragment",
            "https://mock.invalid/?key=test",
            "http://mock.invalid",
        ] {
            let mut request = save();
            request["input"]["baseUrl"] = json!(url);
            let error = vault.handle(&request, |_, _| Ok(())).unwrap_err();
            assert!(
                error.contains("地址") || error.contains("基址") || error.contains("HTTP"),
                "{error}"
            );
        }
    }
    #[cfg(windows)]
    #[test]
    fn public_profiles_never_contain_a_key_and_ciphertext_is_bound_to_the_address() {
        let root = directory();
        let path = root.join(".mixcat/comfy/providers.json");
        let vault = Vault::new(&root);
        let saved = vault.handle(&save(), |_, _| Ok(())).unwrap();
        let id = saved[0]["id"].as_str().unwrap();
        assert_eq!(saved[0]["revision"], 1);
        assert!(!saved.to_string().contains("synthetic-local-value"));
        let body = fs::read_to_string(&path).unwrap();
        assert!(!body.contains("synthetic-local-value"));
        let reopened = Vault::new(&root);
        assert_eq!(reopened.profiles().unwrap(), saved);
        let request = json!({"op":"remove","id":id,"expectedRevision":1});
        let ok = reopened
            .with_credential(id, 1, &mut |v| {
                assert!(reopened.handle(&request, |_, _| Ok(())).is_err());
                Ok(json!(v["key"] == "synthetic-local-value"))
            })
            .unwrap();
        assert_eq!(ok, true);
        assert!(vault.handle(&request, |_, _| Err("busy".into())).is_err());
        let mut tampered: Value = serde_json::from_str(&body).unwrap();
        tampered["entries"][0]["profile"]["baseUrl"] = json!("https://different.invalid/");
        fs::write(&path, tampered.to_string()).unwrap();
        assert!(vault
            .with_credential(id, 1, &mut |_| panic!("unexpected credential access"))
            .is_err());
        fs::write(&path, body).unwrap();
        let mut edit = save();
        edit["input"]["id"] = json!(id);
        edit["expectedRevision"] = json!(1);
        edit["input"].as_object_mut().unwrap().remove("key");
        let changed = vault.handle(&edit, |_, _| Ok(())).unwrap();
        assert_eq!(changed[0]["credentialRevision"], 1);
        assert_eq!(changed[0]["revision"], 2);
        assert!(vault.handle(&request, |_, _| Ok(())).is_err());
        assert_eq!(
            vault
                .handle(
                    &json!({"op":"remove","id":id,"expectedRevision":2}),
                    |_, _| Ok(())
                )
                .unwrap(),
            json!([])
        );
    }
}
