//! Colour maths for Space logos, accents and text contrast.
//!
//! Everything here is pure and deterministic so it can be tested under Miri.

/// An 8-bit sRGB colour.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl Rgb {
    /// Parses `#rgb` or `#rrggbb` (the leading `#` is optional).
    #[must_use]
    pub fn from_hex(input: &str) -> Option<Self> {
        let raw = input.trim();
        let hex = raw.strip_prefix('#').unwrap_or(raw);
        if !hex.is_ascii() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let (r, g, b) = match hex.len() {
            3 => {
                let r = u8::from_str_radix(&hex[0..1], 16).ok()?;
                let g = u8::from_str_radix(&hex[1..2], 16).ok()?;
                let b = u8::from_str_radix(&hex[2..3], 16).ok()?;
                (r * 17, g * 17, b * 17)
            }
            6 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                (r, g, b)
            }
            _ => return None,
        };
        Some(Self { r, g, b })
    }

    /// Lower-case `#rrggbb`.
    #[must_use]
    pub fn to_hex(self) -> String {
        format!("#{:02x}{:02x}{:02x}", self.r, self.g, self.b)
    }
}

/// Normalises any accepted hex colour to `#rrggbb` in lower case.
#[must_use]
pub fn normalise_hex(input: &str) -> Option<String> {
    Rgb::from_hex(input).map(Rgb::to_hex)
}

/// WCAG relative luminance (sRGB).
#[must_use]
pub fn relative_luminance(colour: Rgb) -> f64 {
    fn linear(channel: u8) -> f64 {
        let v = f64::from(channel) / 255.0;
        if v <= 0.040_45 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
    }
    0.2126 * linear(colour.r) + 0.7152 * linear(colour.g) + 0.0722 * linear(colour.b)
}

/// WCAG contrast ratio between two colours, from 1 to 21.
#[must_use]
pub fn contrast_ratio(a: Rgb, b: Rgb) -> f64 {
    let la = relative_luminance(a);
    let lb = relative_luminance(b);
    let (light, dark) = if la >= lb { (la, lb) } else { (lb, la) };
    (light + 0.05) / (dark + 0.05)
}

