// Hides the console window on Windows release builds. Harmless elsewhere.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![forbid(unsafe_code)]

fn main() {
    quay_app::run();
}
