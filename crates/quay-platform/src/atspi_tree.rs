//! Pure AT-SPI tree search for Linux browser address reading.
//!
//! The AT-SPI D-Bus adapter (Linux only) implements [`AtspiNode`] over
//! `zbus`; unit tests implement it with fake trees so no accessibility bus is
//! needed. Contracts used:
//! - `org.a11y.atspi.Accessible`: `GetRole` (AT-SPI role enum),
//!   `GetChildren`, `GetState` bitset, `Name` property
//!   (<https://ubuntu.com/os/docs/latest/reference/graphical-interface/at-spi-dbus-xml-interfaces/org.a11y.atspi.Accessible>).
//! - `org.a11y.atspi.Text`: `GetText(start, end)` with `-1` meaning the end
//!   (<https://ubuntu.com/os/docs/latest/reference/graphical-interface/at-spi-dbus-xml-interfaces/org.a11y.atspi.Text>).
//! - Role numbers from `atspi-constants.h` (frame 23, panel 39, button 43,
//!   toggle button 62, tool bar 63, window 69, application 75, entry 79,
//!   document web 95, combo box 11).
//! - State bits from `atspi-constants.h`: active 1, editable 7, focused 12,
//!   showing 25, visible 30 (word index `bit / 32`, bit `1 << (bit % 32)`).
//!
//! Everything is bounded by one shared node budget, a depth limit and a
//! deadline; when the budget cuts a scan short the caller records no URL.
//! Names of controls are localised; selection is role plus position (the
//! first editable entry or combo box in the toolbar), with a list of known
//! address-bar names only as a tiebreak.

use std::cell::Cell;
use std::time::{Duration, Instant};

use crate::activity::{
    BrowserKind, BrowserPage, browser_page_from_omnibox, chromium_private_label, title_has_private_suffix,
    title_marks_private,
};

/// Node visits allowed across one snapshot.
pub(crate) const ATSPI_NODE_LIMIT: usize = 400;
/// Maximum depth below the frame/toolbar the search descends.
pub(crate) const ATSPI_DEPTH_LIMIT: usize = 16;
/// Total time allowed for one tree search (D-Bus call timeout is set to this).
pub(crate) const ATSPI_TIME_BUDGET: Duration = Duration::from_millis(150);

/// AT-SPI state bits (`atspi-constants.h`).
const STATE_ACTIVE: usize = 1;
const STATE_EDITABLE: usize = 7;
const STATE_FOCUSED: usize = 12;

/// The subset of AT-SPI roles the search needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AtspiRole {
    ComboBox,
    Frame,
    ToolBar,
    Button,
    ToggleButton,
    Entry,
    DocumentWeb,
    Other,
}

impl AtspiRole {
    /// Maps the numeric `org.a11y.atspi.Accessible.GetRole` value.
    #[must_use]
    pub(crate) fn from_numeric(raw: u32) -> Self {
        match raw {
            11 => Self::ComboBox,
            23 | 69 => Self::Frame,
            43 => Self::Button,
            62 => Self::ToggleButton,
            63 => Self::ToolBar,
            79 => Self::Entry,
            95 => Self::DocumentWeb,
            _ => Self::Other,
        }
    }
}

/// Any failed or cut-short node read. The caller fails closed (records no URL).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AtspiError;

/// Small read-only trait over one AT-SPI accessible object. Methods mirror
/// the AT-SPI calls the Linux adapter makes; fake trees implement it in tests.
pub(crate) trait AtspiNode: Clone {
    fn role(&self) -> Result<AtspiRole, AtspiError>;
    fn name(&self) -> Result<String, AtspiError>;
    fn children(&self) -> Result<Vec<Self>, AtspiError>;
    fn states(&self) -> Result<Vec<u32>, AtspiError>;
    fn text(&self) -> Result<String, AtspiError>;
}

/// Shared node, depth-free time and cut-short tracking for one read attempt.
#[derive(Debug)]
pub(crate) struct ScanBudget {
    deadline: Instant,
    remaining: Cell<usize>,
    cut_short: Cell<bool>,
    timed_out: Cell<bool>,
}

impl ScanBudget {
    #[must_use]
    pub(crate) fn new() -> Self {
        Self::with_limits(ATSPI_NODE_LIMIT, ATSPI_TIME_BUDGET)
    }

    #[must_use]
    pub(crate) fn with_limits(nodes: usize, timeout: Duration) -> Self {
        Self {
            deadline: Instant::now() + timeout,
            remaining: Cell::new(nodes),
            cut_short: Cell::new(false),
            timed_out: Cell::new(false),
        }
    }

    /// Counts one node visit. Returns false once the node budget or deadline
    /// is exhausted and marks the scan as cut short.
    pub(crate) fn visit(&self) -> bool {
        if self.timed_out() {
            self.cut_short.set(true);
            return false;
        }
        let remaining = self.remaining.get();
        if remaining == 0 {
            self.cut_short.set(true);
            return false;
        }
        self.remaining.set(remaining - 1);
        true
    }

    /// True once the deadline passed; marks the scan cut short.
    pub(crate) fn expired(&self) -> bool {
        if Instant::now() >= self.deadline {
            self.cut_short.set(true);
            self.timed_out.set(true);
            return true;
        }
        false
    }

    pub(crate) fn remaining_nodes(&self) -> usize {
        self.remaining.get()
    }

    pub(crate) fn mark_cut_short(&self) {
        self.cut_short.set(true);
    }

