//! macOS installed browser discovery through LaunchServices.
//!
//! Boundaries (`NSWorkspace`, AppKit):
//! - `urlsForApplicationsToOpenURL:` (macOS 12+) lists every app that can open
//!   an `https:` URL, including Electron shells and other https handlers.
//!   <https://developer.apple.com/documentation/appkit/nsworkspace/urls(forapplications:toopen:)-1t41z>
//! - `urlForApplicationWithBundleIdentifier:` (macOS 12+) finds a known
//!   browser bundle id even when LaunchServices hasn't registered it for https.
//!   <https://developer.apple.com/documentation/appkit/nsworkspace/url(forapplicationwithbundleidentifier:)>
//! - `iconForFile:` returns the app's icon as an `NSImage`.
//!   <https://developer.apple.com/documentation/appkit/nsworkspace/icon(forfile:)>
//! - Icons are rendered into an `NSBitmapImageRep` (`initWithBitmapDataPlanes:...`
//!   and `representationUsingType:properties:` with `NSBitmapImageFileTypePNG`)
//!   and drawn with `NSImage.drawInRect:fromRect:operation:fraction:`.
//!   <https://developer.apple.com/documentation/appkit/nsbitmapimagerep>
//!   <https://developer.apple.com/documentation/appkit/nsimage/draw(in:from:operation:fraction:)>
//!
//! The AppKit calls are confined to this module. `NSWorkspace` is not
//! documented as thread-safe, so discovery and icon rendering must be called
//! on the main thread; the app command hops there once per scan with
//! `AppHandle::run_on_main_thread`. Every scan and icon render runs inside an
//! `objc2::rc::autoreleasepool` so spawned/worker threads do not leak
//! autoreleased objects. Rendering uses a private bitmap graphics context,
//! restoring the previous current context.

#![allow(unsafe_code)]

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use objc2::AnyThread;
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::AnyObject;
use objc2_app_kit::{
    NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey, NSCompositingOperation,
    NSDeviceRGBColorSpace, NSGraphicsContext, NSWorkspace,
};
use objc2_foundation::{NSDictionary, NSPoint, NSRect, NSSize, NSString, NSURL};

use crate::activity::known_browser_app_ids;
use crate::browsers::{
    BrowserBundle, InstalledBrowser, MAX_BROWSER_CANDIDATES, browser_path_excluded, bundle_browser,
    dedupe_browser_bundles,
};

const ICON_SIZE: usize = 64;

pub fn installed_browsers() -> Vec<InstalledBrowser> {
    autoreleasepool(|_| installed_browsers_inner())
}

pub fn browsers_needing_restart(_browsers: &[InstalledBrowser]) -> Vec<String> {
    Vec::new()
}

fn installed_browsers_inner() -> Vec<InstalledBrowser> {
    let workspace = NSWorkspace::sharedWorkspace();
    let mut candidates: Vec<BrowserBundle> = Vec::new();
    let mut seen = HashSet::new();

    // Classify each LaunchServices candidate before it counts toward the cap,
    // so many Electron or other https handlers cannot crowd out real browsers.
    if let Some(https) = NSURL::URLWithString(&NSString::from_str("https:")) {
        let apps = workspace.URLsForApplicationsToOpenURL(&https);
        for app_url in apps.to_vec() {
            if candidates.len() >= MAX_BROWSER_CANDIDATES {
                break;
            }
            let Some(path) = app_url.path() else {
                continue;
            };
            let path = PathBuf::from(path.to_string());
            if browser_path_excluded(&path) || !seen.insert(path.clone()) {
                continue;
            }
            if let Some(bundle) = bundle_browser(&path) {
                candidates.push(bundle);
            }
        }
    }

    for app_id in known_browser_app_ids() {
        if candidates.len() >= MAX_BROWSER_CANDIDATES {
            break;
        }
        let identifier = NSString::from_str(app_id);
        if let Some(app_url) = workspace.URLForApplicationWithBundleIdentifier(&identifier)
            && let Some(path) = app_url.path()
        {
            let path = PathBuf::from(path.to_string());
            if browser_path_excluded(&path) || !seen.insert(path.clone()) {
                continue;
            }
            if let Some(bundle) = bundle_browser(&path) {
                candidates.push(bundle);
            }
        }
    }

    dedupe_browser_bundles(candidates)
        .into_iter()
        .map(|bundle| InstalledBrowser {
            icon_png: render_icon_png(&bundle.path, ICON_SIZE),
            app_id: bundle.app_id,
            name: bundle.name,
            kind: bundle.kind,
            path: bundle.path,
        })
        .collect()
}

fn render_icon_png(bundle_path: &Path, size: usize) -> Option<Vec<u8>> {
    autoreleasepool(|_| render_icon_png_inner(bundle_path, size))
}

fn render_icon_png_inner(bundle_path: &Path, size: usize) -> Option<Vec<u8>> {
    let path = bundle_path.to_str()?;
    let workspace = NSWorkspace::sharedWorkspace();
    let image = workspace.iconForFile(&NSString::from_str(path));
    let side = size as f64;
    let width = isize::try_from(size).ok()?;
    let bitmap = NSBitmapImageRep::alloc();
    // SAFETY: planes is null (the bitmap rep allocates its own buffer), the
    // dimensions are positive, colour space is AppKit's exported device RGB
    // constant, and bytesPerRow/bitsPerPixel 0 ask AppKit to choose them.
    let bitmap = unsafe {
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            bitmap,
            std::ptr::null_mut(),
            width,
            width,
            8,
            4,
            true,
            false,
            NSDeviceRGBColorSpace,
            0,
            0,
        )
    }?;
    let context = NSGraphicsContext::graphicsContextWithBitmapImageRep(&bitmap)?;
    let previous = NSGraphicsContext::currentContext();
    NSGraphicsContext::setCurrentContext(Some(&context));
    image.drawInRect_fromRect_operation_fraction(
        NSRect { origin: NSPoint { x: 0.0, y: 0.0 }, size: NSSize { width: side, height: side } },
        NSRect { origin: NSPoint { x: 0.0, y: 0.0 }, size: NSSize { width: 0.0, height: 0.0 } },
        NSCompositingOperation::Copy,
        1.0,
    );
    context.flushGraphics();
    NSGraphicsContext::setCurrentContext(previous.as_deref());
    let properties: Retained<NSDictionary<NSBitmapImageRepPropertyKey, AnyObject>> = NSDictionary::new();
    // SAFETY: `bitmap` is a live NSBitmapImageRep and `properties` is a valid
    // empty NSDictionary for representationUsingType:properties:.
    let data = unsafe { bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties) }?;
    Some(data.to_vec())
}
