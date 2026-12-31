use super::*;
use crate::{delivery, documents, items, mcp::invalid};

fn root(state: &Value) -> Result<&Path, String> {
    Ok(Path::new(
        state["project"]["root"].as_str().ok_or("项目目录缺失。")?,
    ))
}

fn legacy(state: &Value) -> Vec<Value> {
    if !matches!(
        state["project"]["status"].as_str(),
        Some("idle" | "completed")
    ) || state["tasks"].as_array().unwrap().iter().any(|task| {
        !matches!(
            task["status"].as_str(),
            Some("completed" | "cancelled" | "failed")
        )
    }) {
        return vec![];
    }
    let management = &state["management"];
    let mut entries: Vec<_> = management["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| items::uses_legacy_document_name(item, management))
        .cloned()
        .collect();
    entries.sort_by_key(|entry| entry["number"].as_u64());
    entries
}

impl Workflow {
    pub fn own<'a>(
        engine: &Arc<Engine>,
        workbench: &Path,
        project: &'a mut Project,
    ) -> Result<&'a mut Self, String> {
        if let Project::Snapshot(snapshot) = project {
            *project = Project::Owned(Box::new(Self::claim(engine, workbench, snapshot)?));
        }
        let Project::Owned(owner) = project else {
            unreachable!()
        };
        if owner.resetting {
            return Err("项目正在删除或重置，请稍后操作。".into());
        }
        Ok(owner)
    }

    pub fn settle_documents(
        engine: &Arc<Engine>,
        workbench: &Path,
        project: &mut Project,
    ) -> Result<(), String> {
        let pending = documents::has_pending(root(project.state())?)?;
        let old = legacy(project.state());
        if old.is_empty() && !pending {
            return Ok(());
        }
        let owner = Self::own(engine, workbench, project)?;
        if owner.execution_error.is_some() {
            return Ok(());
        }
        if pending {
            documents::recover(root(owner.state())?, owner.state())?;
        }
        for item in old {
            if documents::has_pending(root(owner.state())?)? {
                break;
            }
            let input = json!({
                "request_id": crate::registration::id()?,
                "operation": "edit",
                "id": item["id"],
                "expected_revision": item["revision"],
                "expected_hash": item["fileHash"],
                "nameFromTitle": true,
                "title": item["title"],
                "reason": "同步旧版自动生成的文件名"
            });
            if let Err(error) = owner.update_item(&input, &json!({"kind":"user"}), true, None) {
                eprintln!(
                    "旧版文档 {} 的文件名未同步，{}",
                    item["number"], error["message"]
                );
            }
        }
        Ok(())
    }

    pub fn observe_documents(&mut self) -> Result<(), String> {
        if let Some(management) = items::observe(self.state())? {
            let mut draft = self.store.candidate();
            draft["management"] = management;
            self.commit(draft)?;
        }
        Ok(())
    }

    fn update_item(
        &mut self,
        input: &Value,
        actor: &Value,
        align: bool,
        source: Option<usize>,
    ) -> Result<Value, Value> {
        let current = self.store.candidate();
        let directory = root(&current).map_err(|error| invalid(&error))?;
        let key = format!(
            "{}:{}:{}",
            actor["kind"].as_str().unwrap(),
            actor["sessionId"].as_str().unwrap_or_default(),
            input["request_id"].as_str().unwrap_or_default()
        );
        documents::require_settled(directory, &current, &key).map_err(|error| invalid(&error))?;
        let result =
            items::apply(&current, input, actor, align).map_err(|error| invalid(&error))?;
        let receipt = &result["receipt"];
        let id = receipt["itemId"]
            .as_str()
            .ok_or_else(|| invalid("缺少工作项编号。"))?;
        if result["replay"] != true {
            if let Some(index) = source {
                delivery::require_active(
                    &current,
                    index,
                    actor["sessionId"].as_str().unwrap(),
                    actor["turnId"].as_str().unwrap(),
                )?;
            }
            let mut draft = self.store.candidate();
            draft["management"] = result["management"].clone();
            let commit = || self.commit(draft);
            if result["documentChange"].is_object() {
                documents::commit(
                    directory,
                    &current,
                    &result["management"],
                    id,
                    &result["documentChange"],
                    commit,
                )
            } else {
                commit()
            }
            .map_err(|error| invalid(&error))?;
        }
        let detail =
            items::detail(self.state(), id, &json!({})).map_err(|error| invalid(&error))?;
        Ok(json!({"receipt":receipt,"detail":detail}))
    }

    pub fn project_items(&mut self, command: &Value) -> Result<Value, String> {
        if command["type"] == "update_project_item" {
            let mut result = self
                .update_item(&command["input"], &json!({"kind":"user"}), false, None)
                .map_err(|error| {
                    error["message"]
                        .as_str()
                        .unwrap_or("工作项操作失败。")
                        .to_owned()
                })?;
            return Ok(
                json!({"projectItem":result["detail"].take(),"itemReceipt":result["receipt"].take()}),
            );
        }
        self.observe_documents()?;
        if command["type"] == "search_project_items" {
            let query = items::query(self.state(), command.get("query").unwrap_or(&json!({})))?;
            return Ok(json!({"projectItems":query}));
        }
        let id = command["itemId"].as_str().ok_or("请提供工作项编号。")?;
        Ok(json!({"projectItem":items::detail(self.state(),id,command)?}))
    }

    pub fn item_tool(
        &mut self,
        name: &str,
        args: &Value,
        session_id: &str,
        thread: &str,
        turn: &str,
        call: &str,
    ) -> Result<Value, Value> {
        let index = if thread.is_empty() && turn.is_empty() {
            None
        } else {
            Some(delivery::source_index(self.state(), session_id, thread, turn)?)
        };
        if name == "update_project_item" {
            let source = index
                .filter(|_| !call.is_empty())
                .ok_or_else(|| json!({"code":"PERMISSION_DENIED","message":"写入需要原生会话、轮次和调用标识。"}))?;
            let actor = json!({
                "kind": "session",
                "sessionId": session_id,
                "taskId": self.state()["tasks"][source]["id"],
                "nativeThreadId": thread,
                "turnId": turn,
                "callId": call
            });
            return self.update_item(args, &actor, false, Some(source));
        }
        self.observe_documents().map_err(|e| invalid(&e))?;
        if name == "search_project_items" {
            return items::query(self.state(), args).map_err(|e| invalid(&e));
        }
        if !args.as_object().is_some_and(|fields| {
            fields
                .keys()
                .all(|key| matches!(key.as_str(), "id" | "cursor" | "limit" | "comment_id"))
        }) || !args["id"].is_string()
        {
            return Err(invalid("请提供工作项 id 和合法分页字段。"));
        }
        let mut options = args.clone();
        if let Some(comment) = args.get("comment_id") {
            options["commentId"] = comment.clone();
        }
        items::detail(self.state(), args["id"].as_str().unwrap(), &options).map_err(|e| invalid(&e))
    }
}
