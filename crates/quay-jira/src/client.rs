//! HTTP client for Jira Cloud REST v3 and the Service Management API.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::{Duration, Instant};

use base64::Engine;
use quay_core::actions::{CustomUserField, NamedChoice};
use quay_core::{Attachment, ChangelogEntry, Comment, Issue, Priority, Space, Status, UserRef};
use reqwest::header::{
    ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue, LOCATION, RETRY_AFTER, USER_AGENT,
};
use reqwest::{Method, StatusCode};
use secrecy::{ExposeSecret, SecretString};
use std::fmt;

use serde::de::{DeserializeOwned, Deserializer, MapAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use url::Url;

use crate::error::{JiraError, Result};
use crate::limiter::Limiter;
use crate::map::ServiceDeskFieldIds;
use crate::media::{is_uuid, sniff_image, validate_upload_image};
use crate::raw::{
    ChangelogPage, CommentPage, CountResponse, ErrorBody, ProjectPage, RawProjectStatuses, RawStatus,
    RawUser, SearchPage, ServiceDeskPage,
};
use crate::{map, time};

/// Fields requested for every issue. The Service Management request type
/// is added per site, because its custom field id differs between sites.
pub const ISSUE_FIELDS: &[&str] = &[
    "summary",
    "status",
    "priority",
    "assignee",
    "reporter",
    "labels",
    "resolution",
    "components",
    "fixVersions",
    "duedate",
    "description",
    "created",
    "updated",
    "project",
    "issuetype",
];

/// Schema id of Service Management's "Customer Request Type" field.
const REQUEST_TYPE_SCHEMA: &str = "com.atlassian.servicedesk:vp-origin";

/// Schema id of Service Management's "Organizations" field on issues.
/// The field id differs per site, so it is found through `GET /rest/api/3/field`
/// (like the request type) rather than hard-coded.
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/#api-rest-api-3-field-get>
const ORGANIZATIONS_SCHEMA: &str = "com.atlassian.servicedesk:sd-customer-organizations";

/// Schema id of Service Management's "Request participants" field: an array
/// of user objects (`accountId`, `displayName`). Found per site through
/// `GET /rest/api/3/field`; the field id differs between sites.
/// <https://community.developer.atlassian.com/t/rest-api-to-get-customer-request-issue-by-account-id-participant/65290>
const REQUEST_PARTICIPANTS_SCHEMA: &str = "com.atlassian.servicedesk:sd-request-participants";

/// Schema id of Service Management's "Approvers" field: an array of user
/// objects. Found per site through `GET /rest/api/3/field`.
const APPROVERS_SCHEMA: &str = "com.atlassian.servicedesk:sd-approvers";

/// Custom field types whose user-list field named "Approvers" is a site's
/// Approvers field when it has no `sd-approvers` schema field. Jira Cloud's
/// multi-user picker is `customfieldtypes:multiuserpicker`; `people` is a
/// single-user picker on Jira Cloud and a multi-user picker on some sites,
/// so the `array`/`user` schema check keeps it to the multi form.
const APPROVERS_PICKER_TYPES: &[&str] = &[
    "com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker",
    "com.atlassian.jira.plugin.system.customfieldtypes:people",
];

const MAX_RETRIES: u32 = 3;
/// Largest Space avatar we'll download (Jira serves a few KB).
const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;
/// Hard cap on an attachment download.
pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
/// Most redirects followed when fetching attachment content.
const MAX_ATTACHMENT_REDIRECTS: u32 = 5;
/// Never wait longer than this on a single `Retry-After`.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);
/// Upper bound on pages fetched in one paging loop.
const MAX_PAGES: usize = 200;
const PAGE_SIZE: u32 = 100;
/// Hard cap on comments and changelog entries fetched for one ticket.
const DETAIL_LIMIT: usize = 2000;

/// The signed-in user, plus their Jira time zone (JQL dates use it).
#[derive(Debug, Clone)]
pub struct Me {
    pub user: UserRef,
    pub time_zone: Option<String>,
}

/// The minimum needed to tell whether a cached issue is stale.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stamp {
    pub id: String,
    pub key: String,
    pub updated: quay_core::Millis,
}

/// A single issue together with its attachments. Fetched in one request.
#[derive(Debug, Clone)]
pub struct IssueDetail {
    pub issue: Issue,
    pub attachments: Vec<Attachment>,
    /// Raw values for the extra custom fields requested for this ticket, keyed
    /// by field id. A field that was present in the response (even as `null`)
    /// is in the map; an omitted field is absent so callers can keep its cache.
    pub custom_field_values: Map<String, Value>,
}

/// One field from `GET /rest/api/3/field`, with the schema pieces the sidebar
/// needs for generic custom fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldDef {
    pub id: String,
    pub name: String,
    pub untranslated_name: Option<String>,
    pub custom: bool,
    pub schema_type: String,
    pub schema_items: Option<String>,
    pub schema_custom: Option<String>,
    /// Jira's `configuration.isMulti` for people fields.
    pub multi: bool,
}

/// The image bytes and canonical content type kept for a Space logo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceAvatarImage {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

/// One avatar download, reused for both the Space colour and the logo image.
#[derive(Debug, Clone)]
pub struct SpaceAvatar {
    pub colour: Option<quay_core::colour::Rgb>,
    pub image: Option<SpaceAvatarImage>,
}

/// One page of search results.
#[derive(Debug)]
pub struct Page {
    pub issues: Vec<Issue>,
    pub next: Option<String>,
}

/// A search result plus the issue type name, which the cached `Issue` model
/// does not carry. Space lists read it straight from the response.
#[derive(Debug, Clone)]
pub struct IssueRow {
    pub issue: Issue,
    pub issue_type: Option<String>,
}

/// One page of search rows with issue types.
#[derive(Debug)]
pub struct RowPage {
    pub rows: Vec<IssueRow>,
    pub next: Option<String>,
}

/// A workflow transition available from an issue's current status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssueTransition {
    pub id: String,
    pub name: String,
    pub to: Status,
    /// The transition shows a screen, or has a required field without a default.
    pub has_screen: bool,
    /// Screen fields, when Jira included them (`expand=transitions.fields`).
    pub fields: Vec<TransitionField>,
}

/// One field on a transition screen. Only the shape quick actions need.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransitionField {
    pub key: String,
    pub name: String,
    pub required: bool,
    pub has_default: bool,
    pub schema_type: String,
    pub schema_items: Option<String>,
    pub allowed_values: Vec<NamedChoice>,
}

/// A field the issue's edit screen allows changing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditableField {
    pub key: String,
    pub name: String,
    pub schema_type: String,
    pub schema_items: Option<String>,
    /// `schema.custom`: the field's custom type id (for example
    /// `com.atlassian.servicedesk:sd-request-participants`).
    pub schema_custom: Option<String>,
    /// Jira's `operations`: `set`, `add`, `remove`. Empty when omitted.
    pub operations: Vec<String>,
    pub allowed_values: Vec<NamedChoice>,
    /// `schema.configuration.isMulti` (people fields use `type: "user"` or an
    /// array with this flag in Jira's real field shape).
    pub schema_multi: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EditMeta {
    pub fields: Vec<EditableField>,
}

/// How long cached lookups (statuses, people, priorities, fields) stay fresh.
const LOOKUP_TTL: Duration = Duration::from_secs(10 * 60);
/// Upper bound on cached lookup entries per client/session.
const LOOKUP_CAP: usize = 128;

#[derive(Debug, Default)]
struct LookupCache {
    entries: HashMap<String, (Instant, Value)>,
}

impl LookupCache {
    fn get<T: DeserializeOwned>(&self, key: &str) -> Option<T> {
        let (at, value) = self.entries.get(key)?;
        if at.elapsed() > LOOKUP_TTL {
            return None;
        }
        serde_json::from_value(value.clone()).ok()
    }

    fn put<T: Serialize>(&mut self, key: &str, value: &T) {
        let Ok(json) = serde_json::to_value(value) else { return };
        self.entries.retain(|_, (at, _)| at.elapsed() <= LOOKUP_TTL);
        if self.entries.len() >= LOOKUP_CAP
            && !self.entries.contains_key(key)
            && let Some(oldest) = self.entries.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone())
        {
            self.entries.remove(&oldest);
        }
        self.entries.insert(key.to_owned(), (Instant::now(), json));
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RetryPolicy {
    Idempotent,
    Never,
}

#[derive(Debug, Deserialize)]
struct RawTransitions {
    #[serde(default)]
    transitions: Vec<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTransition {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    has_screen: Option<bool>,
    to: Option<RawStatus>,
    #[serde(default)]
    fields: Option<Map<String, Value>>,
}

fn transition_has_screen(has_screen: Option<bool>, fields: Option<&Map<String, Value>>) -> bool {
    if has_screen.unwrap_or(false) {
        return true;
    }
    fields.is_some_and(|fields| {
        fields.values().any(|field| {
            field.get("required").and_then(Value::as_bool) == Some(true)
                && field.get("hasDefaultValue").and_then(Value::as_bool) != Some(true)
        })
    })
}

#[derive(Debug, Clone)]
pub struct JiraClient {
    http: reqwest::Client,
    /// Used for attachment downloads. Never carries the auth header by
    /// default: the header is added per hop only when the host is the Jira
    /// site, so a redirect to a signed media URL can't leak credentials.
    media_http: reqwest::Client,
    auth: HeaderValue,
    base: Url,
    limiter: Arc<Limiter>,
    /// The site's field list, read once per session through
    /// `GET /rest/api/3/field`. Failed lookups aren't cached, so they retry.
    field_defs: Arc<tokio::sync::OnceCell<Vec<RawFieldDef>>>,
    /// Bounded, 10 minute cache for editor lookups (session-scoped with the client).
    lookups: Arc<StdMutex<LookupCache>>,
}

#[derive(Debug, Clone, serde::Deserialize)]
struct RawFieldDef {
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(rename = "untranslatedName", default)]
    untranslated_name: Option<String>,
    #[serde(default)]
    custom: Option<bool>,
    #[serde(default)]
    schema: Option<RawFieldSchema>,
}

impl RawFieldDef {
    fn display_name(&self) -> String {
        let untranslated = self
            .untranslated_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned);
        self.name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
            .or(untranslated)
            .unwrap_or_else(|| self.id.clone())
    }

    fn is_custom(&self) -> bool {
        self.custom.unwrap_or(false)
            || self
                .schema
                .as_ref()
                .and_then(|schema| schema.custom.as_deref())
                .is_some_and(|custom| custom.starts_with("com."))
    }

    fn is_multi(&self) -> bool {
        self.schema.as_ref().is_some_and(RawFieldSchema::is_multi)
    }

