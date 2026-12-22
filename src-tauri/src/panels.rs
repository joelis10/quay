//! Turns cached issues and a panel filter into display rows.

use std::collections::HashMap;

use quay_core::filter::{ClientMatcher, Context, PanelFilter, Party};
use quay_core::{Millis, Space, Status, UserRef};
use quay_store::{IssueQuery, SpaceColourState, Store};
use serde::Serialize;
use specta::Type;

/// Colours for Spaces without one yet, picked by key so they stay stable.
/// Logo colour extraction replaces these later.
const FALLBACK_COLOURS: &[&str] = &[
    "#e4572e", "#2e7dbd", "#5f8a2a", "#b23a6f", "#d39012", "#0f7c86", "#7a3f8f", "#c2410c", "#2b59c3",
    "#8a6d3b",
];

/// Colours for every Space: its own colour when set, otherwise a fallback
/// picked from the key's hash. Fallbacks avoid colours already taken, so
/// two Spaces only share one when there are more Spaces than colours.
#[must_use]
pub fn colour_map(spaces: &[Space]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut taken: Vec<String> = spaces.iter().filter_map(|s| s.colour.clone()).collect();
    let mut keys: Vec<&Space> = spaces.iter().collect();
    keys.sort_by(|a, b| a.key.cmp(&b.key));
    for space in keys {
        let colour = match &space.colour {
            Some(c) => c.clone(),
            None => {
                let start = hash(&space.key) % FALLBACK_COLOURS.len();
                let free = (0..FALLBACK_COLOURS.len())
                    .map(|i| FALLBACK_COLOURS[(start + i) % FALLBACK_COLOURS.len()])
                    .find(|c| !taken.iter().any(|t| t.eq_ignore_ascii_case(c)));
                let c = free.unwrap_or(FALLBACK_COLOURS[start]).to_owned();
                taken.push(c.clone());
                c
            }
        };
        out.insert(space.key.clone(), colour);
    }
    out
}

/// Colour for a Space that isn't cached (yet).
#[must_use]
pub fn fallback_colour(key: &str) -> String {
    FALLBACK_COLOURS[hash(key) % FALLBACK_COLOURS.len()].to_owned()
}

