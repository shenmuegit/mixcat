use crate::documents;
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};

fn list<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value[field].as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn string<'a>(value: &'a Value, field: &str) -> &'a str {
    value[field].as_str().unwrap_or("")
}
fn root(state: &Value) -> &Path {
    Path::new(string(&state["project"], "root"))
}
fn empty_management() -> Value {
    json!({"revision":0,"items":[],"events":[],"receipts":[]})
}
fn management(state: &Value) -> Value {
    state
        .get("management")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(empty_management)
}
fn remove(value: &mut Value, key: &str) {
    if let Some(fields) = value.as_object_mut() {
        fields.remove(key);
    }
}
fn trim(value: &str) -> &str {
    crate::graph::js_trim(value)
}
fn text<'a>(value: &'a Value, name: &str, max: usize) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|s| !s.contains('\0') && s.encode_utf16().count() <= max)
        .ok_or_else(|| format!("{name}格式或长度不正确。"))
}
fn identifier(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 128
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}
fn number(value: &Value) -> Option<u64> {
    value
        .as_f64()
        .filter(|n| *n >= 0.0 && *n <= 9_007_199_254_740_991.0 && n.fract() == 0.0)
        .map(|n| n as u64)
}
fn item_number(item: &Value) -> String {
    format!(
        "{}-{}",
        match string(item, "kind") {
            "todo" => "T",
            "document" => "D",
            _ => "I",
        },
        item["number"]
    )
}
fn utf16_prefix(value: &str, limit: usize) -> String {
    String::from_utf16_lossy(&value.encode_utf16().take(limit).collect::<Vec<_>>())
}
fn document_view(state: &Value, item: &Value) -> Value {
    let mut view = json!({"item":item,"hash":null,"error":null});
    if item["kind"] != "document" {
        return view;
    }
    if item
        .get("deletedAt")
        .is_some_and(|v| !v.is_null() && v != "")
    {
        view["item"]["body"] = json!("");
        view["item"]["acceptance"] = json!("");
        view["item"]["comments"] = json!([]);
        remove(&mut view["item"], "fileHash");
        return view;
    }
    match documents::read_document(root(state), string(item, "path")) {
        Ok(file) => {
            view["item"]["body"] = file["body"].clone();
            view["hash"] = file["hash"].clone();
            if let Some(at) = file.get("modifiedAt") {
                view["fileModifiedAt"] = at.clone();
            }
        }
        Err(error) => view["error"] = json!(error),
    };
    view
}

