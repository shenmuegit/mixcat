//! Playback copies are capabilities of one native Comfy page, not file access.
use crate::panels::{
    codec::{Codec, Playback},
    files,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
pub type CodecCell = Arc<Mutex<Option<Arc<Codec>>>>;
pub type Live = Arc<dyn Fn() -> bool + Send + Sync>;
#[derive(Clone)]
pub struct Context {
    pub root: PathBuf,
    pub project: String,
    pub instance: String,
    pub generation: String,
    pub browser: PathBuf,
    pub origin: String,
}
struct Authorized {
    source: PathBuf,
    temp: PathBuf,
}
struct Copy {
    root: PathBuf,
    path: PathBuf,
    directory: PathBuf,
    url: String,
    owned: bool,
    _playback: Arc<Playback>,
}
impl Drop for Copy {
    fn drop(&mut self) {
        if self.owned && files::inside(&self.root, &self.path).is_ok() {
            let _ = fs::remove_file(&self.path);
        }
        if files::inside(&self.root, &self.directory).is_ok() {
            let _ = fs::remove_dir(&self.directory);
        }
    }
}
pub struct Scope {
    codec: CodecCell,
    id: String,
    active: Arc<AtomicBool>,
    copies: Mutex<HashMap<PathBuf, Arc<Copy>>>,
}
impl Scope {
    pub fn new(codec: CodecCell, id: &str) -> Self {
        Self {
            codec,
            id: id.into(),
            active: Arc::new(AtomicBool::new(true)),
            copies: Mutex::new(HashMap::new()),
        }
    }
    pub fn release(&self) {
        self.active.store(false, Ordering::Release);
        if let Ok(codec) = self.codec.lock() {
            if let Some(codec) = codec.as_ref() {
                codec.release(&self.id)
            }
        }
        if let Ok(mut copies) = self.copies.lock() {
            copies.clear();
        }
    }
    pub fn prepare(&self, context: &Context, url: &str, live: Live) -> Result<Value, String> {
        if !self.active.load(Ordering::Acquire) || !live() {
            return Err("Comfy 视频预览实例已关闭。".into());
        }
        let authorized = authorize(context, url)?;
        let codec = {
            let mut codec = self.codec.lock().map_err(|_| "Comfy 视频解码器不可用。")?;
            if codec.is_none() {
                *codec = Some(Codec::bundled()?)
            }
            codec.as_ref().unwrap().clone()
        };
        let active = self.active.clone();
        let current = context.clone();
        let valid: Live = Arc::new(move || {
            active.load(Ordering::Acquire) && live() && lock_current(&current).is_ok()
        });
        let playback = codec.prepare(&context.root, &authorized.source, &self.id, valid.clone())?;
        let current = authorize(context, url)?;
        if current.source != authorized.source || current.temp != authorized.temp || !valid() {
            return Err("Comfy 视频预览世代已变更。".into());
        }
        if let Some(copy) = self
            .copies
            .lock()
            .map_err(|_| "Comfy 视频缓存不可用。")?
            .get(&playback.path)
            .cloned()
        {
            if !valid() {
                return Err("Comfy 视频预览实例已关闭。".into());
            }
            return Ok(json!({"url":copy.url}));
        }
        let folder = format!("mixcat-playback-{}", super::id()?);
        let filename = format!("{}.webm", super::id()?);
        let directory = files::inside(&context.root, &authorized.temp.join(&folder))?;
        fs::create_dir(&directory).map_err(|e| e.to_string())?;
        let path = files::inside(&context.root, &directory.join(&filename))?;
        let mut parsed = url::Url::parse(&context.origin).map_err(|_| "Comfy 视频来源不正确。")?;
        parsed.set_path("/view");
        parsed
            .query_pairs_mut()
            .append_pair("type", "temp")
            .append_pair("subfolder", &folder)
            .append_pair("filename", &filename);
        let mut copy = Copy {
            root: context.root.clone(),
            path: path.clone(),
            directory,
            url: parsed.to_string(),
            owned: false,
            _playback: playback.clone(),
        };
        let (mut source, record) =
            files::open_checked(&context.root, &playback.path.to_string_lossy())?;
        if record.links != 1 {
            return Err("Comfy 视频副本不是独立文件。".into());
        }
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| e.to_string())?;
        copy.owned = true;
        let bytes = std::io::copy(&mut source, &mut output).map_err(|e| e.to_string())?;
        output
            .flush()
            .and_then(|_| output.sync_all())
            .map_err(|e| e.to_string())?;
        drop(output);
        let (_, after) = files::open_checked(&context.root, &playback.path.to_string_lossy())?;
        if bytes != record.size
            || after.identity != record.identity
            || after.size != record.size
            || after.modified != record.modified
            || !valid()
            || authorize(context, url).is_err()
        {
            return Err("Comfy 视频预览世代或文件已变更。".into());
        }
        let copy = Arc::new(copy);
        let retained = {
            let mut copies = self.copies.lock().map_err(|_| "Comfy 视频缓存不可用。")?;
            if !self.active.load(Ordering::Acquire) {
                return Err("Comfy 视频预览已关闭。".into());
            }
            copies
                .entry(playback.path.clone())
                .or_insert_with(|| copy.clone())
                .clone()
        };
        Ok(json!({"url":retained.url}))
    }
}
impl Drop for Scope {
    fn drop(&mut self) {
        self.release();
    }
}
pub fn shutdown(cell: &CodecCell) {
    let codec = cell.lock().ok().and_then(|mut codec| codec.take());
    if let Some(codec) = codec {
        codec.shutdown();
    }
}
fn relative(root: &Path, path: &str) -> Result<PathBuf, String> {
    if path.is_empty()
        || path.contains('\\')
        || path.contains(':')
        || Path::new(path)
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err("Comfy 视频路径不正确。".into());
    }
    files::inside(root, &root.join(path))
}
fn lock_current(context: &Context) -> Result<(), String> {
    let path = files::inside(
        &context.root,
        &context.root.join(".mixcat/comfy/instance.lock"),
    )?;
    let (mut file, record) = files::open_checked(&context.root, &path.to_string_lossy())?;
    if record.links != 1 || record.size > 8192 {
        return Err("Comfy 原生实例锁不正确。".into());
    }
    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take(8193)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let owner: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if owner["instanceId"] != context.instance || owner["origin"] != context.origin {
        return Err("Comfy 视频属于其他原生实例。".into());
    }
    Ok(())
}
fn authorize(context: &Context, source_url: &str) -> Result<Authorized, String> {
    if source_url.len() > 8192 {
        return Err("Comfy 视频地址过长。".into());
    }
    let url = url::Url::parse(source_url).map_err(|_| "Comfy 视频地址不正确。")?;
    if url.origin().ascii_serialization() != context.origin
        || !matches!(url.path(), "/view" | "/api/view")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("Comfy 视频来源不正确。".into());
    }
    let mut params = HashMap::new();
    for (key, value) in url.query_pairs() {
        if matches!(key.as_ref(), "filename" | "type" | "subfolder")
            && params
                .insert(key.into_owned(), value.into_owned())
                .is_some()
        {
            return Err("Comfy 视频地址有重复路径字段。".into());
        }
    }
    let name = params.get("filename").ok_or("Comfy 视频没有文件名。")?;
    let kind = params.get("type").map(String::as_str).unwrap_or("output");
    let folder = params.get("subfolder").map(String::as_str).unwrap_or("");
    if !matches!(kind, "output" | "temp")
        || name.len() > 1000
        || !name.to_ascii_lowercase().ends_with(".mp4")
        || name.chars().any(|c| c.is_control() || "/\\:".contains(c))
        || Path::new(name).file_name().and_then(|s| s.to_str()) != Some(name)
    {
        return Err("Comfy 视频输出路径不正确。".into());
    }
    let data = runtime(context)?;
    let parent = data.join(kind);
    let parent = files::inside(&context.root, &parent)?;
    let folder = if folder.is_empty() {
        parent.clone()
    } else {
        relative(&parent, folder)?
    };
    let path = files::inside(&parent, &folder.join(name))?;
    let (_, record) = files::open_checked(&context.root, &path.to_string_lossy())?;
    if record.links != 1 {
        return Err("Comfy 视频不能通过硬链接读取。".into());
    }
    let temp = files::inside(&context.root, &data.join("temp"))?;
    if !temp.is_dir() {
        return Err("Comfy 原生临时目录不可用。".into());
    }
    Ok(Authorized { source: path, temp })
}
fn runtime(context: &Context) -> Result<PathBuf, String> {
    lock_current(context)?;
    let path = files::inside(
        &context.root,
        &context.root.join(".mixcat/comfy/state.sqlite"),
    )?;
    let (_, before) = files::open_checked(&context.root, &path.to_string_lossy())?;
    if before.links != 1 {
        return Err("Comfy 运行选择不能通过硬链接读取。".into());
    }
    let db =
        rusqlite::Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    let owner: String = db
        .query_row("SELECT project_id FROM metadata WHERE id=1", [], |row| {
            row.get(0)
        })
        .map_err(|e| e.to_string())?;
    if owner != context.project {
        return Err("Comfy 运行选择属于其他项目。".into());
    }
    let body: String = db
        .query_row(
            "SELECT body FROM runtime_records WHERE id='selection'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if body.len() > 8 * 1024 * 1024 {
        return Err("Comfy 运行选择格式不正确。".into());
    }
    let selection: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    // Records use the saving platform's separators. Normalize only those
    // paths, never a filename or subfolder supplied by the preview URL.
    let data = selection["data"]
        .as_str()
        .ok_or("Comfy 数据目录不正确。")?
        .replace(std::path::MAIN_SEPARATOR, "/");
    let browser = selection["browser"]
        .as_str()
        .ok_or("Comfy 浏览器目录不正确。")?
        .replace(std::path::MAIN_SEPARATOR, "/");
    let base = if context.generation == "legacy" {
        ".mixcat/comfy".to_owned()
    } else {
        format!(".mixcat/comfy/g/{}", context.generation)
    };
    if selection["generationId"] != context.generation
        || data != format!("{base}/data")
        || browser != format!("{base}/browser")
    {
        return Err("Comfy 视频不属于当前世代。".into());
    }
    let selected_browser = relative(&context.root, &browser)?;
    files::check_links(&context.browser)?;
    if selected_browser.canonicalize().map_err(|e| e.to_string())?
        != context.browser.canonicalize().map_err(|e| e.to_string())?
    {
        return Err("Comfy 视频属于其他浏览器世代。".into());
    }
    let port = url::Url::parse(&context.origin)
        .map_err(|_| "Comfy 运行来源不正确。")?
        .port()
        .ok_or("Comfy 运行端口不正确。")?;
    if selection["port"] != port {
        return Err("Comfy 视频属于其他端口。".into());
    }
    let instance: String = db
        .query_row(
            "SELECT body FROM runtime_records WHERE id=?",
            [format!("instance-data:{}", context.instance)],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let instance_data = serde_json::from_str::<String>(&instance).map_err(|e| e.to_string())?;
    if instance_data.replace(std::path::MAIN_SEPARATOR, "/") != data {
        return Err("Comfy 视频实例数据目录不匹配。".into());
    }
    let (_, after) = files::open_checked(&context.root, &path.to_string_lossy())?;
    if before.identity != after.identity {
        return Err("Comfy 运行选择在校验时发生变化。".into());
    }
    relative(&context.root, &data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    fn fixture() -> (Context, CodecCell, PathBuf) {
        let base = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/comfy-playback");
        files::check_links(&base).unwrap();
        fs::create_dir_all(&base).unwrap();
        let root = files::normalized(&base.join(super::super::id().unwrap()));
        fs::create_dir_all(root.join(".mixcat/comfy/g/current/data/output/video")).unwrap();
        fs::create_dir_all(root.join(".mixcat/comfy/g/current/data/temp")).unwrap();
        fs::create_dir_all(root.join(".mixcat/comfy/g/current/browser")).unwrap();
        let browser = root.join(".mixcat/comfy/g/current/browser");
        let db = rusqlite::Connection::open(root.join(".mixcat/comfy/state.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE metadata(id INTEGER,project_id TEXT);INSERT INTO metadata VALUES(1,'p');CREATE TABLE runtime_records(id TEXT PRIMARY KEY,body TEXT);").unwrap();
        db.execute("INSERT INTO runtime_records VALUES('selection',?)",[json!({"generationId":"current","data":".mixcat/comfy/g/current/data","browser":".mixcat/comfy/g/current/browser","port":8188}).to_string()]).unwrap();
        db.execute(
            "INSERT INTO runtime_records VALUES('instance-data:i',?)",
            [json!(".mixcat/comfy/g/current/data").to_string()],
        )
        .unwrap();
        fs::write(
            root.join(".mixcat/comfy/instance.lock"),
            json!({"instanceId":"i","origin":"http://127.0.0.1:8188"}).to_string(),
        )
        .unwrap();
        let source = root.join(".mixcat/comfy/g/current/data/output/video/source.mp4");
        fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/comfy-preview.mp4"),
            &source,
        )
        .unwrap();
        let helper = files::normalized(
            &Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../node_modules/ffmpeg-static")
                .join(if cfg!(windows) {
                    "ffmpeg.exe"
                } else {
                    "ffmpeg"
                }),
        );
        let codec = Arc::new(Mutex::new(Some(Codec::new(helper).unwrap())));
        (
            Context {
                root,
                project: "p".into(),
                instance: "i".into(),
                generation: "current".into(),
                browser,
                origin: "http://127.0.0.1:8188".into(),
            },
            codec,
            source,
        )
    }
    #[test]
    fn h264_output_gets_only_a_temporary_same_origin_copy_and_scope_close_removes_it() {
        let (context, codec, source) = fixture();
        let original = fs::read(&source).unwrap();
        let hash = format!("{:x}", Sha256::digest(&original));
        let scope = Scope::new(codec.clone(), "owned-page");
        let result = scope
            .prepare(
                &context,
                "http://127.0.0.1:8188/view?filename=source.mp4&type=output&subfolder=video",
                Arc::new(|| true),
            )
            .unwrap();
        let url = url::Url::parse(result["url"].as_str().unwrap()).unwrap();
        assert_eq!(url.origin().ascii_serialization(), context.origin);
        let params = url.query_pairs().collect::<HashMap<_, _>>();
        assert_eq!(params["type"], "temp");
        let copy = context
            .root
            .join(".mixcat/comfy/g/current/data/temp")
            .join(params["subfolder"].as_ref())
            .join(params["filename"].as_ref());
        assert_eq!(&fs::read(&copy).unwrap()[..4], &[0x1a, 0x45, 0xdf, 0xa3]);
        assert_eq!(
            format!("{:x}", Sha256::digest(fs::read(&source).unwrap())),
            hash
        );
        scope.release();
        assert!(!copy.exists());
        assert!(scope
            .prepare(
                &context,
                "http://127.0.0.1:8188/view?filename=source.mp4&type=output&subfolder=video",
                Arc::new(|| true)
            )
            .is_err());
    }
    #[cfg(windows)]
    #[test]
    fn preview_accepts_runtime_records_persisted_with_windows_separators() {
        let (context, _, source) = fixture();
        let db =
            rusqlite::Connection::open(context.root.join(".mixcat/comfy/state.sqlite")).unwrap();
        let data = r".mixcat\comfy\g\current\data";
        let selection = json!({"generationId":"current","data":data,"browser":r".mixcat\comfy\g\current\browser","port":8188});
        db.execute(
            "UPDATE runtime_records SET body=? WHERE id='selection'",
            [selection.to_string()],
        )
        .unwrap();
        db.execute(
            "UPDATE runtime_records SET body=? WHERE id='instance-data:i'",
            [json!(data).to_string()],
        )
        .unwrap();
        let valid =
            "http://127.0.0.1:8188/api/view?filename=source.mp4&type=output&subfolder=video";
        assert_eq!(authorize(&context, valid).unwrap().source, source);
        assert!(authorize(&context, &valid.replace("video", "..%5Ctemp")).is_err());
    }
    #[test]
    fn only_current_owned_runtime_outputs_and_unambiguous_paths_are_authorized() {
        let (context, _, source) = fixture();
        let valid =
            "http://127.0.0.1:8188/api/view?filename=source.mp4&type=output&subfolder=video";
        assert_eq!(authorize(&context, valid).unwrap().source, source);
        for url in [
            "http://127.0.0.1:8189/view?filename=source.mp4&type=output",
            "https://example.com/view?filename=source.mp4&type=output",
            "http://127.0.0.1:8188/view?filename=source.mp4&type=input",
            "http://127.0.0.1:8188/view?filename=../source.mp4&type=output",
            "http://127.0.0.1:8188/view?filename=source.mp4&type=output&subfolder=../temp",
            "http://127.0.0.1:8188/view?filename=source.mp4&filename=other.mp4&type=output",
        ] {
            assert!(authorize(&context, url).is_err(), "{url}");
        }
        let db =
            rusqlite::Connection::open(context.root.join(".mixcat/comfy/state.sqlite")).unwrap();
        db.execute("UPDATE runtime_records SET body=? WHERE id='selection'",[json!({"generationId":"old","data":".mixcat/comfy/g/current/data","browser":".mixcat/comfy/g/current/browser","port":8188}).to_string()]).unwrap();
        assert!(authorize(&context, valid).is_err());
    }
    #[test]
    fn a_generation_change_during_encoding_never_publishes_a_preview_url() {
        let (context, codec, _) = fixture();
        let scope = Scope::new(codec, "changing-page");
        let root = context.root.clone();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let live: Live = Arc::new(move || {
            if calls.fetch_add(1, Ordering::AcqRel) == 1 {
                let db =
                    rusqlite::Connection::open(root.join(".mixcat/comfy/state.sqlite")).unwrap();
                db.execute("UPDATE runtime_records SET body=? WHERE id='selection'",[json!({"generationId":"new-generation","data":".mixcat/comfy/g/current/data","browser":".mixcat/comfy/g/current/browser","port":8188}).to_string()]).unwrap();
            }
            true
        });
        assert!(scope
            .prepare(
                &context,
                "http://127.0.0.1:8188/view?filename=source.mp4&type=output&subfolder=video",
                live
            )
            .is_err());
        assert_eq!(
            fs::read_dir(context.root.join(".mixcat/comfy/g/current/data/temp"))
                .unwrap()
                .count(),
            0
        );
        scope.release();
    }
}