fn rgb_to_hsl(colour: Rgb) -> (f64, f64, f64) {
    let r = f64::from(colour.r) / 255.0;
    let g = f64::from(colour.g) / 255.0;
    let b = f64::from(colour.b) / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.0;
    let delta = max - min;
    if delta <= f64::EPSILON {
        return (0.0, 0.0, l);
    }
    let s = if l > 0.5 { delta / (2.0 - max - min) } else { delta / (max + min) };
    let mut h = if (max - r).abs() <= f64::EPSILON {
        (g - b) / delta + if g < b { 6.0 } else { 0.0 }
    } else if (max - g).abs() <= f64::EPSILON {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    h *= 60.0;
    if h < 0.0 {
        h += 360.0;
    }
    (h, s, l)
}

fn hsl_to_rgb(h: f64, s: f64, l: f64) -> Rgb {
    let h = h.rem_euclid(360.0);
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let x = c * (1.0 - (((h / 60.0) % 2.0) - 1.0).abs());
    let m = l - c / 2.0;
    let (r, g, b) = if h < 60.0 {
        (c, x, 0.0)
    } else if h < 120.0 {
        (x, c, 0.0)
    } else if h < 180.0 {
        (0.0, c, x)
    } else if h < 240.0 {
        (0.0, x, c)
    } else if h < 300.0 {
        (x, 0.0, c)
    } else {
        (c, 0.0, x)
    };
    let to_u8 = |v: f64| (v * 255.0).round().clamp(0.0, 255.0) as u8;
    Rgb { r: to_u8(r + m), g: to_u8(g + m), b: to_u8(b + m) }
}

/// Adjusts only lightness (keeping hue and saturation) until `colour` reaches
/// `min_ratio` against `background`. Colours that already pass are unchanged.
#[must_use]
pub fn adjust_for_contrast(colour: Rgb, background: Rgb, min_ratio: f64) -> Rgb {
    if contrast_ratio(colour, background) >= min_ratio {
        return colour;
    }
    let black = Rgb { r: 0, g: 0, b: 0 };
    let white = Rgb { r: 255, g: 255, b: 255 };
    let lighten = contrast_ratio(white, background) >= contrast_ratio(black, background);
    let extreme = if lighten { white } else { black };
    if contrast_ratio(extreme, background) < min_ratio {
        return extreme;
    }
    let (h, s, l) = rgb_to_hsl(colour);
    let (mut low, mut high) = if lighten { (l, 1.0) } else { (0.0, l) };
    let mut best = extreme;
    for _ in 0..32 {
        let mid = (low + high) / 2.0;
        let candidate = hsl_to_rgb(h, s, mid);
        if contrast_ratio(candidate, background) >= min_ratio {
            best = candidate;
            if lighten {
                high = mid;
            } else {
                low = mid;
            }
        } else if lighten {
            low = mid;
        } else {
            high = mid;
        }
    }
    if contrast_ratio(best, background) < min_ratio {
        // Rounding can land a hair below the threshold; step towards the extreme.
        let step = if lighten { 1.0 / 255.0 } else { -1.0 / 255.0 };
        let mut cur = l;
        for _ in 0..=255 {
            cur += step;
            if !(0.0..=1.0).contains(&cur) {
                return extreme;
            }
            let candidate = hsl_to_rgb(h, s, cur);
            if contrast_ratio(candidate, background) >= min_ratio {
                return candidate;
            }
        }
        return extreme;
    }
    best
}

/// Whether a colour is saturated and mid-toned enough to represent a brand.
#[must_use]
pub fn is_usable_colour(colour: Rgb) -> bool {
    let max = colour.r.max(colour.g).max(colour.b);
    let min = colour.r.min(colour.g).min(colour.b);
    if max <= 32 || min >= 235 {
        return false;
    }
    let delta = max - min;
    if delta == 0 {
        return false;
    }
    f64::from(delta) / f64::from(max) >= 0.12
}

/// Picks the dominant usable colour from RGBA pixels using median cut.
///
/// Transparent, near-white, near-black and low-saturation grey pixels are
/// ignored. Returns `None` when nothing usable remains.
#[must_use]
pub fn dominant_colour(pixels: &[[u8; 4]]) -> Option<Rgb> {
    let usable: Vec<Rgb> = pixels
        .iter()
        .filter(|pixel| pixel[3] >= 128)
        .map(|pixel| Rgb { r: pixel[0], g: pixel[1], b: pixel[2] })
        .filter(|colour| is_usable_colour(*colour))
        .collect();
    if usable.is_empty() {
        return None;
    }
    let boxes = median_cut(usable, 8);
    boxes.into_iter().max_by(|a, b| a.len().cmp(&b.len())).map(|pixels| average(&pixels))
}

fn channel_value(colour: Rgb, channel: usize) -> u8 {
    match channel {
        0 => colour.r,
        1 => colour.g,
        _ => colour.b,
    }
}

fn channel_range(pixels: &[Rgb], channel: usize) -> u8 {
    let mut min = u8::MAX;
    let mut max = u8::MIN;
    for colour in pixels {
        let value = channel_value(*colour, channel);
        min = min.min(value);
        max = max.max(value);
    }
    max - min
}

fn widest_channel(pixels: &[Rgb]) -> (usize, u8) {
    let mut best = (0, 0u8);
    for channel in 0..3 {
        let range = channel_range(pixels, channel);
        if range > best.1 {
            best = (channel, range);
        }
    }
    best
}

fn median_cut(pixels: Vec<Rgb>, target: usize) -> Vec<Vec<Rgb>> {
    let mut boxes = vec![pixels];
    while boxes.len() < target {
        let mut choice: Option<(usize, usize, u8)> = None;
        for (index, pixels) in boxes.iter().enumerate() {
            if pixels.len() < 2 {
                continue;
            }
            let (_, range) = widest_channel(pixels);
            if range == 0 {
                continue;
            }
            let better = match choice {
                None => true,
                Some((_, best_len, best_range)) => {
                    range > best_range || (range == best_range && pixels.len() > best_len)
                }
            };
            if better {
                choice = Some((index, pixels.len(), range));
            }
        }
        let Some((index, _, _)) = choice else { break };
        let mut pixels = boxes.swap_remove(index);
        let channel = widest_channel(&pixels).0;
        pixels.sort_unstable_by_key(|colour| channel_value(*colour, channel));
        let half = pixels.len() / 2;
        let right = pixels.split_off(half);
        boxes.push(pixels);
        boxes.push(right);
    }
    boxes
}

fn average(pixels: &[Rgb]) -> Rgb {
    let len = pixels.len() as u64;
    if len == 0 {
        return Rgb { r: 0, g: 0, b: 0 };
    }
    let (r, g, b) = pixels.iter().fold((0u64, 0u64, 0u64), |(r, g, b), pixel| {
        (r + u64::from(pixel.r), g + u64::from(pixel.g), b + u64::from(pixel.b))
    });
    let round = |sum: u64| ((sum as f64) / (len as f64)).round().clamp(0.0, 255.0) as u8;
    Rgb { r: round(r), g: round(g), b: round(b) }
}

/// Extracts the most common usable `fill`/`stop-color` hex value from SVG text.
#[must_use]
pub fn colour_from_svg(svg: &str) -> Option<Rgb> {
    let lower = svg.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut counts: Vec<(Rgb, usize)> = Vec::new();
    let mut index = 0usize;
    while index < bytes.len() {
        let matched = if lower[index..].starts_with("fill") {
            let before_ok = index == 0 || !is_ident_byte(bytes[index - 1]);
            let after = index + 4;
            let after_ok = after >= bytes.len() || !is_ident_byte(bytes[after]);
            if before_ok && after_ok { Some(after) } else { None }
        } else if lower[index..].starts_with("stop-color") {
            let before_ok = index == 0 || !is_ident_byte(bytes[index - 1]);
            let after = index + 10;
            let after_ok = after >= bytes.len() || !is_ident_byte(bytes[after]);
            if before_ok && after_ok { Some(after) } else { None }
        } else {
            None
        };
        let Some(mut cursor) = matched else {
            index += 1;
            continue;
        };
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= bytes.len() || (bytes[cursor] != b'=' && bytes[cursor] != b':') {
            index += 1;
            continue;
        }
        cursor += 1;
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'') {
            cursor += 1;
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
        }
        if cursor < bytes.len() && bytes[cursor] == b'#' {
            let start = cursor + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end].is_ascii_hexdigit() {
                end += 1;
            }
            let len = end - start;
            let parsed = match len {
                3 | 6 => Rgb::from_hex(&lower[start..end]),
                _ => None,
            };
            if let Some(colour) = parsed
                && is_usable_colour(colour)
            {
                if let Some(entry) = counts.iter_mut().find(|(existing, _)| *existing == colour) {
                    entry.1 += 1;
                } else {
                    counts.push((colour, 1));
                }
            }
            index = end;
            continue;
        }
        index += 1;
    }
    let mut best: Option<(Rgb, usize)> = None;
    for (colour, count) in counts {
        if best.is_none_or(|(_, best_count)| count > best_count) {
            best = Some((colour, count));
        }
    }
    best.map(|(colour, _)| colour)
}