pub fn query(state: &Value, query: &Value) -> Result<Value, String> {
    let fields = query
        .as_object()
        .filter(|fields| {
            fields.keys().all(|k| {
                [
                    "text", "kind", "status", "ownerId", "archived", "cursor", "limit",
                ]
                .contains(&k.as_str())
            })
        })
        .ok_or("查询参数不正确。")?;
    let limit = fields
        .get("limit")
        .filter(|v| !v.is_null())
        .map(number)
        .unwrap_or(Some(100));
    let invalid = limit.is_none_or(|n| !(1..=200).contains(&n))
        || fields
            .get("kind")
            .is_some_and(|v| ![json!("todo"), json!("issue"), json!("document")].contains(v))
        || fields.get("status").is_some_and(|v| {
            ![
                "todo", "doing", "blocked", "done", "canceled", "open", "closed", "active",
            ]
            .iter()
            .any(|s| v == s)
        })
        || fields.get("ownerId").is_some_and(|v| !v.is_string())
        || fields.get("archived").is_some_and(|v| !v.is_boolean())
        || fields.get("cursor").is_some_and(|v| {
            !v.as_str().is_some_and(|s| {
                !s.is_empty()
                    && s.bytes().all(|b| b.is_ascii_digit())
                    && s.parse::<u64>().is_ok_and(|n| n <= 9_007_199_254_740_991)
            })
        });
    if invalid {
        return Err("查询范围不正确。".into());
    }
    let search = trim(text(
        fields
            .get("text")
            .filter(|v| !v.is_null())
            .unwrap_or(&Value::String(String::new())),
        "关键词",
        200,
    )?)
    .to_lowercase();
    let data = management(state);
    let mut items: Vec<Value> = list(&data, "items")
        .iter()
        .filter(|item| {
            !item
                .get("deletedAt")
                .is_some_and(|v| !v.is_null() && v != "")
                && fields.get("kind").is_none_or(|kind| {
                    if kind == "issue" {
                        item["kind"] != "document"
                    } else {
                        item["kind"] == *kind
                    }
                })
                && fields.get("status").is_none_or(|status| {
                    item["status"] == *status || *status == "open" && item["status"] == "todo"
                })
                && fields
                    .get("ownerId")
                    .is_none_or(|owner| item["ownerId"] == *owner)
                && item["archived"] == fields.get("archived").cloned().unwrap_or(json!(false))
        })
        .map(|item| {
            let view = document_view(state, item);
            let mut item = view["item"].clone();
            if !view["error"].is_null() {
                item["body"] = view["error"].clone();
            }
            if let Some(at) = view.get("fileModifiedAt") {
                item["fileModifiedAt"] = at.clone();
            }
            item
        })
        .filter(|item| {
            search.is_empty()
                || format!(
                    "{} {} {} {} {}",
                    item_number(item),
                    string(item, "title"),
                    string(item, "body"),
                    string(item, "acceptance"),
                    list(item, "comments")
                        .iter()
                        .map(|c| string(c, "body"))
                        .collect::<Vec<_>>()
                        .join(" ")
                )
                .to_lowercase()
                .contains(&search)
        })
        .collect();
    items.sort_by(|a, b| {
        item_number(b)
            .to_lowercase()
            .starts_with(&search)
            .cmp(&item_number(a).to_lowercase().starts_with(&search))
            .then_with(|| {
                a["position"]
                    .as_f64()
                    .unwrap_or(0.0)
                    .total_cmp(&b["position"].as_f64().unwrap_or(0.0))
            })
            .then_with(|| {
                a["number"]
                    .as_f64()
                    .unwrap_or(0.0)
                    .total_cmp(&b["number"].as_f64().unwrap_or(0.0))
            })
    });
    let offset = fields
        .get("cursor")
        .and_then(Value::as_str)
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    let limit = limit.unwrap() as usize;
    let total = items.len();
    let summaries: Vec<Value> = items
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|mut item| {
            let excerpt = utf16_prefix(string(&item, "body"), 180);
            remove(&mut item, "body");
            remove(&mut item, "acceptance");
            remove(&mut item, "comments");
            item["excerpt"] = json!(excerpt);
            item
        })
        .collect();
    let mut result = json!({"items":summaries,"total":total,"nextCursor": if offset.saturating_add(limit)<total {json!((offset+limit).to_string())} else {Value::Null},"revision":data["revision"]});
    if documents::has_pending(root(state))? {
        let mut warnings = vec![json!(
            "文档存储操作尚未结束。请核对项目文件和存储权限后重启。"
        )];
        warnings.extend_from_slice(list(&data, "documentWarnings"));
        result["documentWarnings"] = json!(warnings);
    } else if let Some(warnings) = data.get("documentWarnings") {
        result["documentWarnings"] = warnings.clone();
    }
    Ok(result)
}
fn parse_reference(href: &str) -> Option<Value> {
    let url = url::Url::parse(href).ok()?;
    let project = url.host_str()?;
    if url.scheme() != "mixcat"
        || !identifier(&json!(project))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some_and(|v| !v.is_empty())
        || url.fragment().is_some_and(|v| !v.is_empty())
    {
        return None;
    }
    let parts: Vec<&str> = url.path().split('/').collect();
    if parts.len() != 3
        || parts[0] != ""
        || !["todo", "issue", "document"].contains(&parts[1])
        || !identifier(&json!(parts[2]))
    {
        return None;
    }
    Some(json!({"projectId":project,"kind":parts[1],"id":parts[2]}))
}
fn link_label(source: &str, fallback: &str) -> String {
    if source.starts_with('[') {
        let mut depth = 0;
        let mut escaped = false;
        for (offset, ch) in source.char_indices().skip(1) {
            if escaped {
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
                continue;
            }
            if ch == '[' {
                depth += 1;
            }
            if ch == ']' {
                if depth == 0 {
                    let mut result = String::new();
                    let mut label = source[1..offset].chars().peekable();
                    while let Some(ch) = label.next() {
                        if ch == '\\' && label.peek().is_some_and(|ch| ch.is_ascii_punctuation()) {
                            result.push(label.next().unwrap());
                        } else {
                            result.push(ch);
                        }
                    }
                    return result;
                }
                depth -= 1;
            }
        }
    }
    fallback.into()
}
fn reference_links(markdown: &str, project: &str) -> Vec<(String, Value, String)> {
    use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
    let mut found: Vec<(String, Value, String)> = Vec::new();
    let mut image_depth = 0;
    for (event, range) in Parser::new_ext(
        markdown,
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS,
    )
    .into_offset_iter()
    {
        match event {
            Event::Start(Tag::Image { .. }) => image_depth += 1,
            Event::End(TagEnd::Image) => image_depth -= 1,
            Event::Start(Tag::Link { dest_url, .. }) if image_depth == 0 => {
                if let Some(reference) =
                    parse_reference(&dest_url).filter(|reference| reference["projectId"] == project)
                {
                    let key = format!(
                        "{}:{}",
                        string(&reference, "kind"),
                        string(&reference, "id")
                    );
                    let label = link_label(&markdown[range], &dest_url);
                    if let Some(existing) = found.iter_mut().find(|(id, _, _)| *id == key) {
                        existing.1 = reference;
                        existing.2 = label;
                    } else {
                        found.push((key, reference, label));
                    }
                }
            }
            _ => {}
        }
    }
    found
}
fn has_reference(body: &str, project: &str, id: &str, kind: &Value) -> bool {
    reference_links(body, project)
        .iter()
        .any(|(_, reference, _)| reference["id"] == id && reference["kind"] == *kind)
}
fn context_contains(context: &Value, id: &str, kind: &Value) -> bool {
    context["primary_issue_id"] == id
        || context["primary_todo_id"] == id
        || list(context, "references")
            .iter()
            .any(|r| r["id"] == id && r["kind"] == *kind)
}
fn event_item(item: &Value) -> Value {
    let mut result = item.clone();
    remove(&mut result, "comments");
    result
}
fn page(values: &[Value], offset: usize, limit: usize) -> Vec<Value> {
    values[values.len().saturating_sub(offset.saturating_add(limit))
        ..values.len().saturating_sub(offset)]
        .to_vec()
}
pub fn detail(state: &Value, item_id: &str, options: &Value) -> Result<Value, String> {
    let data = &state["management"];
    let item = list(data, "items")
        .iter()
        .find(|item| item["id"] == item_id)
        .ok_or("找不到本项目中的工作项。")?;
    if options.get("cursor").is_some_and(|v| !v.is_string()) {
        return Err("分页游标格式不正确。".into());
    }
    let stamp = format!(
        "{}:{}:{}:{}",
        item_id,
        data["revision"],
        list(state, "messages").len(),
        list(state, "tasks").len()
    );
    let cursor = options.get("cursor").and_then(Value::as_str);
    let offset_text = cursor.and_then(|s| s.get(stamp.len() + 1..)).unwrap_or("0");
    let offset = offset_text
        .parse::<u64>()
        .ok()
        .filter(|n| *n <= 9_007_199_254_740_991);
    if cursor.is_some_and(|s| {
        !s.starts_with(&format!("{stamp}:"))
            || offset_text.is_empty()
            || !offset_text.bytes().all(|b| b.is_ascii_digit())
            || offset.is_none()
    }) {
        return Err("分页依据已变化或格式不正确，请刷新工作项。".into());
    }
    let offset = offset.unwrap_or(0) as usize;
    let limit = options
        .get("limit")
        .filter(|v| !v.is_null())
        .map(number)
        .unwrap_or(Some(100))
        .filter(|n| (1..=200).contains(n))
        .ok_or("分页数量必须为 1 到 200。")? as usize;
    let mut view = document_view(state, item);
    let comments = list(&view["item"], "comments").to_vec();
    if let Some(comment_id) = options.get("commentId") {
        let comment = comments
            .iter()
            .find(|c| c["id"] == *comment_id)
            .ok_or("指定评论不存在或不属于当前工作项。")?;
        view["focusedComment"] = comment.clone();
    }
    let mut backlinks = Vec::new();
    let mut errors = Vec::new();
    let project = string(&state["project"], "id");
    for stored in list(data, "items") {
        if stored
            .get("deletedAt")
            .is_some_and(|v| !v.is_null() && v != "")
        {
            continue;
        }
        let source_view = document_view(state, stored);
        let source = &source_view["item"];
        if let Some(error) = source_view["error"].as_str() {
            errors.push(json!(format!("{}：{}", string(source, "title"), error)));
        }
        if has_reference(
            &format!(
                "{}\n\n{}",
                string(source, "body"),
                string(source, "acceptance")
            ),
            project,
            item_id,
            &item["kind"],
        ) {
            backlinks
                .push(json!({"itemId":source["id"],"title":source["title"],"kind":source["kind"]}));
        }
        for comment in list(source, "comments") {
            if has_reference(string(comment, "body"), project, item_id, &item["kind"]) {
                backlinks.push(json!({"itemId":source["id"],"title":source["title"],"kind":source["kind"],"commentId":comment["id"]}));
            }
        }
    }
    for message in list(state, "messages") {
        let content = message["request"]["content"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| javascript_json(&message["request"]["content"], false));
        if context_contains(&message["workContext"], item_id, &item["kind"])
            || has_reference(&content, project, item_id, &item["kind"])
        {
            let mut backlink = json!({"itemId":"","kind":item["kind"],"title":format!("{} → {}",string(message,"fromName"),string(message,"toName")),"messageId":message["message_id"]});
            if let Some(task) = message.get("sourceTaskId") {
                backlink["taskId"] = task.clone();
            }
            backlinks.push(backlink);
        }
    }
    let body = std::iter::once(string(&view["item"], "body"))
        .chain(std::iter::once(string(&view["item"], "acceptance")))
        .chain(comments.iter().map(|c| string(c, "body")))
        .collect::<Vec<_>>()
        .join("\n\n");
    let links = reference_links(&body, project);
    let events: Vec<Value> = list(data, "events")
        .iter()
        .filter(|e| e["itemId"] == item_id)
        .cloned()
        .collect();
    let tasks: Vec<Value> = list(state, "tasks")
        .iter()
        .filter(|t| context_contains(&t["workContext"], item_id, &item["kind"]))
        .map(|t| t["id"].clone())
        .collect();
    let total = [
        comments.len(),
        links.len(),
        backlinks.len(),
        events.len(),
        tasks.len(),
        errors.len(),
    ]
    .into_iter()
    .max()
    .unwrap_or(0);
    let end = links.len().saturating_sub(offset);
    let start = links.len().saturating_sub(offset.saturating_add(limit));
    let mut labels = serde_json::Map::new();
    let mut references = Vec::new();
    for (key, reference, label) in &links[start..end] {
        labels.insert(key.clone(), json!(label));
        references.push(reference.clone());
    }
    view["item"]["comments"] = json!(page(&comments, offset, limit));
    view["references"] = json!(references);
    view["referenceLabels"] = Value::Object(labels);
    view["backlinks"] = json!(page(&backlinks, offset, limit));
    view["referenceErrors"] = json!(page(&errors, offset, limit));
    view["events"] = json!(page(&events, offset, limit)
        .into_iter()
        .map(|mut e| {
            if let Some(before) = e.get("before").filter(|v| !v.is_null()).cloned() {
                e["before"] = event_item(&before);
            }
            e["after"] = event_item(&e["after"]);
            e
        })
        .collect::<Vec<_>>());
    view["taskIds"] = json!(page(&tasks, offset, limit));
    view["nextCursor"] = if offset.saturating_add(limit) < total {
        json!(format!("{stamp}:{}", offset + limit))
    } else {
        Value::Null
    };
    Ok(view)
}
#[path = "items/mutations.rs"]
mod mutations;
pub use mutations::{apply, uses_legacy_document_name};
pub fn observe(state: &Value) -> Result<Option<Value>, String> {
    let project_root = root(state);
    if documents::has_pending(project_root)? {
        return Ok(None);
    }
    let original = management(state);
    let mut management = original.clone();
    let scan = documents::scan(project_root)?;
    let mut warnings = list(&scan, "warnings").to_vec();
    let exclusions = documents::read_legacy_discovery_exclusions(project_root)?;
    let at = crate::workflow::now();
    let missing: Vec<(Value, Option<Value>)> = list(&management, "items")
        .iter()
        .filter(|item| {
            item["kind"] == "document"
                && !item
                    .get("deletedAt")
                    .is_some_and(|v| !v.is_null() && v != "")
                && !string(item, "path").is_empty()
        })
        .filter(|item| {
            documents::document_path(project_root, string(item, "path"))
                .is_ok_and(|path| !path.exists())
        })
        .map(|item| {
            let last = list(&management, "events").iter().rfind(|event| {
                event["itemId"] == item["id"]
                    && [
                        event["after"].get("fileHash"),
                        event["before"].get("fileHash"),
                    ]
                    .into_iter()
                    .flatten()
                    .any(|v| !v.is_null() && v != "")
            });
            let hash = item
                .get("fileHash")
                .filter(|v| !v.is_null())
                .or_else(|| {
                    last.and_then(|event| {
                        event["after"]
                            .get("fileHash")
                            .filter(|v| !v.is_null())
                            .or_else(|| event["before"].get("fileHash"))
                    })
                })
                .cloned();
            (item.clone(), hash)
        })
        .collect();
    for path in list(&scan, "paths").iter().filter_map(Value::as_str) {
        if list(&management, "items").iter().any(|item| {
            item["kind"] == "document"
                && !item
                    .get("deletedAt")
                    .is_some_and(|v| !v.is_null() && v != "")
                && string(item, "path").to_lowercase() == path.to_lowercase()
        }) {
            continue;
        }
        let result: Result<(), String> = (|| {
            let file = documents::read_document(project_root, path)?;
            if documents::suppress_legacy_discovery(
                project_root,
                path,
                string(&file, "hash"),
                &exclusions,
            )? {
                return Ok(());
            }
            if let Some((previous, _)) = missing
                .iter()
                .find(|(_, hash)| hash.as_ref() == Some(&file["hash"]))
            {
                if warnings.len() < 100 {
                    warnings.push(json!(format!("{path}：内容与缺失文档「{}」相同，请打开原文档重新关联；若它是独立资料，可显式注册。",string(previous,"title"))));
                }
                return Ok(());
            }
            let basename = path.rsplit('/').next().unwrap_or(path);
            let mut source = state.clone();
            source["management"] = management.clone();
            management = apply(&source,&json!({"request_id":format!("discover-{}",crate::registration::id()?),"operation":"register","path":path,"title":file_document_stem(basename)}),&json!({"kind":"external"}),false)?["management"].clone();
            Ok(())
        })();
        if let Err(error) = result {
            if warnings.len() < 100 {
                warnings.push(json!(format!("{path}：{error}")));
            }
        }
    }
    let mut changed = false;
    let mut items = list(&management, "items").to_vec();
    for item in items.iter_mut().filter(|item| {
        item["kind"] == "document"
            && !item
                .get("deletedAt")
                .is_some_and(|v| !v.is_null() && v != "")
    }) {
        let view = document_view(state, item);
        let hash = view.get("hash").filter(|v| !v.is_null());
        if item.get("fileHash").filter(|v| !v.is_null()) == hash {
            continue;
        }
        let before = item.clone();
        if let Some(hash) = hash {
            item["fileHash"] = hash.clone();
        } else {
            remove(item, "fileHash");
        }
        item["revision"] = json!(item["revision"].as_u64().unwrap_or(0) + 1);
        item["updatedAt"] = json!(at);
        changed = true;
        let reason = view["error"].as_str().unwrap_or("检测到外部文件修改");
        management["events"].as_array_mut().unwrap().push(json!({"id":crate::registration::id()?,"itemId":item["id"],"operation":"external_edit","actor":{"kind":"external"},"at":at,"before":event_item(&before),"after":event_item(item),"reason":reason}));
    }
    management["items"] = json!(items);
    if list(&original, "documentWarnings") != warnings {
        management["documentWarnings"] = json!(warnings);
        changed = true;
    }
    if changed {
        management["revision"] = json!(management["revision"].as_u64().unwrap_or(0) + 1);
    }
    Ok((changed || management["revision"] != original["revision"]).then_some(management))
}
fn file_document_stem(file: &str) -> &str {
    let lower = file.to_ascii_lowercase();
    if lower.ends_with(".markdown") {
        &file[..file.len() - 9]
    } else if lower.ends_with(".md") {
        &file[..file.len() - 3]
    } else {
        file
    }
}
pub fn parse_context(value: &Value) -> Result<Value, String> {
    let fields = value
        .as_object()
        .filter(|o| {
            o.keys().all(|k| {
                ["primary_issue_id", "primary_todo_id", "references"].contains(&k.as_str())
            })
        })
        .ok_or("工作关联格式不正确。")?;
    for key in ["primary_issue_id", "primary_todo_id"] {
        if fields
            .get(key)
            .is_some_and(|v| !v.is_null() && !identifier(v))
        {
            return Err("工作关联标识不正确。".into());
        }
    }
    if fields.contains_key("primary_issue_id")
        && fields.contains_key("primary_todo_id")
        && fields["primary_issue_id"] != fields["primary_todo_id"]
    {
        return Err("新旧主 Issue 关联发生冲突。".into());
    }
    let references = fields
        .get("references")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or(json!([]));
    let references = references
        .as_array()
        .filter(|refs| refs.len() <= 50)
        .ok_or("工作关联数量不正确。")?;
    let mut seen = HashSet::new();
    for reference in references {
        if !reference.as_object().is_some_and(|o| {
            o.keys()
                .all(|k| ["projectId", "kind", "id"].contains(&k.as_str()))
        }) || !identifier(&reference["projectId"])
            || !identifier(&reference["id"])
            || !["todo", "issue", "document"]
                .iter()
                .any(|kind| reference["kind"] == *kind)
        {
            return Err("工作引用格式不正确。".into());
        }
        let key = format!(
            "{}:{}:{}",
            string(reference, "projectId"),
            string(reference, "kind"),
            string(reference, "id")
        );
        if !seen.insert(key) {
            return Err("工作引用不能重复。".into());
        }
    }
    Ok(if fields.contains_key("primary_issue_id") {
        json!({"primary_issue_id":fields["primary_issue_id"],"references":references})
    } else {
        json!({"primary_todo_id":fields.get("primary_todo_id").unwrap_or(&Value::Null),"references":references})
    })
}
pub fn capture_context(state: &Value, value: &Value, inherited: bool) -> Result<Value, String> {
    let mut context = parse_context(value)?;
    let mut refs = list(&context, "references").to_vec();
    let primary_id = context
        .get("primary_issue_id")
        .filter(|v| !v.is_null())
        .or(context.get("primary_todo_id"))
        .filter(|v| !v.is_null());
    if let Some(primary_id) = primary_id {
        let primary = list(&state["management"], "items")
            .iter()
            .find(|item| item["id"] == *primary_id && item["kind"] != "document")
            .ok_or("主工作关联必须指向本项目中存在的 Issue。")?;
        if !refs.iter().any(|reference| {
            reference["projectId"] == state["project"]["id"]
                && reference["kind"] == primary["kind"]
                && reference["id"] == *primary_id
        }) {
            refs.insert(
                0,
                json!({"projectId":state["project"]["id"],"kind":primary["kind"],"id":primary_id}),
            );
        }
    }
    let observed: Result<Vec<Value>, String> = refs
        .iter()
        .map(|reference| {
            let item = list(&state["management"], "items")
                .iter()
                .find(|item| {
                    reference["projectId"] == state["project"]["id"]
                        && item["id"] == reference["id"]
                        && item["kind"] == reference["kind"]
                })
                .ok_or("工作关联必须指向本项目中存在的对象。")?;
            let deleted = item
                .get("deletedAt")
                .is_some_and(|v| !v.is_null() && v != "");
            if deleted && !inherited {
                return Err("已删除的文档不能作为新的工作关联。".into());
            }
            let view = document_view(state, item);
            let mut observed = reference.clone();
            observed["title"] = item["title"].clone();
            observed["revision"] = item["revision"].clone();
            if view["hash"].is_string() && !deleted {
                observed["hash"] = view["hash"].clone();
            }
            Ok(observed)
        })
        .collect();
    context["observed"] = json!(observed?);
    Ok(context)
}
pub fn material_content(item: &Value) -> String {
    if item["kind"] == "document" {
        return string(item, "body").into();
    }
    let issue_type = if item["kind"] == "issue" {
        item["issueType"].clone()
    } else {
        let kind = item.get("legacyTodoType").unwrap_or(&Value::Null);
        if kind.is_null() || kind == "task" {
            Value::Null
        } else {
            kind.clone()
        }
    };
    javascript_json(
        &json!([item["kind"], item["body"], item["acceptance"], issue_type]),
        false,
    )
}
pub fn capture_materials(
    state: &Value,
    ids: &[Value],
    comment_ids: &[Value],
) -> Result<Vec<Value>, String> {
    let mut materials = Vec::new();
    for id in ids {
        let item = list(&state["management"], "items")
            .iter()
            .find(|item| {
                item["id"] == *id
                    && !item
                        .get("deletedAt")
                        .is_some_and(|v| !v.is_null() && v != "")
            })
            .ok_or("核对工作项不属于当前项目、不存在或已删除。")?;
        let view = document_view(state, item);
        if let Some(error) = view["error"].as_str() {
            return Err(error.into());
        }
        let mut material = json!({"id":id,"kind":item["kind"],"title":item["title"],"revision":item["revision"],"body":view["item"]["body"],"acceptance":item["acceptance"],"issueType":item["issueType"],"hash":documents::hash(material_content(&view["item"]).as_bytes())});
        if let Some(legacy) = item
            .get("legacyTodoType")
            .filter(|v| !v.is_null() && *v != "")
        {
            material["legacyTodoType"] = legacy.clone();
        }
        materials.push(material);
    }
    for comment_id in comment_ids {
        let item = list(&state["management"], "items")
            .iter()
            .find(|item| {
                list(item, "comments")
                    .iter()
                    .any(|comment| comment["id"] == *comment_id)
            })
            .ok_or("核对评论不属于当前项目或不存在。")?;
        let comment = list(item, "comments")
            .iter()
            .find(|comment| comment["id"] == *comment_id)
            .unwrap();
        let mut material = json!({"id":item["id"],"kind":item["kind"],"title":item["title"],"revision":item["revision"],"body":comment["body"],"acceptance":"","issueType":item["issueType"],"commentId":comment_id,"author":comment["author"],"createdAt":comment["createdAt"],"hash":documents::hash(javascript_json(&json!([item["id"],comment]),false).as_bytes())});
        if let Some(legacy) = item
            .get("legacyTodoType")
            .filter(|v| !v.is_null() && *v != "")
        {
            material["legacyTodoType"] = legacy.clone();
        }
        materials.push(material);
    }
    Ok(materials)
}
pub fn assert_materials(state: &Value, materials: &[Value]) -> Result<(), String> {
    for material in materials {
        let current = if material
            .get("commentId")
            .is_some_and(|v| !v.is_null() && v != "")
        {
            capture_materials(state, &[], &[material["commentId"].clone()])?
        } else {
            capture_materials(state, &[material["id"].clone()], &[])?
        };
        if current[0]["hash"] != material["hash"] {
            return Err(format!(
                "工作项「{}」的核对材料已变化，请提交新版本。",
                string(material, "title")
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        fs,
        path::{Path, PathBuf},
        time::{SystemTime, UNIX_EPOCH},
    };

    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/itemtmp")
            .join(format!(
                "items-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        crate::paths::check_root(&path).unwrap();
        path
    }
    fn oracle(mode: &str) -> Value {
        crate::test_oracle::run("native/engine/tests/items-oracle.ts", mode, &fixture())
    }
    fn matches(result: Result<Value, String>, case: &Value) {
        if let Some(error) = case["error"].as_str() {
            assert_eq!(result.unwrap_err(), error, "{}", case["name"]);
        } else {
            assert_eq!(result.unwrap(), case["reply"], "{}", case["name"]);
        }
    }
    #[test]
    fn items_query_matches_typescript_filters_pagination_and_rejections() {
        for case in oracle("query").as_array().unwrap() {
            matches(query(&case["state"], &case["input"]), case);
        }
    }
    #[test]
    fn items_context_matches_typescript_primary_aliases_references_and_deleted_inheritance() {
        for case in oracle("context").as_array().unwrap() {
            matches(
                capture_context(&case["state"], &case["input"], case["name"] == "inherited"),
                case,
            );
        }
    }
    #[test]
    fn items_context_parser_matches_typescript_without_requiring_live_references() {
        for case in oracle("parse-context").as_array().unwrap() {
            matches(parse_context(&case["input"]), case);
        }
    }
    #[test]
    fn items_materials_match_typescript_body_legacy_type_and_comment_hashes() {
        for case in oracle("materials").as_array().unwrap() {
            matches(
                capture_materials(
                    &case["state"],
                    case["input"]["ids"].as_array().unwrap(),
                    case["input"]["comments"].as_array().unwrap(),
                )
                .map(Value::Array),
                case,
            );
        }
    }
    #[test]
    fn items_material_assertions_match_typescript_stale_body_comment_and_legacy_types() {
        for case in oracle("assert-materials").as_array().unwrap() {
            matches(
                assert_materials(&case["state"], case["input"].as_array().unwrap())
                    .map(|_| Value::Null),
                case,
            );
        }
    }
    #[test]
    fn items_legacy_names_match_typescript_receipt_and_event_provenance() {
        for case in oracle("legacy-names").as_array().unwrap() {
            assert_eq!(
                uses_legacy_document_name(&case["item"], &case["management"]),
                case["reply"] == true
            );
        }
    }
    #[test]
    fn items_details_match_typescript_links_backlinks_comments_deleted_and_pagination() {
        for case in oracle("detail").as_array().unwrap() {
            matches(
                detail(
                    &case["state"],
                    string(&case["input"], "id"),
                    &case["input"]["options"],
                ),
                case,
            );
        }
    }
    #[test]
    fn items_markdown_references_match_typescript_syntax_and_uri_boundaries() {
        for case in oracle("links").as_array().unwrap() {
            matches(
                detail(
                    &case["state"],
                    string(&case["input"], "id"),
                    &case["input"]["options"],
                ),
                case,
            );
        }
    }
    fn normalized(value: &Value) -> Value {
        match value {
            Value::Array(values) => Value::Array(values.iter().map(normalized).collect()),
            Value::Object(fields) => Value::Object(
                fields
                    .iter()
                    .map(|(key, value)| {
                        (
                            key.clone(),
                            if ["at", "createdAt", "updatedAt", "deletedAt"].contains(&key.as_str())
                            {
                                json!("timestamp")
                            } else {
                                normalized(value)
                            },
                        )
                    })
                    .collect(),
            ),
            Value::String(s) => {
                let mut result = s.clone();
                let mut start = 0;
                while let Some(index) = result.as_bytes()[start..].windows(36).position(|bytes| {
                    bytes.iter().enumerate().all(|(i, b)| {
                        if [8, 13, 18, 23].contains(&i) {
                            *b == b'-'
                        } else {
                            b.is_ascii_hexdigit()
                        }
                    })
                }) {
                    let offset = start + index;
                    result.replace_range(offset..offset + 36, "uuid");
                    start = offset + 4;
                }
                json!(result)
            }
            _ => value.clone(),
        }
    }
    #[test]
    fn items_mutations_match_typescript_tree_receipts_document_changes_and_rejections() {
        for case in oracle("mutation").as_array().unwrap() {
            let result = apply(
                &case["state"],
                &case["input"]["mutation"],
                &case["input"]["actor"],
                false,
            );
            if let Some(error) = case["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{}", case["name"]);
            } else {
                assert_eq!(
                    normalized(&result.unwrap()),
                    normalized(&case["reply"]),
                    "{}",
                    case["name"]
                );
            }
        }
    }
    #[test]
    fn items_observation_matches_typescript_discovery_external_edits_and_idempotence() {
        for case in oracle("observe").as_array().unwrap() {
            let result = observe(&case["state"]).map(|v| v.unwrap_or(Value::Null));
            if let Some(error) = case["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{}", case["name"]);
            } else {
                assert_eq!(
                    normalized(&result.unwrap()),
                    normalized(&case["reply"]),
                    "{}",
                    case["name"]
                );
            }
        }
    }
    #[test]
    fn items_observation_matches_typescript_missing_file_relink_warning_without_new_identity() {
        for case in oracle("observe-missing").as_array().unwrap() {
            matches(
                observe(&case["state"])
                    .map(|v| v.unwrap_or(Value::Null))
                    .map(|v| normalized(&v)),
                &json!({"name":case["name"],"reply":normalized(&case["reply"])}),
            );
        }
    }
    #[test]
    fn items_pending_document_transaction_surfaces_warning_and_defers_observation() {
        let expected = oracle("pending");
        assert_eq!(
            query(&expected["state"], &json!({})).unwrap(),
            expected["query"]
        );
        assert_eq!(observe(&expected["state"]).unwrap(), None);
    }
}
