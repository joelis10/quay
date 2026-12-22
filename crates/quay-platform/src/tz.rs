//! Local UTC offsets for quiet hours and local day boundaries.

#![allow(unsafe_code)]

/// Minutes east of UTC for the machine's current local time zone. Falls back
/// to UTC when the platform call fails or on non-Unix systems.
#[must_use]
pub fn local_utc_offset_minutes() -> i32 {
    #[cfg(unix)]
    {
        // SAFETY: `time` with a null pointer only reads the system clock and
        // returns the epoch seconds.
        let now = unsafe { libc::time(std::ptr::null_mut()) };
        local_utc_offset_minutes_at(now as i64).unwrap_or(0)
    }
    #[cfg(not(unix))]
    {
        0
    }
}

/// Minutes east of UTC at the given Unix timestamp (seconds), using the OS
/// local time zone database (`localtime_r`, so daylight saving follows the
/// offset in effect at that instant).
#[must_use]
pub fn local_utc_offset_minutes_at(unix_seconds: i64) -> Option<i32> {
    #[cfg(unix)]
    {
        let timestamp = libc::time_t::try_from(unix_seconds).ok()?;
        let mut tm = std::mem::MaybeUninit::<libc::tm>::uninit();
        // SAFETY: `timestamp` is a valid time value and `tm` points to
        // writable, correctly aligned memory for the duration of the call.
        let result = unsafe { libc::localtime_r(&timestamp, tm.as_mut_ptr()) };
        if result.is_null() {
            return None;
        }
        // SAFETY: `localtime_r` returned a non-null pointer, so it initialised
        // the `tm` struct.
        let tm = unsafe { tm.assume_init() };
        i32::try_from(tm.tm_gmtoff / 60).ok()
    }
    #[cfg(not(unix))]
    {
        let _ = unix_seconds;
        Some(0)
    }
}

/// Unix seconds of local midnight starting the local calendar day whose
/// midnight UTC is `utc_midnight_seconds`, using the offset in effect at that
/// instant. Day length therefore follows DST (23 or 25 hours around changes).
#[must_use]
pub fn local_midnight_unix_seconds(utc_midnight_seconds: i64) -> Option<i64> {
    local_midnight_with(utc_midnight_seconds, local_utc_offset_minutes_at)
}

/// Fixed-point arithmetic for [`local_midnight_unix_seconds`], split out so
/// DST offsets can be tested without changing the process time zone.
fn local_midnight_with<F>(utc_midnight_seconds: i64, offset_at: F) -> Option<i64>
where
    F: Fn(i64) -> Option<i32>,
{
    let mut offset = offset_at(utc_midnight_seconds)?;
    let mut candidate = utc_midnight_seconds.checked_sub(i64::from(offset) * 60)?;
    for _ in 0..4 {
        let actual = offset_at(candidate)?;
        if actual == offset {
            return Some(candidate);
        }
        offset = actual;
        candidate = utc_midnight_seconds.checked_sub(i64::from(offset) * 60)?;
    }
    let actual = offset_at(candidate)?;
    utc_midnight_seconds.checked_sub(i64::from(actual) * 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Europe/London in 2026: BST starts 29 March 01:00 UTC and ends
    // 25 October 01:00 UTC.
    const SPRING_FORWARD_UTC: i64 = 1_774_746_000;
    const FALL_BACK_UTC: i64 = 1_792_890_000;

    fn london_offset(unix_seconds: i64) -> Option<i32> {
        if (SPRING_FORWARD_UTC..FALL_BACK_UTC).contains(&unix_seconds) { Some(60) } else { Some(0) }
    }

    #[test]
    fn dst_day_is_23_hours_and_fall_back_day_is_25_hours() {
        let start = local_midnight_with(1_774_742_400, london_offset).unwrap();
        let next = local_midnight_with(1_774_828_800, london_offset).unwrap();
        assert_eq!(next - start, 23 * 60 * 60);
        assert_eq!(start, 1_774_742_400);

        let fall_start = local_midnight_with(1_792_886_400, london_offset).unwrap();
        let fall_next = local_midnight_with(1_792_972_800, london_offset).unwrap();
        assert_eq!(fall_next - fall_start, 25 * 60 * 60);
        assert_eq!(fall_start, 1_792_886_400 - 3_600);
    }

    #[test]
    fn os_offset_is_readable() {
        if cfg!(unix) {
            assert!(local_utc_offset_minutes_at(0).is_some());
        }
    }
}