/// FNV-1a, so colours don't change between runs or builds.
fn hash(key: &str) -> usize {
    let mut h: u32 = 0x811c_9dc5;
    for b in key.bytes() {
        h ^= u32::from(b);
        h = h.wrapping_mul(0x0100_0193);
    }
    usize::try_from(h).unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    pub author: UserRef,
    pub party: Party,
    pub at: Millis,
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PanelRow {
    pub id: String,
    pub key: String,
    pub summary: String,
    pub space_key: String,
    pub space_name: String,
    /// Hex colour for the client accent.
    pub colour: String,
    pub status: Status,
    pub assignee: Option<UserRef>,
    pub reporter: Option<UserRef>,
    pub last_reply: Option<Reply>,
    pub created: Millis,
    pub updated: Millis,
    /// Matched a Prioritise title rule: shown first, title in red.
    pub prioritised: bool,
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PanelRows {
    pub rows: Vec<PanelRow>,
    /// Matches before `limit` was applied.
    pub total: u32,
    /// When the panel's query last synced. `None` means not yet, so the
    /// interface shows a spinner instead of "nothing here".
    pub synced_at: Option<Millis>,
}

#[derive(Debug, thiserror::Error)]
pub enum PanelError {
    #[error(transparent)]
    Store(#[from] quay_store::StoreError),
    #[error(transparent)]
    Filter(#[from] quay_core::filter::FilterError),
}

/// Runs `filter` over the issues cached for `query`. Pure apart from reads.
pub fn rows(
    store: &Store,
    filter: &PanelFilter,
    query: &str,
    me: &str,
    client_domains: &[String],
    now: Millis,
    limit: usize,
) -> Result<PanelRows, PanelError> {
    let compiled = filter.compile()?;
    let synced_at = store.query_synced_at(query)?;
    let issues =
        store.list_issues(&IssueQuery { member_of: Some(query.to_owned()), ..IssueQuery::default() })?;
    let ids: Vec<String> = issues.iter().map(|i| i.id.clone()).collect();
    let replies = store.last_public_replies(&ids)?;
    let contexts: Vec<Context<'_>> = issues
        .iter()
        .map(|i| Context { last_public_reply: replies.get(&i.id).map(|r| (&r.author, r.at)) })
        .collect();
    let clients = ClientMatcher::new(client_domains);
    let hits = compiled.run(&issues, &contexts, me, &clients, now);
    let total = u32::try_from(hits.len()).unwrap_or(u32::MAX);

    let space_list = store.list_spaces()?;
    let colours = colour_map(&space_list);
    let spaces: HashMap<String, Space> = space_list.into_iter().map(|s| (s.key.clone(), s)).collect();
    let rows = hits
        .into_iter()
        .take(limit)
        .filter_map(|hit| {
            let issue = issues.get(hit.index)?;
            let space = spaces.get(&issue.space_key);
            let last_reply = replies.get(&issue.id).map(|r| Reply {
                party: clients.party(&r.author, me),
                author: r.author.clone(),
                at: r.at,
            });
            Some(PanelRow {
                id: issue.id.clone(),
                key: issue.key.clone(),
                summary: issue.summary.clone(),
                space_key: issue.space_key.clone(),
                space_name: space.map_or_else(|| issue.space_key.clone(), |s| s.name.clone()),
                colour: colours
                    .get(&issue.space_key)
                    .cloned()
                    .unwrap_or_else(|| fallback_colour(&issue.space_key)),
                status: issue.status.clone(),
                assignee: issue.assignee.clone(),
                reporter: issue.reporter.clone(),
                last_reply,
                created: issue.created,
                updated: issue.updated,
                prioritised: hit.prioritised,
            })
        })
        .collect();
    Ok(PanelRows { rows, total, synced_at })
}

/// Where a Space's colour came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ColourSource {
    /// Extracted from the Space's logo.
    Logo,
    /// The stable fallback because there is no usable logo colour.
    Automatic,
    /// Chosen by the user as an override.
    Custom,
}

fn source_for(state: Option<&SpaceColourState>) -> ColourSource {
    let Some(state) = state else { return ColourSource::Automatic };
    if state.override_colour.as_deref().is_some_and(|colour| !colour.is_empty()) {
        ColourSource::Custom
    } else if state.current_logo_colour().is_some() {
        ColourSource::Logo
    } else {
        ColourSource::Automatic
    }
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpaceSummary {
    pub space: Space,
    /// Effective hex colour: override, logo colour, or a stable fallback.
    pub colour: String,
    /// Where `colour` came from.
    pub source: ColourSource,
    /// Tickets for the sidebar count, or `None` before the first sync.
    pub count: Option<u32>,
}

/// Spaces with their sidebar counts, from the count query's members.
pub fn space_summaries(store: &Store, count_query: &str) -> quay_store::Result<Vec<SpaceSummary>> {
    let synced = store.query_synced_at(count_query)?.is_some();
    let mut counts: HashMap<String, u32> = HashMap::new();
    if synced {
        let members = store
            .list_issues(&IssueQuery { member_of: Some(count_query.to_owned()), ..IssueQuery::default() })?;
        for i in members {
            *counts.entry(i.space_key).or_default() += 1;
        }
    }
    let spaces = store.list_spaces()?;
    let colours = colour_map(&spaces);
    let states: HashMap<String, SpaceColourState> =
        store.list_space_colour_states()?.into_iter().map(|state| (state.key.clone(), state)).collect();
    Ok(spaces
        .into_iter()
        .map(|space| {
            let source = source_for(states.get(&space.key));
            SpaceSummary {
                colour: colours.get(&space.key).cloned().unwrap_or_else(|| fallback_colour(&space.key)),
                source,
                count: synced.then(|| counts.get(&space.key).copied().unwrap_or(0)),
                space,
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn space(key: &str, colour: Option<&str>) -> Space {
        Space {
            id: key.into(),
            key: key.into(),
            name: key.into(),
            avatar_url: None,
            colour: colour.map(Into::into),
            service_desk_id: None,
        }
    }

    #[test]
    fn colours_are_distinct_stable_and_respect_overrides() {
        let spaces: Vec<Space> = ["HAL", "BRT", "OKA", "MFC", "INT"].iter().map(|k| space(k, None)).collect();
        let a = colour_map(&spaces);
        let distinct: std::collections::HashSet<_> = a.values().collect();
        assert_eq!(distinct.len(), 5);
        let mut reversed = spaces.clone();
        reversed.reverse();
        assert_eq!(colour_map(&reversed), a);

        // A chosen colour is kept and no fallback reuses it.
        let mut with_override = spaces;
        let taken = a["BRT"].clone();
        with_override[0].colour = Some(taken.clone());
        let b = colour_map(&with_override);
        assert_eq!(b["HAL"], taken);
        assert_eq!(b.values().filter(|c| **c == taken).count(), 1);
    }

    #[test]
    fn space_summaries_report_colour_source() {
        let store = Store::open_in_memory().unwrap();
        let mut spaces: Vec<Space> = ["HAL", "BRT", "INT"].iter().map(|k| space(k, None)).collect();
        for space in &mut spaces {
            if space.key != "INT" {
                space.avatar_url = Some(format!("https://avatar.example/{}", space.key));
            }
        }
        store.upsert_spaces(&spaces).unwrap();
        // HAL has a logo colour, BRT is an override, INT has neither.
        store.set_space_logo_colour("HAL", "https://avatar.example/HAL", Some("#2e7dbd")).unwrap();
        store.set_space_colour("BRT", Some("#123456")).unwrap();
        let summaries = space_summaries(&store, "project = INT").unwrap();
        let by_key: HashMap<&str, (String, ColourSource)> =
            summaries.iter().map(|s| (s.space.key.as_str(), (s.colour.clone(), s.source))).collect();
        assert_eq!(by_key["HAL"], ("#2e7dbd".to_owned(), ColourSource::Logo));
        assert_eq!(by_key["BRT"], ("#123456".to_owned(), ColourSource::Custom));
        assert_eq!(by_key["INT"].1, ColourSource::Automatic);
    }
}
