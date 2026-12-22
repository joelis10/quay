//! Local development binary: `cargo run -p quay-mock -- [--port 4818] [--worst]`.

#![forbid(unsafe_code)]

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use quay_mock::{Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer, TEMPO_TOKEN};

#[tokio::main]
async fn main() {
    let mut port: u16 = 4818;
    let mut worst = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => match args.next().and_then(|value| value.parse::<u16>().ok()) {
                Some(value) => port = value,
                None => {
                    eprintln!("Invalid value for --port: expected a number between 0 and 65535");
                    std::process::exit(2);
                }
            },
            "--worst" => worst = true,
            other => {
                eprintln!("Unknown argument: {other}");
                eprintln!("Usage: quay-mock [--port 4818] [--worst]");
                std::process::exit(2);
            }
        }
    }

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    let fixtures = if worst { Fixtures::worst_case(now) } else { Fixtures::standard(now) };
    let server = match MockServer::start_on(port, fixtures).await {
        Ok(server) => server,
        Err(error) => {
            eprintln!("Failed to start mock server on 127.0.0.1:{port}: {error}");
            std::process::exit(1);
        }
    };

    eprintln!("Quay mock server is running");
    eprintln!("  Mode:           {}", if worst { "worst case" } else { "standard" });
    eprintln!("  Jira base URL:  {}", server.base_url());
    eprintln!("  Tempo base URL: {}", server.tempo_base_url());
    eprintln!("  Jira email:     {JIRA_EMAIL}");
    eprintln!("  Jira token:     {JIRA_TOKEN}");
    eprintln!("  Tempo token:    {TEMPO_TOKEN}");
    eprintln!("Press Ctrl+C to stop.");

    loop {
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}