    fn field_def(&self) -> FieldDef {
        let schema = self.schema.as_ref();
        let custom = schema.and_then(|schema| schema.custom.as_deref());
        let schema_type = schema.and_then(|schema| schema.kind.as_deref()).unwrap_or("");
        let schema_items = schema.and_then(|schema| schema.items.as_deref());
        let multi = self.is_multi()
            || (schema_type == "array"
                && schema_items == Some("user")
                && custom.is_some_and(|custom| {
                    custom.ends_with(":people") || custom.ends_with(":multiuserpicker")
                }));
        FieldDef {
            id: self.id.clone(),
            name: self.display_name(),
            untranslated_name: self
                .untranslated_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_owned),
            custom: self.is_custom(),
            schema_type: schema_type.to_owned(),
            schema_items: schema_items.map(str::to_owned),
            schema_custom: custom.map(str::to_owned),
            multi,
        }
    }
}

/// Picks the site's Service Management field ids from `GET /rest/api/3/field`.
///
/// Approvers are the fields with the `sd-approvers` schema first, then any
/// multi-user picker field named "Approvers" (case-insensitive, trimmed) in
/// site order. Both lists are kept so duplicate fields read and write the
/// one actually shown on a ticket's edit screen.
fn discover_service_desk_fields(defs: &[RawFieldDef]) -> ServiceDeskFieldIds {
    let find = |schema: &str| {
        defs.iter()
            .find(|d| d.schema.as_ref().and_then(|s| s.custom.as_deref()) == Some(schema))
            .map(|d| d.id.clone())
    };
    let find_all = |schema: &str| {
        defs.iter()
            .filter(|d| d.schema.as_ref().and_then(|s| s.custom.as_deref()) == Some(schema))
            .map(|d| d.id.clone())
            .collect::<Vec<_>>()
    };
    let mut approvers = find_all(APPROVERS_SCHEMA);
    for def in defs {
        if approvers.contains(&def.id) {
            continue;
        }
        let Some(schema) = def.schema.as_ref() else {
            continue;
        };
        let named_approvers = [def.name.as_deref(), def.untranslated_name.as_deref()]
            .into_iter()
            .any(|name| name.is_some_and(|name| name.trim().eq_ignore_ascii_case("Approvers")));
        let picker_type =
            schema.custom.as_deref().is_some_and(|custom| APPROVERS_PICKER_TYPES.contains(&custom));
        if named_approvers
            && schema.kind.as_deref() == Some("array")
            && schema.items.as_deref() == Some("user")
            && picker_type
        {
            approvers.push(def.id.clone());
        }
    }
    ServiceDeskFieldIds {
        request_type: find(REQUEST_TYPE_SCHEMA),
        organizations: find(ORGANIZATIONS_SCHEMA),
        request_participants: find_all(REQUEST_PARTICIPANTS_SCHEMA),
        approvers,
    }
}

/// Custom user and multi-user picker fields from `GET /rest/api/3/field`.
/// `name` is the site's label; `untranslatedName` is kept as the fallback
/// alias (and as the name when Jira omits or blanks the translated name).
fn custom_user_fields(defs: &[RawFieldDef]) -> Vec<CustomUserField> {
    defs.iter()
        .filter_map(|def| {
            let schema = def.schema.as_ref()?;
            let custom = def.custom.unwrap_or(false)
                || schema.custom.as_deref().is_some_and(|custom| custom.starts_with("com."));
            if !custom {
                return None;
            }
            let multi = match (schema.kind.as_deref(), schema.items.as_deref()) {
                (Some("user"), _) => schema.is_multi(),
                (Some("array"), Some("user")) => true,
                _ => return None,
            };
            let untranslated_name = def
                .untranslated_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_owned);
            let name = def
                .name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_owned)
                .or_else(|| untranslated_name.clone())
                .unwrap_or_else(|| def.id.clone());
            Some(CustomUserField { id: def.id.clone(), name, untranslated_name, multi })
        })
        .collect()
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsmUserPage {
    #[serde(default)]
    values: Vec<RawUser>,
    #[serde(default)]
    is_last_page: Option<bool>,
}

#[derive(Debug, serde::Deserialize)]
struct AutoCompleteSuggestions {
    #[serde(default)]
    results: Vec<AutoCompleteSuggestion>,
}

#[derive(Debug, serde::Deserialize)]
struct AutoCompleteSuggestion {
    #[serde(default)]
    value: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
struct RawFieldSchema {
    #[serde(rename = "type", default)]
    kind: Option<String>,
    #[serde(default)]
    items: Option<String>,
    #[serde(default)]
    custom: Option<String>,
    /// Jira puts `configuration: { isMulti: true }` inside `schema` for
    /// people fields (checked against the real `GET /rest/api/3/field` list).
    #[serde(default)]
    configuration: Option<Value>,
}

impl RawFieldSchema {
    fn is_multi(&self) -> bool {
        self.configuration
            .as_ref()
            .and_then(|config| config.get("isMulti"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }
}

impl JiraClient {
    /// `site` can be `example.atlassian.net`, a full URL, or any Jira page
    /// URL on the site; only scheme, host and port are kept. Plain http is
    /// only accepted for localhost, which the mock server uses.
    pub fn new(site: &str, email: &str, token: &SecretString) -> Result<Self> {
        let base = normalise_site(site)?;
        let raw = format!("{email}:{}", token.expose_secret());
        let mut auth = HeaderValue::from_str(&format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(raw.as_bytes())
        ))
        .map_err(|_| JiraError::InvalidSite("credentials contain invalid characters".into()))?;
        auth.set_sensitive(true);

        let user_agent = HeaderValue::from_static(concat!("Quay/", env!("CARGO_PKG_VERSION")));
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, auth.clone());
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        headers.insert(USER_AGENT, user_agent.clone());

        let http = reqwest::Client::builder()
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .pool_idle_timeout(Duration::from_secs(90))
            .build()
            .map_err(JiraError::from)?;

        let mut media_headers = HeaderMap::new();
        media_headers.insert(USER_AGENT, user_agent);
        let media_http = reqwest::Client::builder()
            .default_headers(media_headers)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(60))
            .pool_idle_timeout(Duration::from_secs(90))
            .build()
            .map_err(JiraError::from)?;

        Ok(Self {
            http,
            media_http,
            auth,
            base,
            limiter: Arc::new(Limiter::new(10.0, 20)),
            field_defs: Arc::new(tokio::sync::OnceCell::new()),
            lookups: Arc::new(StdMutex::new(LookupCache::default())),
        })
    }

    fn cache_get<T: DeserializeOwned>(&self, key: &str) -> Option<T> {
        let cache = self.lookups.lock().unwrap_or_else(PoisonError::into_inner);
        cache.get(key)
    }

    fn cache_put<T: Serialize>(&self, key: &str, value: &T) {
        let mut cache = self.lookups.lock().unwrap_or_else(PoisonError::into_inner);
        cache.put(key, value);
    }

    #[must_use]
    pub fn site(&self) -> &Url {
        &self.base
    }

    // ---- reads -------------------------------------------------------------

    /// `GET /rest/api/3/field`, cached once per session. Failed lookups are
    /// not cached, so they retry.
    async fn raw_field_defs(&self) -> Result<Vec<RawFieldDef>> {
        let defs = self
            .field_defs
            .get_or_try_init(|| async { self.get::<Vec<RawFieldDef>>("/rest/api/3/field", &[]).await })
            .await?;
        Ok(defs.clone())
    }

    /// Every site field definition in Jira's order, cached per session.
    pub async fn field_catalog(&self) -> Result<Vec<FieldDef>> {
        Ok(self.raw_field_defs().await?.iter().map(RawFieldDef::field_def).collect())
    }

    async fn service_desk_fields(&self) -> Result<ServiceDeskFieldIds> {
        let defs = self.raw_field_defs().await?;
        Ok(discover_service_desk_fields(&defs))
    }

    /// The site's Service Management request type field id, if it has one.
    pub async fn request_type_field(&self) -> Result<Option<String>> {
        Ok(self.service_desk_fields().await?.request_type)
    }

    /// The site's first discovered Service Management Request participants
    /// field id, if it has one.
    /// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/#api-rest-api-3-field-get>
    pub async fn request_participants_field(&self) -> Result<Option<String>> {
        Ok(self.service_desk_fields().await?.request_participants.into_iter().next())
    }

    /// Every discovered Request participants field id, in site order.
    pub async fn request_participants_fields(&self) -> Result<Vec<String>> {
        Ok(self.service_desk_fields().await?.request_participants)
    }

    /// The site's first discovered Service Management Approvers field id, if
    /// it has one.
    pub async fn approvers_field(&self) -> Result<Option<String>> {
        Ok(self.service_desk_fields().await?.approvers.into_iter().next())
    }

    /// Every discovered Approvers field id, in site order.
    pub async fn approvers_fields(&self) -> Result<Vec<String>> {
        Ok(self.service_desk_fields().await?.approvers)
    }

    /// Every field to request for a full issue on this site, plus the field
    /// ids needed to map the Service Management custom fields.
    async fn issue_fields(&self) -> Result<(Vec<String>, ServiceDeskFieldIds)> {
        let ids = self.service_desk_fields().await?;
        let mut fields: Vec<String> = ISSUE_FIELDS.iter().map(|f| (*f).to_owned()).collect();
        let mut extra: Vec<&String> = Vec::new();
        extra.extend(ids.request_type.iter());
        extra.extend(ids.organizations.iter());
        extra.extend(ids.request_participants.iter());
        extra.extend(ids.approvers.iter());
        for id in extra {
            if !fields.contains(id) {
                fields.push(id.clone());
            }
        }
        Ok((fields, ids))
    }

    pub async fn myself(&self) -> Result<Me> {
        let raw: RawUser = self.get("/rest/api/3/myself", &[]).await?;
        let time_zone = raw.time_zone.clone();
        Ok(Me { user: map::user(raw), time_zone })
    }

    /// Every project the user can see, with Service Management ids attached.
    pub async fn spaces(&self) -> Result<Vec<Space>> {
        let mut desks: HashMap<String, String> = HashMap::new();
        let mut start = 0u32;
        for _ in 0..MAX_PAGES {
            let page: ServiceDeskPage = self
                .get(
                    "/rest/servicedeskapi/servicedesk",
                    &[("start", start.to_string()), ("limit", "50".into())],
                )
                .await
                .or_else(|e| match e {
                    // Sites without Service Management.
                    JiraError::NotFound => Ok(ServiceDeskPage { values: vec![], is_last_page: Some(true) }),
                    other => Err(other),
                })?;
            let n = u32::try_from(page.values.len()).unwrap_or(u32::MAX);
            for d in page.values {
                desks.insert(d.project_id, d.id);
            }
            if page.is_last_page.unwrap_or(true) || n == 0 {
                break;
            }
            start = start.saturating_add(n);
        }

        let mut out = Vec::new();
        let mut start = 0u32;
        for _ in 0..MAX_PAGES {
            let page: ProjectPage = self
                .get(
                    "/rest/api/3/project/search",
                    &[("startAt", start.to_string()), ("maxResults", "50".into())],
                )
                .await?;
            let n = u32::try_from(page.values.len()).unwrap_or(u32::MAX);
            for p in page.values {
                let desk = desks.get(&p.id).cloned();
                out.push(map::space(p, desk));
            }
            let done = page.is_last.unwrap_or_else(|| page.total.is_none_or(|t| start + n >= t));
            if done || n == 0 {
                break;
            }
            start = start.saturating_add(n);
        }
        Ok(out)
    }

