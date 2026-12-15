use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{fs, path::Path};

fn id(item: &Value) -> Result<&str, String> {
    item["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少待办编号。".into())
}

fn save(db: &Connection, item: &Value) -> Result<(), String> {
    let title = item["title"].as_str().unwrap_or_default().trim();
    if title.is_empty() {
        return Err("请填写待办事项。".into());
    }
    if !matches!(item["status"].as_str(), Some("todo" | "doing" | "done"))
        || !(item["priority"].is_null()
            || matches!(item["priority"].as_str(), Some("P0" | "P1" | "P2")))
        || !(item["category"].is_null()
            || matches!(item["category"].as_str(), Some("工作" | "学习" | "日常")))
    {
        return Err("待办状态、优先级或分类无效。".into());
    }
    let date = item["dueDate"].as_str();
    if !item["dueDate"].is_null()
        && !date.is_some_and(|date| {
            date.len() == 10 && chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok()
        })
    {
        return Err("截止日期无效。".into());
    }
    db.execute(
        "INSERT INTO todos (id, title, status, due_date, priority, category)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, status=excluded.status,
         due_date=excluded.due_date, priority=excluded.priority, category=excluded.category",
        params![
            id(item)?,
            title,
            item["status"].as_str(),
            date,
            item["priority"].as_str(),
            item["category"].as_str()
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn list(db: &Connection) -> rusqlite::Result<Vec<Value>> {
    let mut stmt =
        db.prepare("SELECT id,title,status,due_date,priority,category FROM todos ORDER BY rowid")?;
    let rows = stmt.query_map([], |row| {
        Ok(json!({
            "id":row.get::<_, String>(0)?,
            "title":row.get::<_, String>(1)?,
            "status":row.get::<_, String>(2)?,
            "dueDate":row.get::<_, Option<String>>(3)?,
            "priority":row.get::<_, Option<String>>(4)?,
            "category":row.get::<_, Option<String>>(5)?,
        }))
    })?;
    rows.collect()
}

pub fn command(workbench: &Path, command: &Value) -> Result<Value, String> {
    crate::paths::check_root(workbench)?;
    if !workbench.is_dir() {
        return Err("工作台目录不可用。".into());
    }
    let directory = workbench.join(".mixcat/todos");
    crate::paths::check_path(&directory)?;
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    crate::paths::check_path(&directory)?;
    let path = directory.join("todos.sqlite");
    crate::files::database_paths(&path, false)?;
    let mut db = Connection::open(&path).map_err(|e| e.to_string())?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        due_date TEXT, priority TEXT, category TEXT
    )",
    )
    .map_err(|e| e.to_string())?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    match command["type"].as_str() {
        Some("get_personal_todos") => {}
        Some("save_personal_todo") => save(&tx, &command["item"])?,
        Some("delete_personal_todo") => {
            tx.execute("DELETE FROM todos WHERE id=?1", [id(command)?])
                .map_err(|e| e.to_string())?;
        }
        _ => return Err("不支持的待办命令。".into()),
    }
    let items = list(&tx).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({ "personalTodos": items }))
}