    #[must_use]
    pub(crate) fn cut_short(&self) -> bool {
        self.cut_short.get()
    }

    #[must_use]
    pub(crate) fn timed_out(&self) -> bool {
        let timed_out = self.timed_out.get() || Instant::now() >= self.deadline;
        if timed_out {
            self.cut_short.set(true);
        }
        timed_out
    }
}

impl Default for ScanBudget {
    fn default() -> Self {
        Self::new()
    }
}

/// One address-bar candidate found in the toolbar, with its frame so cache
/// hits can re-check frame private signals.
#[derive(Debug, Clone)]
pub(crate) struct AddressMatch<N> {
    pub node: N,
    pub frame: Option<N>,
}

/// Outcome of searching an application tree.
#[derive(Debug, Clone)]
pub(crate) struct TreeScan<N> {
    pub address: Option<AddressMatch<N>>,
    pub private: bool,
    pub cut_short: bool,
    pub timed_out: bool,
}

impl<N> TreeScan<N> {
    fn empty() -> Self {
        Self { address: None, private: false, cut_short: false, timed_out: false }
    }
}

/// Whether a window title or frame name marks a private window, mirroring
/// the macOS rules and the existing Linux title markers.
#[must_use]
pub(crate) fn window_marks_private(kind: BrowserKind, title: &str) -> bool {
    match kind {
        BrowserKind::Chromium | BrowserKind::Safari => title_marks_private(title),
        BrowserKind::Firefox => title_marks_private(title) || title_has_private_suffix(title),
        // No documented private-window accessibility signal; title markers
        // are still respected so a private title never records a page.
        BrowserKind::WebKit | BrowserKind::Ladybird => title_marks_private(title),
    }
}

/// Private-signal re-check for a cached address read: both the window title
/// and the accessible frame name are checked again before trusting cached
/// text.
#[must_use]
pub(crate) fn cached_reading_is_private(kind: BrowserKind, title: &str, frame_name: &str) -> bool {
    window_marks_private(kind, title) || window_marks_private(kind, frame_name)
}

/// Known address-bar accessible names used only as a tiebreak when a toolbar
/// holds several editable fields. Names are localised, so this list is never
/// required: role plus position decides when nothing matches.
const ADDRESS_BAR_NAMES: &[&str] = &[
    // Chromium / Chrome / Helium / Vivaldi / Edge
    "address and search bar",
    "search or type url",
    "search or type web address",
    "search or enter address",
    "address and search bar in a private window",
    "barre d'adresse et de recherche",
    "barra de direcciones y búsqueda",
    "barra de endereço e pesquisa",
    "adress- und suchleiste",
    "adres- en zoekbalk",
    "barra degli indirizzi e di ricerca",
    "адресная строка и поиск",
    "поиск или ввод адреса",
    "アドレスバーと検索バー",
    // Firefox / Zen and other Gecko browsers
    "search or enter address",
    "search with google or enter address",
    "search with duckduckgo or enter address",
    "search with bing or enter address",
    "buscar o escribir dirección",
    "buscar o ingresar dirección",
    "pesquisar ou digitar endereço",
    "suchen oder adresse eingeben",
    "rechercher ou saisir une adresse",
    "zoeken of adres invoeren",
    "cerca o digita indirizzo",
    "поиск или ввод адреса",
    "アドレスを入力または検索",
];

fn normalize_words(text: &str) -> String {
    text.trim().to_lowercase().replace(['’', '‘'], "'").split_whitespace().collect::<Vec<_>>().join(" ")
}

#[must_use]
pub(crate) fn is_known_address_name(name: &str) -> bool {
    let normalized = normalize_words(name);
    !normalized.is_empty() && ADDRESS_BAR_NAMES.iter().any(|known| normalize_words(known) == normalized)
}

