//! A bundled, local-only codec converts an authorized MP4 playback copy.
use super::files;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
    time::Duration,
};
const CANCELED: &str = "视频面板已关闭，播放准备已取消。";
pub struct Playback {
    pub path: PathBuf,
    root: PathBuf,
    directory: PathBuf,
}
impl Drop for Playback {
    fn drop(&mut self) {
        // Only remove files created by this job. Never recursively traverse an
        // application/project profile or another process's cache.
        for path in [&self.path, self.directory.join("playback.part").as_path()] {
            if files::inside(&self.root, path).is_ok() {
                let _ = fs::remove_file(path);
            }
        }
        if files::inside(&self.root, &self.directory).is_ok() {
            let _ = fs::remove_dir(&self.directory);
        }
    }
}
enum Status {
    Working,
    Ready(Arc<Playback>),
    Failed(String),
}
struct Job {
    scope: String,
    live: Live,
    canceled: AtomicBool,
    status: Mutex<Status>,
    changed: Condvar,
}
impl Job {
    fn cancel(&self) {
        self.canceled.store(true, Ordering::Release);
        self.changed.notify_all();
    }
    fn live(&self) -> bool {
        !self.canceled.load(Ordering::Acquire) && (self.live)()
    }
}
pub struct Codec {
    helper: PathBuf,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    encoding: Mutex<bool>,
    available: Condvar,
    closed: AtomicBool,
}
pub type Live = Arc<dyn Fn() -> bool + Send + Sync>;
impl Codec {
    pub fn new(helper: PathBuf) -> Result<Arc<Self>, String> {
        if !helper.is_absolute() {
            return Err("视频解码程序必须使用随应用安装的绝对路径。".into());
        }
        files::check_links(&helper)?;
        if !fs::symlink_metadata(&helper).is_ok_and(|metadata| metadata.is_file()) {
            return Err("随应用安装的视频解码程序不可用。".into());
        }
        let codec = Arc::new(Self {
            helper,
            jobs: Mutex::new(HashMap::new()),
            encoding: Mutex::new(false),
            available: Condvar::new(),
            closed: AtomicBool::new(false),
        });
        let weak = Arc::downgrade(&codec);
        std::thread::Builder::new()
            .name("mixcat-video-cache".into())
            .spawn(move || loop {
                let Some(codec) = weak.upgrade() else {
                    break;
                };
                codec.prune();
                drop(codec);
                std::thread::sleep(Duration::from_millis(100));
            })
            .map_err(|error| error.to_string())?;
        Ok(codec)
    }
    pub fn bundled() -> Result<Arc<Self>, String> {
        Self::new(
            std::env::current_exe()
                .map_err(|error| error.to_string())?
                .with_file_name(if cfg!(windows) {
                    "ffmpeg.exe"
                } else {
                    "ffmpeg"
                }),
        )
    }
    /// Blocking preparation; call from a worker, never from a CEF callback.
    /// The original URL/file remains available with its original MP4 bytes.
    pub fn prepare(
        &self,
        root: &Path,
        source: &Path,
        scope: &str,
        live: Live,
    ) -> Result<Arc<Playback>, String> {
        if self.closed.load(Ordering::Acquire) || !(live)() {
            return Err(CANCELED.into());
        }
        if scope.is_empty() || scope.len() > 512 {
            return Err("视频播放范围不正确。".into());
        }
        let source = files::panel_file_path(root, &source.to_string_lossy())?;
        let root = files::normalized(root);
        let (held, record) = files::open_checked(&root, &source.to_string_lossy())?;
        if record.size == 0 || record.size > 9_007_199_254_740_991 {
            return Err("视频文件不可读取。".into());
        }
        let key = format!(
            "{root:?}|{source:?}|{}|{}|{:?}|{scope}",
            record.identity, record.size, record.modified
        );
        let key = Sha256::digest(key.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let (job, created) = {
            let mut jobs = self.jobs.lock().map_err(|_| "视频缓存不可用。")?;
            if let Some(job) = jobs.get(&key).filter(|job| job.live()) {
                (job.clone(), false)
            } else {
                let job = Arc::new(Job {
                    scope: scope.into(),
                    live,
                    canceled: AtomicBool::new(false),
                    status: Mutex::new(Status::Working),
                    changed: Condvar::new(),
                });
                jobs.insert(key.clone(), job.clone());
                (job, true)
            }
        };
        if created {
            let result = self.encode(&root, &source, &held, &record, &job);
            {
                let mut status = job.status.lock().map_err(|_| "视频缓存不可用。")?;
                *status = match &result {
                    Ok(playback) => Status::Ready(playback.clone()),
                    Err(error) => Status::Failed(error.clone()),
                };
            }
            job.changed.notify_all();
            if result.is_err() {
                let mut jobs = self.jobs.lock().map_err(|_| "视频缓存不可用。")?;
                if jobs
                    .get(&key)
                    .is_some_and(|current| Arc::ptr_eq(current, &job))
                {
                    jobs.remove(&key);
                }
            }
            result
        } else {
            let mut status = job.status.lock().map_err(|_| "视频缓存不可用。")?;
            loop {
                if !job.live() {
                    return Err(CANCELED.into());
                }
                match &*status {
                    Status::Ready(playback) => return Ok(playback.clone()),
                    Status::Failed(error) => return Err(error.clone()),
                    Status::Working => {
                        status = job
                            .changed
                            .wait_timeout(status, Duration::from_millis(50))
                            .map_err(|_| "视频缓存不可用。")?
                            .0
                    }
                }
            }
        }
    }
    pub fn release(&self, scope: &str) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.retain(|_, job| {
                if job.scope == scope {
                    job.cancel();
                    false
                } else {
                    true
                }
            });
        }
        self.available.notify_all();
    }
    /// Permanently closes this manager and waits until its encoder is reaped.
    /// Call after invalidating views, without holding their state locks.
    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(mut jobs) = self.jobs.lock() {
            for job in jobs.values() {
                job.cancel();
            }
            jobs.clear();
        }
        self.available.notify_all();
        if let Ok(mut busy) = self.encoding.lock() {
            while *busy {
                match self.available.wait(busy) {
                    Ok(next) => busy = next,
                    Err(_) => return,
                }
            }
        }
    }
    fn prune(&self) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.retain(|_, job| {
                if !self.closed.load(Ordering::Acquire) && job.live() {
                    true
                } else {
                    job.cancel();
                    false
                }
            });
        }
        self.available.notify_all();
    }
    fn encode(
        &self,
        root: &Path,
        source: &Path,
        held: &File,
        record: &files::Record,
        job: &Job,
    ) -> Result<Arc<Playback>, String> {
        let mut busy = self.encoding.lock().map_err(|_| "视频解码器不可用。")?;
        while *busy {
            if self.closed.load(Ordering::Acquire) || !job.live() {
                return Err(CANCELED.into());
            }
            busy = self
                .available
                .wait_timeout(busy, Duration::from_millis(50))
                .map_err(|_| "视频解码器不可用。")?
                .0;
        }
        if self.closed.load(Ordering::Acquire) || !job.live() {
            return Err(CANCELED.into());
        }
        *busy = true;
        drop(busy);
        struct Permit<'a>(&'a Codec);
        impl Drop for Permit<'_> {
            fn drop(&mut self) {
                if let Ok(mut busy) = self.0.encoding.lock() {
                    *busy = false;
                }
                self.0.available.notify_all();
            }
        }
        let _permit = Permit(self);
        let directory =
            files::directory(root, &format!(".mixcat/previews/media/{}", files::id()?))?;
        let output = Arc::new(Playback {
            path: directory.join("playback.webm"),
            root: root.into(),
            directory: directory.clone(),
        });
        let temporary = files::inside(root, &directory.join("playback.part"))?;
        files::panel_file_path(root, &source.to_string_lossy())?;
        files::check_links(&self.helper)?;
        let mut command = Command::new(&self.helper);
        command
            .args([
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-f",
                "mov",
                "-enable_drefs",
                "0",
                "-threads",
                "2",
                "-i",
            ])
            .arg(source)
            .args([
                "-map",
                "0:v:0",
                "-map",
                "0:a:0?",
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-sn",
                "-dn",
                "-c:v",
                "libvpx",
                "-deadline",
                "realtime",
                "-cpu-used",
                "5",
                "-threads",
                "2",
                "-crf",
                "10",
                "-b:v",
                "4M",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "libopus",
                "-b:a",
                "128k",
                "-f",
                "webm",
                "-y",
            ])
            .arg(&temporary);
        run(&mut command, &directory, &|| {
            !self.closed.load(Ordering::Acquire) && job.live()
        })?;
        if self.closed.load(Ordering::Acquire) || !job.live() {
            return Err(CANCELED.into());
        }
        let metadata = held.metadata().map_err(|error| error.to_string())?;
        let (_, final_record) = files::open_checked(root, &source.to_string_lossy())?;
        if metadata.len() != record.size
            || metadata.modified().ok() != Some(record.modified)
            || final_record.identity != record.identity
            || final_record.size != record.size
            || final_record.modified != record.modified
        {
            return Err("视频文件在播放准备期间发生变化，请重新打开。".into());
        }
        let (mut result, result_record) = files::open_checked(root, &temporary.to_string_lossy())?;
        let mut header = [0; 4];
        if result_record.size < 4
            || result.read_exact(&mut header).is_err()
            || header != [0x1a, 0x45, 0xdf, 0xa3]
        {
            return Err("视频兼容副本无效。".into());
        }
        drop(result);
        files::inside(root, &output.path)?;
        fs::rename(&temporary, &output.path).map_err(|error| error.to_string())?;
        Ok(output)
    }
}
fn run(command: &mut Command, directory: &Path, live: &dyn Fn() -> bool) -> Result<(), String> {
    command
        .current_dir(directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .env_remove("FFREPORT");
    for variable in ["TEMP", "TMP", "TMPDIR", "XDG_CACHE_HOME"] {
        command.env(variable, directory);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("视频解码程序无法启动：{error}"))?;
    let stderr = child.stderr.take().unwrap();
    let reader = std::thread::spawn(move || {
        let mut stderr = stderr;
        let mut output = Vec::new();
        let mut bytes = [0; 1024];
        while let Ok(count) = stderr.read(&mut bytes) {
            if count == 0 {
                break;
            }
            let keep = count.min(8192usize.saturating_sub(output.len()));
            output.extend_from_slice(&bytes[..keep]);
        }
        output
    });
    let outcome = loop {
        if !live() {
            let _ = child.kill();
            let _ = child.wait();
            break Err(CANCELED.to_owned());
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                break if status.success() {
                    Ok(())
                } else {
                    Err("视频转码失败。".into())
                }
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(40)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(error.to_string());
            }
        }
    };
    let stderr = reader.join().unwrap_or_default();
    outcome.map_err(|error| {
        if error == CANCELED {
            error
        } else {
            format!("{error} {}", String::from_utf8_lossy(&stderr))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        process::{Command, Stdio},
    };
    fn helper() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../node_modules/ffmpeg-static")
            .join(if cfg!(windows) {
                "ffmpeg.exe"
            } else {
                "ffmpeg"
            })
    }
    #[test]
    fn original_h264_fixture_gets_a_decodable_webm_playback_copy_without_changing_mp4() {
        let root = super::super::files::tests::fixture("h264-playback");
        let source = root.join("original.mp4");
        let original = fs::read(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/comfy-preview.mp4"),
        )
        .unwrap();
        fs::write(&source, &original).unwrap();
        let codec = Codec::new(super::super::files::normalized(&helper())).unwrap();
        let playback = codec
            .prepare(&root, &source, "panel-one", Arc::new(|| true))
            .unwrap();
        assert!(playback
            .path
            .starts_with(root.join(".mixcat/previews/media")));
        let bytes = fs::read(&playback.path).unwrap();
        assert_eq!(&bytes[..4], &[0x1a, 0x45, 0xdf, 0xa3]);
        assert_eq!(fs::read(&source).unwrap(), original);
        let output = Command::new(helper())
            .args(["-hide_banner", "-nostdin", "-i"])
            .arg(&playback.path)
            .args(["-f", "null", "-"])
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let log = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{log}");
        assert!(log.contains("Video: vp8"), "{log}");
        assert!(log.contains("frame="), "{log}");
        let same = codec
            .prepare(&root, &source, "panel-one", Arc::new(|| true))
            .unwrap();
        assert!(Arc::ptr_eq(&same, &playback));
    }
    #[test]
    fn codec_rejects_sources_outside_project_and_canceled_scopes() {
        let root = super::super::files::tests::fixture("codec-scope");
        let project = root.join("project");
        fs::create_dir(&project).unwrap();
        let outside = root.join("outside.mp4");
        fs::write(&outside, b"test").unwrap();
        let codec = Codec::new(super::super::files::normalized(&helper())).unwrap();
        assert!(codec
            .prepare(&project, &outside, "panel", Arc::new(|| true))
            .is_err());
        assert!(codec
            .prepare(&project, &outside, "panel", Arc::new(|| false))
            .is_err());
    }
    #[test]
    fn concurrent_ranges_share_one_playback_and_releasing_a_scope_removes_its_cache() {
        let root = super::super::files::tests::fixture("codec-cache");
        let source = root.join("source.mp4");
        fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/comfy-preview.mp4"),
            &source,
        )
        .unwrap();
        let codec = Codec::new(super::super::files::normalized(&helper())).unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let threads = (0..2)
            .map(|_| {
                let codec = codec.clone();
                let root = root.clone();
                let source = source.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    codec
                        .prepare(&root, &source, "same-panel", Arc::new(|| true))
                        .unwrap()
                })
            })
            .collect::<Vec<_>>();
        barrier.wait();
        let mut results = threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect::<Vec<_>>();
        assert!(Arc::ptr_eq(&results[0], &results[1]));
        let removed = results[0].path.clone();
        let other = codec
            .prepare(&root, &source, "another-panel", Arc::new(|| true))
            .unwrap();
        let retained = other.path.clone();
        codec.release("same-panel");
        results.clear();
        assert!(!removed.exists());
        assert!(retained.exists());
        codec.release("another-panel");
        drop(other);
        assert!(!retained.exists());
    }
    #[test]
    fn cancel_stops_and_reaps_a_real_running_ffmpeg_process() {
        let root = super::super::files::tests::fixture("codec-cancel");
        let source =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/comfy-preview.mp4");
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let started = std::time::Instant::now();
        let mut command = Command::new(helper());
        command
            .args([
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "error",
                "-stream_loop",
                "-1",
                "-re",
                "-i",
            ])
            .arg(source)
            .args(["-f", "null", "-"]);
        let result = run(&mut command, &root, &|| {
            calls.fetch_add(1, Ordering::SeqCst) < 4
        });
        assert_eq!(result.unwrap_err(), CANCELED);
        assert!(started.elapsed() < Duration::from_secs(3));
    }
    #[test]
    fn aac_audio_is_preserved_as_opus_in_the_playback_copy() {
        let root = super::super::files::tests::fixture("codec-audio");
        let source = root.join("with audio.mp4");
        let original =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/comfy-preview.mp4");
        let generated = Command::new(helper())
            .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-i"])
            .arg(original)
            .args([
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=3",
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                "-shortest",
                "-y",
            ])
            .arg(&source)
            .output()
            .unwrap();
        assert!(
            generated.status.success(),
            "{}",
            String::from_utf8_lossy(&generated.stderr)
        );
        let bytes = fs::read(&source).unwrap();
        let codec = Codec::new(super::super::files::normalized(&helper())).unwrap();
        let output = codec
            .prepare(&root, &source, "audio", Arc::new(|| true))
            .unwrap();
        let probe = Command::new(helper())
            .args(["-hide_banner", "-nostdin", "-i"])
            .arg(&output.path)
            .args(["-f", "null", "-"])
            .output()
            .unwrap();
        let log = String::from_utf8_lossy(&probe.stderr);
        assert!(probe.status.success(), "{log}");
        assert!(log.contains("Audio: opus"), "{log}");
        assert_eq!(fs::read(&source).unwrap(), bytes);
    }
    #[test]
    fn changed_inputs_and_failed_transcodes_never_leave_a_published_or_partial_cache() {
        use std::io::Write;
        let root = super::super::files::tests::fixture("codec-source-change");
        let source = root.join("source.mp4");
        fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/comfy-preview.mp4"),
            &source,
        )
        .unwrap();
        let codec = Codec::new(super::super::files::normalized(&helper())).unwrap();
        let edited = source.clone();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = calls.clone();
        let result = codec.prepare(
            &root,
            &source,
            "changed",
            Arc::new(move || {
                if counter.fetch_add(1, Ordering::SeqCst) == 1 {
                    std::fs::OpenOptions::new()
                        .append(true)
                        .open(&edited)
                        .unwrap()
                        .write_all(&[0])
                        .unwrap();
                }
                true
            }),
        );
        assert!(result.err().unwrap().contains("发生变化"));
        fs::write(&source, b"invalid MP4 fixture").unwrap();
        assert!(codec
            .prepare(&root, &source, "invalid", Arc::new(|| true))
            .is_err());
        let cache = root.join(".mixcat/previews/media");
        assert_eq!(fs::read_dir(cache).unwrap().count(), 0);
    }
    #[test]
    fn shutdown_waits_for_its_running_encoder_to_exit_before_returning() {
        let root = super::super::files::tests::fixture("codec-shutdown");
        let source = root.join("long.mp4");
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/comfy-preview.mp4");
        let generated = Command::new(helper())
            .args([
                "-hide_banner",
                "-nostdin",
                "-loglevel",
                "error",
                "-stream_loop",
                "1999",
                "-i",
            ])
            .arg(fixture)
            .args(["-map", "0:v:0", "-c", "copy", "-an", "-y"])
            .arg(&source)
            .output()
            .unwrap();
        assert!(
            generated.status.success(),
            "{}",
            String::from_utf8_lossy(&generated.stderr)
        );
        let codec = Codec::new(super::super::files::normalized(&helper())).unwrap();
        let live = Arc::new(AtomicBool::new(true));
        let worker = {
            let codec = codec.clone();
            let root = root.clone();
            let live = live.clone();
            std::thread::spawn(move || {
                codec.prepare(
                    &root,
                    &source,
                    "closing-window",
                    Arc::new(move || live.load(Ordering::Acquire)),
                )
            })
        };
        let cache = root.join(".mixcat/previews/media");
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let observed = loop {
            let found = fs::read_dir(&cache).ok().is_some_and(|entries| {
                entries
                    .filter_map(Result::ok)
                    .any(|entry| entry.path().join("playback.part").exists())
            });
            if found || worker.is_finished() || std::time::Instant::now() >= deadline {
                break found;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        codec.shutdown();
        let busy = *codec.encoding.lock().unwrap();
        // Always stop/reap the worker even when the assertion is red.
        live.store(false, Ordering::Release);
        let outcome = worker.join().unwrap();
        assert!(observed, "the real encoder did not start");
        assert!(!busy, "shutdown returned while the encoder was running");
        assert_eq!(outcome.err().unwrap(), CANCELED);
        assert_eq!(fs::read_dir(cache).unwrap().count(), 0);
    }
}
