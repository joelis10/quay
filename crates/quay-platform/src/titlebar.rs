//! Pure rules for the Linux combined title bar (window buttons inside Quay's
//! header). The GTK side lives in `titlebar_linux`; these parts are kept
//! platform-neutral so they are tested everywhere.

/// Space the window buttons take at each end of the header, in logical
/// pixels. Zero on a side without buttons (or while full screen).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TitlebarInsets {
    pub left: u32,
    pub right: u32,
}

/// A click on an empty part of the header that the desktop gives a meaning.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeaderClick {
    Double,
    Middle,
    Secondary,
}

/// What the desktop asks a title bar click to do (`gtk-titlebar-*-click`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TitlebarAction {
    None,
    Lower,
    Minimize,
    ToggleMaximize,
    Menu,
}

/// Maps a `gtk-titlebar-double-click`, `-middle-click` or `-right-click`
/// value to an action. Unset values use GTK's defaults; values GTK itself
/// doesn't support do nothing.
pub fn titlebar_action(click: HeaderClick, setting: Option<&str>) -> TitlebarAction {
    let value = setting.map(str::trim).filter(|value| !value.is_empty()).unwrap_or(match click {
        HeaderClick::Double => "toggle-maximize",
        HeaderClick::Middle => "none",
        HeaderClick::Secondary => "menu",
    });
    match value {
        "lower" => TitlebarAction::Lower,
        "minimize" => TitlebarAction::Minimize,
        "toggle-maximize" => TitlebarAction::ToggleMaximize,
        "menu" => TitlebarAction::Menu,
        _ => TitlebarAction::None,
    }
}

/// Splits a GTK decoration layout (`"menu:minimize,maximize,close"`) into
/// the window buttons for the left and right ends. Only close, minimise and
/// maximise are kept: Quay has no application menu or window icon to show.
/// A layout without a colon puts every button on the left, as GTK does.
pub fn split_decoration_layout(layout: &str) -> (Vec<&'static str>, Vec<&'static str>) {
    fn buttons(part: &str) -> Vec<&'static str> {
        let mut out: Vec<&'static str> = Vec::new();
        for name in part.split(',').map(str::trim) {
            let known = match name {
                "close" => "close",
                "minimize" => "minimize",
                "maximize" => "maximize",
                _ => continue,
            };
            if !out.contains(&known) {
                out.push(known);
            }
        }
        out
    }
    match layout.split_once(':') {
        Some((left, right)) => {
            let left = buttons(left);
            let right: Vec<_> = buttons(right).into_iter().filter(|name| !left.contains(name)).collect();
            (left, right)
        }
        None => (buttons(layout), Vec::new()),
    }
}

/// Space Quay leaves between title buttons when the GTK theme draws them
/// touching or nearly touching. Window manager themes nearly always leave a
/// gap; this matches the classic Metacity themes (Chicago95's 18 px buttons
/// sit 23 px apart in its window manager theme).
pub const CRAMPED_BUTTON_GAP: i32 = 5;

/// Fewer empty pixel columns than this between two buttons looks cramped.
const MIN_VISIBLE_GAP: usize = 3;

/// True when two neighbouring title buttons are drawn touching or nearly
/// touching. `drawn` marks, per pixel column, whether anything shows there;
/// `boundaries` are the columns halfway between neighbouring buttons. Only
/// the empty run around each boundary counts, so gaps inside a button's glyph
/// and buttons too faint to see are never mistaken for cramped ones.
pub fn title_buttons_cramped(drawn: &[bool], boundaries: &[usize]) -> bool {
    boundaries.iter().any(|&boundary| {
        let (before, after) = drawn.split_at(boundary.min(drawn.len()));
        let empty = before.iter().rev().take_while(|column| !**column).count()
            + after.iter().take_while(|column| !**column).count();
        empty < MIN_VISIBLE_GAP
    })
}

/// Left margins that put `CRAMPED_BUTTON_GAP` between title buttons, given
/// the box spacing between them and each one's (left, right) theme margins.
/// The first button keeps its own margin.
pub fn even_button_margins(spacing: i32, margins: &[(i32, i32)]) -> Vec<i32> {
    let first = margins.first().map(|(left, _)| *left);
    let rest = margins.windows(2).map(|pair| CRAMPED_BUTTON_GAP - spacing - pair[0].1);
    first.into_iter().chain(rest).collect()
}

