use super::*;

fn increment(value: &mut Value, key: &str) {
    value[key] = json!(value[key].as_u64().unwrap_or(0) + 1);
}
fn deleted(item: &Value) -> bool {
    item.get("deletedAt")
        .is_some_and(|v| !v.is_null() && v != "")
}
fn closed(item: &Value) -> bool {
    ["done", "canceled"].iter().any(|s| item["status"] == *s)
}
fn ancestors(items: &[Value], item: &Value) -> Result<Vec<usize>, String> {
    let mut result = Vec::new();
    let mut seen = HashSet::from([item["id"].clone()]);
    let mut current = item;
    while let Some(parent) = current.get("parentId").filter(|v| !v.is_null() && *v != "") {
        if !seen.insert(parent.clone()) {
            return Err("Issue 不能移入自身或后代，父子关系不能循环。".into());
        }
        let index = items
            .iter()
            .position(|candidate| candidate["id"] == *parent && candidate["kind"] == "issue")
            .ok_or("父 Issue 不存在。")?;
        result.push(index);
        current = &items[index];
    }
    Ok(result)
}
fn descendants(items: &[Value], id: &Value) -> Result<Vec<usize>, String> {
    let mut result = Vec::new();
    let mut seen = HashSet::from([id.clone()]);
    let mut parents = vec![id.clone()];
    let mut index = 0;
    while index < parents.len() {
        let parent = parents[index].clone();
        for (i, item) in items
            .iter()
            .enumerate()
            .filter(|(_, item)| item["parentId"] == parent)
        {
            if !seen.insert(item["id"].clone()) {
                return Err("Issue 存在循环父子关系。".into());
            }
            result.push(i);
            parents.push(item["id"].clone());
        }
        index += 1;
    }
    Ok(result)
}
fn file_title(path: &str) -> String {
    let file = path.rsplit('/').next().unwrap_or(path);
    let lower = file.to_ascii_lowercase();
    let stem = if lower.ends_with(".markdown") {
        &file[..file.len() - 9]
    } else if lower.ends_with(".md") {
        &file[..file.len() - 3]
    } else {
        file
    };
    if trim(stem).is_empty() {
        file.into()
    } else {
        stem.into()
    }
}
fn claimed(items: &[Value], id: &Value) -> Vec<String> {
    items
        .iter()
        .filter(|item| item["id"] != *id && !deleted(item))
        .filter_map(|item| {
            item["path"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .collect()
}
fn path_claimed(items: &[Value], id: &Value, path: &str) -> bool {
    items.iter().any(|item| {
        item["id"] != *id
            && !deleted(item)
            && item["path"]
                .as_str()
                .is_some_and(|p| p.to_lowercase() == path.to_lowercase())
    })
}
fn without_body(mut stored: Value) -> Value {
    if let Some(body) = stored["input"].get("body").cloned() {
        remove(&mut stored["input"], "body");
        stored["bodyHash"] = json!(documents::hash(body.as_str().unwrap_or("").as_bytes()));
    }
    stored
}
pub fn uses_legacy_document_name(item: &Value, management: &Value) -> bool {
    let stem = format!("document-{}", item["number"]);
    if item["kind"] != "document"
        || item["archived"] == true
        || item["path"] != format!("docs/{stem}.md")
        || item["title"] == stem
    {
        return false;
    }
    let requests: Vec<&Value> = list(management, "receipts")
        .iter()
        .filter(|r| r["receipt"]["itemId"] == item["id"])
        .collect();
    let last = list(management, "events").iter().rfind(|event| {
        event["itemId"] == item["id"]
            && ["create", "edit", "external_edit"]
                .iter()
                .any(|op| event["operation"] == *op)
    });
    requests.iter().any(|r| {
        string(r, "key").starts_with("user::")
            && r["input"]["operation"] == "create"
            && r["input"].get("path").is_none()
            && r["input"]["nameFromTitle"] != true
    }) && !requests.iter().any(|r| {
        r["input"].get("path").is_some()
            && ["move", "relink", "restore"]
                .iter()
                .any(|op| r["input"]["operation"] == *op)
    }) && last.is_some_and(|event| event["actor"]["kind"] != "external")
}

pub fn apply(
    state: &Value,
    input: &Value,
    actor: &Value,
    align_legacy: bool,
) -> Result<Value, String> {
    let fields = input
        .as_object()
        .filter(|_| identifier(&input["request_id"]))
        .ok_or("管理请求编号不正确。")?;
    let key = format!(
        "{}:{}:{}",
        string(actor, "kind"),
        string(actor, "sessionId"),
        string(input, "request_id")
    );
    let mut management = management(state);
    if let Some(replay) = list(&management, "receipts")
        .iter()
        .find(|receipt| receipt["key"] == key)
    {
        let mut candidate = json!({"key":key,"input":input,"receipt":replay["receipt"]});
        if replay.get("bodyHash").is_some() && input["body"].is_string() {
            candidate = without_body(candidate);
        }
        if *replay != candidate {
            return Err("请求编号已用于不同内容，发生冲突。".into());
        }
        return Ok(json!({"management":management,"receipt":replay["receipt"],"replay":true}));
    }
    let operation = string(input, "operation");
    let allowed: &[&str] = match operation {
        "create" => &[
            "kind",
            "title",
            "body",
            "acceptance",
            "issueType",
            "parentId",
            "priority",
            "ownerId",
            "path",
            "nameFromTitle",
        ],
        "edit" => &[
            "title",
            "body",
            "acceptance",
            "issueType",
            "priority",
            "ownerId",
            "status",
            "nameFromTitle",
        ],
        "move" => &["parentId", "beforeId", "path"],
        "archive" | "restore" | "delete" | "reopen" => &[],
        "comment" => &["body"],
        "register" => &["kind", "path", "title"],
        "relink" => &["path"],
        _ => return Err("不支持的管理操作或字段。".into()),
    };
    if fields.keys().any(|key| {
        ![
            "request_id",
            "operation",
            "id",
            "expected_revision",
            "expected_hash",
            "reason",
        ]
        .contains(&key.as_str())
            && !allowed.contains(&key.as_str())
    }) {
        return Err("不支持的管理操作或字段。".into());
    }
    if fields.contains_key("nameFromTitle")
        && (input["nameFromTitle"] != true
            || actor["kind"] != "user"
            || fields.contains_key("path"))
    {
        return Err("仅客户端文档编辑支持按标题命名。".into());
    }
    let reason_default = json!("");
    let reason = trim(text(
        fields
            .get("reason")
            .filter(|v| !v.is_null())
            .unwrap_or(&reason_default),
        "变更说明",
        4000,
    )?)
    .to_owned();
    let before = list(&management, "items").to_vec();
    let mut items = before.clone();
    let at = crate::workflow::now();
    let mut change: Option<Value> = None;
    if operation == "register" {
        if fields.get("kind").is_some_and(|kind| kind != "document") {
            return Err("只可注册文档。".into());
        }
        let path = documents::normalized_document_path(root(state), &input["path"])?;
        if let Some(known) = items.iter().find(|item| {
            item["kind"] == "document"
                && !deleted(item)
                && string(item, "path").to_lowercase() == path.to_lowercase()
        }) {
            let receipt = json!({"accepted":true,"requestId":input["request_id"],"itemId":known["id"],"revision":known["revision"]});
            increment(&mut management, "revision");
            management["receipts"]
                .as_array_mut()
                .unwrap()
                .push(json!({"key":key,"input":input,"receipt":receipt}));
            return Ok(json!({"management":management,"receipt":receipt,"replay":false}));
        }
    }
    let item_index;
    let mut item;
    if operation == "create" || operation == "register" {
        let kind = if operation == "register" {
            "document"
        } else {
            string(input, "kind")
        };
        if !["issue", "document"].contains(&kind)
            || fields.contains_key("id")
            || fields.contains_key("expected_revision")
        {
            return Err("新工作项类型或标识不正确。".into());
        }
        let number = items
            .iter()
            .filter(|item| item["kind"] == kind)
            .filter_map(|item| item["number"].as_u64())
            .max()
            .unwrap_or(0)
            + 1;
        let parent = fields
            .get("parentId")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(Value::Null);
        let position = items
            .iter()
            .filter(|item| item["parentId"] == parent)
            .count();
        item = json!({
            "id": crate::registration::id()?,
            "kind": kind,
            "number": number,
            "title": "",
            "body": "",
            "acceptance": "",
            "status": match kind { "issue" => "open", _ => "active" },
            "priority": "normal",
            "ownerId": null,
            "parentId": parent,
            "position": position,
            "issueType": if kind == "issue" { "task" } else { "bug" },
            "path": null,
            "archived": false,
            "revision": 0,
            "createdAt": at,
            "updatedAt": at,
            "comments": []
        });
        item_index = items.len();
        items.push(item.clone());
        if kind == "document" {
            let path = if input["nameFromTitle"] == true {
                documents::available_document_path(
                    root(state),
                    text(
                        fields
                            .get("title")
                            .filter(|v| !v.is_null())
                            .unwrap_or(&json!(documents::UNTITLED_DOCUMENT)),
                        "标题",
                        200,
                    )?,
                    &claimed(&items, &item["id"]),
                    None,
                )?
            } else {
                documents::normalized_document_path(
                    root(state),
                    fields
                        .get("path")
                        .filter(|v| !v.is_null())
                        .unwrap_or(&json!(format!("docs/document-{number}.md"))),
                )?
            };
            if path_claimed(&items, &item["id"], &path) {
                return Err("该文档路径已有管理对象。".into());
            }
            item["path"] = json!(path);
            if operation == "register" {
                let file = documents::read_document(root(state), &path)?;
                item["fileHash"] = file["hash"].clone();
                let default = json!(path.rsplit('/').next().unwrap_or(&path));
                item["title"] = json!(trim(text(
                    fields
                        .get("title")
                        .filter(|v| !v.is_null())
                        .unwrap_or(&default),
                    "标题",
                    200
                )?));
            } else {
                if documents::document_path(root(state), &path)?.exists() {
                    return Err("文档文件已存在，请刷新文件树后打开，或选择其他路径。".into());
                }
                let default = json!("");
                let body = text(
                    fields
                        .get("body")
                        .filter(|v| !v.is_null())
                        .unwrap_or(&default),
                    "正文",
                    131072,
                )?;
                if input["nameFromTitle"] == true && !body.is_empty() {
                    return Err("客户端新建文档时先保存空文件。".into());
                }
                change = Some(
                    json!({"path":path,"target":path,"before":null,"body":body,"operation":if input["nameFromTitle"]==true {"create_empty"} else {"write"}}),
                );
                item["fileHash"] = json!(documents::hash(body.as_bytes()));
                if input["nameFromTitle"] == true && !fields.contains_key("title") {
                    item["title"] = json!(file_title(&path));
                }
            }
        } else if fields.contains_key("path") {
            return Err("仅文档接受文件路径。".into());
        }
    } else {
        item_index = items
            .iter()
            .position(|item| item["id"] == input["id"])
            .ok_or("找不到本项目中的工作项。")?;
        item = items[item_index].clone();
        if deleted(&item) {
            return Err("该文档已永久删除，无法恢复或更改。".into());
        }
        if number(&input["expected_revision"]).is_none()
            || input["expected_revision"] != item["revision"]
        {
            return Err("工作项已更新，版本冲突；请重新读取后保存。".into());
        }
        if item["archived"] == true && operation != "restore" {
            return Err("请先恢复已归档的工作项。".into());
        }
    }
    if input["nameFromTitle"] == true && item["kind"] != "document" {
        return Err("仅文档支持按标题命名。".into());
    }
    let previous = before.iter().find(|old| old["id"] == item["id"]);
    if operation == "create" || operation == "edit" {
        for field in ["title", "body", "acceptance"] {
            if let Some(value) = fields.get(field) {
                if field == "title"
                    && item["kind"] == "document"
                    && previous.is_some_and(|old| old["title"] == *value)
                {
                    continue;
                }
                if item["kind"] == "document" && field == "body" {
                    let body = text(value, "正文", 131072)?;
                    if operation == "edit" {
                        let file = documents::read_document(root(state), string(&item, "path"))?;
                        if input["expected_hash"] != file["hash"] {
                            return Err("文档已被外部修改，保存发生冲突。".into());
                        }
                        change = Some(
                            json!({"path":item["path"],"target":item["path"],"before":file,"body":body,"operation":"write"}),
                        );
                        item["fileHash"] = json!(documents::hash(body.as_bytes()));
                    }
                } else {
                    item[field] = json!(text(
                        value,
                        if field == "title" { "标题" } else { "正文" },
                        if field == "title" { 200 } else { 131072 }
                    )?);
                }
            }
        }
        if item["kind"] != "document" || previous.is_none_or(|old| item["title"] != old["title"]) {
            item["title"] = json!(trim(string(&item, "title")));
        }
        if trim(string(&item, "title")).is_empty() {
            return Err("标题不能为空。".into());
        }
        if operation == "create" && input["nameFromTitle"] == true {
            item["title"] = json!(file_title(string(&item, "path")));
        }
        if operation == "edit"
            && input["nameFromTitle"] == true
            && (previous.is_none_or(|old| item["title"] != old["title"]) || align_legacy)
        {
            let original = string(&item, "path").to_owned();
            let target = documents::available_document_path(
                root(state),
                string(&item, "title"),
                &claimed(&items, &item["id"]),
                Some(&original),
            )?;
            let file = documents::read_document(root(state), &original)?;
            if input["expected_hash"] != file["hash"] {
                return Err("文档已被外部修改，改名发生冲突。".into());
            }
            if target != original {
                let body = change
                    .as_ref()
                    .map(|c| c["body"].clone())
                    .unwrap_or_else(|| file["body"].clone());
                change = Some(
                    json!({"path":original,"target":target,"before":file,"body":body,"operation":"edit_move"}),
                );
                item["path"] = json!(target);
                item["fileHash"] = json!(documents::hash(body.as_str().unwrap_or("").as_bytes()));
            }
            item["title"] = json!(file_title(string(&item, "path")));
        }
        if let Some(priority) = fields.get("priority") {
            if !["low", "normal", "high"].iter().any(|v| priority == v) {
                return Err("优先级不正确。".into());
            }
            item["priority"] = priority.clone();
        }
        if let Some(owner) = fields.get("ownerId") {
            if !owner.is_null() && owner != "user" && owner != "agent" {
                return Err("负责人只能是未指派（null）、用户（user）或 Agent（agent）。".into());
            }
            item["ownerId"] = owner.clone();
        }
        if let Some(issue_type) = fields.get("issueType") {
            if item["kind"] == "document"
                || !["task", "bug", "enhancement", "requirement"]
                    .iter()
                    .any(|v| issue_type == v)
            {
                return Err("Issue 类型不正确。".into());
            }
            item["issueType"] = issue_type.clone();
        }
        if let Some(status) = fields.get("status") {
            let allowed: &[&str] = if item["kind"] == "document" {
                &["active"]
            } else {
                &["open", "doing", "blocked", "done", "canceled"]
            };
            if !allowed.iter().any(|v| status == v) {
                return Err("工作项状态不正确。".into());
            }
            let ending = ["done", "canceled"].iter().any(|v| status == v);
            if ending && *status != item["status"] && reason.is_empty() {
                return Err("完成或取消需要填写处理说明。".into());
            }
            if closed(&item) && !ending && reason.is_empty() {
                return Err("重开需要填写说明。".into());
            }
            item["status"] = status.clone();
        }
    } else if item["kind"] == "document" && (operation == "move" || operation == "relink") {
        let destination = documents::normalized_document_path(root(state), &input["path"])?;
        if path_claimed(&items, &item["id"], &destination) {
            return Err("目标路径已经注册为其他文档。".into());
        }
        if operation == "move" {
            let original = string(&item, "path");
            let file = documents::read_document(root(state), original)?;
            if input["expected_hash"] != file["hash"] {
                return Err("文档已被外部修改，移动发生冲突。".into());
            }
            if destination != original {
                let case_only = original.rsplit_once('/').map(|v| v.0)
                    == destination.rsplit_once('/').map(|v| v.0)
                    && original.to_lowercase() == destination.to_lowercase();
                let target = documents::document_path(root(state), &destination)?;
                if target.exists()
                    && !(case_only
                        && documents::same_case_insensitive_entry(
                            &documents::document_path(root(state), original)?,
                            &target,
                        ))
                {
                    return Err("目标文档文件已存在，不能覆盖。".into());
                }
                change = Some(
                    json!({"path":original,"target":destination,"before":file,"body":file["body"],"operation":if case_only {"edit_move"} else {"move"}}),
                );
            }
            item["fileHash"] = file["hash"].clone();
        } else {
            item["fileHash"] = documents::read_document(root(state), &destination)?["hash"].clone();
        }
        item["path"] = json!(destination);
    } else if operation == "move" {
        if item["kind"] == "document"
            || !fields
                .get("parentId")
                .is_some_and(|v| v.is_null() || v.is_string())
        {
            return Err("请选择有效父 Issue 或移至根级。".into());
        }
        item["parentId"] = input["parentId"].clone();
        let mut siblings: Vec<usize> = items
            .iter()
            .enumerate()
            .filter(|(_, other)| {
                other["id"] != item["id"]
                    && other["archived"] != true
                    && other["kind"] == "issue"
                    && other["parentId"] == item["parentId"]
            })
            .map(|(i, _)| i)
            .collect();
        siblings.sort_by(|a, b| {
            items[*a]["position"]
                .as_f64()
                .unwrap_or(0.0)
                .total_cmp(&items[*b]["position"].as_f64().unwrap_or(0.0))
                .then_with(|| {
                    items[*a]["number"]
                        .as_f64()
                        .unwrap_or(0.0)
                        .total_cmp(&items[*b]["number"].as_f64().unwrap_or(0.0))
                })
        });
        let index = if input
            .get("beforeId")
            .is_some_and(|v| !v.is_null() && v != "")
        {
            siblings
                .iter()
                .position(|i| items[*i]["id"] == input["beforeId"])
                .ok_or("排序目标必须是同级有效 Issue。")?
        } else {
            siblings.len()
        };
        siblings.insert(index, item_index);
        for (position, i) in siblings.into_iter().enumerate() {
            if i == item_index {
                item["position"] = json!(position);
            } else {
                items[i]["position"] = json!(position);
            }
        }
    } else if operation == "comment" {
        if item["kind"] == "document" {
            return Err("评论属于 Issue。".into());
        }
        let body = trim(text(&input["body"], "评论", 131072)?);
        if body.is_empty() {
            return Err("评论不能为空。".into());
        }
        item["comments"].as_array_mut().unwrap().push(
            json!({"id":crate::registration::id()?,"body":body,"author":actor,"createdAt":at}),
        );
    } else if operation == "reopen" {
        if item["kind"] == "document" {
            return Err("文档不使用重开状态。".into());
        }
        if reason.is_empty() {
            return Err("重开需要填写说明。".into());
        }
        item["status"] = json!("open");
        for parent in ancestors(&items, &item)? {
            if closed(&items[parent]) {
                items[parent]["status"] = json!("open");
            }
        }
    } else if operation == "delete" {
        if item["kind"] != "document" {
            return Err("只有文档支持删除，Issue 请使用归档。".into());
        }
        let file = documents::read_document(root(state), string(&item, "path"))?;
        if input["expected_hash"] != file["hash"] {
            return Err("文档已被外部修改，删除发生冲突。".into());
        }
        change = Some(
            json!({"path":item["path"],"target":item["path"],"before":{"hash":file["hash"]},"body":"","operation":"delete"}),
        );
        item["deletedAt"] = json!(at);
        item["archived"] = json!(true);
        remove(&mut item, "fileHash");
        management["receipts"] = json!(list(&management, "receipts")
            .iter()
            .map(|receipt| if receipt["receipt"]["itemId"] == item["id"] {
                without_body(receipt.clone())
            } else {
                receipt.clone()
            })
            .collect::<Vec<_>>());
    } else if operation == "archive" || operation == "restore" {
        if operation == "archive" && item["kind"] == "issue" {
            let member_indices = descendants(&items, &item["id"])?;
            let mut affected_issue_ids = vec![item["id"].clone()];
            for idx in &member_indices {
                affected_issue_ids.push(items[*idx]["id"].clone());
            }
            for issue_id in &affected_issue_ids {
                if let Some(session) = list(state, "sessions")
                    .iter()
                    .find(|s| s["kind"] == "issue" && s["primaryIssueId"] == *issue_id)
                {
                    if let Some(sid) = session["id"].as_str() {
                        if crate::session_model::has_active_work_for_session(state, sid) {
                            return Err(
                                "该 Issue 关联的执行会话正在运行或等待处理，请先停止会话后再归档。"
                                    .into(),
                            );
                        }
                    }
                }
            }
        }
        item["archived"] = json!(operation == "archive");
        if item["kind"] == "issue" {
            for member in descendants(&items, &item["id"])? {
                items[member]["archived"] = json!(operation == "archive");
            }
        }
        if operation == "restore" {
            for parent in ancestors(&items, &item)? {
                items[parent]["archived"] = json!(false);
            }
        }
    } else if operation != "register" {
        return Err("此工作项不支持该操作。".into());
    }
    if actor["kind"] == "user"
        && item["kind"] == "document"
        && input["path"].as_str().is_some_and(|p| !p.is_empty())
        && previous.is_none_or(|old| item["path"] != old["path"])
        && ["move", "relink"].contains(&operation)
    {
        item["title"] = json!(file_title(string(&item, "path")));
    }
    if !item["parentId"].is_null() && item["kind"] == "document" {
        return Err("文档不支持父子结构。".into());
    }
    items[item_index] = item;
    for candidate in items
        .iter()
        .filter(|item| item["kind"] == "issue" && item["archived"] != true)
    {
        let parents = ancestors(&items, candidate)?;
        if parents
            .iter()
            .any(|index| items[*index]["archived"] == true)
        {
            return Err("父 Issue 已归档，请先恢复。".into());
        }
        if !closed(candidate) && parents.iter().any(|index| closed(&items[*index])) {
            if ["done", "canceled"].iter().any(|v| input["status"] == *v) {
                return Err("仍有未完成子项，不能结束父 Issue。".into());
            }
            return Err("请先重开已结束的父 Issue，再增加或恢复未完成工作。".into());
        }
    }
    for changed in &mut items {
        let previous = before.iter().find(|old| old["id"] == changed["id"]);
        if previous != Some(changed) {
            increment(changed, "revision");
            changed["updatedAt"] = json!(at);
            let mut event = json!({
                "id": crate::registration::id()?,
                "itemId": changed["id"],
                "operation": operation,
                "actor": actor,
                "at": at,
                "before": previous.map(event_item),
                "after": event_item(changed),
                "reason": reason
            });
            if operation == "comment" {
                event["commentId"] = list(changed, "comments").last().unwrap()["id"].clone();
            }
            management["events"].as_array_mut().unwrap().push(event);
        }
    }
    let receipt = json!({
        "accepted": true,
        "requestId": input["request_id"],
        "itemId": items[item_index]["id"],
        "revision": items[item_index]["revision"]
    });
    let stored = json!({"key":key,"input":input,"receipt":receipt});
    management["receipts"].as_array_mut().unwrap().push(
        if items[item_index]["kind"] == "document" {
            without_body(stored)
        } else {
            stored
        },
    );
    management["items"] = json!(items);
    increment(&mut management, "revision");
    let mut result = json!({"management":management,"receipt":receipt,"replay":false});
    if let Some(change) = change {
        result["documentChange"] = change;
    }
    Ok(result)
}