    /// Downloads a Space avatar (GET only) once and extracts both its
    /// dominant colour and, when the bytes are an allowed image within the
    /// logo cap, the image to show in the interface. Asks for PNG where the
    /// URL supports it, and falls back to the original URL when the site
    /// still returns SVG.
    pub async fn space_avatar(&self, avatar_url: &str) -> Result<SpaceAvatar> {
        let (bytes, content_type) = self.fetch_avatar(avatar_url).await?;
        let colour = crate::avatar::colour_from_image(&bytes, content_type.as_deref());
        let image_type = crate::avatar::logo_content_type(&bytes, content_type.as_deref());
        let image = image_type.map(|content_type| SpaceAvatarImage { bytes, content_type });
        Ok(SpaceAvatar { colour, image })
    }

    /// Downloads a Space avatar and extracts its dominant colour.
    pub async fn avatar_colour(&self, avatar_url: &str) -> Result<Option<quay_core::colour::Rgb>> {
        Ok(self.space_avatar(avatar_url).await?.colour)
    }

    async fn fetch_avatar(&self, avatar_url: &str) -> Result<(Vec<u8>, Option<String>)> {
        let png_url = self.resolve_avatar_url(avatar_url, true)?;
        match self.get_avatar_bytes(&png_url).await {
            Ok(result) => Ok(result),
            Err(JiraError::Http { status: 400 | 406 | 415, .. }) => {
                let original = self.resolve_avatar_url(avatar_url, false)?;
                self.get_avatar_bytes(&original).await
            }
            Err(e) => Err(e),
        }
    }

