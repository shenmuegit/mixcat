use chrono::Datelike;
use jiff::{
    civil::{DateTime, Time},
    tz::{AmbiguousOffset, TimeZone},
    Timestamp, ToSpan,
};
use serde_json::Value;

pub fn timestamp(at: &str) -> Result<i64, String> {
    let bytes = at.as_bytes();
    if bytes.len() < 20
        || ![4, 7, 10, 13, 16]
            .iter()
            .zip([b'-', b'-', b'T', b':', b':'])
            .all(|(i, c)| bytes[*i] == c)
        || !bytes[..19]
            .iter()
            .enumerate()
            .all(|(i, c)| [4, 7, 10, 13, 16].contains(&i) || c.is_ascii_digit())
        || &bytes[11..13] > b"23"
        || &bytes[14..16] > b"59"
        || &bytes[17..19] > b"59"
    {
        return Err("计划时刻无效。".into());
    }
    let mut suffix = 19;
    if bytes[suffix] == b'.' {
        suffix += 1;
        let start = suffix;
        while suffix < bytes.len() && bytes[suffix].is_ascii_digit() {
            suffix += 1;
        }
        if suffix == start {
            return Err("计划时刻无效。".into());
        }
    }
    let offset = &bytes[suffix..];
    if offset != b"Z"
        && !(offset.len() == 6
            && [b'+', b'-'].contains(&offset[0])
            && offset[3] == b':'
            && [1, 2, 4, 5].iter().all(|i| offset[*i].is_ascii_digit())
            && &offset[1..3] <= b"23"
            && &offset[4..6] <= b"59")
    {
        return Err("计划时刻无效。".into());
    }
    let value = chrono::DateTime::parse_from_rfc3339(at).map_err(|_| "计划时刻无效。")?;
    if value.with_timezone(&chrono::Utc).year() < 100 {
        return Err("计划时刻无效或早于支持的公元 100 年。".into());
    }
    Ok(value.timestamp_millis())
}
pub fn local_schedule_date(at: &str, zone: &str) -> Result<String, String> {
    let zone = TimeZone::get(zone).map_err(|_| "IANA 时区无效。")?;
    Ok(local_datetime(timestamp(at)?, &zone)?.date().to_string())
}

fn local_datetime(ms: i64, zone: &TimeZone) -> Result<DateTime, String> {
    if let Ok(clock) = Timestamp::from_millisecond(ms) {
        return Ok(zone.to_datetime(clock));
    }
    // Jiff reserves room for every legal UTC offset at its Timestamp limits.
    // The saved scheduler supports the whole civil year 9999, so resolve the
    // offset against that civil time when the instant exceeds Jiff's limit.
    let anchor = if ms > Timestamp::MAX.as_millisecond() {
        Timestamp::MAX
    } else {
        Timestamp::MIN
    };
    let mut pending = vec![zone.to_offset(anchor)];
    let mut visited = Vec::new();
    while let Some(offset) = pending.pop() {
        if visited.contains(&offset) {
            continue;
        }
        visited.push(offset);
        let utc = chrono::DateTime::from_timestamp_millis(ms).ok_or("计划时刻无效。")?;
        let local = utc
            .naive_utc()
            .checked_add_signed(chrono::Duration::seconds(i64::from(offset.seconds())))
            .ok_or("计划超出支持的日期范围。")?;
        let Ok(local) = local
            .format("%Y-%m-%dT%H:%M:%S")
            .to_string()
            .parse::<DateTime>()
        else {
            continue;
        };
        match zone.to_ambiguous_timestamp(local).offset() {
            AmbiguousOffset::Unambiguous { offset: actual } => {
                if actual == offset {
                    return Ok(local);
                }
                pending.push(actual);
            }
            AmbiguousOffset::Fold { before, after } => {
                if [before, after].contains(&offset) {
                    return Ok(local);
                }
                pending.extend([before, after]);
            }
            AmbiguousOffset::Gap { before, after } => pending.extend([before, after]),
        }
    }
    Err("计划超出支持的日期范围。".into())
}

