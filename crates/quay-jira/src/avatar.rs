//! Turns downloaded Space avatars (PNG/JPEG/GIF, WebP or SVG) into a colour
//! and validates the bytes kept for showing as a Space logo.

use quay_core::colour::{self, Rgb};

/// Downscale size for median cut: big enough to keep shape colours, small
/// enough that decoding and sorting are cheap.
const THUMB_SIZE: u32 = 32;

/// Largest avatar side we'll decode. Jira serves 48 to 128px; anything far
/// bigger is not a logo and could be a decompression bomb.
const MAX_SIDE: u32 = 2048;

/// Memory the decoder may allocate for one avatar.
const MAX_ALLOC: u64 = 32 * 1024 * 1024;

/// Largest logo image kept for display in the interface. Avatars are 48px
/// PNG/SVG files in practice; anything larger falls back to the letter tile.
pub const MAX_LOGO_IMAGE_BYTES: usize = 256 * 1024;

/// Returns the canonical content type for an avatar image that is safe to
/// keep and show, or `None` when the interface should use its letter tile.
///
/// Only the five image types the webview displays are accepted. The header,
/// when present, must be one of them and agree with the magic bytes (SVG is
/// recognised as UTF-8 text starting with `<svg` or `<?xml`).
#[must_use]
pub fn logo_content_type(bytes: &[u8], content_type: Option<&str>) -> Option<&'static str> {
    if bytes.is_empty() || bytes.len() > MAX_LOGO_IMAGE_BYTES {
        return None;
    }
    let sniffed = if svg_content(bytes) {
        "image/svg+xml"
    } else {
        match crate::media::sniff_image(bytes)?.0 {
            "image/png" => "image/png",
            "image/jpeg" => "image/jpeg",
            "image/gif" => "image/gif",
            "image/webp" => "image/webp",
            _ => return None,
        }
    };
    if let Some(header) = content_type {
        let header = header.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if header != sniffed {
            return None;
        }
    }
    Some(sniffed)
}

fn svg_content(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let head = text.trim_start_matches('\u{feff}').trim_start().to_ascii_lowercase();
    head.starts_with("<svg") || head.starts_with("<?xml")
}

/// Extracts a usable dominant colour from avatar bytes. SVG is handled from
/// its text as a fallback when the site serves SVG regardless of `format=png`.
#[must_use]
pub fn colour_from_image(bytes: &[u8], content_type: Option<&str>) -> Option<Rgb> {
    if looks_like_svg(bytes, content_type) {
        let text = String::from_utf8_lossy(bytes);
        return colour::colour_from_svg(&text);
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_ALLOC);
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format().ok()?;
    reader.limits(limits);
    let image = reader.decode().ok()?;
    let thumb = image.thumbnail(THUMB_SIZE, THUMB_SIZE);
    let rgba = thumb.to_rgba8();
    let pixels: Vec<[u8; 4]> = rgba.pixels().map(|pixel| pixel.0).collect();
    colour::dominant_colour(&pixels)
}

fn looks_like_svg(bytes: &[u8], content_type: Option<&str>) -> bool {
    if content_type.is_some_and(|value| value.to_ascii_lowercase().contains("svg")) {
        return true;
    }
    let head = bytes.iter().copied().skip_while(u8::is_ascii_whitespace).take(512).collect::<Vec<_>>();
    String::from_utf8_lossy(&head).to_ascii_lowercase().contains("<svg")
}

#[cfg(test)]
mod tests {
    use super::*;

