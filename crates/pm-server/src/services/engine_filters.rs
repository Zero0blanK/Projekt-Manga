//! Shared filter mapping between ProMa-Engines (Aniyomi / Mihon), Suwayomi GraphQL, and
//! ProjektManga's `MangaFilter[]` / `FilterValues` UI contract.

use serde_json::{json, Map, Value};

pub const SUWAYOMI_FILTERS_QUERY: &str = r#"query ($id: LongString!) {
  source(id: $id) {
    filters {
      __typename
      ... on HeaderFilter { name }
      ... on SeparatorFilter { name }
      ... on SelectFilter { name values selectDefault: default }
      ... on TextFilter { name textDefault: default }
      ... on CheckBoxFilter { name checkDefault: default }
      ... on TriStateFilter { name triDefault: default }
      ... on SortFilter { name values sortDefault: default { index ascending } }
      ... on GroupFilter {
        name
        filters {
          __typename
          ... on HeaderFilter { name }
          ... on SeparatorFilter { name }
          ... on SelectFilter { name values selectDefault: default }
          ... on TextFilter { name textDefault: default }
          ... on CheckBoxFilter { name checkDefault: default }
          ... on TriStateFilter { name triDefault: default }
          ... on SortFilter { name values sortDefault: default { index ascending } }
        }
      }
    }
  }
}"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriState {
    Ignore,
    Include,
    Exclude,
}