pub fn previous_due_at(schedule: &Value, before: &str) -> Result<Option<String>, String> {
    adjacent(schedule, before, -1)
}

pub fn next_due_at(schedule: &Value, after: &str) -> Result<Option<String>, String> {
    adjacent(schedule, after, 1)
}

pub fn validate(schedule: &Value) -> Result<(), String> {
    parse(schedule).map(|_| ())
}

fn adjacent(schedule: &Value, after: &str, direction: i64) -> Result<Option<String>, String> {
    let parsed = parse(schedule)?;
    let clock = timestamp(after)?;
    let Some((zone, time, weekday)) = parsed else {
        return Ok(None);
    };
    let mut date = local_datetime(clock, &zone)?.date();
    while date.year() >= 100 {
        let weekday_matches =
            weekday.is_none_or(|day| day == date.weekday().to_sunday_zero_offset());
        if weekday_matches {
            let local = zone.to_ambiguous_timestamp(date.to_datetime(time));
            let offset = match local.offset() {
                AmbiguousOffset::Unambiguous { offset } => Some(offset),
                AmbiguousOffset::Fold { before, after } => Some(before.max(after)),
                AmbiguousOffset::Gap { .. } => None,
            };
            if let Some(offset) = offset {
                let local = date
                    .to_datetime(time)
                    .to_string()
                    .parse::<chrono::NaiveDateTime>()
                    .map_err(|_| "计划时刻无效。")?;
                let occurrence =
                    local.and_utc().timestamp_millis() - i64::from(offset.seconds()) * 1000;
                // Preserve the existing exclusion of historical second-offset occurrences.
                if occurrence % 60000 == 0
                    && ((direction == 1 && occurrence > clock)
                        || (direction == -1 && occurrence < clock))
                {
                    return Ok(Some(
                        chrono::DateTime::from_timestamp_millis(occurrence)
                            .ok_or("计划时刻无效。")?
                            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    ));
                }
            }
        }
        date = date
            .checked_add(direction.days())
            .map_err(|_| "计划超出支持的日期范围。")?;
    }
    Err("计划超出支持的日期范围。".into())
}

