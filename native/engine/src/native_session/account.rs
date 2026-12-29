use super::*;

pub(super) struct LoginAttempt {
    request_id: String,
    native_id: Option<String>,
    cancel_requested: bool,
    early_results: HashMap<String, bool>,
    failed_during_cancel: bool,
}

impl AccountOwner {
    pub(super) fn account_notification(self: &Arc<Self>, method: &str, params: &Value) {
        if self.closed.load(Ordering::Acquire) || self.suspended.load(Ordering::Acquire) {
            return;
        }
        if method == "account/updated" {
            *self.auth_revision.lock().unwrap() += 1;
            let owner = Arc::clone(self);
            let _ = thread::Builder::new()
                .name("mixcat-account-updated".into())
                .spawn(move || {
                    let _ = owner.credentials(false, None);
                });
            return;
        }
        if method != "account/login/completed" {
            return;
        }
        let Some(native_id) = params["loginId"].as_str() else {
            return;
        };
        let success = params["success"] == true;
        let request_id = {
            let mut login = self.login.lock().unwrap();
            match login.as_mut() {
                Some(attempt) if attempt.native_id.is_none() => {
                    attempt.early_results.insert(native_id.into(), success);
                    None
                }
                Some(attempt) if attempt.native_id.as_deref() == Some(native_id) => {
                    Some(attempt.request_id.clone())
                }
                _ => None,
            }
        };
        if let Some(request_id) = request_id {
            self.complete_login(&request_id, success);
            return;
        }
        if !success {
            return;
        }
        *self.auth_revision.lock().unwrap() += 1;
        let owner = Arc::clone(self);
        let _ = thread::Builder::new()
            .name("mixcat-account-updated".into())
            .spawn(move || {
                let _ = owner.credentials(false, None);
            });
    }

    fn complete_login(self: &Arc<Self>, request_id: &str, success: bool) {
        if !success {
            {
                let mut login = self.login.lock().unwrap();
                if let Some(attempt) = login
                    .as_mut()
                    .filter(|attempt| attempt.request_id == request_id && attempt.cancel_requested)
                {
                    attempt.failed_during_cancel = true;
                    return;
                }
            }
            self.finish_login(request_id, Some("Codex 登录未完成，请重试。"));
            return;
        }
        *self.auth_revision.lock().unwrap() += 1;
        let owner = Arc::clone(self);
        let request_id = request_id.to_owned();
        let _ = thread::Builder::new()
            .name("mixcat-account-confirm".into())
            .spawn(move || {
                let result = owner.credentials(false, None);
                owner.finish_login(
                    &request_id,
                    if result.as_ref().is_err_and(|error| error == LOGIN_REQUIRED) {
                        Some("未读取到已授权的 Codex 账号，请重试。")
                    } else {
                        None
                    },
                );
            });
    }

    fn finish_login(&self, request_id: &str, error: Option<&str>) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let mut login = self.login.lock().unwrap();
        if !login
            .as_ref()
            .is_some_and(|attempt| attempt.request_id == request_id)
        {
            return;
        }
        *login = None;
        let changed = self.update_status(|status| {
            status.as_object_mut().unwrap().remove("login");
            if let Some(error) = error {
                status["loginError"] = json!(error);
            } else {
                status.as_object_mut().unwrap().remove("loginError");
            }
        });
        drop(login);
        if changed {
            self.notify_changed();
        }
    }
}

pub struct AccountController {
    owner: Result<Arc<AccountOwner>, String>,
}

impl AccountController {
    pub fn new_for_agent(
        workbench: &Path,
        active: crate::agent_protocol::AgentId,
        configured_codex: Option<&Path>,
    ) -> Self {
        let owner = (|| {
            crate::paths::check_root(workbench)?;
            let executable = mixcat_connection::codex_executable_with(configured_codex)
                .ok_or("无法找到 Codex，请配置 MIXCAT_CODEX 或系统 PATH。")?;
            AccountOwner::shared(workbench, &executable)
        })();
        if let Ok(owner) = &owner {
            let is_codex = active == crate::agent_protocol::AgentId::Codex;
            owner.suspended.store(!is_codex, Ordering::Release);
            if is_codex && auth_source(workbench).is_ok_and(|(path, _)| path.is_file()) {
                let restoring = Arc::clone(owner);
                let _ = thread::Builder::new()
                    .name("mixcat-account-restore".into())
                    .spawn(move || {
                        let _ = restoring.credentials(false, None);
                    });
            }
        }
        Self { owner }
    }