    // 8x8 solid #e4572e PNG, generated offline.
    const ORANGE_PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00,
        0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x08, 0x08, 0x02, 0x00, 0x00, 0x00, 0x4b, 0x6d, 0x29, 0xdc, 0x00,
        0x00, 0x00, 0x11, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x78, 0x12, 0xae, 0x87, 0x15, 0x31, 0x0c,
        0x2d, 0x09, 0x00, 0x71, 0x55, 0x5a, 0x41, 0xa1, 0xa7, 0xe4, 0x62, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
        0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];

    #[test]
    fn decodes_raster_and_svg_avatars() {
        assert_eq!(colour_from_image(ORANGE_PNG, Some("image/png")), Some(Rgb { r: 0xe4, g: 0x57, b: 0x2e }));
        let svg = br##"<svg><rect fill="#5f8a2a" width="8" height="8"/></svg>"##;
        assert_eq!(colour_from_image(svg, Some("image/svg+xml")), Some(Rgb { r: 0x5f, g: 0x8a, b: 0x2a }));
        // Content sniffing catches SVG served as a generic byte stream.
        assert_eq!(
            colour_from_image(svg, Some("application/octet-stream")),
            Some(Rgb { r: 0x5f, g: 0x8a, b: 0x2a })
        );
        let black = br##"<svg><rect fill="#000000"/></svg>"##;
        assert_eq!(colour_from_image(black, Some("image/svg+xml")), None);
        assert_eq!(colour_from_image(b"not an image", None), None);
    }

    #[test]
    fn keeps_only_allowed_logo_images_up_to_the_cap() {
        assert_eq!(logo_content_type(ORANGE_PNG, Some("image/png")), Some("image/png"));
        assert_eq!(logo_content_type(ORANGE_PNG, Some("image/png; charset=binary")), Some("image/png"));
        assert_eq!(logo_content_type(ORANGE_PNG, None), Some("image/png"));
        assert_eq!(logo_content_type(&[0xff, 0xd8, 0xff, 0xe0], Some("image/jpeg")), Some("image/jpeg"));
        assert_eq!(logo_content_type(b"GIF89a....", Some("image/gif")), Some("image/gif"));
        assert_eq!(
            logo_content_type(b"RIFF\x10\x00\x00\x00WEBPVP8 ", Some("image/webp")),
            Some("image/webp")
        );
        let svg = br##"<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>"##;
        assert_eq!(logo_content_type(svg, Some("image/svg+xml; charset=utf-8")), Some("image/svg+xml"));
        assert_eq!(
            logo_content_type(b"  \xef\xbb\xbf<svg></svg>", Some("image/svg+xml")),
            None,
            "a BOM after whitespace is not a leading BOM"
        );
        let bom_svg = "\u{feff}  <svg></svg>".as_bytes();
        assert_eq!(logo_content_type(bom_svg, Some("image/svg+xml")), Some("image/svg+xml"));
        // Other image types, mismatched headers and non-SVG text are refused.
        assert_eq!(logo_content_type(b"BM....", Some("image/bmp")), None);
        assert_eq!(logo_content_type(b"not an image", None), None);
        assert_eq!(logo_content_type(ORANGE_PNG, Some("image/jpeg")), None);
        assert_eq!(logo_content_type(ORANGE_PNG, Some("application/octet-stream")), None);
        assert_eq!(logo_content_type(b"<html><svg></svg></html>", Some("image/svg+xml")), None);
        assert_eq!(logo_content_type(b"\xff\xfe<svg></svg>", Some("image/svg+xml")), None);
        // The 256 KB cap rejects one byte over.
        let mut huge = ORANGE_PNG.to_vec();
        huge.resize(MAX_LOGO_IMAGE_BYTES + 1, 0);
        assert_eq!(logo_content_type(&huge, Some("image/png")), None);
        huge.truncate(MAX_LOGO_IMAGE_BYTES);
        assert_eq!(logo_content_type(&huge, Some("image/png")), Some("image/png"));
    }

    #[test]
    fn refuses_oversized_images() {
        // Same PNG with its header claiming 100000x100000 pixels: the limit
        // stops it before any pixel buffer is allocated.
        let mut huge = ORANGE_PNG.to_vec();
        huge[16..20].copy_from_slice(&100_000u32.to_be_bytes());
        huge[20..24].copy_from_slice(&100_000u32.to_be_bytes());
        // Valid header checksum, so only the size limit can reject it.
        huge[29..33].copy_from_slice(&[0x27, 0x30, 0x9c, 0x9f]);
        assert!(
            image::ImageReader::new(std::io::Cursor::new(&huge))
                .with_guessed_format()
                .unwrap()
                .into_dimensions()
                .is_ok_and(|size| size == (100_000, 100_000))
        );
        assert_eq!(colour_from_image(&huge, Some("image/png")), None);
    }
}