fn is_ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rgb(r: u8, g: u8, b: u8) -> Rgb {
        Rgb { r, g, b }
    }

    #[test]
    fn hex_round_trips_and_validates() {
        assert_eq!(Rgb::from_hex("#1D6B57"), Some(rgb(0x1d, 0x6b, 0x57)));
        assert_eq!(Rgb::from_hex("abc"), Some(rgb(0xaa, 0xbb, 0xcc)));
        assert_eq!(normalise_hex(" #ABC "), Some("#aabbcc".to_owned()));
        assert_eq!(Rgb::from_hex("#12345"), None);
        assert_eq!(Rgb::from_hex("#gggggg"), None);
        assert_eq!(Rgb::from_hex(""), None);
    }

    #[test]
    fn contrast_matches_known_values() {
        let white = rgb(255, 255, 255);
        let black = rgb(0, 0, 0);
        assert!((contrast_ratio(white, black) - 21.0).abs() < 0.01);
        assert!((contrast_ratio(white, white) - 1.0).abs() < 0.001);
        // Pine from the design tokens.
        let pine = rgb(0x1d, 0x6b, 0x57);
        assert!((contrast_ratio(pine, white) - 6.36).abs() < 0.15);
    }

    #[test]
    fn contrast_adjustment_keeps_hue_and_reaches_target() {
        let white = rgb(255, 255, 255);
        let dark = rgb(0x1b, 0x1f, 0x24);
        let bright = rgb(0xf2, 0x9b, 0x4a);
        let adjusted = adjust_for_contrast(bright, white, 4.5);
        assert!(contrast_ratio(adjusted, white) >= 4.5);
        let (h1, _, _) = rgb_to_hsl(bright);
        let (h2, _, _) = rgb_to_hsl(adjusted);
        let hue_diff = (h1 - h2).abs().min(360.0 - (h1 - h2).abs());
        assert!(hue_diff < 4.0, "hue shifted by {hue_diff}");

        let deep = rgb(0x14, 0x3c, 0x33);
        let lightened = adjust_for_contrast(deep, dark, 4.5);
        assert!(contrast_ratio(lightened, dark) >= 4.5);
        assert!(relative_luminance(lightened) > relative_luminance(deep));

        // Already readable colours are returned unchanged.
        let pine = rgb(0x1d, 0x6b, 0x57);
        assert_eq!(adjust_for_contrast(pine, white, 4.5), pine);
    }

    #[test]
    fn pixel_filters_ignore_transparency_and_neutrals() {
        assert!(!is_usable_colour(rgb(0, 0, 0)));
        assert!(!is_usable_colour(rgb(20, 20, 20)));
        assert!(!is_usable_colour(rgb(250, 250, 250)));
        assert!(!is_usable_colour(rgb(128, 128, 128)));
        assert!(!is_usable_colour(rgb(120, 124, 130)));
        assert!(is_usable_colour(rgb(0xe4, 0x57, 0x2e)));
        assert!(is_usable_colour(rgb(0x2e, 0x7d, 0xbd)));

        let pixels = [[0xe4, 0x57, 0x2e, 0], [255, 255, 255, 255], [0, 0, 0, 255], [128, 128, 128, 255]];
        assert_eq!(dominant_colour(&pixels), None);
    }

    #[test]
    fn median_cut_picks_the_dominant_brand_colour() {
        let mut pixels = Vec::new();
        for _ in 0..60 {
            pixels.push([0xe4, 0x57, 0x2e, 255]);
        }
        for _ in 0..30 {
            pixels.push([0x2e, 0x7d, 0xbd, 255]);
        }
        for _ in 0..10 {
            pixels.push([0x5f, 0x8a, 0x2a, 255]);
        }
        // Lots of noise that should be filtered out.
        for _ in 0..100 {
            pixels.push([255, 255, 255, 255]);
            pixels.push([0, 0, 0, 255]);
            pixels.push([100, 100, 100, 255]);
            pixels.push([0xe4, 0x57, 0x2e, 0]);
        }
        let dominant = dominant_colour(&pixels).unwrap();
        assert_eq!(dominant, rgb(0xe4, 0x57, 0x2e));
    }

    #[test]
    fn svg_fallback_uses_most_common_usable_fill() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
            <rect fill="#ffffff" width="48" height="48"/>
            <path fill="#1f2933" d="M0 0h48v48H0z"/>
            <circle style="fill:#2e7dbd;stroke:#000" cx="24" cy="24" r="12"/>
            <path fill='#2E7DBD' d="M0 0"/>
            <stop stop-color="#9cc5e8"/>
            <rect fill="#9cc5e8"/>
            <rect fill="#2e7dbd"/>
            <rect fill="none"/>
            <rect fill="#808080"/>
        </svg>"##;
        assert_eq!(colour_from_svg(svg), Some(rgb(0x2e, 0x7d, 0xbd)));

        let black_only = r##"<svg><rect fill="#000"/><rect fill="#ffffff"/><rect stop-color="#777"/></svg>"##;
        assert_eq!(colour_from_svg(black_only), None);
        assert_eq!(colour_from_svg("<svg></svg>"), None);
    }
}
