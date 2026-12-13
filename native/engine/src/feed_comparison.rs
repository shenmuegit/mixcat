use chrono::{Datelike, Duration, NaiveDate, SecondsFormat};
use jiff::{tz::TimeZone, Timestamp};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashMap;

fn stored_time(value: &Value) -> Option<String> {
    let value = value.as_str()?;
    if !crate::feed_entries::datetime(value) {
        return None;
    }
    let value = chrono::DateTime::parse_from_rfc3339(value).ok()?;
    chrono::DateTime::from_timestamp_millis(value.timestamp_millis())
        .map(|value| value.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn local_day(at: &str, zone: &TimeZone) -> Result<String, String> {
    let at = chrono::DateTime::parse_from_rfc3339(at).map_err(|_| "统计时刻无效。")?;
    let timestamp =
        Timestamp::from_millisecond(at.timestamp_millis()).map_err(|_| "统计时刻超出支持范围。")?;
    Ok(zone.to_datetime(timestamp).date().to_string())
}

fn shift(date: &str, days: i64) -> Result<String, String> {
    let date = NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|_| "统计日期无效。")?;
    date.checked_add_signed(Duration::days(days))
        .map(|date| date.format("%Y-%m-%d").to_string())
        .ok_or_else(|| "统计日期超出支持范围。".into())
}

pub fn read(db: &Connection, now: &str, time_zone: &str) -> Result<Value, String> {
    if time_zone.is_empty()
        || time_zone.encode_utf16().count() > 200
        || time_zone.starts_with(['+', '-'])
    {
        return Err("IANA 时区无效。".into());
    }
    let zone = TimeZone::get(time_zone).map_err(|_| "IANA 时区无效。")?;
    let now_utc = stored_time(&json!(now)).ok_or("统计时刻无效。")?;
    let today = local_day(&now_utc, &zone)?;
    let weekday = NaiveDate::parse_from_str(&today, "%Y-%m-%d")
        .map_err(|_| "统计日期无效。")?
        .weekday()
        .num_days_from_monday();
    let monday = shift(&today, -i64::from(weekday))?;
    let previous_monday = shift(&monday, -7)?;
    let mut statement = db.prepare("SELECT json_extract(body,'$.createdAt') FROM feed_collections WHERE json_extract(body,'$.deletedAt') IS NULL").map_err(|error| error.to_string())?;
    let collections = statement
        .query_map([], |row| {
            Ok(row.get_ref(0)?.as_str().ok().map(str::to_owned))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let mut coverage_start: Option<String> = None;
    for created_at in collections.iter().flatten() {
        if let Some(at) = stored_time(&json!(created_at)) {
            let date = local_day(&at, &zone)?;
            if coverage_start.as_ref().is_none_or(|start| date < *start) {
                coverage_start = Some(date);
            }
        }
    }
    let mut statement = db.prepare(r#"WITH executions AS (
    SELECT r.id, json_extract(c.body, '$.name') AS collection_name,
      json_extract(r.body, '$.trigger') AS trigger, json_extract(r.body, '$.status') AS status,
      json_extract(r.body, '$.nativeStartedAt') AS native_started_at, json_extract(r.body, '$.startedAt') AS reserved_at,
      json_extract(r.body, '$.startConfirmedAt') AS start_confirmed_at, json_extract(r.body, '$.completedAt') AS completed_at
    FROM feed_runs r JOIN feed_collections c ON c.id = r.collection_id
    WHERE json_extract(c.body, '$.deletedAt') IS NULL
      AND (json_extract(r.body, '$.trigger') IN ('collect', 'schedule', 'catchup', 'research')
        OR (json_extract(r.body, '$.trigger') = 'message' AND EXISTS (
          SELECT 1 FROM feed_receipts result
          WHERE result.key >= json_array(r.collection_id, r.id, '') AND result.key < json_array(r.collection_id, r.id)
            AND json_extract(result.response, '$.outcome') IN ('new', 'duplicate', 'suppressed_deleted')
        )))
      AND json_extract(r.body, '$.status') NOT IN ('queued', 'waiting_account', 'cancelled', 'steered')
      AND json_type(r.body, '$.turnId') = 'text' AND length(trim(json_extract(r.body, '$.turnId'))) > 0
      AND coalesce(json_extract(r.body, '$.dispatchState'), 'acknowledged') = 'acknowledged'
  ) SELECT json_object('id',id,'collectionName',collection_name,'trigger',trigger,'status',status,'nativeStartedAt',native_started_at,
      'reservedAt',reserved_at,'startConfirmedAt',start_confirmed_at,'completedAt',completed_at)
    FROM executions
    WHERE julianday(native_started_at) BETWEEN julianday(?1) AND julianday(?2)
      OR (julianday(native_started_at) IS NULL
        AND coalesce(julianday(reserved_at), julianday(?2)) <= julianday(?2)
        AND coalesce(julianday(start_confirmed_at), julianday(completed_at), julianday(?2)) >= julianday(?1))
    ORDER BY julianday(coalesce(native_started_at, reserved_at)) DESC, id"#).map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(
            rusqlite::params![shift(&previous_monday, -1)?, now_utc],
            |row| row.get::<_, String>(0),
        )
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let mut runs_by_date = HashMap::<String, Vec<Value>>::new();
    let mut unknown = 0;
    for row in rows {
        let row: Value = serde_json::from_str(&row).map_err(|error| error.to_string())?;
        let at = stored_time(&row["nativeStartedAt"]);
        let date = if let Some(at) = &at {
            if at > &now_utc {
                continue;
            }
            local_day(at, &zone)?
        } else {
            let reserved = stored_time(&row["reservedAt"]);
            let confirmed =
                stored_time(&row["startConfirmedAt"]).or_else(|| stored_time(&row["completedAt"]));
            let first = reserved
                .as_ref()
                .map(|at| local_day(at, &zone))
                .transpose()?;
            let last = confirmed
                .as_ref()
                .map(|at| local_day(at, &zone))
                .transpose()?;
            if reserved.as_ref().is_some_and(|at| at > &now_utc)
                || last.as_ref().is_some_and(|date| date < &previous_monday)
            {
                continue;
            }
            if reserved.is_none()
                || confirmed.is_none()
                || reserved > confirmed
                || first.is_none()
                || first != last
            {
                unknown += 1;
                continue;
            }
            first.unwrap()
        };
        if date < previous_monday || date > today {
            continue;
        }
        let name = row["collectionName"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| crate::store::javascript_json(&row["collectionName"], false));
        runs_by_date.entry(date).or_default().push(json!({"id":row["id"],"collectionName":name,"startedAt":at,"trigger":row["trigger"],"status":row["status"]}));
    }
    let week = |start: &str| -> Result<Value, String> {
        let mut total: Option<usize> = None;
        let mut days = Vec::new();
        for offset in 0..7 {
            let date = shift(start, offset)?;
            let runs = runs_by_date.get(&date).cloned().unwrap_or_default();
            let (state, count) = if date > today {
                ("future", None)
            } else if runs.is_empty() && coverage_start.as_ref().is_none_or(|start| date < *start) {
                ("missing", None)
            } else {
                total = Some(total.unwrap_or(0) + runs.len());
                ("known", Some(runs.len()))
            };
            days.push(json!({"date":date,"state":state,"count":count,"runs":runs}));
        }
        Ok(json!({"start":start,"end":days[6]["date"],"total":total,"days":days}))
    };
    let (generation, revision) = db
        .query_row(
            "SELECT generation,revision FROM feed_meta WHERE id=1",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .map_err(|error| error.to_string())?;
    Ok(
        json!({"generation":generation,"revision":revision,"timeZone":time_zone,"today":today,"collectionCount":collections.len(),"unknownStartCount":unknown,"weeks":[week(&monday)?,week(&previous_monday)?]}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comparison_matches_typescript_calendar_days_legacy_uncertainty_and_retired_results() {
        let (root, fixture) = crate::feed_entries::tests::oracle("comparison");
        let store = crate::feed_store::FeedStore::open(&root).unwrap();
        let before = store.db().total_changes();
        for case in fixture["cases"].as_array().unwrap() {
            let result = read(
                store.db(),
                case["now"].as_str().unwrap(),
                case["command"]["timeZone"].as_str().unwrap(),
            );
            if case.get("error").is_some() {
                assert!(result.is_err());
            } else {
                assert_eq!(result.unwrap(), case["reply"], "{}", case["command"]);
            }
        }
        assert_eq!(store.db().total_changes(), before);
    }
}