fn parse(schedule: &Value) -> Result<Option<(TimeZone, Time, Option<i8>)>, String> {
    let fields = schedule.as_object().ok_or("计划配置必须为对象。")?;
    if schedule["frequency"] == "manual" {
        if fields.len() != 1 {
            return Err("手动计划包含不支持的字段。".into());
        }
        return Ok(None);
    }
    let weekly = match schedule["frequency"].as_str() {
        Some("daily") => false,
        Some("weekly") => true,
        _ => return Err("计划频率无效。".into()),
    };
    let expected = if weekly { 5 } else { 4 };
    if fields.len() != expected
        || fields.keys().any(|key| {
            !["frequency", "enabled", "time", "timeZone"].contains(&key.as_str())
                && !(weekly && key == "weekday")
        })
    {
        return Err("计划配置字段无效。".into());
    }
    let enabled = schedule["enabled"]
        .as_bool()
        .ok_or("计划启用状态必须为布尔值。")?;
    let raw_time = schedule["time"]
        .as_str()
        .ok_or("计划时间无效。")?
        .as_bytes();
    if raw_time.len() != 5
        || raw_time[2] != b':'
        || ![0, 1, 3, 4].iter().all(|i| raw_time[*i].is_ascii_digit())
        || &raw_time[..2] > b"23"
        || &raw_time[3..] > b"59"
    {
        return Err("计划时间必须为 HH:mm。".into());
    }
    let time = schedule["time"]
        .as_str()
        .unwrap()
        .parse::<Time>()
        .map_err(|_| "计划时间无效。")?;
    let zone = schedule["timeZone"].as_str().ok_or("IANA 时区无效。")?;
    if zone.is_empty() || zone.encode_utf16().count() > 200 || zone.starts_with(['+', '-']) {
        return Err("IANA 时区无效。".into());
    }
    let zone = TimeZone::get(zone).map_err(|_| "IANA 时区无效。")?;
    let weekday = if weekly {
        let day = schedule["weekday"]
            .as_f64()
            .filter(|day| day.fract() == 0.0 && (0.0..=6.0).contains(day))
            .ok_or("星期必须为 0 至 6 的整数。")?;
        Some(day as i8)
    } else {
        None
    };
    Ok(enabled.then_some((zone, time, weekday)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        io::Write,
        path::Path,
        process::{Command, Stdio},
    };

    #[test]
    fn supported_schedule_queries_match_the_existing_typescript_implementation() {
        let mut cases = Vec::new();
        for zone in [
            "UTC",
            "Asia/Shanghai",
            "America/New_York",
            "Australia/Lord_Howe",
            "Asia/Kathmandu",
            "Pacific/Apia",
            "US/Eastern",
            "Etc/GMT+8",
        ] {
            for at in [
                "2026-03-08T05:00:00Z",
                "2026-11-01T05:45:00Z",
                "2026-12-31T23:59:00Z",
                "2028-02-28T23:59:00Z",
            ] {
                for frequency in ["daily", "weekly"] {
                    let mut schedule = json!({"frequency":frequency,"enabled":true,"time":"02:30","timeZone":zone});
                    if frequency == "weekly" {
                        schedule["weekday"] = json!(0.0);
                    }
                    for operation in ["next", "previous"] {
                        cases.push(json!({"operation":operation,"schedule":schedule,"at":at}));
                    }
                }
                cases.push(json!({"operation":"date","at":at,"zone":zone}));
            }
        }
        for at in [
            "0100-01-01T00:00:00Z",
            "1970-01-01T08:00:00.123456789012+08:00",
            "1969-12-31T23:59:59.9999Z",
            "9999-12-31T23:59:59Z",
        ] {
            cases.push(json!({"operation":"timestamp","at":at}));
        }
        let code = r#"import {readFileSync} from 'node:fs';
import {nextDueAt,previousDueAt,localScheduleDate,scheduleTimestamp} from './src/core/feed-scheduler.ts';
const cases=JSON.parse(readFileSync(0,'utf8'));
const result=cases.map(c=>{try{return {ok:true,value:c.operation==='next'?nextDueAt(c.schedule,c.at):c.operation==='previous'?previousDueAt(c.schedule,c.at):c.operation==='date'?localScheduleDate(c.at,c.zone):scheduleTimestamp(c.at)}}catch{return {ok:false}}});
process.stdout.write(JSON.stringify(result));"#;
        let mut child =
            Command::new(std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()))
                .args(["--import", "tsx", "--input-type=module", "-e", code])
                .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
                .env("TSX_DISABLE_CACHE", "1")
                .env("NODE_DISABLE_COMPILE_CACHE", "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(serde_json::to_string(&cases).unwrap().as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let expected: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
        for (case, want) in cases.iter().zip(expected) {
            let at = case["at"].as_str().unwrap();
            let actual = match case["operation"].as_str().unwrap() {
                "next" => next_due_at(&case["schedule"], at).map(|v| json!(v)),
                "previous" => previous_due_at(&case["schedule"], at).map(|v| json!(v)),
                "date" => local_schedule_date(at, case["zone"].as_str().unwrap()).map(|v| json!(v)),
                _ => timestamp(at).map(|v| json!(v)),
            };
            let actual = match actual {
                Ok(value) => json!({"ok":true,"value":value}),
                Err(_) => json!({"ok":false}),
            };
            assert_eq!(actual, want, "{case}");
        }
    }

    #[test]
    fn the_last_supported_date_remains_queryable() {
        let schedule = json!({"frequency":"daily","enabled":true,"time":"12:00","timeZone":"UTC"});
        assert_eq!(
            next_due_at(&schedule, "9999-12-31T00:00:00Z").unwrap(),
            Some("9999-12-31T12:00:00.000Z".into())
        );
        assert_eq!(
            previous_due_at(&schedule, "9999-12-31T23:59:59Z").unwrap(),
            Some("9999-12-31T12:00:00.000Z".into())
        );
    }

    #[test]
    fn invalid_configuration_is_rejected_even_when_the_schedule_is_disabled() {
        let base =
            json!({"frequency":"daily","enabled":true,"time":"09:00","timeZone":"Asia/Shanghai"});
        for (key, value) in [
            ("extra", json!(1)),
            ("frequency", json!("hourly")),
            ("enabled", json!(null)),
            ("time", json!("24:00")),
            ("time", json!("9:00")),
            ("time", json!("09:00:00")),
            ("timeZone", json!("Mars/Olympus")),
            ("timeZone", json!("+08:00")),
        ] {
            let mut schedule = base.clone();
            schedule[key] = value;
            assert!(
                next_due_at(&schedule, "2026-10-29T00:00:00Z").is_err(),
                "{schedule}"
            );
        }
        for weekday in [json!(-1), json!(7), json!(1.5), json!(null)] {
            let mut schedule = base.clone();
            schedule["frequency"] = json!("weekly");
            schedule["weekday"] = weekday;
            assert!(
                previous_due_at(&schedule, "2026-10-29T00:00:00Z").is_err(),
                "{schedule}"
            );
        }
        assert!(next_due_at(
            &json!({"frequency":"manual","enabled":false}),
            "2026-10-29T00:00:00Z"
        )
        .is_err());
        assert!(next_due_at(
            &json!({"frequency":"daily","enabled":false,"time":"24:00","timeZone":"UTC"}),
            "2026-10-29T00:00:00Z"
        )
        .is_err());
    }

    #[test]
    fn timestamps_and_date_bounds_match_the_existing_supported_range() {
        for at in [
            "0099-12-31T23:59:59Z",
            "2026-02-29T00:00:00Z",
            "2026-01-01 00:00:00Z",
            "2026-01-01t00:00:00z",
            "2026-01-01T00:00:60Z",
            "2026-01-01T00:00Z",
            "2026-01-01T00:00:00+0800",
            "2026-01-01T00:00:00Z[UTC]",
        ] {
            assert!(timestamp(at).is_err(), "{at}");
        }
        let schedule = json!({"frequency":"daily","enabled":true,"time":"00:00","timeZone":"UTC"});
        assert!(previous_due_at(&schedule, "0100-01-01T00:00:00Z").is_err());
        assert!(next_due_at(&schedule, "9999-12-31T00:00:00Z").is_err());
    }

    #[test]
    fn manual_and_disabled_schedules_do_not_produce_automatic_work() {
        for schedule in [
            json!({"frequency":"manual"}),
            json!({"frequency":"daily","enabled":false,"time":"09:00","timeZone":"Asia/Shanghai"}),
        ] {
            assert_eq!(
                next_due_at(&schedule, "2026-10-29T00:00:00Z").unwrap(),
                None
            );
            assert_eq!(
                previous_due_at(&schedule, "2026-10-29T00:00:00Z").unwrap(),
                None
            );
            assert!(next_due_at(&schedule, "invalid").is_err());
        }
    }

    #[test]
    fn instants_use_millisecond_precision_and_dates_use_the_saved_zone() {
        assert_eq!(timestamp("1970-01-01T08:00:00.1239+08:00").unwrap(), 123);
        assert_eq!(timestamp("1969-12-31T23:59:59.9999Z").unwrap(), -1);
        assert_eq!(
            local_schedule_date("2026-10-28T23:59:00Z", "Asia/Shanghai").unwrap(),
            "2026-10-29"
        );
        assert_eq!(
            local_schedule_date("0100-01-02T00:00:00Z", "UTC").unwrap(),
            "0100-01-02"
        );
    }

    #[test]
    fn previous_due_is_strictly_before_the_clock_with_the_same_dst_policy() {
        for (zone, time, at, want) in [
            (
                "Asia/Shanghai",
                "09:00",
                "2026-10-29T01:00:00Z",
                "2026-10-28T01:00:00.000Z",
            ),
            (
                "America/New_York",
                "02:30",
                "2026-03-09T06:30:00Z",
                "2026-03-07T07:30:00.000Z",
            ),
            (
                "America/New_York",
                "01:30",
                "2026-11-01T06:10:00Z",
                "2026-11-01T05:30:00.000Z",
            ),
            (
                "Pacific/Apia",
                "09:00",
                "2011-12-30T19:00:00Z",
                "2011-12-29T19:00:00.000Z",
            ),
            (
                "UTC",
                "00:00",
                "0100-01-02T00:00:00Z",
                "0100-01-01T00:00:00.000Z",
            ),
        ] {
            let schedule = json!({"frequency":"daily","enabled":true,"time":time,"timeZone":zone});
            assert_eq!(
                previous_due_at(&schedule, at).unwrap(),
                Some(want.into()),
                "{zone} at {at}"
            );
        }
    }

    #[test]
    fn nonexistent_local_times_are_skipped_and_repeated_times_use_only_the_first_copy() {
        for (zone, time, at, want) in [
            (
                "America/New_York",
                "02:30",
                "2026-03-08T05:00:00Z",
                "2026-03-09T06:30:00.000Z",
            ),
            (
                "America/New_York",
                "01:30",
                "2026-11-01T05:29:59.999Z",
                "2026-11-01T05:30:00.000Z",
            ),
            (
                "America/New_York",
                "01:30",
                "2026-11-01T05:45:00Z",
                "2026-11-02T06:30:00.000Z",
            ),
            (
                "America/New_York",
                "01:30",
                "2026-11-01T06:10:00Z",
                "2026-11-02T06:30:00.000Z",
            ),
            (
                "Australia/Lord_Howe",
                "02:15",
                "2026-10-03T14:00:00Z",
                "2026-10-04T15:15:00.000Z",
            ),
            (
                "Australia/Lord_Howe",
                "01:45",
                "2026-04-04T14:50:00Z",
                "2026-04-05T15:15:00.000Z",
            ),
            (
                "Pacific/Apia",
                "09:00",
                "2011-12-29T19:00:00Z",
                "2011-12-30T19:00:00.000Z",
            ),
        ] {
            let schedule = json!({"frequency":"daily","enabled":true,"time":time,"timeZone":zone});
            assert_eq!(
                next_due_at(&schedule, at).unwrap(),
                Some(want.into()),
                "{zone} at {at}"
            );
        }
    }

    #[test]
    fn weekly_due_follows_the_local_weekday() {
        let schedule = json!({"frequency":"weekly","enabled":true,"time":"09:00","timeZone":"Asia/Shanghai","weekday":1});
        assert_eq!(
            next_due_at(&schedule, "2026-10-29T00:59:00Z").unwrap(),
            Some("2026-11-02T01:00:00.000Z".into())
        );
    }

    #[test]
    fn daily_due_uses_the_saved_time_zone_and_is_strictly_after_the_clock() {
        let schedule =
            json!({"frequency":"daily","enabled":true,"time":"09:00","timeZone":"Asia/Shanghai"});
        assert_eq!(
            next_due_at(&schedule, "2026-10-29T00:59:00Z").unwrap(),
            Some("2026-10-29T01:00:00.000Z".into())
        );
        assert_eq!(
            next_due_at(&schedule, "2026-10-29T01:00:00Z").unwrap(),
            Some("2026-10-30T01:00:00.000Z".into())
        );
    }
}