    fn resolve_avatar_url(&self, raw: &str, request_png: bool) -> Result<Url> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(JiraError::InvalidSite("empty avatar address".into()));
        }
        let mut url = match Url::parse(trimmed) {
            Ok(url) => url,
            Err(url::ParseError::RelativeUrlWithoutBase) => {
                self.base.join(trimmed).map_err(|e| JiraError::InvalidSite(e.to_string()))?
            }
            Err(e) => return Err(JiraError::InvalidSite(e.to_string())),
        };
        let same_origin = url.scheme() == self.base.scheme()
            && url.host_str() == self.base.host_str()
            && url.port_or_known_default() == self.base.port_or_known_default();
        if !same_origin {
            return Err(JiraError::InvalidSite("avatar is not on the Jira site".into()));
        }
        if request_png {
            let existing: Vec<(String, String)> = url
                .query_pairs()
                .filter(|(key, _)| !key.eq_ignore_ascii_case("format"))
                .map(|(key, value)| (key.into_owned(), value.into_owned()))
                .collect();
            url.query_pairs_mut().clear().extend_pairs(existing).append_pair("format", "png");
        }
        Ok(url)
    }

    /// Downloads an avatar, refusing anything over `MAX_AVATAR_BYTES` so a
    /// misbehaving server can't make us buffer an arbitrarily large body.
    /// Redirects are followed by reqwest, which drops `Authorization` when
    /// the host changes, so credentials never leave the Jira site.
    async fn get_avatar_bytes(&self, url: &Url) -> Result<(Vec<u8>, Option<String>)> {
        let mut attempt = 0u32;
        loop {
            self.limiter.acquire().await;
            let res = match self
                .http
                .get(url.clone())
                .header(ACCEPT, "image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.4")
                .timeout(Duration::from_secs(10))
                .send()
                .await
            {
                Ok(res) => res,
                Err(e) if attempt < MAX_RETRIES && (e.is_connect() || e.is_timeout()) => {
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            let status = res.status();
            if status.is_success() {
                let content_type =
                    res.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok()).map(str::to_owned);
                if res.content_length().is_some_and(|len| len > MAX_AVATAR_BYTES as u64) {
                    return Err(JiraError::Decode("avatar is too large".into()));
                }
                let mut res = res;
                let mut bytes = Vec::new();
                while let Some(chunk) = res.chunk().await? {
                    if bytes.len() + chunk.len() > MAX_AVATAR_BYTES {
                        return Err(JiraError::Decode("avatar is too large".into()));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                return Ok((bytes, content_type));
            }
            match status {
                StatusCode::TOO_MANY_REQUESTS => {
                    let wait = retry_after(res.headers()).unwrap_or_else(|| backoff(attempt + 1));
                    if attempt >= MAX_RETRIES {
                        return Err(JiraError::RateLimited(wait));
                    }
                    self.limiter.pause(wait).await;
                    attempt += 1;
                }
                StatusCode::UNAUTHORIZED => return Err(JiraError::Auth),
                StatusCode::NOT_FOUND => return Err(JiraError::NotFound),
                s if s.is_server_error() && attempt < MAX_RETRIES => {
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                }
                s => {
                    return Err(JiraError::Http { status: s.as_u16(), messages: vec![] });
                }
            }
        }
    }

    /// One page of `search/jql` with full issue fields.
    pub async fn search_page(&self, jql: &str, token: Option<&str>, max_results: u32) -> Result<Page> {
        let (fields, ids) = self.issue_fields().await?;
        let (raw, next) = self.search_raw(jql, token, max_results, &fields).await?;
        Ok(Page { issues: raw.into_iter().filter_map(|r| map::issue(r, &ids)).collect(), next })
    }

    /// One page of `search/jql` with full issue fields and each issue's type name.
    pub async fn search_row_page(&self, jql: &str, token: Option<&str>, max_results: u32) -> Result<RowPage> {
        let (fields, ids) = self.issue_fields().await?;
        let (raw, next) = self.search_raw(jql, token, max_results, &fields).await?;
        let rows = raw
            .into_iter()
            .filter_map(|r| map::issue(r, &ids))
            .map(|issue| IssueRow { issue_type: issue.issue_type.as_ref().map(|t| t.name.clone()), issue })
            .collect();
        Ok(RowPage { rows, next })
    }

    async fn search_raw(
        &self,
        jql: &str,
        token: Option<&str>,
        max_results: u32,
        fields: &[String],
    ) -> Result<(Vec<crate::raw::RawIssue>, Option<String>)> {
        let mut body = json!({
            "jql": jql,
            "maxResults": max_results.clamp(1, PAGE_SIZE),
            "fields": fields,
        });
        if let Some(t) = token {
            body["nextPageToken"] = Value::String(t.to_owned());
        }
        let page: SearchPage = self.post("/rest/api/3/search/jql", &body).await?;
        let next =
            if page.is_last.unwrap_or(page.next_page_token.is_none()) { None } else { page.next_page_token };
        Ok((page.issues, next))
    }

    /// Follows `nextPageToken` until the last page or `limit` results.
    ///
    /// `search/jql` has no total and has been seen to repeat tokens, so a
    /// repeated token stops the loop with `PagingLoop` instead of spinning.
    async fn search_pages(
        &self,
        jql: &str,
        limit: usize,
        fields: &[String],
    ) -> Result<Vec<crate::raw::RawIssue>> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut token: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let (issues, next) = self.search_raw(jql, token.as_deref(), PAGE_SIZE, fields).await?;
            out.extend(issues);
            if out.len() >= limit {
                out.truncate(limit);
                break;
            }
            match next {
                None => break,
                Some(t) => {
                    if !seen.insert(t.clone()) {
                        return Err(JiraError::PagingLoop);
                    }
                    token = Some(t);
                }
            }
        }
        Ok(out)
    }

    /// Every matching issue with full fields, up to `limit`.
    pub async fn search_all(&self, jql: &str, limit: usize) -> Result<Vec<Issue>> {
        let (fields, ids) = self.issue_fields().await?;
        Ok(self
            .search_pages(jql, limit, &fields)
            .await?
            .into_iter()
            .filter_map(|r| map::issue(r, &ids))
            .collect())
    }

    /// Id, key and `updated` for every matching issue, up to `limit`. Cheap
    /// enough to run on every poll, so the cache can tell which issues
    /// changed and which no longer match.
    pub async fn search_stamps(&self, jql: &str, limit: usize) -> Result<Vec<Stamp>> {
        Ok(self
            .search_pages(jql, limit, &["updated".to_owned()])
            .await?
            .into_iter()
            .map(|r| Stamp {
                updated: crate::raw::field::<String>(&r.fields, "updated")
                    .as_deref()
                    .and_then(time::parse)
                    .unwrap_or(0),
                id: r.id,
                key: r.key,
            })
            .collect())
    }

    /// Full issues for the given keys, fetched in batches.
    pub async fn issues_by_keys(&self, keys: &[String]) -> Result<Vec<Issue>> {
        let mut out = Vec::with_capacity(keys.len());
        for chunk in keys.chunks(PAGE_SIZE as usize) {
            let list = chunk.iter().map(String::as_str).collect::<Vec<_>>().join(", ");
            out.extend(self.search_all(&format!("key in ({list})"), chunk.len()).await?);
        }
        Ok(out)
    }

    pub async fn approximate_count(&self, jql: &str) -> Result<u64> {
        let r: CountResponse =
            self.post("/rest/api/3/search/approximate-count", &json!({ "jql": jql })).await?;
        Ok(r.count)
    }

    pub async fn issue(&self, key: &str) -> Result<Option<Issue>> {
        Ok(self.issue_with_attachments(key).await?.map(|detail| detail.issue))
    }

    /// The issue plus its attachments, fetched in one request. The
    /// `attachment` field is only requested here, never in list or search.
    pub async fn issue_with_attachments(&self, key: &str) -> Result<Option<IssueDetail>> {
        self.issue_with_attachments_reading(key, None, &[]).await
    }

    /// As `issue_with_attachments`, but reads people from the ticket's exact
    /// editmeta field keys. `Some((None, None))` means the ticket's edit
    /// screen offers neither people field, so neither is read from the
    /// response. `None` keeps the site-wide preferred fields used by lists.
    pub async fn issue_with_attachments_for_fields(
        &self,
        key: &str,
        approvers_field: Option<&str>,
        request_participants_field: Option<&str>,
    ) -> Result<Option<IssueDetail>> {
        self.issue_with_attachments_reading(key, Some((approvers_field, request_participants_field)), &[])
            .await
    }

    /// As `issue_with_attachments_for_fields`, also requesting the given
    /// custom fields and returning their raw values.
    pub async fn issue_with_attachments_for_ticket_fields(
        &self,
        key: &str,
        approvers_field: Option<&str>,
        request_participants_field: Option<&str>,
        custom_fields: &[String],
    ) -> Result<Option<IssueDetail>> {
        self.issue_with_attachments_reading(
            key,
            Some((approvers_field, request_participants_field)),
            custom_fields,
        )
        .await
    }

    async fn issue_with_attachments_reading(
        &self,
        key: &str,
        people: Option<(Option<&str>, Option<&str>)>,
        custom_fields: &[String],
    ) -> Result<Option<IssueDetail>> {
        let path = format!("/rest/api/3/issue/{}", encode(key));
        let (mut fields, ids) = self.issue_fields().await?;
        fields.push("attachment".to_owned());
        for field in custom_fields {
            if !fields.contains(field) {
                fields.push(field.clone());
            }
        }
        match self.get::<crate::raw::RawIssue>(&path, &[("fields", fields.join(","))]).await {
            Ok(raw) => {
                let attachments = map::attachments(&raw.fields);
                let mut custom_field_values = Map::new();
                for field in custom_fields {
                    if let Some(value) = raw.fields.get(field) {
                        custom_field_values.insert(field.clone(), value.clone());
                    }
                }
                let issue = match people {
                    Some((approvers, participants)) => {
                        map::issue_with_people_fields(raw, &ids, approvers, participants)
                    }
                    None => map::issue(raw, &ids),
                };
                Ok(issue.map(|issue| IssueDetail { issue, attachments, custom_field_values }))
            }
            Err(JiraError::NotFound) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Service Management request participants for a customer request:
    /// `GET /rest/servicedeskapi/request/{issueIdOrKey}/participant`, which
    /// returns a `PagedDTOUserDTO` (`values` with user objects).
    /// <https://developer.atlassian.com/cloud/jira/service-desk/rest/api-group-request/#api-rest-servicedeskapi-request-issueidorkey-participant-get>
    pub async fn request_participants(&self, key: &str) -> Result<Vec<UserRef>> {
        let path = format!("/rest/servicedeskapi/request/{}/participant", encode(key));
        let mut out = Vec::new();
        let mut start = 0u32;
        for _ in 0..MAX_PAGES {
            let page: JsmUserPage =
                self.get(&path, &[("start", start.to_string()), ("limit", "50".into())]).await?;
            let n = u32::try_from(page.values.len()).unwrap_or(u32::MAX);
            out.extend(page.values.into_iter().map(map::user));
            if out.len() >= DETAIL_LIMIT {
                out.truncate(DETAIL_LIMIT);
                break;
            }
            if page.is_last_page.unwrap_or(true) || n == 0 {
                break;
            }
            start = start.saturating_add(n);
        }
        Ok(out)
    }

    /// Label suggestions from Jira's JQL auto-complete endpoint:
    /// `GET /rest/api/3/jql/autocompletedata/suggestions?fieldName=labels&fieldValue=...`.
    /// The `value` field holds the plain label; `displayName` may contain
    /// matching HTML markup, which Quay ignores.
    /// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-jql/#api-rest-api-3-jql-autocompletedata-suggestions-get>
    pub async fn label_suggestions(&self, field_value: &str) -> Result<Vec<String>> {
        let raw: AutoCompleteSuggestions = self
            .get(
                "/rest/api/3/jql/autocompletedata/suggestions",
                &[
                    ("fieldName", "labels".to_owned()),
                    ("fieldValue", field_value.trim().to_owned()),
                    ("maxResults", "50".to_owned()),
                ],
            )
            .await?;
        let mut seen = HashSet::new();
        Ok(raw
            .results
            .into_iter()
            .map(|item| item.value)
            .filter(|value| !value.trim().is_empty() && seen.insert(value.clone()))
            .take(50)
            .collect())
    }

    /// Downloads an attachment's bytes, following Jira's redirect to the
    /// signed media URL without sending the auth header to another host.
    /// Refuses anything over `MAX_ATTACHMENT_BYTES`.
    pub async fn attachment_content(&self, id: &str) -> Result<(Vec<u8>, Option<String>)> {
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
            return Err(JiraError::Decode("invalid attachment id".into()));
        }
        let mut url = self.base.clone();
        url.set_path(&format!("/rest/api/3/attachment/content/{id}"));
        let mut attempt = 0u32;
        let mut redirects = 0u32;
        loop {
            self.limiter.acquire().await;
            let same_origin = url.scheme() == self.base.scheme()
                && url.host_str() == self.base.host_str()
                && url.port_or_known_default() == self.base.port_or_known_default();
            let mut req = self.media_http.get(url.clone()).header(ACCEPT, "*/*");
            if same_origin {
                req = req.header(AUTHORIZATION, self.auth.clone());
            }
            let res = match req.send().await {
                Ok(res) => res,
                Err(e) if attempt < MAX_RETRIES && (e.is_connect() || e.is_timeout()) => {
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            let status = res.status();
            if status.is_redirection() {
                let location = res
                    .headers()
                    .get(LOCATION)
                    .and_then(|value| value.to_str().ok())
                    .ok_or_else(|| JiraError::Decode("attachment redirect without a location".into()))?;
                let next = url.join(location).map_err(|e| JiraError::Decode(e.to_string()))?;
                // Plain http only for a local test server, and only when the
                // site itself is one; real sites redirect to https.
                let is_local = |u: &Url| {
                    u.scheme() == "http" && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                };
                let local_http = is_local(&self.base) && is_local(&next);
                if next.scheme() != "https" && !local_http {
                    return Err(JiraError::Decode("attachment redirected to an unsupported address".into()));
                }
                if redirects >= MAX_ATTACHMENT_REDIRECTS {
                    return Err(JiraError::Decode("too many redirects".into()));
                }
                redirects += 1;
                url = next;
                continue;
            }
            if status.is_success() {
                let content_type =
                    res.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok()).map(str::to_owned);
                if res.content_length().is_some_and(|len| len > MAX_ATTACHMENT_BYTES as u64) {
                    return Err(JiraError::TooLarge);
                }
                let mut res = res;
                let mut bytes = Vec::new();
                while let Some(chunk) = res.chunk().await? {
                    if bytes.len() + chunk.len() > MAX_ATTACHMENT_BYTES {
                        return Err(JiraError::TooLarge);
                    }
                    bytes.extend_from_slice(&chunk);
                }
                return Ok((bytes, content_type));
            }
            match status {
                StatusCode::TOO_MANY_REQUESTS => {
                    let wait = retry_after(res.headers()).unwrap_or_else(|| backoff(attempt + 1));
                    if attempt >= MAX_RETRIES {
                        return Err(JiraError::RateLimited(wait));
                    }
                    self.limiter.pause(wait).await;
                    attempt += 1;
                }
                StatusCode::UNAUTHORIZED => return Err(JiraError::Auth),
                StatusCode::NOT_FOUND => return Err(JiraError::NotFound),
                s if s.is_server_error() && attempt < MAX_RETRIES => {
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                }
                s => return Err(JiraError::Http { status: s.as_u16(), messages: vec![] }),
            }
        }
    }

    /// All comments on an issue, oldest first, up to a hard cap of 2000.
    pub async fn comments(&self, issue_id: &str) -> Result<Vec<Comment>> {
        let path = format!("/rest/api/3/issue/{}/comment", encode(issue_id));
        let mut out = Vec::new();
        let mut start = 0u32;
        for _ in 0..MAX_PAGES {
            let page: CommentPage = self
                .get(
                    &path,
                    &[
                        ("startAt", start.to_string()),
                        ("maxResults", PAGE_SIZE.to_string()),
                        ("orderBy", "created".into()),
                    ],
                )
                .await?;
            let n = u32::try_from(page.comments.len()).unwrap_or(u32::MAX);
            out.extend(page.comments.into_iter().filter_map(|c| map::comment(issue_id, c)));
            if out.len() >= DETAIL_LIMIT {
                out.truncate(DETAIL_LIMIT);
                break;
            }
            start = start.saturating_add(n);
            if n == 0 || page.total.is_none_or(|t| start >= t) {
                break;
            }
        }
        Ok(out)
    }

    /// The full changelog of an issue, oldest first, up to a hard cap of 2000.
    pub async fn changelog(&self, issue_id: &str) -> Result<Vec<ChangelogEntry>> {
        let path = format!("/rest/api/3/issue/{}/changelog", encode(issue_id));
        let mut out = Vec::new();
        let mut start = 0u32;
        for _ in 0..MAX_PAGES {
            let page: ChangelogPage = self
                .get(&path, &[("startAt", start.to_string()), ("maxResults", PAGE_SIZE.to_string())])
                .await?;
            let n = u32::try_from(page.values.len()).unwrap_or(u32::MAX);
            out.extend(page.values.into_iter().filter_map(|h| map::history(issue_id, h)));
            if out.len() >= DETAIL_LIMIT {
                out.truncate(DETAIL_LIMIT);
                break;
            }
            start = start.saturating_add(n);
            let done = page.is_last.unwrap_or_else(|| page.total.is_none_or(|t| start >= t));
            if n == 0 || done {
                break;
            }
        }
        Ok(out)
    }

    /// Workflow transitions available from the issue's current status.
    pub async fn transitions(&self, key: &str) -> Result<Vec<IssueTransition>> {
        let path = format!("/rest/api/3/issue/{}/transitions", encode(key));
        let raw: RawTransitions = self.get(&path, &[("expand", "transitions.fields".to_owned())]).await?;
        Ok(raw
            .transitions
            .into_iter()
            .filter_map(|value| serde_json::from_value::<RawTransition>(value).ok())
            .filter_map(|raw| {
                let to = map::status_from_raw(raw.to?);
                Some(IssueTransition {
                    has_screen: transition_has_screen(raw.has_screen, raw.fields.as_ref()),
                    id: raw.id,
                    name: raw.name,
                    to,
                    fields: parse_transition_fields(raw.fields.as_ref()),
                })
            })
            .collect())
    }

    /// Priorities the issue can be set to, from edit metadata.
    pub async fn priorities(&self, key: &str) -> Result<Vec<Priority>> {
        let meta = self.editmeta(key).await?;
        Ok(meta
            .fields
            .iter()
            .find(|field| field.key == "priority")
            .map(|field| {
                field
                    .allowed_values
                    .iter()
                    .map(|value| Priority { id: value.id.clone(), name: value.name.clone() })
                    .collect()
            })
            .unwrap_or_default())
    }

    /// The issue's edit metadata: the fields this ticket can change.
    pub async fn editmeta(&self, key: &str) -> Result<EditMeta> {
        let path = format!("/rest/api/3/issue/{}/editmeta", encode(key));
        let meta: RawEditMeta = self.get(&path, &[]).await?;
        Ok(parse_editmeta(meta))
    }

    /// Statuses on the site, or just those in the given Spaces, deduped by name.
    pub async fn statuses(&self, project_keys: &[String]) -> Result<Vec<Status>> {
        let keys = clean_keys(project_keys);
        let cache_key = format!("statuses:{}", keys.join(","));
        if let Some(hit) = self.cache_get(&cache_key) {
            return Ok(hit);
        }
        let mut out = Vec::new();
        if keys.is_empty() {
            let raw: Vec<RawStatus> = self.get("/rest/api/3/status", &[]).await?;
            out.extend(raw.into_iter().map(map::status_from_raw));
        } else {
            for key in &keys {
                let path = format!("/rest/api/3/project/{}/statuses", encode(key));
                let issue_types: Vec<RawProjectStatuses> = self.get(&path, &[]).await?;
                for issue_type in issue_types {
                    out.extend(issue_type.statuses.into_iter().map(map::status_from_raw));
                }
            }
        }
        dedupe_statuses(&mut out);
        self.cache_put(&cache_key, &out);
        Ok(out)
    }

    /// The names of a Space's issue types, sorted and deduped ignoring case.
    /// Read from the Space's statuses, which Jira lists per issue type.
    pub async fn issue_types(&self, project_key: &str) -> Result<Vec<String>> {
        let Some(key) = clean_keys(&[project_key.to_owned()]).into_iter().next() else {
            return Ok(Vec::new());
        };
        let cache_key = format!("issue-types:{key}");
        if let Some(hit) = self.cache_get(&cache_key) {
            return Ok(hit);
        }
        let path = format!("/rest/api/3/project/{}/statuses", encode(&key));
        let raw: Vec<RawProjectStatuses> = self.get(&path, &[]).await?;
        let mut seen = HashSet::new();
        let mut names: Vec<String> = raw
            .into_iter()
            .map(|issue_type| issue_type.name.trim().to_owned())
            .filter(|name| !name.is_empty() && seen.insert(name.to_lowercase()))
            .collect();
        names.sort_by_key(|name| name.to_lowercase());
        self.cache_put(&cache_key, &names);
        Ok(names)
    }

    /// Active Atlassian users matching `query` (name or email). Narrows to
    /// the given Spaces when any are set.
    pub async fn search_users(&self, query: &str, project_keys: &[String]) -> Result<Vec<UserRef>> {
        let keys = clean_keys(project_keys);
        let needle = query.trim();
        let cache_key = format!("people:{}:{}", keys.join(","), needle.to_lowercase());
        if let Some(hit) = self.cache_get(&cache_key) {
            return Ok(hit);
        }
        let raw: Vec<RawUser> = if keys.is_empty() {
            self.get(
                "/rest/api/3/user/search",
                &[("query", needle.to_owned()), ("maxResults", "20".to_owned())],
            )
            .await?
        } else {
            self.get(
                "/rest/api/3/user/assignable/multiProjectSearch",
                &[
                    ("projectKeys", keys.join(",")),
                    ("query", needle.to_owned()),
                    ("maxResults", "20".to_owned()),
                ],
            )
            .await?
        };
        let mut seen = HashSet::new();
        let users: Vec<UserRef> = raw
            .into_iter()
            .filter(|user| user.account_type.as_deref() == Some("atlassian") && user.active != Some(false))
            .map(map::user)
            .filter(|user| seen.insert(user.account_id.clone()))
            .collect();
        self.cache_put(&cache_key, &users);
        Ok(users)
    }

    /// Every priority on the site.
    pub async fn all_priorities(&self) -> Result<Vec<Priority>> {
        if let Some(hit) = self.cache_get("priorities") {
            return Ok(hit);
        }
        let raw: Vec<crate::raw::RawNamed> = self.get("/rest/api/3/priority", &[]).await?;
        let priorities: Vec<Priority> = raw
            .into_iter()
            .map(|priority| Priority { id: priority.id.unwrap_or_default(), name: priority.name })
            .collect();
        self.cache_put("priorities", &priorities);
        Ok(priorities)
    }

    /// Every resolution on the site.
    pub async fn resolutions(&self) -> Result<Vec<NamedChoice>> {
        if let Some(hit) = self.cache_get("resolutions") {
            return Ok(hit);
        }
        let raw: Vec<crate::raw::RawNamed> = self.get("/rest/api/3/resolution", &[]).await?;
        let resolutions: Vec<NamedChoice> = raw
            .into_iter()
            .map(|resolution| NamedChoice { id: resolution.id.unwrap_or_default(), name: resolution.name })
            .collect();
        self.cache_put("resolutions", &resolutions);
        Ok(resolutions)
    }

    /// Custom fields whose schema is a user or a list of users.
    pub async fn user_fields(&self) -> Result<Vec<CustomUserField>> {
        let defs = self.raw_field_defs().await?;
        Ok(custom_user_fields(&defs))
    }

    /// The raw values of selected fields on one issue, keyed by field id.
    pub async fn issue_field_values(&self, key: &str, fields: &[String]) -> Result<Map<String, Value>> {
        if fields.is_empty() {
            return Ok(Map::new());
        }
        let path = format!("/rest/api/3/issue/{}", encode(key));
        let raw: Value = self.get(&path, &[("fields", fields.join(","))]).await?;
        Ok(raw.get("fields").and_then(Value::as_object).cloned().unwrap_or_default())
    }

    /// People the issue can be assigned to, matching `query` (name or email).
    pub async fn assignable_users(&self, key: &str, query: &str) -> Result<Vec<UserRef>> {
        let raw: Vec<Value> = self
            .get(
                "/rest/api/3/user/assignable/search",
                &[("issueKey", key.to_owned()), ("query", query.to_owned()), ("maxResults", "20".to_owned())],
            )
            .await?;
        Ok(raw
            .into_iter()
            .filter_map(|value| serde_json::from_value::<RawUser>(value).ok())
            .map(map::user)
            .collect())
    }

    /// People who can be a ticket's reporter, matching `query` (name or
    /// email): Atlassian accounts and Service Management customers, since a
    /// request's reporter is usually a customer, and customers can't be
    /// assigned. Find users:
    /// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-user-search/#api-rest-api-3-user-search-get>
    pub async fn reporter_candidates(&self, query: &str) -> Result<Vec<UserRef>> {
        let needle = query.trim();
        if needle.is_empty() {
            return Ok(Vec::new());
        }
        let raw: Vec<RawUser> = self
            .get("/rest/api/3/user/search", &[("query", needle.to_owned()), ("maxResults", "20".to_owned())])
            .await?;
        let mut seen = HashSet::new();
        Ok(raw
            .into_iter()
            .filter(|user| {
                matches!(user.account_type.as_deref(), Some("atlassian" | "customer"))
                    && user.active != Some(false)
            })
            .map(map::user)
            .filter(|user| seen.insert(user.account_id.clone()))
            .collect())
    }

    // ---- writes ------------------------------------------------------------

    /// Runs a transition with no fields.
    pub async fn transition_issue(&self, key: &str, transition_id: &str) -> Result<()> {
        let path = format!("/rest/api/3/issue/{}/transitions", encode(key));
        self.post_discard(&path, &json!({ "transition": { "id": transition_id } })).await
    }

    /// Runs a transition with screen fields supplied.
    pub async fn transition_issue_with_fields(
        &self,
        key: &str,
        transition_id: &str,
        fields: &Value,
    ) -> Result<()> {
        let path = format!("/rest/api/3/issue/{}/transitions", encode(key));
        self.post_discard(&path, &json!({ "transition": { "id": transition_id }, "fields": fields })).await
    }

    /// Assigns the issue, or clears the assignee with `None`.
    pub async fn assign_issue(&self, key: &str, account_id: Option<&str>) -> Result<()> {
        let path = format!("/rest/api/3/issue/{}/assignee", encode(key));
        self.put_discard(&path, &json!({ "accountId": account_id })).await
    }

    /// Sets the issue's priority by id.
    pub async fn set_issue_priority(&self, key: &str, priority_id: &str) -> Result<()> {
        let path = format!("/rest/api/3/issue/{}", encode(key));
        self.put_discard(&path, &json!({ "fields": { "priority": { "id": priority_id } } })).await
    }

    /// Updates issue fields and/or label operations through `PUT /issue/{key}`.
    pub async fn update_issue_fields(&self, key: &str, body: &Value) -> Result<()> {
        let path = format!("/rest/api/3/issue/{}", encode(key));
        self.put_discard(&path, body).await
    }

    /// Updates issue fields through `PUT /rest/api/3/issue/{issueIdOrKey}`
    /// without retrying a 5xx or a dropped connection. Used by sidebar field
    /// edits so an uncertain write is reported instead of sent twice.
    /// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-put>
    pub async fn update_issue_fields_once(&self, key: &str, body: &Value) -> Result<()> {
        let path = format!("/rest/api/3/issue/{}", encode(key));
        self.execute(Method::PUT, &path, &[], Some(body), RetryPolicy::Never).await?;
        Ok(())
    }

    /// Adds a comment to a Service Management request from plain text.
    pub async fn add_request_comment(&self, key: &str, body: &str, public: bool) -> Result<()> {
        let path = format!("/rest/servicedeskapi/request/{}/comment", encode(key));
        self.post_discard(&path, &json!({ "body": body, "public": public })).await
    }

    /// Adds a reply or internal note to a service desk request with an ADF
    /// body. The servicedeskapi comment endpoint only takes plain text, so
    /// this uses the platform endpoint; the `sd.public.comment` property
    /// marks internal notes.
    pub async fn add_request_comment_adf(&self, key: &str, body: &Value, public: bool) -> Result<()> {
        let path = format!("/rest/api/3/issue/{}/comment", encode(key));
        self.post_discard(
            &path,
            &json!({
                "body": body,
                "properties": [{ "key": "sd.public.comment", "value": { "internal": !public } }],
            }),
        )
        .await
    }

    /// Adds a comment to an ordinary Jira issue with an ADF body.
    pub async fn add_issue_comment(&self, key: &str, body: &Value) -> Result<()> {
        let path = format!("/rest/api/3/issue/{}/comment", encode(key));
        self.post_discard(&path, &json!({ "body": body })).await
    }

    /// Uploads an image attachment to an issue. Jira Cloud documents this as
    /// `POST /rest/api/3/issue/{issueIdOrKey}/attachments` with a multipart
    /// `file` field and the `X-Atlassian-Token: no-check` header, returning
    /// an array of attachment objects:
    /// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/>
    /// and <https://support.atlassian.com/jira/kb/how-to-add-an-attachment-to-a-jira-cloud-issue-using-rest-api/>.
    /// Uploads are never retried on 5xx or timeouts, so an attachment can't
    /// be duplicated.
    pub async fn upload_attachment(
        &self,
        key: &str,
        filename: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<String> {
        validate_upload_image(mime, bytes).map_err(JiraError::Decode)?;
        // Only the sniffed, canonical type goes into the part header.
        let Some((mime, _)) = sniff_image(bytes) else {
            return Err(JiraError::Decode("not an image".into()));
        };
        if filename.is_empty()
            || filename.len() > 255
            || filename.chars().any(|c| c.is_control() || c == '/' || c == '\\')
        {
            return Err(JiraError::Decode("invalid attachment filename".into()));
        }
        // A random boundary that the file itself doesn't contain, so image
        // bytes can never close the part or start another one.
        let boundary = loop {
            let candidate = format!("QuayBoundary{}", uuid::Uuid::new_v4().simple());
            if !contains_bytes(bytes, candidate.as_bytes()) {
                break candidate;
            }
        };
        // RFC 7578 section 4.2 requires Content-Disposition: form-data with a
        // name and supplies filename for file parts; its filename* parameter
        // MUST NOT be used. Header values are nominally US-ASCII and non-ASCII
        // filenames MAY be percent-encoded (section 2), but browsers send the
        // UTF-8 bytes directly in the quoted filename (the practice noted in
        // section 5.1.2), and Jira's own web editor does the same. Keep UTF-8
        // octets intact; escape only quotes, as HTML form encoding does.
        // https://www.rfc-editor.org/rfc/rfc7578.html#section-4.2
        let safe_name = filename.replace('"', "%22");
        let mut body = Vec::with_capacity(bytes.len() + 256);
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\nContent-Type: {mime}\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let content_type = format!("multipart/form-data; boundary={boundary}");
        let mut url = self.base.clone();
        url.set_path(&format!("/rest/api/3/issue/{}/attachments", encode(key)));

        let mut attempt = 0u32;
        loop {
            self.limiter.acquire().await;
            let res = self
                .http
                .post(url.clone())
                .header(CONTENT_TYPE, &content_type)
                .header("X-Atlassian-Token", "no-check")
                .header(ACCEPT, "application/json")
                .body(body.clone())
                .send()
                .await?;
            let status = res.status();
            if status.is_success() {
                let bytes = res.bytes().await?;
                let attachments: Vec<Value> = serde_json::from_slice(&bytes)
                    .map_err(|e| JiraError::Decode(format!("invalid upload response: {e}")))?;
                let id = attachments
                    .first()
                    .and_then(|attachment| attachment.get("id"))
                    .and_then(|id| match id {
                        Value::String(id) => Some(id.clone()),
                        Value::Number(id) => Some(id.to_string()),
                        _ => None,
                    })
                    .filter(|id| !id.is_empty());
                return id.ok_or_else(|| {
                    JiraError::Decode("upload response did not include an attachment id".into())
                });
            }
            match status {
                StatusCode::TOO_MANY_REQUESTS => {
                    let wait = retry_after(res.headers()).unwrap_or_else(|| backoff(attempt + 1));
                    if attempt >= MAX_RETRIES {
                        return Err(JiraError::RateLimited(wait));
                    }
                    self.limiter.pause(wait).await;
                    attempt += 1;
                }
                StatusCode::UNAUTHORIZED => return Err(JiraError::Auth),
                StatusCode::NOT_FOUND => return Err(JiraError::NotFound),
                s => {
                    let bytes = res.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
                    let messages = serde_json::from_slice::<ErrorBody>(&bytes)
                        .map(ErrorBody::into_messages)
                        .unwrap_or_default();
                    return Err(JiraError::Http { status: s.as_u16(), messages });
                }
            }
        }
    }

    /// Resolves an uploaded attachment's Jira Media Services file id. Jira
    /// Cloud documents `GET /rest/api/3/attachment/content/{id}` (with
    /// redirects left to the caller) as returning a redirect to the media
    /// file:
    /// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/>
    /// The redirect's `Location` path is `/file/<uuid>/binary`; the UUID is
    /// the Media Services id used by ADF `media` nodes (community:
    /// <https://community.developer.atlassian.com/t/create-comment-with-attachment-preview-via-rest-api/99603>).
    /// Redirects are never followed and only the `Location` header is read.
    pub async fn attachment_media_id(&self, attachment_id: &str) -> Result<String> {
        if attachment_id.is_empty() || !attachment_id.bytes().all(|b| b.is_ascii_digit()) {
            return Err(JiraError::Decode("invalid attachment id".into()));
        }
        let mut url = self.base.clone();
        url.set_path(&format!("/rest/api/3/attachment/content/{attachment_id}"));
        // A GET, so safe to retry on a server error or a dropped connection;
        // the media file can lag the upload by a moment.
        let mut attempt = 0u32;
        let res = loop {
            self.limiter.acquire().await;
            let sent = self
                .media_http
                .get(url.clone())
                .header(ACCEPT, "*/*")
                .header(AUTHORIZATION, self.auth.clone())
                .send()
                .await;
            match sent {
                Ok(res) if res.status().is_server_error() && attempt < MAX_RETRIES => {}
                Ok(res) => break res,
                Err(e) if (e.is_connect() || e.is_timeout()) && attempt < MAX_RETRIES => {}
                Err(e) => return Err(e.into()),
            }
            attempt += 1;
            tokio::time::sleep(backoff(attempt)).await;
        };
        let status = res.status();
        if status.is_redirection() {
            let location = res
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| JiraError::Decode("attachment content redirect had no Location".into()))?;
            return media_id_from_location(location).ok_or_else(|| {
                JiraError::Decode("attachment Location did not contain a media file id".into())
            });
        }
        match status {
            StatusCode::UNAUTHORIZED => Err(JiraError::Auth),
            StatusCode::NOT_FOUND => Err(JiraError::NotFound),
            StatusCode::TOO_MANY_REQUESTS => {
                Err(JiraError::RateLimited(retry_after(res.headers()).unwrap_or_else(|| backoff(1))))
            }
            s => Err(JiraError::Http { status: s.as_u16(), messages: vec![] }),
        }
    }

    /// Deletes an attachment: `DELETE /rest/api/3/attachment/{id}`, 204 on
    /// success. Used only to remove an image Quay has just uploaded when its
    /// comment can't be built, so a retry doesn't leave a duplicate behind.
    /// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/#api-rest-api-3-attachment-id-delete>
    pub async fn delete_attachment(&self, attachment_id: &str) -> Result<()> {
        if attachment_id.is_empty() || !attachment_id.bytes().all(|b| b.is_ascii_digit()) {
            return Err(JiraError::Decode("invalid attachment id".into()));
        }
        let path = format!("/rest/api/3/attachment/{attachment_id}");
        self.execute(Method::DELETE, &path, &[], None, RetryPolicy::Idempotent).await?;
        Ok(())
    }

    // ---- transport ---------------------------------------------------------

    async fn get<T: DeserializeOwned>(&self, path: &str, query: &[(&str, String)]) -> Result<T> {
        let bytes = self.execute(Method::GET, path, query, None, RetryPolicy::Idempotent).await?;
        serde_json::from_slice(&bytes).map_err(|e| JiraError::Decode(e.to_string()))
    }

    async fn post<T: DeserializeOwned>(&self, path: &str, body: &Value) -> Result<T> {
        let bytes = self.execute(Method::POST, path, &[], Some(body), RetryPolicy::Idempotent).await?;
        serde_json::from_slice(&bytes).map_err(|e| JiraError::Decode(e.to_string()))
    }

    /// Non-idempotent writes (comments, transitions) are sent once: a 5xx or
    /// network error is never retried, so a reply or transition can't double up.
    async fn post_discard(&self, path: &str, body: &Value) -> Result<()> {
        self.execute(Method::POST, path, &[], Some(body), RetryPolicy::Never).await?;
        Ok(())
    }

    async fn put_discard(&self, path: &str, body: &Value) -> Result<()> {
        self.execute(Method::PUT, path, &[], Some(body), RetryPolicy::Idempotent).await?;
        Ok(())
    }

    /// Sends a request with rate limiting and retries:
    /// 429 waits for `Retry-After` (capped), 5xx and network errors back off
    /// exponentially for reads and idempotent writes only, 401/403 and other
    /// 4xx fail at once.
    async fn execute(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<&Value>,
        retry: RetryPolicy,
    ) -> Result<Vec<u8>> {
        let mut url = self.base.clone();
        url.set_path(path);
        let mut attempt = 0u32;
        loop {
            self.limiter.acquire().await;
            let mut req = self.http.request(method.clone(), url.clone());
            if !query.is_empty() {
                req = req.query(query);
            }
            if let Some(b) = body {
                req = req.json(b);
            }
            let res = match req.send().await {
                Ok(r) => r,
                Err(e)
                    if retry == RetryPolicy::Idempotent
                        && attempt < MAX_RETRIES
                        && (e.is_connect() || e.is_timeout()) =>
                {
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            let status = res.status();
            if status.is_success() {
                return Ok(res.bytes().await?.to_vec());
            }
            match status {
                StatusCode::TOO_MANY_REQUESTS => {
                    let wait = retry_after(res.headers()).unwrap_or_else(|| backoff(attempt + 1));
                    if attempt >= MAX_RETRIES {
                        return Err(JiraError::RateLimited(wait));
                    }
                    tracing::warn!(?wait, "Jira rate limit, pausing");
                    self.limiter.pause(wait).await;
                    attempt += 1;
                }
                StatusCode::UNAUTHORIZED => return Err(JiraError::Auth),
                // A 403 on /myself means the token works for nothing on this site.
                StatusCode::FORBIDDEN if path.ends_with("/myself") => return Err(JiraError::Auth),
                StatusCode::NOT_FOUND => return Err(JiraError::NotFound),
                s if s.is_server_error() && retry == RetryPolicy::Idempotent && attempt < MAX_RETRIES => {
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                }
                s => {
                    let bytes = res.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
                    let messages = serde_json::from_slice::<ErrorBody>(&bytes)
                        .map(ErrorBody::into_messages)
                        .unwrap_or_default();
                    return Err(JiraError::Http { status: s.as_u16(), messages });
                }
            }
        }
    }
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|window| window == needle)
}

/// Extracts the Media Services UUID from an attachment content redirect's
/// `Location` (`https://.../file/<uuid>/binary?...` or a relative path).
#[must_use]
pub fn media_id_from_location(location: &str) -> Option<String> {
    let parsed = match Url::parse(location) {
        Ok(url) => url,
        Err(url::ParseError::RelativeUrlWithoutBase) => {
            let base = Url::parse("https://media.invalid/").ok()?;
            base.join(location).ok()?
        }
        Err(_) => return None,
    };
    let segments: Vec<&str> = parsed.path().split('/').filter(|part| !part.is_empty()).collect();
    for window in segments.windows(3) {
        if window[0] == "file" && is_uuid(window[1]) && window[2] == "binary" {
            return Some(window[1].to_ascii_lowercase());
        }
    }
    None
}

fn clean_keys(project_keys: &[String]) -> Vec<String> {
    let mut keys: Vec<String> = project_keys
        .iter()
        .map(|key| key.trim().to_ascii_uppercase())
        .filter(|key| !key.is_empty())
        .collect();
    keys.sort();
    keys.dedup();
    keys
}

fn dedupe_statuses(statuses: &mut Vec<Status>) {
    let mut seen = HashSet::new();
    statuses.retain(|status| seen.insert(status.name.trim().to_lowercase()));
}

fn parse_named_values(value: Option<&Value>) -> Vec<NamedChoice> {
    value.and_then(Value::as_array).map(|items| parse_named_choices(items)).unwrap_or_default()
}

fn parse_named_choices(items: &[Value]) -> Vec<NamedChoice> {
    items
        .iter()
        .filter_map(|item| {
            // Option fields (select, multi select, radios, checkboxes) carry
            // `value` in Jira; priorities and resolutions carry `name`;
            // user allowed values carry `displayName` and `accountId`.
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| item.get("value").and_then(Value::as_str))
                .or_else(|| item.get("displayName").and_then(Value::as_str))?
                .to_owned();
            let id = match item.get("id") {
                Some(Value::String(id)) => id.clone(),
                Some(Value::Number(id)) => id.to_string(),
                _ => item.get("accountId").and_then(Value::as_str).map(str::to_owned).unwrap_or_default(),
            };
            Some(NamedChoice { id, name })
        })
        .collect()
}

fn parse_transition_fields(fields: Option<&Map<String, Value>>) -> Vec<TransitionField> {
    let Some(fields) = fields else {
        return Vec::new();
    };
    fields
        .iter()
        .filter_map(|(key, value)| {
            let field = value.as_object()?;
            let schema = field.get("schema").and_then(Value::as_object);
            Some(TransitionField {
                key: key.clone(),
                name: field
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|name| !name.is_empty())
                    .unwrap_or(key)
                    .to_owned(),
                required: field.get("required").and_then(Value::as_bool).unwrap_or(false),
                has_default: field.get("hasDefaultValue").and_then(Value::as_bool).unwrap_or(false),
                schema_type: schema
                    .and_then(|schema| schema.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                schema_items: schema
                    .and_then(|schema| schema.get("items"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                allowed_values: parse_named_values(field.get("allowedValues")),
            })
        })
        .collect()
}

/// Editmeta's `fields` object in document order. `serde_json::Map` is a
/// BTreeMap without `preserve_order`, so deserialising into a Value would
/// sort keys; a small map visitor keeps Jira's own order for More fields.
#[derive(Debug)]
struct OrderedEditFields(Vec<(String, RawEditField)>);

impl<'de> Deserialize<'de> for OrderedEditFields {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct FieldsVisitor;

        impl<'de> Visitor<'de> for FieldsVisitor {
            type Value = OrderedEditFields;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a fields object")
            }

            fn visit_map<A>(self, mut map: A) -> std::result::Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut fields = Vec::new();
                while let Some((key, field)) = map.next_entry::<String, RawEditField>()? {
                    fields.push((key, field));
                }
                Ok(OrderedEditFields(fields))
            }
        }

        deserializer.deserialize_map(FieldsVisitor)
    }
}

#[derive(Debug, Deserialize)]
struct RawEditMeta {
    #[serde(default)]
    fields: Option<OrderedEditFields>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawEditField {
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    operations: Option<Vec<String>>,
    #[serde(default)]
    schema: Option<RawFieldSchema>,
    #[serde(default)]
    allowed_values: Option<Vec<Value>>,
}

fn parse_editmeta(meta: RawEditMeta) -> EditMeta {
    let Some(OrderedEditFields(items)) = meta.fields else {
        return EditMeta::default();
    };
    let mut fields = Vec::new();
    for (key, field) in items {
        let editable = field
            .operations
            .as_ref()
            .is_none_or(|ops| ops.iter().any(|op| matches!(op.as_str(), "set" | "add" | "remove")));
        if !editable {
            continue;
        }
        let operations: Vec<String> =
            field.operations.unwrap_or_default().into_iter().map(|op| op.to_ascii_lowercase()).collect();
        let schema = field.schema;
        fields.push(EditableField {
            key: field.key.unwrap_or_else(|| key.clone()),
            name: field.name.filter(|name| !name.is_empty()).unwrap_or(key),
            schema_type: schema.as_ref().and_then(|schema| schema.kind.clone()).unwrap_or_default(),
            schema_items: schema.as_ref().and_then(|schema| schema.items.clone()),
            schema_custom: schema.as_ref().and_then(|schema| schema.custom.clone()),
            operations,
            allowed_values: field.allowed_values.as_deref().map(parse_named_choices).unwrap_or_default(),
            schema_multi: schema.as_ref().is_some_and(RawFieldSchema::is_multi),
        });
    }
    EditMeta { fields }
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_millis(500u64.saturating_mul(1u64 << attempt.min(6)))
}

fn retry_after(h: &HeaderMap) -> Option<Duration> {
    let secs: u64 = h.get(RETRY_AFTER)?.to_str().ok()?.trim().parse().ok()?;
    Some(Duration::from_secs(secs).min(MAX_RETRY_AFTER))
}

/// Percent-encodes a path segment (issue keys are safe, but ids come from responses).
fn encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn normalise_site(input: &str) -> Result<Url> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(JiraError::InvalidSite("empty".into()));
    }
    let with_scheme = if trimmed.contains("://") { trimmed.to_owned() } else { format!("https://{trimmed}") };
    let url = Url::parse(&with_scheme).map_err(|e| JiraError::InvalidSite(e.to_string()))?;
    let host = url.host_str().ok_or_else(|| JiraError::InvalidSite("no host".into()))?.to_owned();
    let local = host == "localhost" || host == "127.0.0.1" || host == "[::1]";
    match url.scheme() {
        "https" => {}
        "http" if local => {}
        _ => return Err(JiraError::InvalidSite("use an https address".into())),
    }
    let mut base = Url::parse(&format!("{}://{}", url.scheme(), host))
        .map_err(|e| JiraError::InvalidSite(e.to_string()))?;
    if let Some(p) = url.port() {
        base.set_port(Some(p)).map_err(|()| JiraError::InvalidSite("bad port".into()))?;
    }
    Ok(base)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn site_normalisation() {
        let ok = |s: &str| normalise_site(s).map(|u| u.to_string()).unwrap();
        assert_eq!(ok("halden.atlassian.net"), "https://halden.atlassian.net/");
        assert_eq!(
            ok("  https://halden.atlassian.net/jira/servicedesk/projects/HAL "),
            "https://halden.atlassian.net/"
        );
        assert_eq!(ok("http://127.0.0.1:4818"), "http://127.0.0.1:4818/");
        assert!(normalise_site("http://halden.atlassian.net").is_err());
        assert!(normalise_site("").is_err());
        assert!(normalise_site("ftp://x").is_err());
    }

    #[test]
    fn approvers_discovery_accepts_the_site_multiuserpicker_and_ignores_approvals_and_groups() {
        // The exact relevant entries from a real site with no sd-approvers
        // field. Approvals (sd-approvals) and Approver groups (groups) are
        // different fields and must not be picked.
        let defs: Vec<RawFieldDef> = serde_json::from_value(json!([
            {"id":"customfield_11300","key":"customfield_11300","name":"Approvers","untranslatedName":"Approvers","custom":true,"orderable":true,"navigable":true,"searchable":true,"clauseNames":["Approvers[User Picker (multiple users)]","cf[11300]","Approvers"],"schema":{"type":"array","items":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker","customId":11300}},
            {"id":"customfield_10900","key":"customfield_10900","name":"Approvals","untranslatedName":"Approvals","custom":true,"orderable":true,"navigable":true,"searchable":true,"clauseNames":["cf[10900]","Approvals","Approvals[Approvals]"],"schema":{"type":"sd-approvals","custom":"com.atlassian.servicedesk.approvals-plugin:sd-approvals","customId":10900}},
            {"id":"customfield_11808","key":"customfield_11808","name":"Approver groups","untranslatedName":"Approver groups","custom":true,"orderable":true,"navigable":true,"searchable":true,"clauseNames":["Approver groups[Group Picker (multiple groups)]","Approver groups","cf[11808]"],"schema":{"type":"array","items":"group","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multigrouppicker","customId":11808}},
            {"id":"customfield_10500","key":"customfield_10500","name":"Request participants","untranslatedName":"Request participants","custom":true,"orderable":true,"navigable":true,"searchable":true,"clauseNames":["Request participants","cf[10500]"],"schema":{"type":"array","items":"user","custom":"com.atlassian.servicedesk:sd-request-participants","customId":10500}}
        ]))
        .unwrap();
        let ids = discover_service_desk_fields(&defs);
        assert_eq!(ids.approvers, ["customfield_11300"]);
        assert_eq!(ids.request_participants, ["customfield_10500"]);
    }

    #[test]
    fn approvers_discovery_prefers_sd_approvers_and_accepts_translated_picker_names() {
        let defs: Vec<RawFieldDef> = serde_json::from_value(json!([
            {"id":"customfield_11300","name":"Approvers","untranslatedName":"Approvers","schema":{"type":"array","items":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker","customId":11300}},
            {"id":"customfield_10050","name":"Genehmiger","untranslatedName":"Approvers","schema":{"type":"array","items":"user","custom":"com.atlassian.servicedesk:sd-approvers","customId":10050}},
            {"id":"customfield_11301","name":"  approvers ","schema":{"type":"array","items":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:people","customId":11301}},
            {"id":"customfield_11302","name":"Approvers","schema":{"type":"array","items":"user","custom":"com.example:other","customId":11302}},
            {"id":"customfield_11303","name":"Approvers","schema":{"type":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:people","customId":11303}},
            {"id":"customfield_11304","name":"Approvers","schema":{"type":"array","items":"group","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multigrouppicker","customId":11304}},
            {"id":"customfield_11305","name":"Approvers","schema":{"type":"array","items":"user","custom":"com.example:multiuserpicker","customId":11305}}
        ]))
        .unwrap();
        let ids = discover_service_desk_fields(&defs);
        // sd-approvers first, then the named multi-user pickers in site order.
        assert_eq!(ids.approvers, ["customfield_10050", "customfield_11300", "customfield_11301"]);
    }

    #[test]
    fn custom_user_fields_keep_localized_names_and_fall_back_to_untranslated_name() {
        let defs: Vec<RawFieldDef> = serde_json::from_value(json!([
            {"id":"customfield_10049","name":"Approvers","custom":true,
              "schema":{"type":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:userpicker","customId":10049}},
            {"id":"customfield_11300","name":"Genehmiger","untranslatedName":"Approvers","custom":true,
              "schema":{"type":"array","items":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker","customId":11300}},
            {"id":"customfield_11301","name":" ","untranslatedName":"Approvers","custom":true,
              "schema":{"type":"array","items":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker","customId":11301}},
            {"id":"customfield_11302","name":"Not a user field","custom":true,
              "schema":{"type":"array","items":"group","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multigrouppicker","customId":11302}}
        ]))
        .unwrap();
        let fields = custom_user_fields(&defs);
        assert_eq!(
            fields,
            vec![
                CustomUserField {
                    id: "customfield_10049".into(),
                    name: "Approvers".into(),
                    untranslated_name: None,
                    multi: false,
                },
                CustomUserField {
                    id: "customfield_11300".into(),
                    name: "Genehmiger".into(),
                    untranslated_name: Some("Approvers".into()),
                    multi: true,
                },
                CustomUserField {
                    id: "customfield_11301".into(),
                    name: "Approvers".into(),
                    untranslated_name: Some("Approvers".into()),
                    multi: true,
                },
            ]
        );
    }

    #[test]
    fn retry_after_is_capped() {
        let mut h = HeaderMap::new();
        h.insert(RETRY_AFTER, HeaderValue::from_static("5"));
        assert_eq!(retry_after(&h), Some(Duration::from_secs(5)));
        h.insert(RETRY_AFTER, HeaderValue::from_static("9999"));
        assert_eq!(retry_after(&h), Some(MAX_RETRY_AFTER));
        h.insert(RETRY_AFTER, HeaderValue::from_static("soon"));
        assert_eq!(retry_after(&h), None);
    }

    const TEST_PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00,
        0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00,
        0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0x00, 0x05,
        0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
        0x60, 0x82,
    ];

    #[tokio::test]
    async fn upload_attachment_sends_multipart_with_token_and_never_retries_5xx() {
        let server = quay_mock::MockServer::start(quay_mock::Fixtures::standard(1_000_000)).await.unwrap();
        let client = JiraClient::new(
            &server.base_url(),
            quay_mock::JIRA_EMAIL,
            &SecretString::from(quay_mock::JIRA_TOKEN.to_owned()),
        )
        .unwrap();
        let id = client.upload_attachment("HAL-1", "depot shot.png", "image/png", TEST_PNG).await.unwrap();
        assert_eq!(id, "93001");
        let requests = server.state().requests();
        let post = requests
            .iter()
            .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-1/attachments")
            .unwrap();
        assert_eq!(post.headers.get("x-atlassian-token").map(String::as_str), Some("no-check"));
        let content_type = post.headers.get("content-type").unwrap();
        assert!(content_type.starts_with("multipart/form-data; boundary="), "{content_type}");
        assert!(post.body.contains("name=\"file\""), "{}", post.body);
        assert!(post.body.contains("filename=\"depot shot.png\""), "{}", post.body);
        assert!(post.body.contains("Content-Type: image/png"), "{}", post.body);
        let media_id = client.attachment_media_id(&id).await.unwrap();
        assert!(crate::media::is_uuid(&media_id), "{media_id}");
        let requests = server.state().requests();
        let redirected = requests
            .iter()
            .find(|r| r.method == "GET" && r.path == "/rest/api/3/attachment/content/93001")
            .unwrap();
        assert_eq!(requests.iter().filter(|r| r.method == "GET").count(), 1);
        assert!(!redirected.path.contains("/file/"));

        // A 5xx on upload is returned immediately, with no second request.
        server.state().clear_requests();
        server.state().fail_next_on(
            "POST",
            "/rest/api/3/issue/HAL-1/attachments",
            quay_mock::Failure::ServerError,
            1,
        );
        assert!(client.upload_attachment("HAL-1", "again.png", "image/png", TEST_PNG).await.is_err());
        assert_eq!(server.state().requests().iter().filter(|r| r.path.ends_with("/attachments")).count(), 1);

        // Invalid mimetype/bytes are refused before any request.
        server.state().clear_requests();
        assert!(client.upload_attachment("HAL-1", "x.png", "image/jpeg", TEST_PNG).await.is_err());
        assert!(server.state().requests().is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn upload_attachment_keeps_non_ascii_filename_as_utf8_multipart() {
        let server = quay_mock::MockServer::start(quay_mock::Fixtures::standard(1_000_000)).await.unwrap();
        let client = JiraClient::new(
            &server.base_url(),
            quay_mock::JIRA_EMAIL,
            &SecretString::from(quay_mock::JIRA_TOKEN.to_owned()),
        )
        .unwrap();
        let name = "café 日本 ü.png";
        let id = client.upload_attachment("HAL-1", name, "image/png", TEST_PNG).await.unwrap();
        assert_eq!(id, "93001");
        let requests = server.state().requests();
        let post = requests
            .iter()
            .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-1/attachments")
            .unwrap();
        assert!(post.body.contains(&format!("name=\"file\"; filename=\"{name}\"")), "{}", post.body);
        assert!(!post.body.contains("filename*="), "{}", post.body);
        assert!(!post.body.contains("caf%C3%A9"), "{}", post.body);
        server.stop().await;
    }

    #[tokio::test]
    async fn attachment_media_id_reports_missing_or_malformed_redirect_locations() {
        // The mock's 303 Location is `/file/<uuid>/binary`; unit tests above
        // cover malformed, missing and unrelated Location paths.
        let server = quay_mock::MockServer::start(quay_mock::Fixtures::standard(1_000_000)).await.unwrap();
        let client = JiraClient::new(
            &server.base_url(),
            quay_mock::JIRA_EMAIL,
            &SecretString::from(quay_mock::JIRA_TOKEN.to_owned()),
        )
        .unwrap();
        match client.attachment_media_id("99999").await {
            Err(JiraError::NotFound) => {}
            other => panic!("expected not found, got {other:?}"),
        }
        assert!(client.attachment_media_id("abc").await.is_err());
        server.stop().await;
    }

    #[test]
    fn media_id_comes_only_from_file_uuid_binary_location_paths() {
        let uuid = "6f1c2a9e-3d4b-4f5a-8c7d-9e0f1a2b3c4d";
        assert_eq!(
            media_id_from_location(&format!("https://media.example/file/{uuid}/binary?token=x")),
            Some(uuid.to_owned())
        );
        assert_eq!(media_id_from_location(&format!("/file/{uuid}/binary")), Some(uuid.to_owned()));
        assert_eq!(media_id_from_location("/file/not-a-uuid/binary"), None);
        assert_eq!(media_id_from_location("/file/6f1c2a9e3d4b4f5a8c7d9e0f1a2b3c4d/binary"), None);
        assert_eq!(media_id_from_location("/download/file/abc/binary"), None);
        assert_eq!(media_id_from_location(&format!("/file/{uuid}")), None);
        assert_eq!(media_id_from_location(""), None);
        assert_eq!(media_id_from_location("not a url"), None);
    }

    #[test]
    fn editmeta_preserves_document_order_and_reads_schema_configuration() {
        // Deserialize from raw JSON text, as the HTTP client does: a
        // serde_json::Value would already have sorted the object keys.
        let body = r#"{
            "fields": {
                "zebra": {
                    "name": "Zebra",
                    "operations": ["set"],
                    "schema": { "type": "string", "custom": "com.atlassian.jira.plugin.system.customfieldtypes:textfield" }
                },
                "customfield_10072": {
                    "name": "Impact",
                    "operations": ["set"],
                    "schema": { "type": "option", "custom": "com.atlassian.jira.plugin.system.customfieldtypes:select" },
                    "allowedValues": [
                        { "id": "102", "value": "Medium" },
                        { "id": "103", "value": "High" }
                    ]
                },
                "alpha": {
                    "name": "Reviewer",
                    "operations": ["set"],
                    "schema": { "type": "user", "custom": "com.atlassian.jira.plugin.system.customfieldtypes:userpicker" }
                },
                "customfield_10079": {
                    "name": "Reviewers",
                    "operations": ["set", "add", "remove"],
                    "schema": {
                        "type": "user",
                        "custom": "com.atlassian.jira.plugin.system.customfieldtypes:people",
                        "configuration": { "isMulti": true }
                    }
                }
            }
        }"#;
        let raw: RawEditMeta = serde_json::from_str(body).unwrap();
        let meta = parse_editmeta(raw);
        let keys: Vec<&str> = meta.fields.iter().map(|field| field.key.as_str()).collect();
        assert_eq!(keys, ["zebra", "customfield_10072", "alpha", "customfield_10079"]);
        assert_eq!(
            meta.fields[1].allowed_values,
            vec![
                NamedChoice { id: "102".into(), name: "Medium".into() },
                NamedChoice { id: "103".into(), name: "High".into() }
            ]
        );
        assert!(!meta.fields[2].schema_multi);
        assert!(meta.fields[3].schema_multi);
        assert_eq!(meta.fields[3].operations, ["set", "add", "remove"]);

        let raw_def: RawFieldDef = serde_json::from_value(json!({
            "id": "customfield_10079",
            "name": "Reviewers",
            "custom": true,
            "schema": {
                "type": "user",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:people",
                "configuration": { "isMulti": true }
            }
        }))
        .unwrap();
        let def = raw_def.field_def();
        assert_eq!(def.schema_type, "user");
        assert_eq!(def.schema_items, None);
        assert!(def.multi);
    }

    #[test]
    fn named_choices_read_user_allowed_values() {
        let choices = parse_named_choices(&[
            json!({ "accountId": "aisha-0005", "displayName": "Aisha Khan" }),
            json!({ "id": "103", "value": "High" }),
            json!({ "id": "102", "name": "Medium" }),
        ]);
        assert_eq!(
            choices,
            vec![
                NamedChoice { id: "aisha-0005".into(), name: "Aisha Khan".into() },
                NamedChoice { id: "103".into(), name: "High".into() },
                NamedChoice { id: "102".into(), name: "Medium".into() }
            ]
        );
    }

    #[test]
    fn transition_screen_detection() {
        assert!(transition_has_screen(Some(true), None));
        assert!(!transition_has_screen(Some(false), None));
        let mut required = Map::new();
        required.insert("resolution".into(), json!({ "required": true }));
        assert!(transition_has_screen(Some(false), Some(&required)));
        let no_fields = Map::new();
        let mut defaulted = Map::new();
        defaulted.insert("resolution".into(), json!({ "required": true, "hasDefaultValue": true }));
        assert!(!transition_has_screen(Some(false), Some(&defaulted)));
        assert!(!transition_has_screen(None, Some(&no_fields)));
    }
}