    #[cfg(test)]
    pub fn new(workbench: &Path) -> Self {
        Self::new_for_agent(workbench, crate::agent_protocol::AgentId::Codex, None)
    }

    pub fn disconnect_idle(&self) -> Result<(), String> {
        let Ok(owner) = &self.owner else {
            return Ok(());
        };
        owner.suspended.store(true, Ordering::Release);
        *owner.auth_revision.lock().unwrap() += 1;
        let _connecting = owner.connecting.lock().unwrap();
        let (client, events) = {
            let mut state = owner.state.lock().unwrap();
            state.connected = false;
            state.stopping.store(true, Ordering::Release);
            state.stopping = Arc::new(AtomicBool::new(false));
            (state.client.take(), state.events.take())
        };
        *owner.login.lock().unwrap() = None;
        let result = client
            .as_ref()
            .map(|client| {
                client
                    .close()
                    .map_err(|_| "客户端账号连接关闭失败。".to_owned())
            })
            .unwrap_or(Ok(()));
        if let Some(events) = events {
            if events.thread().id() != thread::current().id() {
                events.join().map_err(|_| "账号事件处理异常退出。")?;
            }
        }
        owner.publish(|status| {
            status["connected"] = json!(false);
            status["authenticated"] = json!(false);
            status["accountLabel"] = Value::Null;
            status["error"] = Value::Null;
            status.as_object_mut().unwrap().remove("login");
        });
        result
    }

    pub fn restore_if_saved(&self) {
        let Ok(owner) = &self.owner else {
            return;
        };
        if owner.closed.load(Ordering::Acquire) {
            return;
        }
        owner.suspended.store(false, Ordering::Release);
        if auth_source(&owner.workbench).is_ok_and(|(path, _)| path.is_file()) {
            let restoring = Arc::clone(owner);
            let _ = thread::Builder::new()
                .name("mixcat-account-restore".into())
                .spawn(move || {
                    let _ = restoring.credentials(false, None);
                });
        }
    }

    pub fn status(&self) -> Value {
        match &self.owner {
            Ok(owner) => owner.status.lock().unwrap().clone(),
            Err(_) => {
                json!({"connected":false,"authenticated":false,"accountLabel":null,"error":null,"mode":"codex"})
            }
        }
    }

    pub fn set_changed(&self, callback: impl Fn() + Send + Sync + 'static) {
        if let Ok(owner) = &self.owner {
            *owner.changed.lock().unwrap() = Some(Arc::new(callback));
        }
    }

    pub fn close(&self) -> Result<(), String> {
        self.owner
            .as_ref()
            .map(|owner| owner.close())
            .unwrap_or(Ok(()))
    }

    pub fn models(&self) -> Result<Vec<Value>, String> {
        let owner = self.owner.as_ref().map_err(Clone::clone)?;
        let client = owner.account_client()?;
        let mut models = vec![];
        crate::session_queries::load_models(
            &mut |method, params| client.rpc(method, params, RPC_TIMEOUT),
            &mut models,
        )?;
        Ok(models)
    }

    pub fn command(&self, command: &Value, action_id: &str) -> Result<Value, String> {
        let owner = self.owner.as_ref().map_err(Clone::clone)?;
        if owner.closed.load(Ordering::Acquire) {
            return Err("客户端账号连接已关闭。".into());
        }
        match command["type"].as_str() {
            Some("connect_account") => {
                owner.account_client()?;
                match owner.credentials(false, None) {
                    Ok(_) => {}
                    Err(error) if error == LOGIN_REQUIRED => {}
                    Err(error) => return Err(error),
                }
                Ok(json!({}))
            }
            Some("login") => self.login(owner, action_id),
            Some("cancel_account_login") => {
                self.cancel_login(owner, command["requestId"].as_str().unwrap_or_default())?;
                Ok(json!({}))
            }
            _ => Err("不支持的账户命令。".into()),
        }
    }

