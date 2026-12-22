//! A token bucket per site. Atlassian applies per-second burst limits to
//! API-token traffic, so every request takes a token first. A 429 pauses
//! the whole bucket for `Retry-After`, so parallel callers back off together
//! instead of each hammering the site.

use std::time::Duration;

use tokio::sync::Mutex;
use tokio::time::Instant;

#[derive(Debug)]
pub struct Limiter {
    rate_per_sec: f64,
    burst: f64,
    state: Mutex<State>,
}

#[derive(Debug)]
struct State {
    tokens: f64,
    last: Instant,
    paused_until: Option<Instant>,
}

impl Limiter {
    #[must_use]
    pub fn new(rate_per_sec: f64, burst: u32) -> Self {
        let burst = f64::from(burst.max(1));
        Self {
            rate_per_sec: rate_per_sec.max(0.1),
            burst,
            state: Mutex::new(State { tokens: burst, last: Instant::now(), paused_until: None }),
        }
    }

    /// Waits until a request may go out.
    pub async fn acquire(&self) {
        loop {
            let wait = {
                let mut s = self.state.lock().await;
                let now = Instant::now();
                let elapsed = now.saturating_duration_since(s.last).as_secs_f64();
                s.tokens = (s.tokens + elapsed * self.rate_per_sec).min(self.burst);
                s.last = now;
                match s.paused_until {
                    Some(until) if until > now => until - now,
                    _ => {
                        s.paused_until = None;
                        if s.tokens >= 1.0 {
                            s.tokens -= 1.0;
                            return;
                        }
                        Duration::from_secs_f64((1.0 - s.tokens) / self.rate_per_sec)
                    }
                }
            };
            tokio::time::sleep(wait).await;
        }
    }

    /// Pauses every caller for `d`, e.g. after a 429 with `Retry-After`.
    pub async fn pause(&self, d: Duration) {
        let mut s = self.state.lock().await;
        let until = Instant::now() + d;
        if s.paused_until.is_none_or(|p| p < until) {
            s.paused_until = Some(until);
        }
        s.tokens = 0.0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn allows_a_burst_then_paces() {
        let l = Limiter::new(10.0, 5);
        let start = Instant::now();
        for _ in 0..5 {
            l.acquire().await;
        }
        assert!(start.elapsed() < Duration::from_millis(1));
        for _ in 0..10 {
            l.acquire().await;
        }
        // 10 more tokens at 10 per second.
        let e = start.elapsed();
        assert!(e >= Duration::from_millis(990) && e <= Duration::from_millis(1100), "{e:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn pause_blocks_everyone() {
        let l = Limiter::new(100.0, 10);
        l.pause(Duration::from_secs(3)).await;
        let start = Instant::now();
        l.acquire().await;
        assert!(start.elapsed() >= Duration::from_secs(3));
    }

    #[tokio::test(start_paused = true)]
    async fn shorter_pause_does_not_shorten_a_longer_one() {
        let l = Limiter::new(100.0, 10);
        l.pause(Duration::from_secs(5)).await;
        l.pause(Duration::from_secs(1)).await;
        let start = Instant::now();
        l.acquire().await;
        assert!(start.elapsed() >= Duration::from_secs(5));
    }
}
