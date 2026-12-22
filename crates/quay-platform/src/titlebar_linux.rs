//! Linux combined title bar: GTK client-side decorations with an empty
//! titlebar, and the desktop's own window buttons laid over Quay's web header
//! on the side(s) `gtk-decoration-layout` asks for. The buttons are GTK header
//! bar title buttons, so the GTK theme draws them and GTK runs them (minimise,
//! maximise or restore, close). Everything here runs on the GTK main thread.
//!
//! `install` must run before the window is first shown: GTK only switches a
//! window to client-side decorations cleanly while it is unrealised.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gtk::prelude::*;
use gtk::{gdk, glib};

use crate::titlebar::{
    ButtonColours, ButtonPaint, HeaderClick, Rgba, TitlebarAction, TitlebarInsets, classify_paint,
    columns_differing_from_background, even_button_margins, readable_icon, split_decoration_layout,
    title_buttons_cramped, titlebar_action,
};

/// Height of Quay's first header row (`.apphead-slot` in `app.css`).
const HEADER_HEIGHT: i32 = 52;

/// How long after an allocation the buttons are read back to check spacing,
/// and the wait between readings.
const MEASURE_DELAY: Duration = Duration::from_millis(250);

/// Readings to try before keeping the theme's own spacing.
const MEASURE_ATTEMPTS: u32 = 12;

/// How long the page is redrawn along with a button that changed, enough for
/// a theme's hover transition to finish.
const REPAINT_TIME: Duration = Duration::from_millis(600);

/// A press older than this is not used to place the window menu.
const PRESS_MAX_AGE: Duration = Duration::from_secs(2);

const CSS: &str = "
headerbar.quay-titlebuttons, headerbar.quay-titlebuttons:backdrop {
  background: none; background-color: transparent; background-image: none;
  border: none; border-radius: 0; box-shadow: none; margin: 0;
  min-height: 52px; padding: 0;
}
headerbar.quay-titlebuttons.quay-start { padding-left: 10px; }
headerbar.quay-titlebuttons.quay-end { padding-right: 10px; }
";

/// Why the combined title bar could not be set up; the window then keeps
/// the system title bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TitlebarError {
    /// The window was already shown.
    AlreadyRealized,
    /// The webview box isn't the window's direct child.
    UnexpectedLayout,
}

impl std::fmt::Display for TitlebarError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::AlreadyRealized => "the window was already shown",
            Self::UnexpectedLayout => "the window layout was not the expected one",
        })
    }
}

impl std::error::Error for TitlebarError {}

/// The button states a theme can colour separately, each selected exactly:
/// Quay's rules outrank the theme's, so one must not spill into the others.
const BUTTON_STATES: [(&str, gtk::StateFlags); 5] = [
    (":not(:hover):not(:active):not(:backdrop)", gtk::StateFlags::NORMAL),
    (":hover:not(:active):not(:backdrop)", gtk::StateFlags::PRELIGHT),
    (":active:not(:backdrop)", gtk::StateFlags::PRELIGHT.union(gtk::StateFlags::ACTIVE)),
    (":backdrop:not(:hover)", gtk::StateFlags::BACKDROP),
    (":backdrop:hover", gtk::StateFlags::BACKDROP.union(gtk::StateFlags::PRELIGHT)),
];

/// One title button as the theme colours it, in `BUTTON_STATES` order.
struct ThemeButton {
    name: &'static str,
    states: [ButtonColours; BUTTON_STATES.len()],
}

struct Installed {
    window: gtk::ApplicationWindow,
    bars: Rc<Bars>,
    /// The latest pointer press on the webview, used to place the window menu
    /// the way GTK does for its own title bars.
    last_press: Option<(gdk::Event, Instant)>,
}

thread_local! {
    static INSTALLED: RefCell<Option<Installed>> = const { RefCell::new(None) };
}

