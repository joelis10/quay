//! Raster image sniffing and dimensions shared by attachment uploads and the
//! media protocol. Only the formats the composer accepts are valid uploads.

use std::io::Cursor;

/// Largest file the composer will upload as an attachment.
pub const MAX_IMAGE_UPLOAD_BYTES: usize = 10 * 1024 * 1024;
/// Largest width or height accepted, to avoid header/decompression bombs.
const MAX_IMAGE_SIDE: u32 = 12_000;

/// Identifies a raster image by its magic bytes. SVG, HTML and everything
/// else is rejected.
#[must_use]
pub fn sniff_image(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some(("image/png", "png"));
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some(("image/jpeg", "jpg"));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(("image/gif", "gif"));
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some(("image/webp", "webp"));
    }
    if bytes.starts_with(b"BM") {
        return Some(("image/bmp", "bmp"));
    }
    if is_avif(bytes) {
        return Some(("image/avif", "avif"));
    }
    None
}

fn is_avif(bytes: &[u8]) -> bool {
    if bytes.len() < 16 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    if size < 16 {
        return false;
    }
    let end = size.min(bytes.len());
    let major = &bytes[8..12];
    if major == b"avif" || major == b"avis" {
        return true;
    }
    let mut offset = 16;
    while offset + 4 <= end {
        let brand = &bytes[offset..offset + 4];
        if brand == b"avif" || brand == b"avis" {
            return true;
        }
        offset += 4;
    }
    false
}

/// Whether `value` is a canonical lowercase/uppercase hyphenated UUID.
#[must_use]
pub fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        let ok = match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        };
        if !ok {
            return false;
        }
    }
    true
}

/// Whether `mime` is one of the upload formats the composer supports.
#[must_use]
pub fn is_upload_mime(mime: &str) -> bool {
    matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp")
}

/// Validates an image upload by declared MIME type, magic bytes and cap, and
/// returns its pixel dimensions.
pub fn validate_upload_image(mime: &str, bytes: &[u8]) -> Result<(u32, u32), String> {
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_UPLOAD_BYTES {
        return Err("Images only, up to 10 MB".into());
    }
    // The whole declared type must be one of ours: no parameters, so nothing
    // the webview sends can reach a header beyond the canonical type.
    let mime = mime.trim().to_ascii_lowercase();
    let Some((sniffed, _)) = sniff_image(bytes) else {
        return Err("Images only, up to 10 MB".into());
    };
    if !is_upload_mime(&mime) || sniffed != mime {
        return Err("Images only, up to 10 MB".into());
    }
    let (width, height) = image_dimensions(bytes).ok_or_else(|| "That image couldn't be read".to_owned())?;
    if width == 0 || height == 0 || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE {
        return Err("That image is too large".into());
    }
    Ok((width, height))
}

/// Reads pixel dimensions from PNG, JPEG, GIF or WebP bytes without decoding
/// the whole image. Returns `None` for other formats and malformed headers.
#[must_use]
pub fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    match sniff_image(bytes)?.0 {
        "image/webp" => webp_dimensions(bytes),
        "image/png" | "image/jpeg" | "image/gif" => {
            let mut limits = image::Limits::default();
            limits.max_image_width = Some(MAX_IMAGE_SIDE);
            limits.max_image_height = Some(MAX_IMAGE_SIDE);
            limits.max_alloc = Some(16 * 1024 * 1024);
            let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
            reader.limits(limits);
            reader.into_dimensions().ok()
        }
        _ => None,
    }
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 30 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    match &bytes[12..16] {
        b"VP8X" => {
            let width = 1 + u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]);
            let height = 1 + u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]);
            Some((width, height))
        }
        b"VP8L" => {
            if bytes[20] != 0x2f {
                return None;
            }
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let width = 1 + (bits & 0x3fff);
            let height = 1 + ((bits >> 14) & 0x3fff);
            Some((width, height))
        }
        b"VP8 " => {
            if bytes[23..26] != [0x9d, 0x01, 0x2a] {
                return None;
            }
            let width = u32::from(u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff);
            let height = u32::from(u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff);
            Some((width, height))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 1x1 PNG.
    const PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00,
        0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00,
        0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0x00, 0x05,
        0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
        0x60, 0x82,
    ];

    #[test]
    fn sniffs_raster_images_and_rejects_svg_html_and_bmp() {
        assert_eq!(sniff_image(PNG).unwrap().0, "image/png");
        assert_eq!(sniff_image(&[0xff, 0xd8, 0xff, 0xe0]).unwrap().0, "image/jpeg");
        assert_eq!(sniff_image(b"GIF89a......").unwrap().0, "image/gif");
        assert_eq!(sniff_image(b"RIFF\x00\x00\x00\x00WEBPVP8 ").unwrap().0, "image/webp");
        assert_eq!(sniff_image(b"BM......").unwrap().0, "image/bmp");
        assert!(sniff_image(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>").is_none());
        assert!(sniff_image(b"<!doctype html><html></html>").is_none());
        assert!(sniff_image(b"").is_none());
    }

    #[test]
    fn reads_dimensions_for_png_and_webp_variants() {
        assert_eq!(image_dimensions(PNG), Some((1, 1)));
        let mut vp8 = vec![0u8; 30];
        vp8[0..4].copy_from_slice(b"RIFF");
        vp8[8..12].copy_from_slice(b"WEBP");
        vp8[12..16].copy_from_slice(b"VP8 ");
        vp8[23..26].copy_from_slice(&[0x9d, 0x01, 0x2a]);
        vp8[26..28].copy_from_slice(&320u16.to_le_bytes());
        vp8[28..30].copy_from_slice(&200u16.to_le_bytes());
        assert_eq!(image_dimensions(&vp8), Some((320, 200)));

        let mut vp8l = vec![0u8; 30];
        vp8l[0..4].copy_from_slice(b"RIFF");
        vp8l[8..12].copy_from_slice(b"WEBP");
        vp8l[12..16].copy_from_slice(b"VP8L");
        vp8l[20] = 0x2f;
        let bits = (640u32 - 1) | ((480u32 - 1) << 14);
        vp8l[21..25].copy_from_slice(&bits.to_le_bytes());
        assert_eq!(image_dimensions(&vp8l), Some((640, 480)));

        let mut vp8x = vec![0u8; 30];
        vp8x[0..4].copy_from_slice(b"RIFF");
        vp8x[8..12].copy_from_slice(b"WEBP");
        vp8x[12..16].copy_from_slice(b"VP8X");
        vp8x[24..27].copy_from_slice(&[0x7f, 0x03, 0x00]);
        vp8x[27..30].copy_from_slice(&[0x57, 0x02, 0x00]);
        assert_eq!(image_dimensions(&vp8x), Some((896, 600)));
    }

    #[test]
    fn upload_validation_checks_mime_magic_and_size() {
        assert_eq!(validate_upload_image("image/png", PNG).unwrap(), (1, 1));
        assert!(validate_upload_image("image/jpeg", PNG).is_err());
        assert!(validate_upload_image("image/svg+xml", b"<svg></svg>").is_err());
        assert!(validate_upload_image("image/bmp", b"BM......").is_err());
        let huge = vec![0u8; MAX_IMAGE_UPLOAD_BYTES + 1];
        assert!(validate_upload_image("image/png", &huge).is_err());
        assert!(validate_upload_image("image/png", &[]).is_err());
    }
}
