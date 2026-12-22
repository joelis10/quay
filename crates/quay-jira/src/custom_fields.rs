//! Classifies Jira custom fields into the sidebar's generic field kinds.
//!
//! Shapes come from `GET /rest/api/3/field` (`schema.type`, `schema.items`,
//! `schema.custom`). Only the standard Jira custom field types Quay renders
//! are classified; app fields and types with no sensible view are hidden,
//! and anything unknown is hidden.
//! <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/#api-rest-api-3-field-get>

use quay_core::CustomFieldKind;

const JST: &str = "com.atlassian.jira.plugin.system.customfieldtypes:";

/// Custom field types that are always hidden, even though their Jira schema
/// looks like a string, number or option. App fields, SLAs, approval records
/// and development panels have no sensible sidebar view.
const HIDDEN_TYPES: &[&str] = &[
    // Service Management SLA and approval/sentiment/language app fields.
    "com.atlassian.servicedesk:sd-sla-field",
    "com.atlassian.servicedesk.approvals-plugin:sd-approvals",
    "com.atlassian.servicedesk.sentiment:sd-sentiment",
    "com.atlassian.servicedesk.servicedesk-lingo-integration-plugin:sd-request-language",
    // App fields such as Tempo Account and Tempo Team.
    "com.atlassian.plugins.atlassian-connect-plugin:io.tempo.jira__account",
    "com.atlassian.plugins.atlassian-connect-plugin:io.tempo.jira__team",
    // Development integration panels.
    "com.atlassian.jira.plugins.jira-development-integration-plugin:devsummarycf",
    "com.atlassian.jira.plugins.jira-development-integration-plugin:vulnerabilitycf",
    "com.atlassian.jira.plugins.jira-development-integration-plugin:designcf",
    // Jira Product Discovery.
    "com.atlassian.jira.plugin.system.customfieldtypes:goals",
    "com.atlassian.jira.plugin.system.customfieldtypes:focus-areas",
    "com.atlassian.jira.plugin.system.customfieldtypes:atlas-project",
    // Greenhopper rank/sprint/epic fields.
    "com.pyxis.greenhopper.jira:gh-lexo-rank",
    "com.pyxis.greenhopper.jira:gh-sprint",
    "com.pyxis.greenhopper.jira:gh-epic-link",
    "com.pyxis.greenhopper.jira:gh-epic-color",
    "com.pyxis.greenhopper.jira:gh-epic-status",
    "com.pyxis.greenhopper.jira:gh-epic-label",
    "com.atlassian.jpo:jpo-custom-field-parent",
    // Service Management incident panels.
    "com.atlassian.jira.modules.servicemanagement.major-incident-entity:major-incident-entity-field-cftype",
    "com.atlassian.jira.modules.servicemanagement.responders-entity:responders-entity-field-cftype",
    "com.atlassian.jira.plugins.service-entity:service-entity-field-cftype",
];

/// Prefixes for hidden app/count fields: Forms counts, Polaris counts and
/// other development or Service Management field families.
const HIDDEN_PREFIXES: &[&str] = &[
    "com.atlassian.jira.plugins.proforma-managed-fields:",
    "jira.polaris:",
    "com.atlassian.servicedesk.sentiment:",
    "com.atlassian.jira.modules.servicemanagement.major-incident-entity:",
    "com.atlassian.jira.modules.servicemanagement.responders-entity:",
    "com.atlassian.jira.plugins.service-entity:",
];

/// True when the custom schema id names a field Quay hides on purpose.
#[must_use]
pub fn is_hidden_custom_type(custom: &str) -> bool {
    HIDDEN_TYPES.contains(&custom) || HIDDEN_PREFIXES.iter().any(|prefix| custom.starts_with(prefix))
}