struct Bars {
    /// Holds the page with the two header bars over it.
    overlay: gtk::Overlay,
    /// When to stop redrawing the page with the buttons; none when idle.
    repaint_until: Cell<Option<Instant>>,
    start: gtk::HeaderBar,
    end: gtk::HeaderBar,
    /// Quay's changes to the theme's buttons: left margins where they are
    /// drawn too close, icon colours where they can't be read.
    overrides: gtk::CssProvider,
    /// Whether Quay's header is dark, once the page has said.
    dark_header: Cell<Option<bool>>,
    /// The theme's own button colours; empty until they are read.
    colours: RefCell<Vec<ThemeButton>>,
    /// Buttons at each end, in order, and the margins worked out for them.
    buttons: RefCell<[Vec<&'static str>; 2]>,
    margins: RefCell<[Vec<i32>; 2]>,
    fullscreen: Cell<bool>,
    /// Whether each end's spacing was measured.
    measured: Cell<(bool, bool)>,
    measure_pending: Cell<bool>,
    /// Readings left, and the last one at each end. A reading counts once two
    /// in a row agree, so half-painted buttons are never measured.
    attempts: Cell<u32>,
    readings: RefCell<[Vec<bool>; 2]>,
    last: Cell<Option<TitlebarInsets>>,
    on_insets: Box<dyn Fn(TitlebarInsets)>,
}

impl Bars {
    fn report(&self) {
        let width = |bar: &gtk::HeaderBar| {
            if bar.is_visible() { u32::try_from(bar.allocated_width()).unwrap_or(0) } else { 0 }
        };
        let insets = TitlebarInsets { left: width(&self.start), right: width(&self.end) };
        if self.last.replace(Some(insets)) != Some(insets) {
            (self.on_insets)(insets);
        }
    }

    /// Rebuilds both ends from the desktop's layout. Spacing starts from the
    /// theme's own and is measured again once the buttons are painted.
    fn apply_layout(self: &Rc<Self>, layout: &str) {
        let (left, right) = split_decoration_layout(layout);
        self.measured.set((false, false));
        self.attempts.set(MEASURE_ATTEMPTS);
        *self.readings.borrow_mut() = [Vec::new(), Vec::new()];
        *self.margins.borrow_mut() = [Vec::new(), Vec::new()];
        self.colours.borrow_mut().clear();
        self.load_overrides();
        for (bar, buttons, start) in [(&self.start, &left, true), (&self.end, &right, false)] {
            let joined = buttons.join(",");
            let layout = if start { format!("{joined}:") } else { format!(":{joined}") };
            bar.set_decoration_layout(Some(&layout));
            bar.set_visible(!buttons.is_empty() && !self.fullscreen.get());
        }
        *self.buttons.borrow_mut() = [left, right];
        self.watch_buttons();
        self.repaint_with_page();
        self.report();
    }

    fn load_overrides(self: &Rc<Self>) {
        let buttons = self.buttons.borrow();
        let margins = self.margins.borrow();
        let mut css = String::new();
        for (side, class) in [(0, "quay-start"), (1, "quay-end")] {
            for (name, margin) in buttons[side].iter().zip(&margins[side]) {
                css.push_str(&format!(
                    "headerbar.{class} button.titlebutton.{name} {{ margin-left: {margin}px; }}\n"
                ));
            }
        }
        if let Some(dark) = self.dark_header.get() {
            for button in self.colours.borrow().iter() {
                for ((state, _), colours) in BUTTON_STATES.iter().zip(button.states) {
                    let Some(colour) = readable_icon(colours, dark) else { continue };
                    let target =
                        format!("headerbar.quay-titlebuttons button.titlebutton.{}{state}", button.name);
                    // The theme may draw a picture on the button or on the
                    // image inside it; both make way for the plain icon.
                    css.push_str(&format!(
                        "{target}, {target} image {{ color: {}; background-image: none; -gtk-icon-shadow: none; }}\n",
                        gdk::RGBA::new(colour.red, colour.green, colour.blue, colour.alpha),
                    ));
                }
            }
        }
        // An empty sheet clears earlier changes; a parse failure keeps the
        // theme's look.
        let _ = self.overrides.load_from_data(css.as_bytes());
        self.repaint_with_page();
    }

    /// Reads the theme's own button colours, before any are changed.
    fn read_colours(&self) {
        let mut colours = Vec::new();
        for (bar, names) in [&self.start, &self.end].into_iter().zip(self.buttons.borrow().iter()) {
            for button in title_buttons(bar) {
                let style = button.widget.style_context();
                if let Some(name) = names.iter().find(|name| style.has_class(name)) {
                    let states = BUTTON_STATES.map(|(_, state)| button_colours(&button.widget, state));
                    colours.push(ThemeButton { name, states });
                }
            }
        }
        *self.colours.borrow_mut() = colours;
    }

