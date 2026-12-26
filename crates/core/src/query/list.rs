use super::{Args, Context, Selection, Tool, View, hash, metadata};
use crate::Source;
use anyhow::{Context as _, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    path::Path,
};

// Only the original session order crosses a generation boundary. Resolve each
// ID against the current selection so forgotten or hidden records disappear.
#[derive(Default)]
pub(super) struct Orders(VecDeque<(String, Vec<String>)>);

impl Orders {
    fn remember(&mut self, order: String, items: &[&Source]) {
        if items.len() > 32_768 || self.0.iter().any(|(key, _)| key == &order) {
            return;
        }
        let mut size = items.len() + self.0.iter().map(|(_, ids)| ids.len()).sum::<usize>();
        while self.0.len() >= 64 || size > 131_072 {
            size -= self.0.pop_front().unwrap().1.len();
        }
        self.0
            .push_back((order, items.iter().map(|s| s.id.clone()).collect()));
    }

    fn recall(&mut self, order: &str) -> Option<&[String]> {
        let index = self.0.iter().position(|(key, _)| key == order)?;
        let entry = self.0.remove(index)?;
        self.0.push_back(entry);
        Some(&self.0.back()?.1)
    }
}

struct Page {
    scope: String,
    high: u32,
    order: Option<String>,
    start: usize,
    limit: usize,
}

fn tag(value: impl serde::Serialize) -> Result<String> {
    Ok(hash(&serde_json::to_vec(&value)?)[..24].to_owned())
}

impl Page {
    fn new(scope: String, high: u32, limit: usize, after: Option<&str>) -> Result<Self> {
        let mut p = Self {
            scope,
            high,
            order: None,
            start: 0,
            limit,
        };
        if let Some(cursor) = after {
            let mut parts = cursor.split('.');
            ensure!(
                parts.next() == Some(p.scope.as_str()),
                "cursor does not match the listing filters or scope, start a new listing"
            );
            p.high = parts
                .next()
                .and_then(|x| x.parse().ok())
                .context("invalid cursor")?;
            p.order = Some(parts.next().context("invalid cursor")?.to_owned());
            p.start = parts
                .next()
                .and_then(|x| x.parse().ok())
                .context("invalid cursor")?;
            ensure!(parts.next().is_none(), "invalid cursor");
        }
        Ok(p)
    }

    fn validate(&self, order: &str, size: usize) -> Result<()> {
        ensure!(
            self.order.as_deref().is_none_or(|old| old == order),
            "listing order expired, start a new listing"
        );
        ensure!(self.start <= size, "invalid cursor");
        Ok(())
    }

    fn next(&self, order: &str, end: usize) -> String {
        format!("{}.{}.{order}.{end}", self.scope, self.high)
    }

    fn counts(&self, group: &str, items: &[&Source]) -> Result<Value> {
        let mut counts = json!({"count":items.len()});
        if group != "folder" {
            let mut kinds = BTreeMap::new();
            for s in items {
                *kinds.entry(&s.kind).or_insert(0usize) += 1;
            }
            counts["by_kind"] = json!(kinds);
        }
        if group == "kind" {
            ensure!(self.order.is_none(), "kind totals have no continuation");
            return Ok(counts);
        }
        let mut folders = BTreeMap::new();
        for s in items {
            let parent = Path::new(&s.path)
                .parent()
                .unwrap_or(Path::new(""))
                .to_string_lossy();
            *folders.entry(parent).or_insert(0usize) += 1;
        }
        let order = tag(folders.keys().collect::<Vec<_>>())?;
        self.validate(&order, folders.len())?;
        let mut rows = serde_json::Map::new();
        let mut bytes = 0;
        for (path, count) in folders.iter().skip(self.start).take(self.limit) {
            bytes += serde_json::to_vec(&(path, count))?.len();
            if !rows.is_empty() && bytes > 12 * 1024 {
                break;
            }
            rows.insert(path.to_string(), (*count).into());
        }
        let end = self.start + rows.len();
        counts["total_folders"] = folders.len().into();
        counts["by_folder"] = rows.into();
        counts["truncated"] = (end < folders.len()).into();
        if end < folders.len() {
            counts["next"] = self.next(&order, end).into();
        }
        Ok(counts)
    }
}

impl View<'_> {
    pub(super) fn list(
        &mut self,
        ctx: &Context,
        tool: Tool,
        mut args: Args,
        sel: &Selection,
    ) -> Result<Value> {
        let session = tool.sessions();
        let limit = args.limit.take().unwrap_or(if session { 8 } else { 50 });
        let after = args.cursor.take();
        let fields = std::mem::take(&mut args.fields);
        args.max_excerpt_bytes = None;
        let scope = tag((tool, ctx, self.project(ctx), &args))?;
        let page = Page::new(
            scope,
            sel.slots.iter().copied().max().unwrap_or(0),
            limit,
            after.as_deref(),
        )?;
        let reader = &mut *self.reader;
        let mut items = sel
            .slots
            .iter()
            .map(|n| &reader.sources[n])
            .collect::<Vec<_>>();
        if session
            && let Some(order) = &page.order
            && let Some(ids) = reader.lists.recall(order)
        {
            page.validate(order, ids.len())?;
            let visible: HashMap<_, _> = items.iter().map(|s| (&s.id, *s)).collect();
            let mut rows = Vec::new();
            let mut result = json!({});
            let mut total = 0;
            for (i, id) in ids.iter().enumerate() {
                let Some(s) = visible.get(id) else { continue };
                total += 1;
                if i < page.start {
                    continue;
                }
                if rows.len() < limit {
                    rows.push(metadata(s));
                } else if result.get("next").is_none() {
                    result["next"] = page.next(order, i).into();
                }
            }
            result["sessions"] = rows.into();
            result["total"] = total.into();
            return Ok(result);
        }

        // A changed file gets a new slot but keeps its ID and old versions.
        if !session && items.iter().any(|s| s.slot > page.high) {
            let old = self
                .db
                .prepare("SELECT DISTINCT id FROM sources WHERE NOT active AND slot <= ?")?
                .query_map([page.high], |r| r.get::<_, String>(0))?
                .collect::<duckdb::Result<std::collections::HashSet<_>>>()?;
            items.retain(|s| s.slot <= page.high || old.contains(&s.id));
        } else {
            items.retain(|s| s.slot <= page.high);
        }
        if let Some(group) = args.count_by.as_deref() {
            return page.counts(group, &items);
        }
        if session {
            items.sort_unstable_by_key(|s| (std::cmp::Reverse(s.last_ms), &s.id));
        } else {
            items.sort_unstable_by_key(|s| (&s.title, &s.id));
        }
        let order = tag((&page.scope, items.iter().map(|s| &s.id).collect::<Vec<_>>()))?;
        page.validate(&order, items.len())?;
        let end = (page.start + limit).min(items.len());
        let rows = items[page.start..end]
            .iter()
            .map(|s| {
                let mut row = metadata(s);
                if !fields.is_empty() {
                    row.as_object_mut()
                        .unwrap()
                        .retain(|key, _| key == "doc" || fields.contains(key));
                }
                row
            })
            .collect::<Vec<_>>();
        let mut result = json!({"total":items.len()});
        result[if session { "sessions" } else { "documents" }] = rows.into();
        if end < items.len() {
            result["next"] = page.next(&order, end).into();
            if session {
                reader.lists.remember(order, &items);
            }
        }
        Ok(result)
    }
}