    fn login(&self, owner: &Arc<AccountOwner>, request_id: &str) -> Result<Value, String> {
        let changed = {
            let mut login = owner.login.lock().unwrap();
            if login.is_some() {
                return Err("正在等待 Codex 授权。".into());
            }
            *login = Some(LoginAttempt {
                request_id: request_id.into(),
                native_id: None,
                cancel_requested: false,
                early_results: HashMap::new(),
                failed_during_cancel: false,
            });
            owner.update_status(|status| {
                status["login"] = json!({"requestId":request_id,"phase":"opening"});
                status.as_object_mut().unwrap().remove("loginError");
            })
        };
        if changed {
            owner.notify_changed();
        }
        let result = (|| {
            let client = owner.account_client()?;
            let response = client
                .rpc(
                    "account/login/start",
                    json!({"type":"chatgpt"}),
                    RPC_TIMEOUT,
                )
                .map_err(|_| "Codex 登录请求失败，请重试。")?;
            if !owner.current_account_client(&client) {
                return Err("客户端账号连接已关闭或更换。".into());
            }
            let url = response["authUrl"]
                .as_str()
                .filter(|url| !url.is_empty())
                .ok_or("Codex 未返回登录地址。")?;
            if let Some(native_id) = response["loginId"].as_str().filter(|id| !id.is_empty()) {
                let (early, changed) = {
                    let mut login = owner.login.lock().unwrap();
                    let attempt = login
                        .as_mut()
                        .filter(|attempt| attempt.request_id == request_id)
                        .ok_or("Codex 登录请求已结束。")?;
                    attempt.native_id = Some(native_id.into());
                    let early = attempt.early_results.remove(native_id);
                    attempt.early_results.clear();
                    (
                        early,
                        owner.update_status(|status| {
                            status["login"] = json!({"requestId":request_id,"phase":"waiting"});
                        }),
                    )
                };
                if changed {
                    owner.notify_changed();
                }
                if let Some(success) = early {
                    owner.complete_login(request_id, success);
                    return Ok(json!({}));
                }
            } else {
                owner.finish_login(request_id, None);
            }
            Ok(json!({"authUrl":url}))
        })();
        if result.is_err() {
            owner.finish_login(request_id, None);
        }
        result
    }