    /// Redraws the page together with the buttons for a moment. When only a
    /// button is redrawn (a hover, a focus change), WebKit's page is missing
    /// from the area behind it and the window's plain background shows.
    fn repaint_with_page(self: &Rc<Self>) {
        if self.repaint_until.replace(Some(Instant::now() + REPAINT_TIME)).is_some() {
            return;
        }
        self.overlay.queue_draw();
        let weak = Rc::downgrade(self);
        self.overlay.add_tick_callback(move |overlay, _| {
            let Some(bars) = weak.upgrade() else { return glib::ControlFlow::Break };
            overlay.queue_draw();
            if bars.repaint_until.get().is_some_and(|until| Instant::now() < until) {
                return glib::ControlFlow::Continue;
            }
            bars.repaint_until.set(None);
            glib::ControlFlow::Break
        });
    }

    /// Follows the state of each current button. GTK builds new buttons with
    /// every layout change, so this runs after each one.
    fn watch_buttons(self: &Rc<Self>) {
        for button in [&self.start, &self.end].into_iter().flat_map(title_buttons) {
            let weak = Rc::downgrade(self);
            button.widget.connect_state_flags_changed(move |_, _| {
                if let Some(bars) = weak.upgrade() {
                    bars.repaint_with_page();
                }
            });
        }
    }

    /// Measures shortly after an allocation or mapping, once the buttons
    /// have been painted. One check is pending at a time.
    fn measure_soon(self: &Rc<Self>) {
        let (start, end) = self.measured.get();
        let done = start && end && !self.colours.borrow().is_empty();
        if done || self.attempts.get() == 0 || self.measure_pending.replace(true) {
            return;
        }
        self.attempts.set(self.attempts.get() - 1);
        let weak = Rc::downgrade(self);
        glib::timeout_add_local_once(MEASURE_DELAY, move || {
            if let Some(bars) = weak.upgrade() {
                bars.measure_pending.set(false);
                bars.measure_spacing();
                bars.measure_soon();
            }
        });
    }

