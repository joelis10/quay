//! Small self-contained helpers so the mock needs no extra dependencies.

const STANDARD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn encode_with(input: &[u8], alphabet: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(chunk.get(1).copied().unwrap_or(0));
        let b2 = u32::from(chunk.get(2).copied().unwrap_or(0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        let idx = |shift: u32| (triple >> shift) & 0x3f;
        out.push(char::from(alphabet[idx(18) as usize]));
        out.push(char::from(alphabet[idx(12) as usize]));
        if chunk.len() > 1 {
            out.push(char::from(alphabet[idx(6) as usize]));
        } else if pad {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(char::from(alphabet[idx(0) as usize]));
        } else if pad {
            out.push('=');
        }
    }
    out
}

fn decode_value(byte: u8) -> Option<u32> {
    match byte {
        b'A'..=b'Z' => Some(u32::from(byte - b'A')),
        b'a'..=b'z' => Some(u32::from(byte - b'a') + 26),
        b'0'..=b'9' => Some(u32::from(byte - b'0') + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

fn decode_any(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() / 4 * 3);
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for byte in input.bytes() {
        if byte == b'=' {
            break;
        }
        if byte.is_ascii_whitespace() {
            continue;
        }
        let value = decode_value(byte)?;
        buffer = (buffer << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

/// Standard base64 with padding, used for `Authorization: Basic`.
pub(crate) fn base64_encode(input: &[u8]) -> String {
    encode_with(input, STANDARD, true)
}

/// URL-safe, unpadded base64, used for opaque page tokens.
pub(crate) fn base64_url_encode(input: &[u8]) -> String {
    encode_with(input, URL_SAFE, false)
}

/// Decodes URL-safe or standard base64, padded or not.
pub(crate) fn base64_decode(input: &str) -> Option<Vec<u8>> {
    decode_any(input)
}

/// FNV-1a, a tiny deterministic hash for opaque page tokens.
pub(crate) fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Builds an ASCII string of exactly `len` characters starting with `prefix`
/// and filled by repeating `fill`.
pub(crate) fn exact_len(prefix: &str, fill: &str, len: usize) -> String {
    let mut out = String::with_capacity(len);
    out.push_str(prefix);
    while out.len() < len && !fill.is_empty() {
        let remaining = len - out.len();
        let take = remaining.min(fill.len());
        out.push_str(&fill[..take]);
    }
    out.truncate(len);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_known_vectors() {
        assert_eq!(
            base64_encode(b"alex.morgan@quay-agency.example:mock-jira-token"),
            "YWxleC5tb3JnYW5AcXVheS1hZ2VuY3kuZXhhbXBsZTptb2NrLWppcmEtdG9rZW4="
        );
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_decode("Zm9v").unwrap(), b"foo");
    }

    #[test]
    fn url_safe_base64_round_trips() {
        let payload = "1284:0123456789abcdef";
        let encoded = base64_url_encode(payload.as_bytes());
        assert!(!encoded.contains('+') && !encoded.contains('/') && !encoded.contains('='));
        assert_eq!(String::from_utf8(base64_decode(&encoded).unwrap()).unwrap(), payload);
        assert!(base64_decode("!!!").is_none());
    }

    #[test]
    fn hash_is_stable() {
        assert_eq!(fnv1a64(b"project = HAL"), fnv1a64(b"project = HAL"));
        assert_ne!(fnv1a64(b"project = HAL"), fnv1a64(b"project = BRT"));
    }

    #[test]
    fn exact_len_builds_fixed_width_strings() {
        let s = exact_len("ERR-", "7f3a", 90);
        assert_eq!(s.len(), 90);
        assert!(s.starts_with("ERR-7f3a"));
        assert_eq!(exact_len("abc", "x", 2), "ab");
    }
}