    fn cancel_login(&self, owner: &AccountOwner, request_id: &str) -> Result<(), String> {
        let Some(client) = owner.state.lock().unwrap().client.clone() else {
            return Ok(());
        };
        let native_id = {
            let mut login = owner.login.lock().unwrap();
            let Some(attempt) = login
                .as_mut()
                .filter(|attempt| attempt.request_id == request_id && !attempt.cancel_requested)
            else {
                return Ok(());
            };
            let Some(native_id) = attempt.native_id.clone() else {
                return Ok(());
            };
            attempt.cancel_requested = true;
            native_id
        };
        let response = client.rpc(
            "account/login/cancel",
            json!({"loginId":native_id}),
            RPC_TIMEOUT,
        );
        let mut login = owner.login.lock().unwrap();
        let Some(attempt) = login
            .as_mut()
            .filter(|attempt| attempt.request_id == request_id)
        else {
            return Ok(());
        };
        attempt.cancel_requested = false;
        let failed = attempt.failed_during_cancel;
        let response = match response {
            Ok(response) => response,
            Err(_) if failed => {
                drop(login);
                owner.finish_login(request_id, Some("Codex 登录未完成，请重试。"));
                return Ok(());
            }
            Err(_) => return Err("未收到取消 Codex 登录的确认，请重试。".into()),
        };
        let error = match response["status"].as_str() {
            Some("canceled") => Some("已取消 Codex 登录，可以重试。"),
            Some("notFound") => {
                if failed {
                    Some("Codex 登录未完成，请重试。")
                } else {
                    None
                }
            }
            _ => return Err("未收到取消 Codex 登录的确认，请重试。".into()),
        };
        *login = None;
        let changed = owner.update_status(|status| {
            status.as_object_mut().unwrap().remove("login");
            if let Some(error) = error {
                status["loginError"] = json!(error);
            } else {
                status.as_object_mut().unwrap().remove("loginError");
            }
        });
        drop(login);
        if changed {
            owner.notify_changed();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_session::tests::ENVIRONMENT;
    use serde_json::json;
    use std::{
        env,
        ffi::OsString,
        fs,
        path::PathBuf,
        sync::{
            atomic::{AtomicUsize, Ordering},
            MutexGuard,
        },
        thread,
        time::{Duration, Instant},
    };

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct Fixture {
        root: PathBuf,
        workbench: PathBuf,
        previous: Vec<(&'static str, Option<OsString>)>,
        _environment: MutexGuard<'static, ()>,
    }

    impl Fixture {
        fn new(saved: bool) -> Self {
            let environment = ENVIRONMENT
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let parent =
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.runtime/account508");
            crate::paths::check_root(&parent).unwrap();
            fs::create_dir_all(&parent).unwrap();
            let root = parent.join(format!(
                "case-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&root).unwrap();
            let root = fs::canonicalize(root).unwrap();
            #[cfg(windows)]
            let root = PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
            let workbench = root.join("workbench");
            fs::create_dir(&workbench).unwrap();
            let host = root.join("host");
            fs::create_dir(&host).unwrap();
            let previous = ["MIXCAT_CODEX", "MIXCAT_HOST_CODEX_HOME"]
                .into_iter()
                .map(|key| (key, env::var_os(key)))
                .collect();
            env::set_var(
                "MIXCAT_CODEX",
                env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()),
            );
            env::set_var("MIXCAT_HOST_CODEX_HOME", host);
            fs::write(
                workbench.join("app-server"),
                include_str!("../../tests/account-server.cjs"),
            )
            .unwrap();
            if saved {
                let home = workbench.join(".runtime/client/account");
                fs::create_dir_all(&home).unwrap();
                fs::write(home.join("auth.json"), json!({"tokens":{"access_token":"synthetic-access","account_id":"synthetic-account","refresh_token":"synthetic-refresh"}}).to_string()).unwrap();
            }
            Self {
                root,
                workbench,
                previous,
                _environment: environment,
            }
        }
        fn wait(&self, check: impl Fn() -> bool) {
            let until = Instant::now() + Duration::from_secs(5);
            while !check() && Instant::now() < until {
                thread::sleep(Duration::from_millis(5));
            }
            assert!(check(), "account did not reach the expected public state");
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            for (key, value) in &self.previous {
                match value {
                    Some(value) => env::set_var(key, value),
                    None => env::remove_var(key),
                }
            }
            crate::paths::check_path(&self.root).unwrap();
            let parent = fs::canonicalize(
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.runtime/account508"),
            )
            .unwrap();
            assert!(fs::canonicalize(&self.root).unwrap().starts_with(parent));
            fs::remove_dir_all(&self.root).unwrap();
        }
    }

    #[test]
    fn account_restores_saved_login_without_a_project_and_publishes_only_public_status() {
        let fixture = Fixture::new(true);
        let controller = AccountController::new(&fixture.workbench);
        fixture.wait(|| controller.status()["authenticated"] == true);
        let status = controller.status();
        assert_eq!(status["connected"], true);
        assert_eq!(status["accountLabel"], "saved@fixture.invalid");
        assert_eq!(status["error"], serde_json::Value::Null);
        assert!(!status.to_string().contains("synthetic-"));
        controller.close().unwrap();
    }

    #[test]
    fn account_login_before_creating_a_project_publishes_the_browser_request_and_waits_for_confirmation(
    ) {
        let fixture = Fixture::new(false);
        let controller = AccountController::new(&fixture.workbench);
        let response = controller
            .command(&json!({"type":"login"}), "browser-a")
            .unwrap();
        assert_eq!(
            response,
            json!({"authUrl":"https://auth.openai.com/fixture-login"})
        );
        let status = controller.status();
        assert_eq!(status["connected"], true);
        assert_eq!(status["authenticated"], false);
        assert_eq!(
            status["login"],
            json!({"requestId":"browser-a","phase":"waiting"})
        );
        assert!(!status.to_string().contains("native-login"));
        assert!(controller
            .command(&json!({"type":"login"}), "browser-b")
            .unwrap_err()
            .contains("授权"));
        controller.close().unwrap();
    }

    #[test]
    fn account_cancel_requires_the_browser_request_and_native_confirmation() {
        let fixture = Fixture::new(false);
        let controller = AccountController::new(&fixture.workbench);
        controller
            .command(&json!({"type":"login"}), "browser-a")
            .unwrap();
        controller
            .command(
                &json!({"type":"cancel_account_login","requestId":"stale-browser"}),
                "cancel-stale",
            )
            .unwrap();
        assert_eq!(controller.status()["login"]["requestId"], "browser-a");
        controller
            .command(
                &json!({"type":"cancel_account_login","requestId":"browser-a"}),
                "cancel-current",
            )
            .unwrap();
        assert!(controller.status().get("login").is_none());
        assert!(controller.status()["loginError"]
            .as_str()
            .unwrap()
            .contains("已取消"));
        assert_eq!(controller.status()["authenticated"], false);
        controller
            .command(&json!({"type":"login"}), "browser-b")
            .unwrap();
        assert_eq!(controller.status()["login"]["requestId"], "browser-b");
        assert!(controller.status().get("loginError").is_none());
        controller.close().unwrap();
    }

    #[test]
    fn account_native_confirmation_refreshes_shared_status_and_notifies_the_workbench() {
        let fixture = Fixture::new(false);
        let controller = AccountController::new(&fixture.workbench);
        let changes = Arc::new(AtomicUsize::new(0));
        let changed = Arc::clone(&changes);
        controller.set_changed(move || {
            changed.fetch_add(1, Ordering::Relaxed);
        });
        controller
            .command(&json!({"type":"login"}), "browser-a")
            .unwrap();
        let before = changes.load(Ordering::Relaxed);
        fs::write(fixture.workbench.join("finish-login"), "").unwrap();
        fixture.wait(|| {
            controller.status()["authenticated"] == true
                && controller.status().get("login").is_none()
        });
        assert_eq!(controller.status()["accountLabel"], "saved@fixture.invalid");
        assert!(changes.load(Ordering::Relaxed) > before);
        assert!(!controller.status().to_string().contains("synthetic-"));
        controller.close().unwrap();
    }

    #[test]
    fn account_explicit_connect_without_saved_login_stays_unauthenticated_without_an_error() {
        let fixture = Fixture::new(false);
        let controller = AccountController::new(&fixture.workbench);
        assert_eq!(controller.status()["connected"], false);
        assert_eq!(
            controller
                .command(&json!({"type":"connect_account"}), "connect-a")
                .unwrap(),
            json!({})
        );
        let status = controller.status();
        assert_eq!(status["connected"], true);
        assert_eq!(status["authenticated"], false);
        assert_eq!(status["error"], Value::Null);
        controller.close().unwrap();
    }

    #[test]
    fn account_invalid_credentials_revoke_public_authentication_without_echoing_file_content() {
        let fixture = Fixture::new(true);
        let controller = AccountController::new(&fixture.workbench);
        fixture.wait(|| controller.status()["authenticated"] == true);
        fs::write(
            fixture.workbench.join(".runtime/client/account/auth.json"),
            "{synthetic-private-invalid",
        )
        .unwrap();
        let error = controller
            .command(&json!({"type":"connect_account"}), "reread")
            .unwrap_err();
        assert!(!error.contains("synthetic-private"));
        assert_eq!(controller.status()["authenticated"], false);
        assert!(controller.status()["error"].is_string());
        assert!(!controller
            .status()
            .to_string()
            .contains("synthetic-private"));
        controller.close().unwrap();
    }

    #[test]
    fn account_project_host_credentials_work_without_an_account_app_server() {
        let fixture = Fixture::new(false);
        fs::write(fixture.root.join("host/auth.json"), json!({"tokens":{"access_token":"synthetic-host-access","account_id":"synthetic-account","refresh_token":"synthetic-host-refresh"}}).to_string()).unwrap();
        fs::remove_file(fixture.workbench.join("app-server")).unwrap();
        let project = fixture.workbench.join("project");
        fs::create_dir(&project).unwrap();
        fs::write(
            project.join("app-server"),
            include_str!("../../tests/account-server.cjs"),
        )
        .unwrap();
        let session = NativeSession::connect(&fixture.workbench, &project, |_| {}).unwrap();
        session.ensure_account().unwrap();
        session.close().unwrap();
    }

    #[test]
    fn account_notification_supersedes_an_older_logged_out_or_failed_read() {
        for stale_error in [false, true] {
            let fixture = Fixture::new(true);
            let controller = Arc::new(AccountController::new(&fixture.workbench));
            fixture.wait(|| controller.status()["authenticated"] == true);
            fs::write(fixture.workbench.join("pause-read"), "").unwrap();
            if stale_error {
                fs::write(fixture.workbench.join("stale-error"), "").unwrap();
            }
            let older = Arc::clone(&controller);
            let reading = thread::spawn(move || {
                older.command(&json!({"type":"connect_account"}), "old-read")
            });
            fixture.wait(|| fixture.workbench.join("read-pending").exists());
            let revoked = Arc::new(AtomicUsize::new(0));
            let revoked_status = Arc::clone(&revoked);
            let weak = Arc::downgrade(&controller);
            controller.set_changed(move || {
                if weak
                    .upgrade()
                    .is_some_and(|controller| controller.status()["authenticated"] != true)
                {
                    revoked_status.fetch_add(1, Ordering::Relaxed);
                }
            });
            fs::write(fixture.workbench.join("notify-updated"), "").unwrap();
            fixture.wait(|| fixture.workbench.join("notification-received").exists());
            fs::write(fixture.workbench.join("release-read"), "").unwrap();
            reading.join().unwrap().unwrap();
            fixture.wait(|| controller.status()["authenticated"] == true);
            assert_eq!(
                revoked.load(Ordering::Relaxed),
                0,
                "a stale account lookup revoked a newer account notification"
            );
            assert_eq!(controller.status()["error"], Value::Null);
            controller.close().unwrap();
        }
    }

    #[test]
    fn account_shutdown_releases_the_native_owner_and_rejects_new_login() {
        let fixture = Fixture::new(false);
        let controller = AccountController::new(&fixture.workbench);
        controller
            .command(&json!({"type":"login"}), "browser-a")
            .unwrap();
        controller.close().unwrap();
        assert!(controller
            .command(&json!({"type":"login"}), "browser-b")
            .unwrap_err()
            .contains("已关闭"));
    }

    #[test]
    fn account_early_native_completion_is_applied_only_to_the_matching_login_response() {
        for success in [true, false] {
            let fixture = Fixture::new(false);
            fs::write(
                fixture.workbench.join("early-login"),
                if success { "success" } else { "failure" },
            )
            .unwrap();
            let controller = AccountController::new(&fixture.workbench);
            assert_eq!(
                controller
                    .command(&json!({"type":"login"}), "early-browser")
                    .unwrap(),
                json!({})
            );
            fixture.wait(|| controller.status().get("login").is_none());
            assert_eq!(controller.status()["authenticated"], success);
            if success {
                assert!(controller.status().get("loginError").is_none());
            } else {
                assert!(controller.status()["loginError"]
                    .as_str()
                    .unwrap()
                    .contains("未完成"));
            }
            controller.close().unwrap();
        }
    }

    #[test]
    fn account_disconnection_releases_pending_authorization_and_allows_a_new_connection() {
        let fixture = Fixture::new(false);
        let controller = AccountController::new(&fixture.workbench);
        controller
            .command(&json!({"type":"login"}), "browser-a")
            .unwrap();
        fs::write(fixture.workbench.join("disconnect-account"), "").unwrap();
        fixture.wait(|| controller.status()["connected"] == false);
        assert_eq!(controller.status()["authenticated"], false);
        assert!(controller.status().get("login").is_none());
        assert!(controller
            .command(&json!({"type":"login"}), "browser-b")
            .unwrap()["authUrl"]
            .is_string());
        assert_eq!(controller.status()["login"]["requestId"], "browser-b");
        controller.close().unwrap();
    }

    #[test]
    fn account_failed_completion_during_cancel_is_final_even_when_cancellation_rpc_fails() {
        let fixture = Fixture::new(false);
        let controller = AccountController::new(&fixture.workbench);
        controller
            .command(&json!({"type":"login"}), "browser-a")
            .unwrap();
        fs::write(fixture.workbench.join("cancel-fails"), "").unwrap();
        controller
            .command(
                &json!({"type":"cancel_account_login","requestId":"browser-a"}),
                "cancel-a",
            )
            .unwrap();
        assert!(controller.status().get("login").is_none());
        assert!(controller.status()["loginError"]
            .as_str()
            .unwrap()
            .contains("未完成"));
        controller.close().unwrap();
    }
}