/// A colour with straight (not premultiplied) alpha, each part 0 to 1.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgba {
    pub red: f64,
    pub green: f64,
    pub blue: f64,
    pub alpha: f64,
}

impl Rgba {
    #[must_use]
    pub const fn opaque(red: u8, green: u8, blue: u8) -> Self {
        Self { red: red as f64 / 255.0, green: green as f64 / 255.0, blue: blue as f64 / 255.0, alpha: 1.0 }
    }

    /// This colour drawn over an opaque one.
    fn over(self, below: Self) -> Self {
        let mix = |top: f64, bottom: f64| top * self.alpha + bottom * (1.0 - self.alpha);
        Self {
            red: mix(self.red, below.red),
            green: mix(self.green, below.green),
            blue: mix(self.blue, below.blue),
            alpha: 1.0,
        }
    }

    /// WCAG relative luminance.
    fn luminance(self) -> f64 {
        let linear = |part: f64| {
            if part <= 0.04045 { part / 12.92 } else { ((part + 0.055) / 1.055).powf(2.4) }
        };
        0.2126 * linear(self.red) + 0.7152 * linear(self.green) + 0.0722 * linear(self.blue)
    }
}

fn contrast(a: Rgba, b: Rgba) -> f64 {
    let (a, b) = (a.luminance(), b.luminance());
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

/// Icons below this contrast with what they sit on are recoloured. Themes dim
/// their buttons on purpose in unfocused windows, so this is on the low side.
const MIN_ICON_CONTRAST: f64 = 2.5;

/// How a GTK theme draws one title button in one state.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ButtonColours {
    /// The icon's colour. Themes that draw a picture instead make it clear.
    pub icon: Rgba,
    /// What the theme paints behind the icon.
    pub paint: ButtonPaint,
    /// The window isn't focused.
    pub backdrop: bool,
}

/// What a theme paints behind a title button's icon.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ButtonPaint {
    /// Nothing solid: the header shows through.
    Clear,
    /// A solid face, such as a coloured disc or a raised button.
    Face,
    /// A picture used as the icon, with its average colour.
    Picture(Rgba),
}

/// Tells a face from a picture. `pixels` are the button's painted background,
/// row by row, `width` across.
#[must_use]
pub fn classify_paint(pixels: &[Rgba], width: usize) -> ButtonPaint {
    const BLOCK: usize = 8;
    let solid = |pixel: &&Rgba| pixel.alpha > 0.5;
    let width = width.max(1);
    let height = pixels.len() / width;
    let across = BLOCK.min(width);
    let down = BLOCK.min(height);
    let left = (width - across) / 2;
    // A face fills the middle of the button; the lines of a picture don't.
    let middle = pixels
        .chunks(width)
        .skip((height - down) / 2)
        .take(down)
        .flat_map(|row| row.iter().skip(left).take(across))
        .filter(solid)
        .count();
    if middle * 10 >= across * down * 6 && middle > 0 {
        return ButtonPaint::Face;
    }
    let (mut count, mut red, mut green, mut blue) = (0_u32, 0.0, 0.0, 0.0);
    for pixel in pixels.iter().filter(solid) {
        count += 1;
        red += pixel.red;
        green += pixel.green;
        blue += pixel.blue;
    }
    // A few stray pixels are an edge or a shadow, not a picture.
    if count < 6 {
        return ButtonPaint::Clear;
    }
    let count = f64::from(count);
    ButtonPaint::Picture(Rgba { red: red / count, green: green / count, blue: blue / count, alpha: 1.0 })
}

/// The icon colour to use instead of the theme's when it can't be read on
/// Quay's header, such as a light theme's dark icons on a dark header.
/// Buttons with a face of their own are left alone.
#[must_use]
pub fn readable_icon(colours: ButtonColours, dark_header: bool) -> Option<Rgba> {
    // Quay's `--bg`, `--text` and `--text-3` tokens (`tokens.css`).
    let (header, focused, unfocused) = if dark_header {
        (Rgba::opaque(0x11, 0x13, 0x16), Rgba::opaque(0xe9, 0xec, 0xef), Rgba::opaque(0x95, 0x9e, 0xa8))
    } else {
        (Rgba::opaque(0xe8, 0xeb, 0xee), Rgba::opaque(0x14, 0x17, 0x1b), Rgba::opaque(0x5d, 0x66, 0x71))
    };
    let icon = contrast(colours.icon.over(header), header);
    let current = match colours.paint {
        ButtonPaint::Face => return None,
        ButtonPaint::Picture(picture) => contrast(picture, header).max(icon),
        ButtonPaint::Clear => icon,
    };
    (current < MIN_ICON_CONTRAST).then_some(if colours.backdrop { unfocused } else { focused })
}