fn normalize_compact(text: &str) -> String {
    text.chars().filter(|ch| ch.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// Known Firefox-family accessible display names, grouped by app id family.
/// Matching is exact after normalisation: no prefix matching.
fn known_display_names(app_id: &str) -> &'static [&'static str] {
    let id = app_id.trim().to_ascii_lowercase();
    if id.contains("firefox") {
        &["firefox", "firefox esr", "firefox developer edition", "firefox nightly"]
    } else if id.contains("zen") {
        &["zen", "zen browser"]
    } else if id.contains("librewolf") {
        &["librewolf"]
    } else if id.contains("waterfox") {
        &["waterfox"]
    } else if id.contains("floorp") {
        &["floorp"]
    } else {
        &[]
    }
}

/// Exact normalised candidate names for matching a browser's accessible
/// application when the X11 PID doesn't match (Flatpak sandbox PIDs differ):
/// the app id, its last dotted component, the supplied display/WM_CLASS name,
/// or a known browser display name for that family. No prefix matching.
fn push_candidate(out: &mut Vec<String>, raw: &str) {
    let normalized = normalize_compact(raw);
    if normalized.len() >= 2 && !out.contains(&normalized) {
        out.push(normalized);
    }
}

#[must_use]
pub(crate) fn app_name_candidates(app_id: &str, app_name: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    push_candidate(&mut out, app_id);
    let id = app_id.trim();
    if !id.is_empty() {
        let trimmed = id.strip_suffix(".desktop").unwrap_or(id);
        if let Some(last) = trimmed.rsplit('.').next() {
            push_candidate(&mut out, last);
        }
    }
    push_candidate(&mut out, app_name);
    for known in known_display_names(app_id) {
        push_candidate(&mut out, known);
    }
    out
}

/// Exact normalised match against the candidate list. Deliberately no prefix
/// matching, so `OrionGtk` does not match `Orion` and `Firefox Beta` does not
/// match `Firefox`.
#[must_use]
pub(crate) fn app_name_matches(accessible_name: &str, candidates: &[String]) -> bool {
    let accessible = normalize_compact(accessible_name);
    accessible.len() >= 2 && candidates.iter().any(|candidate| candidate == &accessible)
}

fn has_state(states: &[u32], bit: usize) -> bool {
    states.get(bit / 32).is_some_and(|word| word & (1_u32 << (bit % 32)) != 0)
}

fn is_editable(node: &impl AtspiNode, budget: &ScanBudget) -> bool {
    if budget.expired() {
        return false;
    }
    match node.states() {
        Ok(states) => has_state(&states, STATE_EDITABLE),
        Err(_) => {
            budget.mark_cut_short();
            false
        }
    }
}

fn is_active_frame(node: &impl AtspiNode, budget: &ScanBudget) -> bool {
    if budget.expired() {
        return false;
    }
    match node.states() {
        Ok(states) => has_state(&states, STATE_ACTIVE) || has_state(&states, STATE_FOCUSED),
        Err(_) => {
            budget.mark_cut_short();
            false
        }
    }
}

/// Searches an accessible application for the address bar in its active
/// frame's toolbar. Returns a private/cut-short signal so callers fail closed.
pub(crate) fn scan_for_address<N: AtspiNode>(
    kind: BrowserKind,
    title: &str,
    app: &N,
    budget: &ScanBudget,
) -> TreeScan<N> {
    scan_app(kind, Some(title), app, budget, false)
}

/// Searches any frame of an application (used only to tell whether a running
/// browser has built its address bar yet when Settings checks restart hints,
/// where the browser is not focused).
pub(crate) fn scan_for_address_any_frame<N: AtspiNode>(
    kind: BrowserKind,
    app: &N,
    budget: &ScanBudget,
) -> TreeScan<N> {
    scan_app(kind, None, app, budget, true)
}

fn scan_app<N: AtspiNode>(
    kind: BrowserKind,
    title: Option<&str>,
    app: &N,
    budget: &ScanBudget,
    any_frame: bool,
) -> TreeScan<N> {
    let mut scan = TreeScan::empty();
    if let Some(title) = title
        && window_marks_private(kind, title)
    {
        scan.private = true;
        return scan;
    }
    if !budget.visit() || budget.expired() {
        finish(&mut scan, budget);
        return scan;
    }
    let app_children = match app.children() {
        Ok(children) => children,
        Err(_) => {
            budget.mark_cut_short();
            finish(&mut scan, budget);
            return scan;
        }
    };
    let mut frames: Vec<(N, bool, String)> = Vec::new();
    for child in app_children {
        if frames.len() >= 16 {
            budget.mark_cut_short();
            break;
        }
        if !budget.visit() || budget.expired() {
            break;
        }
        let Ok(role) = child.role() else {
            budget.mark_cut_short();
            break;
        };
        if role != AtspiRole::Frame {
            continue;
        }
        let name = match child.name() {
            Ok(name) => name,
            Err(_) => {
                budget.mark_cut_short();
                break;
            }
        };
        let active = is_active_frame(&child, budget);
        if budget.cut_short() {
            break;
        }
        frames.push((child, active, name));
    }
    if budget.cut_short() {
        finish(&mut scan, budget);
        return scan;
    }
    if any_frame {
        // Active windows first, then the rest, so a focused browser's field
        // is found early; stop at the first frame with an address bar.
        frames.sort_by_key(|(_, active, _)| !*active);
        for (frame, _, name) in frames {
            if budget.cut_short() || budget.expired() {
                break;
            }
            scan_frame(kind, &frame, &name, budget, &mut scan);
            if scan.private || scan.address.is_some() || budget.cut_short() {
                break;
            }
        }
    } else if let Some((frame, _, name)) = choose_frame(frames, title.unwrap_or("")) {
        if window_marks_private(kind, &name) {
            scan.private = true;
        } else {
            scan_frame(kind, &frame, &name, budget, &mut scan);
        }
    }
    finish(&mut scan, budget);
    scan
}

fn scan_frame<N: AtspiNode>(
    kind: BrowserKind,
    frame: &N,
    frame_name: &str,
    budget: &ScanBudget,
    scan: &mut TreeScan<N>,
) {
    if window_marks_private(kind, frame_name) {
        scan.private = true;
        return;
    }
    // Find the toolbar(s) inside the frame without entering web content.
    let frame_children = match frame.children() {
        Ok(children) => children,
        Err(_) => {
            budget.mark_cut_short();
            return;
        }
    };
    let mut stack: Vec<(N, usize)> = frame_children.into_iter().rev().map(|node| (node, 1)).collect();
    while let Some((node, depth)) = stack.pop() {
        if !budget.visit() || budget.expired() {
            break;
        }
        let Ok(role) = node.role() else {
            budget.mark_cut_short();
            break;
        };
        if role == AtspiRole::DocumentWeb {
            continue;
        }
        if role == AtspiRole::ToolBar {
            scan_toolbar(kind, &node, budget, scan);
            if scan.address.is_some()
                && let Some(address) = scan.address.as_mut()
                && address.frame.is_none()
            {
                address.frame = Some(frame.clone());
            }
            if scan.private || scan.address.is_some() || budget.cut_short() {
                break;
            }
            continue;
        }
        if depth >= ATSPI_DEPTH_LIMIT {
            continue;
        }
        match node.children() {
            Ok(children) => {
                let remaining = budget.remaining_nodes();
                let take = children.len().min(remaining.saturating_add(1));
                if children.len() > remaining {
                    budget.mark_cut_short();
                }
                for child in children.into_iter().take(take).rev() {
                    stack.push((child, depth + 1));
                }
            }
            Err(_) => {
                budget.mark_cut_short();
                break;
            }
        }
    }
}

fn finish<N>(scan: &mut TreeScan<N>, budget: &ScanBudget) {
    scan.timed_out = budget.timed_out();
    scan.cut_short = budget.cut_short();
    if scan.cut_short {
        scan.address = None;
    }
    if scan.private {
        scan.address = None;
    }
}

fn choose_frame<N>(frames: Vec<(N, bool, String)>, title: &str) -> Option<(N, bool, String)> {
    if frames.is_empty() {
        return None;
    }
    if let Some(index) = frames.iter().position(|(_, active, _)| *active) {
        return frames.into_iter().nth(index);
    }
    let wanted = normalize_words(title);
    if let Some(index) =
        frames.iter().position(|(_, _, name)| !wanted.is_empty() && normalize_words(name) == wanted)
    {
        return frames.into_iter().nth(index);
    }
    if frames.len() == 1 {
        return frames.into_iter().next();
    }
    None
}

fn scan_toolbar<N: AtspiNode>(kind: BrowserKind, toolbar: &N, budget: &ScanBudget, scan: &mut TreeScan<N>) {
    let children = match toolbar.children() {
        Ok(children) => children,
        Err(_) => {
            budget.mark_cut_short();
            return;
        }
    };
    let mut first: Option<AddressMatch<N>> = None;
    let mut named: Option<AddressMatch<N>> = None;
    let mut stack: Vec<(N, usize)> = children.into_iter().rev().map(|node| (node, 1)).collect();
    while let Some((node, depth)) = stack.pop() {
        if !budget.visit() || budget.expired() {
            break;
        }
        let Ok(role) = node.role() else {
            budget.mark_cut_short();
            break;
        };
        if matches!(role, AtspiRole::DocumentWeb | AtspiRole::ToolBar) {
            continue;
        }
        if kind == BrowserKind::Chromium
            && depth == 1
            && matches!(role, AtspiRole::Button | AtspiRole::ToggleButton)
        {
            match node.name() {
                Ok(name) if chromium_private_label(&name) => {
                    scan.private = true;
                    return;
                }
                Ok(_) => {}
                Err(_) => {
                    budget.mark_cut_short();
                    break;
                }
            }
        }
        if matches!(role, AtspiRole::Entry | AtspiRole::ComboBox) {
            let editable = is_editable(&node, budget);
            if budget.cut_short() {
                break;
            }
            if editable {
                let name = match node.name() {
                    Ok(name) => name,
                    Err(_) => {
                        budget.mark_cut_short();
                        break;
                    }
                };
                if named.is_none() && is_known_address_name(&name) {
                    named = Some(AddressMatch { node: node.clone(), frame: None });
                }
                if first.is_none() {
                    first = Some(AddressMatch { node, frame: None });
                }
                continue;
            }
        }
        if depth >= ATSPI_DEPTH_LIMIT {
            continue;
        }
        match node.children() {
            Ok(grandchildren) => {
                let remaining = budget.remaining_nodes();
                if grandchildren.len() > remaining {
                    budget.mark_cut_short();
                }
                for child in grandchildren.into_iter().take(remaining.saturating_add(1)).rev() {
                    stack.push((child, depth + 1));
                }
            }
            Err(_) => {
                budget.mark_cut_short();
                break;
            }
        }
    }
    if scan.address.is_none() {
        scan.address = named.or(first);
    }
}

/// Reads the chosen address field's text and turns it into a page record.
/// Text without a scheme is treated as https for host extraction, like
/// Chromium's elided omnibox text on macOS.
pub(crate) fn page_from_address<N: AtspiNode>(
    address: &AddressMatch<N>,
    budget: &ScanBudget,
) -> Result<Option<BrowserPage>, AtspiError> {
    let text = match address.node.text() {
        Ok(text) => text,
        Err(_) => {
            budget.mark_cut_short();
            return Err(AtspiError);
        }
    };
    Ok(browser_page_from_omnibox(&text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Clone)]
    struct FakeNode {
        role: AtspiRole,
        name: String,
        text: String,
        states: Vec<u32>,
        children: Vec<FakeNode>,
        fail_role: bool,
        fail_text: bool,
    }

    impl FakeNode {
        fn new(role: AtspiRole) -> Self {
            Self {
                role,
                name: String::new(),
                text: String::new(),
                states: Vec::new(),
                children: Vec::new(),
                fail_role: false,
                fail_text: false,
            }
        }
        fn name(mut self, name: &str) -> Self {
            self.name = name.into();
            self
        }
        fn text(mut self, text: &str) -> Self {
            self.text = text.into();
            self
        }
        fn states(mut self, bits: &[usize]) -> Self {
            let mut words = vec![0_u32; bits.iter().copied().max().unwrap_or(0) / 32 + 1];
            for bit in bits {
                words[bit / 32] |= 1_u32 << (bit % 32);
            }
            self.states = words;
            self
        }
        fn child(mut self, child: FakeNode) -> Self {
            self.children.push(child);
            self
        }
        fn editable(mut self) -> Self {
            self.states.push(1_u32 << STATE_EDITABLE);
            self
        }
        fn fail_role(mut self) -> Self {
            self.fail_role = true;
            self
        }
        fn fail_text(mut self) -> Self {
            self.fail_text = true;
            self
        }
    }

    impl AtspiNode for FakeNode {
        fn role(&self) -> Result<AtspiRole, AtspiError> {
            if self.fail_role { Err(AtspiError) } else { Ok(self.role) }
        }
        fn name(&self) -> Result<String, AtspiError> {
            Ok(self.name.clone())
        }
        fn children(&self) -> Result<Vec<Self>, AtspiError> {
            Ok(self.children.clone())
        }
        fn states(&self) -> Result<Vec<u32>, AtspiError> {
            Ok(self.states.clone())
        }
        fn text(&self) -> Result<String, AtspiError> {
            if self.fail_text { Err(AtspiError) } else { Ok(self.text.clone()) }
        }
    }

    fn chromium_tree(entry_name: &str, title: &str) -> FakeNode {
        let entry = FakeNode::new(AtspiRole::Entry).name(entry_name).text("example.com/page").editable();
        let toolbar = FakeNode::new(AtspiRole::ToolBar)
            .child(FakeNode::new(AtspiRole::Button).name("Back"))
            .child(
                FakeNode::new(AtspiRole::Other)
                    .name("Address and search bar group")
                    .child(FakeNode::new(AtspiRole::Other).child(entry)),
            )
            .child(FakeNode::new(AtspiRole::Button).name("You"));
        let frame = FakeNode::new(AtspiRole::Frame).name(title).states(&[STATE_ACTIVE]).child(
            FakeNode::new(AtspiRole::Other).child(
                FakeNode::new(AtspiRole::Other)
                    .child(
                        FakeNode::new(AtspiRole::Other).child(FakeNode::new(AtspiRole::Other).child(toolbar)),
                    )
                    .child(FakeNode::new(AtspiRole::DocumentWeb).child(
                        FakeNode::new(AtspiRole::Entry).name("Search").text("ignored site").editable(),
                    )),
            ),
        );
        FakeNode::new(AtspiRole::Other).child(frame)
    }

    fn firefox_tree(entry_name: &str, title: &str) -> FakeNode {
        let entry =
            FakeNode::new(AtspiRole::ComboBox).name(entry_name).text("docs.example.com/watch?v=1").editable();
        let toolbar = FakeNode::new(AtspiRole::ToolBar)
            .child(FakeNode::new(AtspiRole::Button).name("Back"))
            .child(FakeNode::new(AtspiRole::Other).child(entry))
            .child(FakeNode::new(AtspiRole::Entry).name("Search").text("not addressed").editable());
        let frame =
            FakeNode::new(AtspiRole::Frame).name(title).states(&[STATE_FOCUSED]).child(toolbar).child(
                FakeNode::new(AtspiRole::DocumentWeb).child(
                    FakeNode::new(AtspiRole::ComboBox).name("Web field").text("evil.example").editable(),
                ),
            );
        FakeNode::new(AtspiRole::Other).child(frame)
    }

    #[test]
    fn chromium_like_tree_reads_omnibox_entry_at_depth() {
        let tree = chromium_tree("Address and search bar", "Example - Chromium");
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Example - Chromium", &tree, &budget);
        assert!(!scan.private && !scan.cut_short);
        let address = scan.address.expect("omnibox entry");
        assert_eq!(AtspiNode::role(&address.node).unwrap(), AtspiRole::Entry);
        assert_eq!(AtspiNode::name(&address.node).unwrap(), "Address and search bar");
        let page = page_from_address(&address, &budget).expect("text read").expect("page");
        assert_eq!(page.url.as_deref(), Some("https://example.com/page"));
        assert_eq!(page.site.as_deref(), Some("example.com"));
    }

    #[test]
    fn firefox_like_tree_reads_combo_box_in_toolbar_only() {
        let tree = firefox_tree("Search or enter address", "Page - Firefox");
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Firefox, "Page - Firefox", &tree, &budget);
        assert!(!scan.private && !scan.cut_short);
        let address = scan.address.expect("URL bar");
        assert_eq!(AtspiNode::role(&address.node).unwrap(), AtspiRole::ComboBox);
        let page = page_from_address(&address, &budget).expect("text read").expect("page");
        // Full path beyond the stored origin+path is dropped; query removed.
        assert_eq!(page.url.as_deref(), Some("https://docs.example.com/watch"));
        assert_eq!(page.site.as_deref(), Some("docs.example.com"));
    }

    #[test]
    fn localised_names_and_roles_are_selected_by_position() {
        let chromium = chromium_tree("Adress- und Suchleiste", "Beispiel - Chromium");
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Beispiel - Chromium", &chromium, &budget);
        assert!(!scan.private && !scan.cut_short);
        let address = scan.address.expect("localised entry");
        assert_eq!(
            page_from_address(&address, &budget).unwrap().unwrap().site.as_deref(),
            Some("example.com")
        );

        let firefox = firefox_tree("Buscar o escribir dirección", "Página - Firefox");
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Firefox, "Página - Firefox", &firefox, &budget);
        assert!(!scan.private && !scan.cut_short);
        let address = scan.address.expect("localised combo box");
        assert_eq!(
            page_from_address(&address, &budget).unwrap().unwrap().site.as_deref(),
            Some("docs.example.com")
        );
    }

    #[test]
    fn known_address_name_only_breaks_ties_between_editable_fields() {
        let entry = |name: &str, text: &str| FakeNode::new(AtspiRole::Entry).name(name).text(text).editable();
        let tree = FakeNode::new(AtspiRole::Other).child(
            FakeNode::new(AtspiRole::Frame).states(&[STATE_ACTIVE]).child(
                FakeNode::new(AtspiRole::ToolBar)
                    .child(entry("Filter", "wrong.example"))
                    .child(entry("Address and search bar", "example.com")),
            ),
        );
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Page - Chrome", &tree, &budget);
        let address = scan.address.expect("address tiebreak");
        assert_eq!(AtspiNode::name(&address.node).unwrap(), "Address and search bar");
        assert_eq!(
            page_from_address(&address, &budget).unwrap().unwrap().site.as_deref(),
            Some("example.com")
        );

        // With no known name the first editable field by position wins.
        let unknown = FakeNode::new(AtspiRole::Other).child(
            FakeNode::new(AtspiRole::Frame).states(&[STATE_ACTIVE]).child(
                FakeNode::new(AtspiRole::ToolBar)
                    .child(entry("First field", "first.example"))
                    .child(entry("Second field", "second.example")),
            ),
        );
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Page - Chrome", &unknown, &budget);
        let address = scan.address.expect("first field");
        assert_eq!(
            page_from_address(&address, &budget).unwrap().unwrap().site.as_deref(),
            Some("first.example")
        );
    }

    #[test]
    fn non_editable_fields_and_fields_outside_toolbars_are_ignored() {
        let tree = FakeNode::new(AtspiRole::Other).child(
            FakeNode::new(AtspiRole::Frame).states(&[STATE_ACTIVE]).child(
                FakeNode::new(AtspiRole::Other)
                    .child(
                        FakeNode::new(AtspiRole::Entry)
                            .name("Address and search bar")
                            .text("outside.example"),
                    )
                    .child(
                        FakeNode::new(AtspiRole::ToolBar)
                            .child(FakeNode::new(AtspiRole::Entry).name("Read only").text("readonly.example"))
                            .child(
                                FakeNode::new(AtspiRole::ComboBox)
                                    .name("Address and search bar")
                                    .text("editable.example")
                                    .editable(),
                            ),
                    ),
            ),
        );
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Firefox, "Page - Firefox", &tree, &budget);
        let address = scan.address.expect("editable combo box");
        assert_eq!(AtspiNode::role(&address.node).unwrap(), AtspiRole::ComboBox);
        assert_eq!(
            page_from_address(&address, &budget).unwrap().unwrap().site.as_deref(),
            Some("editable.example")
        );
    }

    #[test]
    fn private_titles_frames_and_profile_labels_fail_closed() {
        let tree = chromium_tree("Address and search bar", "Example - Chromium");
        for title in [
            "Google Chrome (Incognito)",
            "New Incognito Tab - Google Chrome",
            "InPrivate - Microsoft Edge",
            "Page - Private Window - Opera",
        ] {
            let budget = ScanBudget::new();
            let scan = scan_for_address(BrowserKind::Chromium, title, &tree, &budget);
            assert!(scan.private, "title {title:?}");
            assert!(scan.address.is_none());
            assert!(!scan.cut_short);
        }
        let firefox = firefox_tree("Search or enter address", "Page - Firefox");
        for title in [
            "Page — Mozilla Firefox — Private Browsing",
            "Page — Mozilla Firefox Private Browsing",
            "Page - Mozilla Firefox — Navigation privée",
        ] {
            let budget = ScanBudget::new();
            let scan = scan_for_address(BrowserKind::Firefox, title, &firefox, &budget);
            assert!(scan.private, "title {title:?}");
            assert!(scan.address.is_none());
        }

        // Private frame names and the Chromium profile button also fail closed.
        let private_frame = chromium_tree("Address and search bar", "Google Chrome (Incognito)");
        let budget = ScanBudget::new();
        let scan =
            scan_for_address(BrowserKind::Chromium, "Example - Google Chrome", &private_frame, &budget);
        assert!(scan.private);
        assert!(scan.address.is_none());

        let profile_button = FakeNode::new(AtspiRole::Other).child(
            FakeNode::new(AtspiRole::Frame).states(&[STATE_ACTIVE]).child(
                FakeNode::new(AtspiRole::ToolBar)
                    .child(FakeNode::new(AtspiRole::Button).name("Incognito"))
                    .child(
                        FakeNode::new(AtspiRole::Entry)
                            .name("Address and search bar")
                            .text("secret.example")
                            .editable(),
                    ),
            ),
        );
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Page - Chrome", &profile_button, &budget);
        assert!(scan.private);
        assert!(scan.address.is_none());

        // Ordinary page titles mentioning private browsing stay readable.
        let page = chromium_tree("Address and search bar", "How to use Private Browsing - Chrome");
        let budget = ScanBudget::new();
        let scan =
            scan_for_address(BrowserKind::Chromium, "How to use Private Browsing - Chrome", &page, &budget);
        assert!(!scan.private);
        assert!(scan.address.is_some());
    }

    #[test]
    fn cached_reads_recheck_title_and_frame_private_signals() {
        assert!(cached_reading_is_private(
            BrowserKind::Firefox,
            "Page — Mozilla Firefox — Private Browsing",
            ""
        ));
        assert!(cached_reading_is_private(
            BrowserKind::Firefox,
            "Page - Firefox",
            "Page — Mozilla Firefox — Private Browsing"
        ));
        assert!(!cached_reading_is_private(BrowserKind::Firefox, "Page - Firefox", "Page - Firefox"));
    }

    #[test]
    fn budget_exhaustion_fails_closed() {
        let toolbar = FakeNode::new(AtspiRole::ToolBar).child(
            FakeNode::new(AtspiRole::Entry).name("Address and search bar").text("example.com").editable(),
        );
        let mut frame = FakeNode::new(AtspiRole::Frame).states(&[STATE_ACTIVE]);
        for _ in 0..(ATSPI_NODE_LIMIT + 20) {
            frame = frame.child(FakeNode::new(AtspiRole::Other));
        }
        frame = frame.child(toolbar);
        let tree = FakeNode::new(AtspiRole::Other).child(frame);
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Page - Chrome", &tree, &budget);
        assert!(scan.cut_short);
        assert!(scan.address.is_none());

        // A small explicit budget cuts the normal tree short too.
        let normal = chromium_tree("Address and search bar", "Example - Chromium");
        let tiny = ScanBudget::with_limits(6, Duration::from_secs(1));
        let scan = scan_for_address(BrowserKind::Chromium, "Example - Chromium", &normal, &tiny);
        assert!(scan.cut_short);
        assert!(scan.address.is_none());
    }

    #[test]
    fn any_frame_scan_finds_an_unfocused_browser_window_for_restart_detection() {
        let window =
            |site: &str| {
                FakeNode::new(AtspiRole::Frame).name("Window").child(FakeNode::new(AtspiRole::ToolBar).child(
                    FakeNode::new(AtspiRole::Entry).name("Address and search bar").text(site).editable(),
                ))
            };
        // Neither window has the ACTIVE/FOCUSED bit while Settings has focus.
        let tree =
            FakeNode::new(AtspiRole::Other).child(window("first.example")).child(window("second.example"));
        let budget = ScanBudget::new();
        let scan = scan_for_address_any_frame(BrowserKind::Chromium, &tree, &budget);
        assert!(!scan.cut_short && !scan.private);
        let address = scan.address.expect("unfocused window address bar");
        assert_eq!(
            page_from_address(&address, &budget).unwrap().unwrap().site.as_deref(),
            Some("first.example")
        );

        // The normal watcher search still refuses to guess between unmarked
        // frames without a matching title.
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Unknown", &tree, &budget);
        assert!(scan.address.is_none());

        // A small tree with no frame/address bar (pre-restart Chromium) simply
        // completes with no address.
        let tiny = FakeNode::new(AtspiRole::Other).child(FakeNode::new(AtspiRole::Frame).name("Chrome"));
        let budget = ScanBudget::new();
        let scan = scan_for_address_any_frame(BrowserKind::Chromium, &tiny, &budget);
        assert!(!scan.cut_short && !scan.private);
        assert!(scan.address.is_none());
    }

    #[test]
    fn depth_limit_stops_descent_without_hanging() {
        let mut node: FakeNode = FakeNode::new(AtspiRole::ToolBar).child(
            FakeNode::new(AtspiRole::Entry).name("Address and search bar").text("deep.example").editable(),
        );
        for _ in 0..(ATSPI_DEPTH_LIMIT + 2) {
            node = FakeNode::new(AtspiRole::Other).child(node);
        }
        let tree = FakeNode::new(AtspiRole::Other)
            .child(FakeNode::new(AtspiRole::Frame).states(&[STATE_ACTIVE]).child(node));
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Page - Chrome", &tree, &budget);
        assert!(scan.address.is_none());
        assert!(!scan.cut_short);
    }

    #[test]
    fn active_frame_is_chosen_over_other_windows() {
        let other = FakeNode::new(AtspiRole::Frame).name("Other window").child(
            FakeNode::new(AtspiRole::ToolBar).child(
                FakeNode::new(AtspiRole::Entry)
                    .name("Address and search bar")
                    .text("other.example")
                    .editable(),
            ),
        );
        let active = FakeNode::new(AtspiRole::Frame).name("Current").states(&[STATE_ACTIVE]).child(
            FakeNode::new(AtspiRole::ToolBar).child(
                FakeNode::new(AtspiRole::Entry)
                    .name("Address and search bar")
                    .text("current.example")
                    .editable(),
            ),
        );
        let tree = FakeNode::new(AtspiRole::Other).child(other).child(active);
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Current", &tree, &budget);
        let address = scan.address.expect("active window field");
        assert_eq!(
            page_from_address(&address, &budget).unwrap().unwrap().site.as_deref(),
            Some("current.example")
        );

        // Two unmarked frames with no matching title: never guess.
        let unmarked =
            FakeNode::new(AtspiRole::Other)
                .child(FakeNode::new(AtspiRole::Frame).name("One").child(
                    FakeNode::new(AtspiRole::ToolBar).child(
                        FakeNode::new(AtspiRole::Entry).name("Address").text("one.example").editable(),
                    ),
                ))
                .child(FakeNode::new(AtspiRole::Frame).name("Two").child(
                    FakeNode::new(AtspiRole::ToolBar).child(
                        FakeNode::new(AtspiRole::Entry).name("Address").text("two.example").editable(),
                    ),
                ));
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Unknown", &unmarked, &budget);
        assert!(scan.address.is_none());
    }

    #[test]
    fn app_name_matching_is_exact_against_id_last_component_or_known_display_name() {
        for (id, name, accessible) in [
            ("org.mozilla.firefox", "firefox", "Firefox"),
            ("firefox-esr", "Firefox ESR", "Firefox ESR"),
            ("org.mozilla.firefox", "Firefox", "Firefox Developer Edition"),
            ("app.zen_browser.zen", "zen", "Zen Browser"),
            ("app.zen-browser.zen", "Zen", "Zen"),
            ("io.librewolf.librewolf", "LibreWolf", "LibreWolf"),
            ("net.waterfox.waterfox", "Waterfox", "Waterfox"),
            ("one.ablaze.floorp", "Floorp", "Floorp"),
        ] {
            let candidates = app_name_candidates(id, name);
            assert!(app_name_matches(accessible, &candidates), "id={id} name={name} accessible={accessible}");
        }
        // Exact matching only: no prefix matches.
        let firefox = app_name_candidates("org.mozilla.firefox", "Firefox");
        assert!(!app_name_matches("Firefox Beta", &firefox));
        let orion = app_name_candidates("com.kagi.OrionGtk", "OrionGtk");
        assert!(!app_name_matches("Orion", &orion), "OrionGtk must not prefix-match Orion");
        let chrome = app_name_candidates("google-chrome", "Google-chrome");
        assert!(!app_name_matches("Google Chrome Extra", &chrome));
        assert!(!app_name_matches("", &firefox));
    }

    #[test]
    fn role_numbers_map_to_the_roles_the_search_uses() {
        assert_eq!(AtspiRole::from_numeric(11), AtspiRole::ComboBox);
        assert_eq!(AtspiRole::from_numeric(23), AtspiRole::Frame);
        assert_eq!(AtspiRole::from_numeric(69), AtspiRole::Frame);
        assert_eq!(AtspiRole::from_numeric(43), AtspiRole::Button);
        assert_eq!(AtspiRole::from_numeric(62), AtspiRole::ToggleButton);
        assert_eq!(AtspiRole::from_numeric(63), AtspiRole::ToolBar);
        assert_eq!(AtspiRole::from_numeric(79), AtspiRole::Entry);
        assert_eq!(AtspiRole::from_numeric(95), AtspiRole::DocumentWeb);
        assert_eq!(AtspiRole::from_numeric(75), AtspiRole::Other);
    }

    #[test]
    fn any_failed_node_call_marks_cut_short_and_fails_closed() {
        let failing_tree = FakeNode::new(AtspiRole::Other).child(
            FakeNode::new(AtspiRole::Frame)
                .states(&[STATE_ACTIVE])
                .child(FakeNode::new(AtspiRole::Other).fail_role()),
        );
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Firefox, "Page - Firefox", &failing_tree, &budget);
        assert!(scan.cut_short);
        assert!(scan.address.is_none());
        assert!(budget.cut_short());

        // A failed text call on the chosen address field also marks cut short
        // and caches nothing, failing closed.
        let text_failure = FakeNode::new(AtspiRole::Other).child(
            FakeNode::new(AtspiRole::Frame).states(&[STATE_ACTIVE]).child(
                FakeNode::new(AtspiRole::ToolBar).child(
                    FakeNode::new(AtspiRole::ComboBox).name("Search or enter address").fail_text().editable(),
                ),
            ),
        );
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Firefox, "Page - Firefox", &text_failure, &budget);
        let address = scan.address.expect("field found");
        assert!(page_from_address(&address, &budget).is_err());
        assert!(budget.cut_short());

        // A zero deadline marks cut short without reading any node.
        let tree = firefox_tree("Search or enter address", "Page - Firefox");
        let expired = ScanBudget::with_limits(ATSPI_NODE_LIMIT, Duration::ZERO);
        let scan = scan_for_address(BrowserKind::Firefox, "Page - Firefox", &tree, &expired);
        assert!(scan.cut_short);
        assert!(scan.address.is_none());
    }

    #[test]
    fn text_without_scheme_is_treated_as_https_and_search_text_is_ignored() {
        let tree = chromium_tree("Address and search bar", "Example - Chromium");
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Example - Chromium", &tree, &budget);
        let address = scan.address.expect("entry");
        assert!(page_from_address(&address, &budget).unwrap().is_some());

        let search = FakeNode::new(AtspiRole::Other).child(
            FakeNode::new(AtspiRole::Frame).states(&[STATE_ACTIVE]).child(
                FakeNode::new(AtspiRole::ToolBar).child(
                    FakeNode::new(AtspiRole::Entry)
                        .name("Address and search bar")
                        .text("how to use jira cloud")
                        .editable(),
                ),
            ),
        );
        let budget = ScanBudget::new();
        let scan = scan_for_address(BrowserKind::Chromium, "Google", &search, &budget);
        let address = scan.address.expect("entry");
        assert!(page_from_address(&address, &budget).unwrap().is_none());
        assert!(is_known_address_name("Address and search bar"));
        assert!(is_known_address_name("Barre d'adresse et de recherche"));
        assert!(!is_known_address_name("Extensions"));
    }
}