    /// Some GTK themes draw header bar buttons edge to edge while their
    /// window manager theme spaces them out; give those an even gap.
    fn measure_spacing(self: &Rc<Self>) {
        // Icons first: ones that can't be seen can't be measured either.
        if self.colours.borrow().is_empty() {
            self.read_colours();
            self.load_overrides();
            return;
        }
        let (mut done_start, mut done_end) = self.measured.get();
        let counts = {
            let buttons = self.buttons.borrow();
            [buttons[0].len(), buttons[1].len()]
        };
        let mut changed = false;
        for (side, bar, done) in [(0, &self.start, &mut done_start), (1, &self.end, &mut done_end)] {
            if *done {
                continue;
            }
            if counts[side] < 2 {
                *done = true;
                continue;
            }
            if !bar.is_visible() || !bar.is_mapped() {
                continue;
            }
            let Some(drawn) = drawn_columns(bar, side == 0) else { continue };
            let settled = drawn.contains(&true) && self.readings.borrow()[side] == drawn;
            if !settled {
                self.readings.borrow_mut()[side] = drawn;
                continue;
            }
            *done = true;
            let buttons = title_buttons(bar);
            if title_buttons_cramped(&drawn, &button_boundaries(bar, &buttons)) {
                let theme: Vec<(i32, i32)> =
                    buttons.iter().map(|button| (button.left, button.right)).collect();
                self.margins.borrow_mut()[side] = even_button_margins(bar.spacing(), &theme);
                changed = true;
            }
        }
        self.measured.set((done_start, done_end));
        if changed {
            self.load_overrides();
        }
    }
}

/// A title button's place in the window and its side margins.
struct TitleButton {
    widget: gtk::Widget,
    allocation: gtk::Allocation,
    left: i32,
    right: i32,
}

/// The header bar's title buttons, from left to right.
fn title_buttons(bar: &gtk::HeaderBar) -> Vec<TitleButton> {
    let mut buttons = Vec::new();
    bar.forall(|child| {
        let Some(container) = child.downcast_ref::<gtk::Container>() else { return };
        for button in container.children() {
            let style = button.style_context();
            if button.is_visible() && style.has_class("titlebutton") {
                let margin = style.margin(style.state());
                buttons.push(TitleButton {
                    allocation: button.allocation(),
                    left: i32::from(margin.left),
                    right: i32::from(margin.right),
                    widget: button,
                });
            }
        }
    });
    buttons.sort_by_key(|button| button.allocation.x());
    buttons
}

/// How the theme draws a title button in `state`. The paint is drawn off
/// screen, so gradients and images count as well as flat fills.
fn button_colours(button: &gtk::Widget, state: gtk::StateFlags) -> ButtonColours {
    let (own_icon, mut paint) = widget_colours(button, state);
    let mut icon = own_icon;
    if let Some(image) = button.downcast_ref::<gtk::Bin>().and_then(BinExt::child) {
        let (image_icon, image_paint) = widget_colours(&image, state);
        icon = image_icon;
        if paint == ButtonPaint::Clear {
            paint = image_paint;
        }
    }
    ButtonColours { icon, paint, backdrop: state.contains(gtk::StateFlags::BACKDROP) }
}

fn widget_colours(widget: &gtk::Widget, state: gtk::StateFlags) -> (Rgba, ButtonPaint) {
    let style = widget.style_context();
    style.save();
    style.set_state(state);
    let icon = style.color(state);
    let paint = background_pixels(&style, &widget.allocation())
        .map_or(ButtonPaint::Clear, |(pixels, width)| classify_paint(&pixels, width));
    style.restore();
    (Rgba { red: icon.red(), green: icon.green(), blue: icon.blue(), alpha: icon.alpha() }, paint)
}

/// Draws a style's background off screen and returns its pixels and width.
fn background_pixels(style: &gtk::StyleContext, allocation: &gtk::Allocation) -> Option<(Vec<Rgba>, usize)> {
    let (width, height) = (allocation.width().clamp(1, 128), allocation.height().clamp(1, 128));
    let mut surface = gtk::cairo::ImageSurface::create(gtk::cairo::Format::ARgb32, width, height).ok()?;
    {
        let cr = gtk::cairo::Context::new(&surface).ok()?;
        gtk::render_background(style, &cr, 0.0, 0.0, f64::from(width), f64::from(height));
    }
    surface.flush();
    let stride = usize::try_from(surface.stride()).ok()?;
    let width = usize::try_from(width).ok()?;
    let data = surface.data().ok()?;
    let pixels = data
        .chunks(stride)
        .flat_map(|row| row.as_chunks::<4>().0.iter().take(width))
        .map(|pixel| {
            // Native-endian, premultiplied ARGB.
            let [alpha, red, green, blue] = u32::from_ne_bytes(*pixel).to_be_bytes().map(f64::from);
            let part = |value: f64| if alpha > 0.0 { (value / alpha).min(1.0) } else { 0.0 };
            Rgba { red: part(red), green: part(green), blue: part(blue), alpha: alpha / 255.0 }
        })
        .collect();
    Some((pixels, width))
}

/// The columns, within `bar`, halfway between neighbouring buttons. GTK
/// counts a button's CSS margins as part of its allocation.
fn button_boundaries(bar: &gtk::HeaderBar, buttons: &[TitleButton]) -> Vec<usize> {
    let origin = bar.allocation().x();
    buttons
        .windows(2)
        .filter_map(|pair| {
            let end = pair[0].allocation.x() + pair[0].allocation.width() - pair[0].right;
            let start = pair[1].allocation.x() + pair[1].left;
            usize::try_from((end + start) / 2 - origin).ok()
        })
        .collect()
}

/// Reads the header bar's area back from the window and marks the pixel
/// columns where the title buttons show. The bar's own background is
/// transparent (see `CSS`), so everything else is Quay's header; its colour is
/// taken from the bar's outer padding, which is always empty.
fn drawn_columns(bar: &gtk::HeaderBar, start: bool) -> Option<Vec<bool>> {
    let window = bar.window()?;
    let allocation = bar.allocation();
    let (width, height) = (allocation.width(), allocation.height());
    if width <= 12 || height <= 20 {
        return None;
    }
    // The middle of the row, tall enough for a low minimise glyph.
    let band = 20;
    let top = allocation.y() + height / 2 - band / 2;
    let pixbuf = window.pixbuf(allocation.x(), top, width, band)?;
    let channels = usize::try_from(pixbuf.n_channels()).ok()?;
    let stride = usize::try_from(pixbuf.rowstride()).ok()?;
    let width = usize::try_from(width).ok()?;
    if channels < 3 {
        return None;
    }
    let bytes = pixbuf.read_pixel_bytes();
    let rows: Vec<Vec<[u8; 3]>> = bytes
        .chunks(stride)
        .take(usize::try_from(band).ok()?)
        .map(|row| {
            row.chunks(channels)
                .take(width)
                .filter_map(|p| Some([*p.first()?, *p.get(1)?, *p.get(2)?]))
                .collect()
        })
        .collect();
    let background_x = if start { 1 } else { width.saturating_sub(2) };
    Some(columns_differing_from_background(&rows, background_x))
}

fn header_bar(start: bool) -> gtk::HeaderBar {
    let bar = gtk::HeaderBar::new();
    bar.set_show_close_button(true);
    bar.set_halign(if start { gtk::Align::Start } else { gtk::Align::End });
    bar.set_valign(gtk::Align::Start);
    bar.set_size_request(-1, HEADER_HEIGHT);
    bar.set_no_show_all(true);
    // A hidden custom title, so the bar reserves no room for title text.
    bar.set_custom_title(Some(&gtk::Box::new(gtk::Orientation::Horizontal, 0)));
    let style = bar.style_context();
    style.add_class("quay-titlebuttons");
    style.add_class(if start { "quay-start" } else { "quay-end" });
    bar
}

/// Switches `window` to the combined title bar. `on_insets` hears the space
/// the buttons take at each end whenever it changes (and once at the start).
pub fn install(
    window: &gtk::ApplicationWindow,
    vbox: &gtk::Box,
    on_insets: impl Fn(TitlebarInsets) + 'static,
) -> Result<(), TitlebarError> {
    if window.is_realized() {
        return Err(TitlebarError::AlreadyRealized);
    }
    if vbox.parent().as_ref() != Some(window.upcast_ref::<gtk::Widget>()) {
        return Err(TitlebarError::UnexpectedLayout);
    }

    let provider = gtk::CssProvider::new();
    if provider.load_from_data(CSS.as_bytes()).is_ok()
        && let Some(screen) = WidgetExt::screen(window)
    {
        gtk::StyleContext::add_provider_for_screen(
            &screen,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }

    // An empty custom titlebar turns on client-side decorations: GTK draws
    // the frame, shadow and resize edges, and the window manager no longer
    // adds its own title bar.
    window.set_titlebar(Some(&gtk::EventBox::new()));

    window.remove(vbox);
    let overlay = gtk::Overlay::new();
    overlay.add(vbox);
    let start = header_bar(true);
    let end = header_bar(false);
    overlay.add_overlay(&start);
    overlay.add_overlay(&end);
    window.add(&overlay);
    overlay.show_all();

    let overrides = gtk::CssProvider::new();
    if let Some(screen) = WidgetExt::screen(window) {
        gtk::StyleContext::add_provider_for_screen(
            &screen,
            &overrides,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }
    let bars = Rc::new(Bars {
        overlay,
        repaint_until: Cell::new(None),
        overrides,
        dark_header: Cell::new(None),
        colours: RefCell::new(Vec::new()),
        buttons: RefCell::new([Vec::new(), Vec::new()]),
        margins: RefCell::new([Vec::new(), Vec::new()]),
        start,
        end,
        fullscreen: Cell::new(false),
        measured: Cell::new((false, false)),
        measure_pending: Cell::new(false),
        attempts: Cell::new(MEASURE_ATTEMPTS),
        readings: RefCell::new([Vec::new(), Vec::new()]),
        last: Cell::new(None),
        on_insets: Box::new(on_insets),
    });
    for bar in [&bars.start, &bars.end] {
        let weak = Rc::downgrade(&bars);
        bar.connect_size_allocate(move |_, _| {
            if let Some(bars) = weak.upgrade() {
                bars.report();
                bars.measure_soon();
            }
        });
        let weak = Rc::downgrade(&bars);
        bar.connect_map(move |_| {
            if let Some(bars) = weak.upgrade() {
                bars.attempts.set(MEASURE_ATTEMPTS);
                bars.measure_soon();
            }
        });
    }

    let settings = gtk::Settings::default();
    let layout = || {
        gtk::Settings::default()
            .and_then(|settings| settings.gtk_decoration_layout())
            .map(|layout| layout.to_string())
            .unwrap_or_else(|| ":minimize,maximize,close".to_owned())
    };
    bars.apply_layout(&layout());
    if let Some(settings) = &settings {
        let weak = Rc::downgrade(&bars);
        settings.connect_gtk_decoration_layout_notify(move |_| {
            if let Some(bars) = weak.upgrade() {
                bars.apply_layout(&layout());
            }
        });
        // A new GTK theme may space its buttons differently.
        let weak = Rc::downgrade(&bars);
        settings.connect_gtk_theme_name_notify(move |_| {
            if let Some(bars) = weak.upgrade() {
                bars.apply_layout(&layout());
            }
        });
    }

    {
        let bars = Rc::clone(&bars);
        window.connect_window_state_event(move |_, event| {
            if event.changed_mask().contains(gdk::WindowState::FULLSCREEN) {
                bars.fullscreen.set(event.new_window_state().contains(gdk::WindowState::FULLSCREEN));
                bars.apply_layout(&layout());
            }
            glib::Propagation::Proceed
        });
    }

    // Keep the latest press on the webview so a title bar click that opens
    // the window menu can hand GTK a real event, as GTK's own header bars do.
    for child in vbox.children() {
        child.connect_button_press_event(|_, event| {
            if event.event_type() == gdk::EventType::ButtonPress {
                let press: gdk::Event = (**event).clone();
                INSTALLED.with(|installed| {
                    if let Some(installed) = installed.borrow_mut().as_mut() {
                        installed.last_press = Some((press, Instant::now()));
                    }
                });
            }
            glib::Propagation::Proceed
        });
    }

    INSTALLED.with(|installed| {
        *installed.borrow_mut() = Some(Installed { window: window.clone(), bars, last_press: None });
    });
    Ok(())
}

/// Says whether Quay's header is dark, so title button icons the theme draws
/// for the opposite can be recoloured. Does nothing unless `install` succeeded.
pub fn set_dark_header(dark: bool) {
    let bars = INSTALLED.with(|installed| installed.borrow().as_ref().map(|it| Rc::clone(&it.bars)));
    if let Some(bars) = bars
        && bars.dark_header.replace(Some(dark)) != Some(dark)
    {
        bars.load_overrides();
    }
}

/// Runs what the desktop asks for on a double, middle or secondary click on
/// an empty part of the header. Does nothing unless `install` succeeded.
pub fn header_click(click: HeaderClick) {
    // Copy what is needed and release the borrow before calling into GTK.
    let Some((window, last_press)) = INSTALLED.with(|installed| {
        installed.borrow().as_ref().map(|installed| {
            let press = installed
                .last_press
                .as_ref()
                .filter(|(_, at)| at.elapsed() <= PRESS_MAX_AGE)
                .map(|(event, _)| event.clone());
            (installed.window.clone(), press)
        })
    }) else {
        return;
    };
    let setting = gtk::Settings::default().and_then(|settings| match click {
        HeaderClick::Double => settings.gtk_titlebar_double_click(),
        HeaderClick::Middle => settings.gtk_titlebar_middle_click(),
        HeaderClick::Secondary => settings.gtk_titlebar_right_click(),
    });
    match titlebar_action(click, setting.as_deref()) {
        TitlebarAction::None => {}
        TitlebarAction::Lower => {
            if let Some(gdk_window) = window.window() {
                gdk_window.lower();
            }
        }
        TitlebarAction::Minimize => window.iconify(),
        TitlebarAction::ToggleMaximize => {
            if window.is_resizable() {
                if window.is_maximized() {
                    window.unmaximize();
                } else {
                    window.maximize();
                }
            }
        }
        TitlebarAction::Menu => {
            if let (Some(gdk_window), Some(mut event)) = (window.window(), last_press) {
                gdk_window.show_window_menu(&mut event);
            }
        }
    }
}
