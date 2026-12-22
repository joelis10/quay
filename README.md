# Quay

Desktop client for Jira Cloud and Tempo, for macOS (Apple Silicon) and Linux (x86_64).

Working title. Early development.

## Develop

Needs Rust (stable), Node 24 and, on Linux, the WebKitGTK 4.1 development packages.

```sh
npm install
npm run tauri dev      # run the app
cargo test --workspace # Rust tests
npm test               # interface tests
npm run bindings       # regenerate src/bindings.ts after changing a command
```

Development builds keep API tokens in `dev-secrets.json` in Quay's app data
folder (readable only by your user) instead of the keychain, because macOS
ties keychain access for self-signed apps to each build. Release builds use
the keychain.

On macOS, run `scripts/macos-dev-cert.sh` once. It creates a local signing
identity so dev builds keep the same signature, and Keychain "Always Allow"
sticks across rebuilds.

## Integrations

Settings › Accounts connects GitHub, Google Calendar and Google Tasks.

### GitHub

Create a fine-grained personal access token at GitHub › Settings › Developer
settings › Personal access tokens › Fine-grained tokens. Give it read-only
access to the repositories you want included:

- Repository access: the repositories whose activity should appear.
- Permissions: Contents (read), Pull requests (read) and Metadata (read).
  Metadata is added automatically.

Paste the token into Settings › Accounts › GitHub. Quay checks it with
`GET /user` and reads your commits and pull requests through the search API.

### Google Calendar

In Google Calendar on the web, open Settings › Settings for my calendars ›
(your calendar) › Integrate calendar and copy the Secret address in iCal
format. Paste it into Settings › Accounts › Google Calendar. Treat that
address as a secret: Quay stores it in the keychain and never shows it again.

### Google Tasks

Google Tasks has no iCal feed, so Quay signs in with Google using OAuth 2.0 for
installed apps, PKCE and a loopback redirect on `127.0.0.1`. Quay does not ship
an OAuth client ID yet. To make one:

1. Open the Google Cloud Console and create (or pick) a project.
2. Under APIs & Services › Library, enable the Google Tasks API.
3. Under Google Auth Platform › Audience (or OAuth consent screen), set the
   user type to External and add your own account as a test user while the app
   is in testing.
4. Under Clients, create an OAuth client of type Desktop app.
5. Copy the client ID (not the secret). Paste it into Settings › Accounts ›
   Google Tasks › Connect › Advanced › OAuth client ID and save.

Alternatively build with `QUAY_GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com`
in the environment; it is used when no client ID is saved in Settings.

Only the refresh token is stored, in the keychain. Access tokens stay in
memory and refresh automatically. The only write Quay makes is marking a task
complete or not complete when its checkbox is clicked.

## Layout

| Path | What |
|---|---|
| `crates/quay-core` | Domain types and pure logic |
| `crates/quay-jira` | Jira and Service Management client, sync |
| `crates/quay-tempo` | Tempo client |
| `crates/quay-integrations` | GitHub, iCal calendar and Google Tasks clients |
| `crates/quay-ai` | AI providers and the privacy pipeline |
| `crates/quay-store` | SQLite cache |
| `crates/quay-platform` | OS integration (tracking, keychain, notifications) |
| `crates/quay-mock` | Mock Jira and Tempo server for tests |
| `src-tauri` | The Tauri app: commands and background tasks |
| `src` | The React interface |
| `docs/plan.md` | The plan |
| `docs/design` | HTML mockups. Open `index.html` in a browser |

All fixture data is fictional.