/// Marks the pixel columns of a captured button strip that show something
/// other than the header behind it. Each row is compared with its own pixel
/// at `background_x`, an empty padding column, so a tinted or dark header
/// works the same.
pub fn columns_differing_from_background(rows: &[Vec<[u8; 3]>], background_x: usize) -> Vec<bool> {
    let width = rows.iter().map(Vec::len).max().unwrap_or(0);
    let mut drawn = vec![false; width];
    for row in rows {
        let Some(background) = row.get(background_x) else { continue };
        for (x, pixel) in row.iter().enumerate() {
            let differs = pixel.iter().zip(background).any(|(a, b)| a.abs_diff(*b) > 24);
            if differs {
                drawn[x] = true;
            }
        }
    }
    drawn
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_right_and_left_layouts() {
        assert_eq!(
            split_decoration_layout("menu:minimize,maximize,close"),
            (vec![], vec!["minimize", "maximize", "close"])
        );
        assert_eq!(
            split_decoration_layout(":minimize,maximize,close"),
            (vec![], vec!["minimize", "maximize", "close"])
        );
        assert_eq!(
            split_decoration_layout("close,minimize,maximize:"),
            (vec!["close", "minimize", "maximize"], vec![])
        );
        assert_eq!(
            split_decoration_layout("close,minimize,maximize,menu:"),
            (vec!["close", "minimize", "maximize"], vec![])
        );
        assert_eq!(split_decoration_layout("close:maximize"), (vec!["close"], vec!["maximize"]));
    }

    #[test]
    fn layout_drops_unknown_duplicate_and_blank_entries() {
        assert_eq!(split_decoration_layout("icon,appmenu: close , close,spacer"), (vec![], vec!["close"]));
        assert_eq!(split_decoration_layout("close:close"), (vec!["close"], vec![]));
        assert_eq!(split_decoration_layout(""), (vec![], vec![]));
        assert_eq!(split_decoration_layout("close,minimize"), (vec!["close", "minimize"], vec![]));
    }

    #[test]
    fn titlebar_actions_follow_settings_and_gtk_defaults() {
        assert_eq!(titlebar_action(HeaderClick::Double, None), TitlebarAction::ToggleMaximize);
        assert_eq!(titlebar_action(HeaderClick::Middle, None), TitlebarAction::None);
        assert_eq!(titlebar_action(HeaderClick::Secondary, None), TitlebarAction::Menu);
        assert_eq!(titlebar_action(HeaderClick::Middle, Some("lower")), TitlebarAction::Lower);
        assert_eq!(titlebar_action(HeaderClick::Double, Some("minimize")), TitlebarAction::Minimize);
        assert_eq!(titlebar_action(HeaderClick::Double, Some("none")), TitlebarAction::None);
        assert_eq!(titlebar_action(HeaderClick::Double, Some("toggle-shade")), TitlebarAction::None);
        assert_eq!(titlebar_action(HeaderClick::Secondary, Some(" ")), TitlebarAction::Menu);
    }

    fn strip(pattern: &str) -> Vec<bool> {
        pattern.chars().map(|c| c == '#').collect()
    }

    #[test]
    fn buttons_drawn_touching_or_nearly_touching_are_cramped() {
        assert!(title_buttons_cramped(&strip("..##########.."), &[5, 9]));
        assert!(title_buttons_cramped(&strip("####..####....####"), &[5, 12]));
        assert!(!title_buttons_cramped(&strip("####...####...####"), &[5, 12]));
        assert!(!title_buttons_cramped(&strip("####.......####"), &[7]));
    }

    #[test]
    fn split_glyphs_and_faint_buttons_are_not_cramped() {
        // The middle glyph has a one-pixel split inside it.
        assert!(!title_buttons_cramped(&strip("####......##.##......####"), &[7, 18]));
        // The middle button can't be seen against the header.
        assert!(!title_buttons_cramped(&strip("####.............####"), &[7, 14]));
        assert!(!title_buttons_cramped(&strip("####"), &[]));
    }

    #[test]
    fn margins_even_out_whatever_the_theme_set() {
        // Chicago95's margins with GTK's 6 px spacing, in both orders.
        assert_eq!(even_button_margins(6, &[(0, -4), (-4, -3), (-3, 0)]), vec![0, 3, 2]);
        assert_eq!(even_button_margins(6, &[(-3, 0), (0, -4), (-4, -3)]), vec![-3, -1, 3]);
        assert_eq!(even_button_margins(0, &[(0, 0), (0, 0)]), vec![0, 5]);
        assert!(even_button_margins(6, &[]).is_empty());
    }

    const CLEAR: Rgba = Rgba { red: 0.0, green: 0.0, blue: 0.0, alpha: 0.0 };
    const BLACK: Rgba = Rgba::opaque(0, 0, 0);
    const WHITE: Rgba = Rgba::opaque(255, 255, 255);

    #[test]
    fn unreadable_icons_take_the_header_text_colour() {
        let flat = |icon, backdrop| ButtonColours { icon, paint: ButtonPaint::Clear, backdrop };
        // A light theme's dark icon, on a dark and on a light header.
        assert_eq!(readable_icon(flat(BLACK, false), true), Some(Rgba::opaque(0xe9, 0xec, 0xef)));
        assert_eq!(readable_icon(flat(BLACK, true), true), Some(Rgba::opaque(0x95, 0x9e, 0xa8)));
        assert_eq!(readable_icon(flat(BLACK, false), false), None);
        // A dark theme's light icon.
        assert_eq!(readable_icon(flat(WHITE, false), true), None);
        assert_eq!(readable_icon(flat(WHITE, false), false), Some(Rgba::opaque(0x14, 0x17, 0x1b)));
        // A mostly transparent icon is judged by how it looks once drawn.
        let faint = Rgba { alpha: 0.1, ..WHITE };
        assert!(readable_icon(flat(faint, false), true).is_some());
    }

    #[test]
    fn pictures_are_judged_by_their_own_colour_and_faces_left_alone() {
        let button = |paint| ButtonColours { icon: CLEAR, paint, backdrop: false };
        assert_eq!(readable_icon(button(ButtonPaint::Picture(WHITE)), true), None);
        assert!(readable_icon(button(ButtonPaint::Picture(WHITE)), false).is_some());
        assert!(readable_icon(button(ButtonPaint::Picture(BLACK)), true).is_some());
        for dark in [true, false] {
            assert_eq!(readable_icon(button(ButtonPaint::Face), dark), None);
        }
    }

    #[test]
    fn tells_faces_from_pictures() {
        let paint = |solid: fn(usize, usize) -> bool| -> Vec<Rgba> {
            (0..16 * 16).map(|i| if solid(i % 16, i / 16) { WHITE } else { CLEAR }).collect()
        };
        assert_eq!(classify_paint(&paint(|_, _| true), 16), ButtonPaint::Face);
        // A disc, a cross, a low minimise line and an outlined square.
        let disc = paint(|x, y| x.abs_diff(8).pow(2) + y.abs_diff(8).pow(2) < 40);
        assert_eq!(classify_paint(&disc, 16), ButtonPaint::Face);
        assert_eq!(classify_paint(&paint(|x, y| x == y || x + y == 15), 16), ButtonPaint::Picture(WHITE));
        assert_eq!(
            classify_paint(&paint(|x, y| y == 11 && x > 3 && x < 12), 16),
            ButtonPaint::Picture(WHITE)
        );
        let square =
            paint(|x, y| (4..12).contains(&x) && (4..12).contains(&y) && (x == 4 || y == 4 || x == 11));
        assert_eq!(classify_paint(&square, 16), ButtonPaint::Picture(WHITE));
        assert_eq!(classify_paint(&paint(|x, y| x == 0 && y < 3), 16), ButtonPaint::Clear);
        assert_eq!(classify_paint(&[], 0), ButtonPaint::Clear);
    }

    #[test]
    fn columns_differ_from_each_rows_background() {
        let bg = [20, 22, 26];
        let face = [192, 192, 192];
        let tint = [90, 40, 40];
        // Each row is compared with its own background pixel (column 6).
        let rows = vec![vec![bg, face, face, bg, bg, bg, bg], vec![tint, tint, tint, tint, tint, face, tint]];
        assert_eq!(
            columns_differing_from_background(&rows, 6),
            vec![false, true, true, false, false, true, false]
        );
        // Small differences (anti-aliasing, dithering) don't count.
        let rows = vec![vec![bg, [25, 25, 30], face]];
        assert_eq!(columns_differing_from_background(&rows, 0), vec![false, false, true]);
        assert!(columns_differing_from_background(&[], 0).is_empty());
    }
}