/// Maps one Jira custom field schema to the sidebar kind, or `None` when it
/// should stay hidden. `multi` is Jira's `configuration.isMulti` for
/// `people` fields (their schema is also `array`/`user` when multi).
#[must_use]
pub fn classify_custom_field(
    schema_type: &str,
    schema_items: Option<&str>,
    schema_custom: Option<&str>,
    multi: bool,
) -> Option<CustomFieldKind> {
    let custom = schema_custom?.trim();
    if custom.is_empty() || is_hidden_custom_type(custom) {
        return None;
    }
    let kind = match (custom, schema_type, schema_items) {
        (c, "string", _) if c == format!("{JST}textfield") => CustomFieldKind::Text,
        (c, "string", _) if c == format!("{JST}textarea") => CustomFieldKind::Paragraph,
        (c, "number", _) if c == format!("{JST}float") => CustomFieldKind::Number,
        (c, "string", _) if c == format!("{JST}url") => CustomFieldKind::Url,
        (c, "date", _) if c == format!("{JST}datepicker") => CustomFieldKind::Date,
        (c, "datetime", _) if c == format!("{JST}datetime") => CustomFieldKind::DateTime,
        (c, "option", _) if c == format!("{JST}select") || c == format!("{JST}radiobuttons") => {
            CustomFieldKind::Select
        }
        (c, "array", Some("option"))
            if c == format!("{JST}multiselect") || c == format!("{JST}multicheckboxes") =>
        {
            CustomFieldKind::MultiSelect
        }
        (c, "user", _) if c == format!("{JST}userpicker") => CustomFieldKind::User,
        (c, "user", _) if c == format!("{JST}people") && !multi => CustomFieldKind::User,
        (c, "user", _) if c == format!("{JST}people") && multi => CustomFieldKind::MultiUser,
        (c, "array", Some("user")) if c == format!("{JST}multiuserpicker") => CustomFieldKind::MultiUser,
        (c, "array", Some("user")) if c == format!("{JST}people") && multi => CustomFieldKind::MultiUser,
        (c, "array", Some("string")) if c == format!("{JST}labels") => CustomFieldKind::Labels,
        (c, "option-with-child", _) if c == format!("{JST}cascadingselect") => CustomFieldKind::Cascading,
        (c, "array", Some("version")) if c == format!("{JST}multiversion") => CustomFieldKind::Versions,
        (c, "array", Some("group"))
            if c == format!("{JST}grouppicker") || c == format!("{JST}multigrouppicker") =>
        {
            CustomFieldKind::Groups
        }
        (c, "group", _) if c == format!("{JST}grouppicker") => CustomFieldKind::Groups,
        _ => return None,
    };
    Some(kind)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// Schema entries copied from a real site's `GET /rest/api/3/field`,
    /// keeping the real Jira schemas (names and values are fictional).
    fn real_shapes() -> Vec<Value> {
        serde_json::from_value(serde_json::json!([
            {"id":"customfield_11835","name":"Booking Reference","custom":true,
             "schema":{"type":"string","custom":"com.atlassian.jira.plugin.system.customfieldtypes:textfield","customId":11835}},
            {"id":"customfield_11839","name":"Opportunity value","custom":true,
             "schema":{"type":"string","custom":"com.atlassian.jira.plugin.system.customfieldtypes:textfield","customId":11839}},
            {"id":"customfield_11840","name":"Value","custom":true,
             "schema":{"type":"number","custom":"com.atlassian.jira.plugin.system.customfieldtypes:float","customId":11840}},
            {"id":"customfield_11872","name":"Affected URL","custom":true,
             "schema":{"type":"string","custom":"com.atlassian.jira.plugin.system.customfieldtypes:url","customId":11872}},
            {"id":"customfield_11801","name":"Start date","custom":true,
             "schema":{"type":"date","custom":"com.atlassian.jira.plugin.system.customfieldtypes:datepicker","customId":11801}},
            {"id":"customfield_12007","name":"Pending close since","custom":true,
             "schema":{"type":"datetime","custom":"com.atlassian.jira.plugin.system.customfieldtypes:datetime","customId":12007}},
            {"id":"customfield_11841","name":"Tier","custom":true,
             "schema":{"type":"option","custom":"com.atlassian.jira.plugin.system.customfieldtypes:select","customId":11841}},
            {"id":"customfield_11834","name":"Authorized","custom":true,
             "schema":{"type":"array","items":"option","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes","customId":11834}},
            {"id":"customfield_11842","name":"Channels","custom":true,
             "schema":{"type":"array","items":"option","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multiselect","customId":11842}},
            {"id":"customfield_11843","name":"Rating","custom":true,
             "schema":{"type":"option","custom":"com.atlassian.jira.plugin.system.customfieldtypes:radiobuttons","customId":11843}},
            {"id":"customfield_12172","name":"Incident manager","custom":true,
             "schema":{"type":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:userpicker","customId":12172}},
            {"id":"customfield_11300","name":"Approvers","custom":true,
             "schema":{"type":"array","items":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker","customId":11300}},
            {"id":"customfield_11939","name":"Idea archived by","custom":true,
             "schema":{"type":"array","items":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:people","customId":11939,"configuration":{"isMulti":true}}},
            {"id":"customfield_11844","name":"Escalation contacts","custom":true,
             "schema":{"type":"array","items":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:people","customId":11844,"configuration":{"isMulti":true}}},
            {"id":"customfield_11845","name":"Reviewer","custom":true,
             "schema":{"type":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:people","customId":11845,"configuration":{"isMulti":false}}},
            {"id":"customfield_11848","name":"Depot contacts","custom":true,
             "schema":{"type":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:people","customId":11848,"configuration":{"isMulti":true}}},
            {"id":"customfield_11846","name":"Tags","custom":true,
             "schema":{"type":"array","items":"string","custom":"com.atlassian.jira.plugin.system.customfieldtypes:labels","customId":11846}},
            {"id":"customfield_11814","name":"Backout plan","custom":true,
             "schema":{"type":"string","custom":"com.atlassian.jira.plugin.system.customfieldtypes:textarea","customId":11814}},
            {"id":"customfield_11823","name":"Product categorization","custom":true,
             "schema":{"type":"option-with-child","custom":"com.atlassian.jira.plugin.system.customfieldtypes:cascadingselect","customId":11823}},
            {"id":"customfield_10300","name":"Release Version History","custom":true,
             "schema":{"type":"array","items":"version","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multiversion","customId":10300}},
            {"id":"customfield_11808","name":"Approver groups","custom":true,
             "schema":{"type":"array","items":"group","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multigrouppicker","customId":11808}},
            {"id":"customfield_11847","name":"Sponsor group","custom":true,
             "schema":{"type":"group","custom":"com.atlassian.jira.plugin.system.customfieldtypes:grouppicker","customId":11847}},
            {"id":"customfield_11200","name":"Development","custom":true,
             "schema":{"type":"any","custom":"com.atlassian.jira.plugins.jira-development-integration-plugin:devsummarycf","customId":11200}},
            {"id":"customfield_11833","name":"Vulnerability","custom":true,
             "schema":{"type":"any","custom":"com.atlassian.jira.plugins.jira-development-integration-plugin:vulnerabilitycf","customId":11833}},
            {"id":"customfield_11832","name":"Design","custom":true,
             "schema":{"type":"array","items":"design.field.name","custom":"com.atlassian.jira.plugins.jira-development-integration-plugin:designcf","customId":11832}},
            {"id":"customfield_11838","name":"Time to close after resolution","custom":true,
             "schema":{"type":"sd-servicelevelagreement","custom":"com.atlassian.servicedesk:sd-sla-field","customId":11838}},
            {"id":"customfield_11816","name":"Open forms","custom":true,
             "schema":{"type":"number","custom":"com.atlassian.jira.plugins.proforma-managed-fields:forms-open-field-cftype","customId":11816}},
            {"id":"customfield_11817","name":"Submitted forms","custom":true,
             "schema":{"type":"number","custom":"com.atlassian.jira.plugins.proforma-managed-fields:forms-submitted-field-cftype","customId":11817}},
            {"id":"customfield_11819","name":"Total forms","custom":true,
             "schema":{"type":"number","custom":"com.atlassian.jira.plugins.proforma-managed-fields:forms-total-field-cftype","customId":11819}},
            {"id":"customfield_11944","name":"Comments","custom":true,
             "schema":{"type":"number","custom":"jira.polaris:count-issue-comments","customId":11944}},
            {"id":"customfield_11943","name":"Insights","custom":true,
             "schema":{"type":"number","custom":"jira.polaris:count-insights","customId":11943}},
            {"id":"customfield_11942","name":"Atlassian project status","custom":true,
             "schema":{"type":"string","custom":"jira.polaris:atlassian-project-status","customId":11942}},
            {"id":"io.tempo.jira__account","name":"Account","custom":true,
             "schema":{"type":"option2","custom":"com.atlassian.plugins.atlassian-connect-plugin:io.tempo.jira__account","customId":10600}},
            {"id":"io.tempo.jira__team","name":"Tempo Team","custom":true,
             "schema":{"type":"option2","custom":"com.atlassian.plugins.atlassian-connect-plugin:io.tempo.jira__team","customId":10022}},
            {"id":"customfield_10900","name":"Approvals","custom":true,
             "schema":{"type":"sd-approvals","custom":"com.atlassian.servicedesk.approvals-plugin:sd-approvals","customId":10900}},
            {"id":"customfield_11836","name":"Sentiment","custom":true,
             "schema":{"type":"array","items":"sd-sentiment","custom":"com.atlassian.servicedesk.sentiment:sd-sentiment","customId":11836}},
            {"id":"customfield_11800","name":"Request language","custom":true,
             "schema":{"type":"sd-request-lang","custom":"com.atlassian.servicedesk.servicedesk-lingo-integration-plugin:sd-request-language","customId":11800}},
            {"id":"customfield_10011","name":"Rank","custom":true,
             "schema":{"type":"any","custom":"com.pyxis.greenhopper.jira:gh-lexo-rank","customId":10011}},
            {"id":"customfield_10006","name":"Sprint","custom":true,
             "schema":{"type":"array","items":"json","custom":"com.pyxis.greenhopper.jira:gh-sprint","customId":10006}},
            {"id":"customfield_10010","name":"Epic Color","custom":true,
             "schema":{"type":"string","custom":"com.pyxis.greenhopper.jira:gh-epic-color","customId":10010}},
            {"id":"customfield_10007","name":"Epic Link","custom":true,
             "schema":{"type":"any","custom":"com.pyxis.greenhopper.jira:gh-epic-link","customId":10007}},
            {"id":"customfield_10009","name":"Epic Status","custom":true,
             "schema":{"type":"option","custom":"com.pyxis.greenhopper.jira:gh-epic-status","customId":10009}},
            {"id":"customfield_10008","name":"Epic Name","custom":true,
             "schema":{"type":"string","custom":"com.pyxis.greenhopper.jira:gh-epic-label","customId":10008}},
            {"id":"customfield_11822","name":"Major incident","custom":true,
             "schema":{"type":"string","custom":"com.atlassian.jira.modules.servicemanagement.major-incident-entity:major-incident-entity-field-cftype","customId":11822}},
            {"id":"customfield_11806","name":"Responders","custom":true,
             "schema":{"type":"array","items":"string","custom":"com.atlassian.jira.modules.servicemanagement.responders-entity:responders-entity-field-cftype","customId":11806}},
            {"id":"customfield_11809","name":"Affected services","custom":true,
             "schema":{"type":"array","items":"service-entity-field","custom":"com.atlassian.jira.plugins.service-entity:service-entity-field-cftype","customId":11809}},
            {"id":"customfield_12073","name":"Atlassian Project","custom":true,
             "schema":{"type":"atlas-project","custom":"com.atlassian.jira.plugin.system.customfieldtypes:atlas-project","customId":12073}},
            {"id":"customfield_11837","name":"Goals","custom":true,
             "schema":{"type":"array","items":"Goals","custom":"com.atlassian.jira.plugin.system.customfieldtypes:goals","customId":11837}},
            {"id":"customfield_11905","name":"Focus Areas","custom":true,
             "schema":{"type":"array","items":"Focus Areas","custom":"com.atlassian.jira.plugin.system.customfieldtypes:focus-areas","customId":11905}},
            {"id":"customfield_11807","name":"Work category","custom":true,
             "schema":{"type":"string","custom":"com.atlassian.jira.plugins.work-category-field:work-category-field-cftype","customId":11807}},
            {"id":"customfield_99999","name":"Mystery","custom":true,
             "schema":{"type":"string","custom":"com.example:unknown","customId":99999}}
        ]))
        .unwrap_or_default()
    }

    #[test]
    fn classifies_every_supported_real_shape() {
        let defs = real_shapes();
        let kind_of = |id: &str| {
            let def = defs.iter().find(|d| d["id"] == id).unwrap();
            let schema = &def["schema"];
            let multi = schema["configuration"]["isMulti"].as_bool().unwrap_or(false);
            classify_custom_field(
                schema["type"].as_str().unwrap_or_default(),
                schema["items"].as_str(),
                schema["custom"].as_str(),
                multi,
            )
        };
        assert_eq!(kind_of("customfield_11835"), Some(CustomFieldKind::Text));
        assert_eq!(kind_of("customfield_11840"), Some(CustomFieldKind::Number));
        assert_eq!(kind_of("customfield_11872"), Some(CustomFieldKind::Url));
        assert_eq!(kind_of("customfield_11801"), Some(CustomFieldKind::Date));
        assert_eq!(kind_of("customfield_12007"), Some(CustomFieldKind::DateTime));
        assert_eq!(kind_of("customfield_11841"), Some(CustomFieldKind::Select));
        assert_eq!(kind_of("customfield_11843"), Some(CustomFieldKind::Select));
        assert_eq!(kind_of("customfield_11834"), Some(CustomFieldKind::MultiSelect));
        assert_eq!(kind_of("customfield_11842"), Some(CustomFieldKind::MultiSelect));
        assert_eq!(kind_of("customfield_12172"), Some(CustomFieldKind::User));
        assert_eq!(kind_of("customfield_11845"), Some(CustomFieldKind::User));
        assert_eq!(kind_of("customfield_11300"), Some(CustomFieldKind::MultiUser));
        assert_eq!(kind_of("customfield_11939"), Some(CustomFieldKind::MultiUser));
        assert_eq!(kind_of("customfield_11844"), Some(CustomFieldKind::MultiUser));
        assert_eq!(kind_of("customfield_11848"), Some(CustomFieldKind::MultiUser));
        assert_eq!(kind_of("customfield_11846"), Some(CustomFieldKind::Labels));
        assert_eq!(kind_of("customfield_11814"), Some(CustomFieldKind::Paragraph));
        assert_eq!(kind_of("customfield_11823"), Some(CustomFieldKind::Cascading));
        assert_eq!(kind_of("customfield_10300"), Some(CustomFieldKind::Versions));
        assert_eq!(kind_of("customfield_11808"), Some(CustomFieldKind::Groups));
        assert_eq!(kind_of("customfield_11847"), Some(CustomFieldKind::Groups));
    }

    #[test]
    fn hides_every_explicit_type_and_unknown_types() {
        let defs = real_shapes();
        let hidden = [
            "customfield_11200",
            "customfield_11833",
            "customfield_11832",
            "customfield_11838",
            "customfield_11816",
            "customfield_11817",
            "customfield_11819",
            "customfield_11944",
            "customfield_11943",
            "customfield_11942",
            "io.tempo.jira__account",
            "io.tempo.jira__team",
            "customfield_10900",
            "customfield_11836",
            "customfield_11800",
            "customfield_10011",
            "customfield_10006",
            "customfield_10010",
            "customfield_10007",
            "customfield_10009",
            "customfield_10008",
            "customfield_11822",
            "customfield_11806",
            "customfield_11809",
            "customfield_12073",
            "customfield_11837",
            "customfield_11905",
            "customfield_11807",
            "customfield_99999",
        ];
        for id in hidden {
            let def = defs.iter().find(|d| d["id"] == id).unwrap();
            let schema = &def["schema"];
            let multi = schema["configuration"]["isMulti"].as_bool().unwrap_or(false);
            let kind = classify_custom_field(
                schema["type"].as_str().unwrap_or_default(),
                schema["items"].as_str(),
                schema["custom"].as_str(),
                multi,
            );
            assert_eq!(kind, None, "{id} should be hidden");
        }
        assert_eq!(classify_custom_field("string", None, None, false), None);
        assert_eq!(classify_custom_field("string", None, Some(""), false), None);
        assert_eq!(classify_custom_field("string", None, Some("com.example:unknown"), false), None);
    }
}