impl TriState {
    fn as_wire(self) -> &'static str {
        match self {
            TriState::Ignore => "IGNORE",
            TriState::Include => "INCLUDE",
            TriState::Exclude => "EXCLUDE",
        }
    }

    fn from_value(v: Option<&Value>) -> Self {
        let Some(v) = v else {
            return TriState::Ignore;
        };
        if let Some(n) = v.as_i64() {
            return match n {
                1 => TriState::Include,
                2 => TriState::Exclude,
                _ => TriState::Ignore,
            };
        }
        if let Some(s) = v.as_str() {
            return match s.trim().to_ascii_uppercase().as_str() {
                "INCLUDE" | "1" => TriState::Include,
                "EXCLUDE" | "2" => TriState::Exclude,
                _ => TriState::Ignore,
            };
        }
        TriState::Ignore
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawFilter {
    Header { name: String },
    Separator { name: String },
    Select { name: String, values: Vec<String>, default: usize },
    Text { name: String, default: String },
    CheckBox { name: String, default: bool },
    TriState { name: String, default: TriState },
    Sort { name: String, values: Vec<String>, default: Option<(usize, bool)> },
    Group { name: String, filters: Vec<RawFilter> },
}

fn string_list(v: Option<&Value>) -> Vec<String> {
    v.and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .map(|item| {
                    item.as_str()
                        .map(ToString::to_string)
                        .unwrap_or_else(|| item.to_string())
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_sort_default(v: Option<&Value>) -> Option<(usize, bool)> {
    let obj = v?.as_object()?;
    let index = obj.get("index")?.as_u64()? as usize;
    let ascending = obj.get("ascending").and_then(|b| b.as_bool()).unwrap_or(false);
    Some((index, ascending))
}

fn parse_one(v: &Value) -> Option<RawFilter> {
    let obj = v.as_object()?;
    let kind = obj
        .get("type")
        .or_else(|| obj.get("__typename"))
        .and_then(|x| x.as_str())?;
    let name = obj
        .get("name")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();

    match kind {
        "header" | "HeaderFilter" => Some(RawFilter::Header { name }),
        "separator" | "SeparatorFilter" => Some(RawFilter::Separator { name }),
        "select" | "SelectFilter" => {
            let values = string_list(obj.get("values"));
            let default = obj
                .get("selectDefault")
                .or_else(|| obj.get("default"))
                .and_then(|x| x.as_u64())
                .unwrap_or(0) as usize;
            Some(RawFilter::Select { name, values, default })
        }
        "text" | "TextFilter" => {
            let default = obj
                .get("textDefault")
                .or_else(|| obj.get("default"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            Some(RawFilter::Text { name, default })
        }
        "checkbox" | "CheckBoxFilter" => {
            let default = obj
                .get("checkDefault")
                .or_else(|| obj.get("default"))
                .and_then(|x| x.as_bool())
                .unwrap_or(false);
            Some(RawFilter::CheckBox { name, default })
        }
        "tristate" | "TriStateFilter" => {
            let default = TriState::from_value(
                obj.get("triDefault").or_else(|| obj.get("default")),
            );
            Some(RawFilter::TriState { name, default })
        }
        "sort" | "SortFilter" => {
            let values = string_list(obj.get("values"));
            let default = parse_sort_default(
                obj.get("sortDefault").or_else(|| obj.get("default")),
            );
            Some(RawFilter::Sort { name, values, default })
        }
        "group" | "GroupFilter" => {
            let children = obj
                .get("filters")
                .and_then(|x| x.as_array())
                .map(|arr| arr.iter().filter_map(parse_one).collect())
                .unwrap_or_default();
            Some(RawFilter::Group { name, filters: children })
        }
        _ => None,
    }
}

pub fn parse_raw_filters(raw: &Value) -> Vec<RawFilter> {
    raw.as_array()
        .map(|arr| arr.iter().filter_map(parse_one).collect())
        .unwrap_or_default()
}

fn group_pill_kind(children: &[RawFilter]) -> Option<&'static str> {
    if children.iter().any(|c| matches!(c, RawFilter::TriState { .. })) {
        Some("tri-state")
    } else if children.iter().any(|c| matches!(c, RawFilter::CheckBox { .. })) {
        Some("multi")
    } else {
        None
    }
}

fn push_scalar_filter(out: &mut Vec<Value>, filter: &RawFilter, field_key: String, label: String) {
    match filter {
        RawFilter::Select { values, .. } => {
            let options: Vec<Value> = values
                .iter()
                .enumerate()
                .map(|(idx, val)| json!({ "label": val, "value": idx.to_string() }))
                .collect();
            out.push(json!({
                "label": label,
                "value": field_key,
                "type": "select",
                "options": options,
            }));
        }
        RawFilter::Text { .. } => {
            out.push(json!({
                "label": label,
                "value": field_key,
                "type": "input",
            }));
        }
        RawFilter::CheckBox { .. } => {
            out.push(json!({
                "label": label,
                "value": field_key,
                "type": "checkbox",
                "options": [{ "label": label, "value": "0" }],
            }));
        }
        RawFilter::TriState { .. } => {
            out.push(json!({
                "label": label,
                "value": field_key,
                "type": "tri-state",
                "options": [{ "label": label, "value": "0" }],
            }));
        }
        RawFilter::Sort { values, .. } => {
            let mut options = Vec::with_capacity(values.len() * 2);
            for (idx, val) in values.iter().enumerate() {
                options.push(json!({ "label": format!("{val} ↓"), "value": format!("{idx}:desc") }));
                options.push(json!({ "label": format!("{val} ↑"), "value": format!("{idx}:asc") }));
            }
            out.push(json!({
                "label": label,
                "value": field_key,
                "type": "select",
                "options": options,
            }));
        }
        RawFilter::Header { .. } | RawFilter::Separator { .. } | RawFilter::Group { .. } => {}
    }
}

/// Converts raw Aniyomi / Mihon / Suwayomi filters into ProjektManga's `MangaFilter[]` contract.
pub fn to_manga_filters(filters: &[RawFilter]) -> Vec<Value> {
    let mut out = Vec::new();
    for (position, filter) in filters.iter().enumerate() {
        let name = match filter {
            RawFilter::Header { name }
            | RawFilter::Separator { name }
            | RawFilter::Select { name, .. }
            | RawFilter::Text { name, .. }
            | RawFilter::CheckBox { name, .. }
            | RawFilter::TriState { name, .. }
            | RawFilter::Sort { name, .. }
            | RawFilter::Group { name, .. } => name.as_str(),
        };
        let label = if name.is_empty() {
            format!("Filter {}", position + 1)
        } else {
            name.to_string()
        };

        match filter {
            RawFilter::Header { .. } | RawFilter::Separator { .. } => {}
            RawFilter::Group { filters: children, .. } => {
                if let Some(kind) = group_pill_kind(children) {
                    let options: Vec<Value> = children
                        .iter()
                        .enumerate()
                        .filter_map(|(idx, child)| match child {
                            RawFilter::CheckBox { name: cname, .. }
                            | RawFilter::TriState { name: cname, .. } => {
                                let clabel = if cname.is_empty() {
                                    format!("Option {}", idx + 1)
                                } else {
                                    cname.clone()
                                };
                                Some(json!({ "label": clabel, "value": idx.to_string() }))
                            }
                            _ => None,
                        })
                        .collect();
                    out.push(json!({
                        "label": label,
                        "value": format!("f{position}"),
                        "type": kind,
                        "options": options,
                    }));
                }
                // Also expose nested select/text/sort controls inside a GroupFilter so
                // extensions that group dropdowns/inputs never lose those filters.
                for (child_idx, child) in children.iter().enumerate() {
                    let child_name = match child {
                        RawFilter::Select { name, .. }
                        | RawFilter::Text { name, .. }
                        | RawFilter::Sort { name, .. } => name.as_str(),
                        _ => continue,
                    };
                    let child_label = match (name.is_empty(), child_name.is_empty()) {
                        (true, true) => format!("Option {}", child_idx + 1),
                        (true, false) => child_name.to_string(),
                        (false, true) => format!("{label} · Option {}", child_idx + 1),
                        (false, false) => format!("{label} · {child_name}"),
                    };
                    push_scalar_filter(
                        &mut out,
                        child,
                        format!("f{position}.{child_idx}"),
                        child_label,
                    );
                }
            }
            _ => push_scalar_filter(&mut out, filter, format!("f{position}"), label),
        }
    }
    out
}

pub fn has_active_filters(values: Option<&Value>) -> bool {
    let Some(map) = values.and_then(|v| v.as_object()) else {
        return false;
    };
    map.values().any(|v| match v {
        Value::Null => false,
        Value::String(s) => !s.is_empty(),
        Value::Bool(b) => *b,
        Value::Number(_) => true,
        Value::Array(arr) => !arr.is_empty(),
        Value::Object(obj) => {
            let inc = obj.get("include").and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0);
            let exc = obj.get("exclude").and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0);
            inc > 0 || exc > 0
        }
    })
}

fn as_strings(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(ToString::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn tri_selection(v: &Value) -> (Vec<String>, Vec<String>) {
    if let Some(obj) = v.as_object() {
        let include = obj.get("include").map(as_strings).unwrap_or_default();
        let exclude = obj.get("exclude").map(as_strings).unwrap_or_default();
        (include, exclude)
    } else {
        (as_strings(v), Vec::new())
    }
}

fn desired_tri(id: &str, include: &[String], exclude: &[String]) -> TriState {
    if exclude.iter().any(|x| x == id) {
        TriState::Exclude
    } else if include.iter().any(|x| x == id) {
        TriState::Include
    } else {
        TriState::Ignore
    }
}

fn parse_select_index(v: &Value) -> Option<usize> {
    if let Some(n) = v.as_u64() {
        return Some(n as usize);
    }
    v.as_str()?.trim().parse::<usize>().ok()
}

fn parse_sort_value(v: &Value) -> Option<(usize, bool)> {
    let s = v.as_str()?;
    let (idx_str, dir) = s.split_once(':')?;
    let idx = idx_str.parse::<usize>().ok()?;
    let asc = match dir {
        "asc" => true,
        "desc" => false,
        _ => return None,
    };
    Some((idx, asc))
}

fn scalar_change(position: usize, filter: &RawFilter, value: &Value) -> Option<Value> {
    match filter {
        RawFilter::Select { values, default, .. } => {
            let idx = parse_select_index(value)?;
            if idx < values.len() && idx != *default {
                Some(json!({ "position": position, "selectState": idx }))
            } else {
                None
            }
        }
        RawFilter::Text { default, .. } => {
            let text = value.as_str()?;
            if text != default {
                let clamped: String = text.chars().take(500).collect();
                Some(json!({ "position": position, "textState": clamped }))
            } else {
                None
            }
        }
        RawFilter::CheckBox { default, .. } => {
            let checked = value.as_bool().unwrap_or(false)
                || value.as_str() == Some("0")
                || value.as_str() == Some("true")
                || as_strings(value).iter().any(|x| x == "0");
            if checked != *default {
                Some(json!({ "position": position, "checkBoxState": checked }))
            } else {
                None
            }
        }
        RawFilter::TriState { default, .. } => {
            let (inc, exc) = tri_selection(value);
            let state = desired_tri("0", &inc, &exc);
            if state != *default {
                Some(json!({ "position": position, "triState": state.as_wire() }))
            } else {
                None
            }
        }
        RawFilter::Sort { values, default, .. } => {
            let (idx, asc) = parse_sort_value(value)?;
            if idx >= values.len() {
                return None;
            }
            if *default == Some((idx, asc)) {
                return None;
            }
            Some(json!({
                "position": position,
                "sortState": { "index": idx, "ascending": asc },
            }))
        }
        RawFilter::Header { .. } | RawFilter::Separator { .. } | RawFilter::Group { .. } => None,
    }
}

/// Converts ProjektManga `FilterValues` back into positional change records understood by
/// ProMa-Engines (`FilterChangeDto[]`) and Suwayomi GraphQL (`FilterChangeInput[]`).
pub fn to_filter_changes(filters: &[RawFilter], values: &Value) -> Vec<Value> {
    let Some(map): Option<&Map<String, Value>> = values.as_object() else {
        return Vec::new();
    };
    let mut changes = Vec::new();
    for (position, filter) in filters.iter().enumerate() {
        match filter {
            RawFilter::Group { filters: children, .. } => {
                if let Some(kind) = group_pill_kind(children) {
                    if let Some(value) = map.get(&format!("f{position}")) {
                        let (inc, exc) = if kind == "multi" {
                            (as_strings(value), Vec::new())
                        } else {
                            tri_selection(value)
                        };
                        for (child_idx, child) in children.iter().enumerate() {
                            let id = child_idx.to_string();
                            let state = desired_tri(&id, &inc, &exc);
                            match child {
                                RawFilter::CheckBox { default, .. } => {
                                    let checked = state == TriState::Include;
                                    if checked != *default {
                                        changes.push(json!({
                                            "position": position,
                                            "groupChange": {
                                                "position": child_idx,
                                                "checkBoxState": checked,
                                            },
                                        }));
                                    }
                                }
                                RawFilter::TriState { default, .. } => {
                                    if state != *default {
                                        changes.push(json!({
                                            "position": position,
                                            "groupChange": {
                                                "position": child_idx,
                                                "triState": state.as_wire(),
                                            },
                                        }));
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
                for (child_idx, child) in children.iter().enumerate() {
                    if !matches!(
                        child,
                        RawFilter::Select { .. } | RawFilter::Text { .. } | RawFilter::Sort { .. }
                    ) {
                        continue;
                    }
                    if let Some(value) = map.get(&format!("f{position}.{child_idx}")) {
                        if let Some(inner) = scalar_change(child_idx, child, value) {
                            changes.push(json!({
                                "position": position,
                                "groupChange": inner,
                            }));
                        }
                    }
                }
            }
            _ => {
                if let Some(value) = map.get(&format!("f{position}")) {
                    if let Some(change) = scalar_change(position, filter, value) {
                        changes.push(change);
                    }
                }
            }
        }
    }
    changes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_proma_engine_filters_and_builds_minimal_changes() {
        let raw = json!([
            { "type": "header", "name": "Ignored Header" },
            { "type": "select", "name": "Status", "values": ["All", "Ongoing", "Completed"], "default": 0 },
            { "type": "text", "name": "Author", "default": "" },
            { "type": "checkbox", "name": "Completed only", "default": false },
            { "type": "sort", "name": "Order", "values": ["Relevance", "Newest"], "default": { "index": 0, "ascending": false } },
            {
                "type": "group",
                "name": "Genres",
                "filters": [
                    { "type": "tristate", "name": "Action", "default": "IGNORE" },
                    { "type": "tristate", "name": "Horror", "default": "IGNORE" }
                ]
            }
        ]);

        let parsed = parse_raw_filters(&raw);
        let ui = to_manga_filters(&parsed);
        assert_eq!(ui.len(), 5);
        assert_eq!(ui[0]["value"], "f1");
        assert_eq!(ui[0]["type"], "select");
        assert_eq!(ui[1]["value"], "f2");
        assert_eq!(ui[1]["type"], "input");
        assert_eq!(ui[2]["value"], "f3");
        assert_eq!(ui[2]["type"], "checkbox");
        assert_eq!(ui[3]["value"], "f4");
        assert_eq!(ui[3]["type"], "select");
        assert_eq!(ui[4]["value"], "f5");
        assert_eq!(ui[4]["type"], "tri-state");

        let changes = to_filter_changes(
            &parsed,
            &json!({
                "f1": "2",
                "f2": "Oda",
                "f3": ["0"],
                "f4": "1:asc",
                "f5": { "include": ["0"], "exclude": ["1"] }
            }),
        );
        assert_eq!(
            changes,
            vec![
                json!({ "position": 1, "selectState": 2 }),
                json!({ "position": 2, "textState": "Oda" }),
                json!({ "position": 3, "checkBoxState": true }),
                json!({ "position": 4, "sortState": { "index": 1, "ascending": true } }),
                json!({ "position": 5, "groupChange": { "position": 0, "triState": "INCLUDE" } }),
                json!({ "position": 5, "groupChange": { "position": 1, "triState": "EXCLUDE" } }),
            ]
        );
    }

    #[test]
    fn maps_suwayomi_graphql_filters_and_nested_group_selects() {
        let raw = json!([
            { "__typename": "SeparatorFilter", "name": "" },
            {
                "__typename": "GroupFilter",
                "name": "Advanced",
                "filters": [
                    { "__typename": "SelectFilter", "name": "Type", "values": ["All", "Manga", "Manhwa"], "selectDefault": 0 },
                    { "__typename": "CheckBoxFilter", "name": "Colored", "checkDefault": false }
                ]
            }
        ]);

        let parsed = parse_raw_filters(&raw);
        let ui = to_manga_filters(&parsed);
        assert_eq!(ui.len(), 2);
        assert_eq!(ui[0]["value"], "f1");
        assert_eq!(ui[0]["type"], "multi");
        assert_eq!(ui[1]["value"], "f1.0");
        assert_eq!(ui[1]["label"], "Advanced · Type");
        assert_eq!(ui[1]["type"], "select");

        let changes = to_filter_changes(
            &parsed,
            &json!({
                "f1": ["1"],
                "f1.0": "2"
            }),
        );
        assert_eq!(
            changes,
            vec![
                json!({ "position": 1, "groupChange": { "position": 1, "checkBoxState": true } }),
                json!({ "position": 1, "groupChange": { "position": 0, "selectState": 2 } }),
            ]
        );
    }

    #[test]
    fn elides_defaults_and_ignores_out_of_bounds_values() {
        let raw = json!([
            { "type": "select", "name": "Status", "values": ["All", "Ongoing"], "default": 0 },
            { "type": "sort", "name": "Sort", "values": ["Popular"], "default": { "index": 0, "ascending": false } },
            { "type": "text", "name": "Query", "default": "" }
        ]);
        let parsed = parse_raw_filters(&raw);
        let changes = to_filter_changes(
            &parsed,
            &json!({
                "f0": "0",
                "f1": "0:desc",
                "f2": ""
            }),
        );
        assert!(changes.is_empty());

        let oob = to_filter_changes(&parsed, &json!({ "f0": "99", "f1": "5:asc" }));
        assert!(oob.is_empty());

        let long_text = "a".repeat(800);
        let clamped = to_filter_changes(&parsed, &json!({ "f2": long_text }));
        assert_eq!(clamped[0]["textState"].as_str().unwrap().len(), 500);
    }
}
