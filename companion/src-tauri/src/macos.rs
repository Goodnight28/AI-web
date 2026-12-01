use objc2_app_kit::{
    NSWorkspace, NSWorkspaceDidWakeNotification, NSWorkspaceScreensDidSleepNotification,
    NSWorkspaceSessionDidResignActiveNotification, NSWorkspaceWillSleepNotification,
};
use objc2_foundation::{NSNotification, NSOperationQueue};
use serde_json::Value;
use std::ptr::NonNull;
use tauri::{AppHandle, Manager};
// Native notifications invalidate screenshot/input grants even when the app is in the tray.
pub fn observe(app: &AppHandle) {
    unsafe {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        for name in [
            NSWorkspaceWillSleepNotification,
            NSWorkspaceDidWakeNotification,
            NSWorkspaceScreensDidSleepNotification,
            NSWorkspaceSessionDidResignActiveNotification,
        ] {
            let own = app.clone();
            let callback = block2::RcBlock::new(move |_: NonNull<NSNotification>| {
                crate::tell(&own, "native:invalidate", Value::Null);
            });
            let token = center.addObserverForName_object_queue_usingBlock(
                Some(name),
                None,
                Some(&NSOperationQueue::mainQueue()),
                &callback,
            );
            // NSNotificationCenter observers live for the host process, not the Node worker.
            std::mem::forget(token);
        }
    }
}

// Unlike a channel-blocking dialog helper, runModal pumps AppKit while WKDownload
// synchronously waits for its destination. It is only used from the WK callback.
pub fn download_destination(filename: &str) -> Option<std::path::PathBuf> {
    use objc2_app_kit::{NSModalResponseOK, NSSavePanel};
    use objc2_foundation::NSString;
    let mtm = objc2::MainThreadMarker::new()?;
    let panel = NSSavePanel::savePanel(mtm);
    panel.setTitle(Some(&NSString::from_str("Сохранить на этом Mac")));
    panel.setNameFieldStringValue(&NSString::from_str(filename));
    if panel.runModal() != NSModalResponseOK {
        return None;
    }
    Some(std::path::PathBuf::from(panel.URL()?.path()?.to_string()))
}

pub fn observe_minimize(app: &AppHandle) {
    unsafe {
        use objc2::runtime::AnyObject;
        use objc2_app_kit::NSWindowDidMiniaturizeNotification;
        use objc2_foundation::NSNotificationCenter;
        let Some(window) = app.get_window("main") else {
            return;
        };
        let Ok(pointer) = window.ns_window() else {
            return;
        };
        let own = app.clone();
        let callback = block2::RcBlock::new(move |_: NonNull<NSNotification>| {
            if own
                .state::<crate::State>()
                .minimize_to_menu
                .load(std::sync::atomic::Ordering::SeqCst)
            {
                crate::hide(&own);
            }
        });
        let token = NSNotificationCenter::defaultCenter()
            .addObserverForName_object_queue_usingBlock(
                Some(NSWindowDidMiniaturizeNotification),
                Some(&*(pointer as *const AnyObject)),
                Some(&NSOperationQueue::mainQueue()),
                &callback,
            );
        std::mem::forget(token);
    }
}

// Match the lock/unlock notifications used by the former Electron power monitor.
pub fn observe_lock(app: &AppHandle) {
    unsafe {
        use objc2_foundation::{NSDistributedNotificationCenter, NSString};
        let center = NSDistributedNotificationCenter::defaultCenter();
        for name in ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"] {
            let own = app.clone();
            let callback = block2::RcBlock::new(move |_: NonNull<NSNotification>| {
                crate::tell(&own, "native:invalidate", Value::Null);
            });
            let token = center.addObserverForName_object_queue_usingBlock(
                Some(&NSString::from_str(name)),
                None,
                Some(&NSOperationQueue::mainQueue()),
                &callback,
            );
            std::mem::forget(token);
        }
    }
}

// Electron's archived NSWindow classes are not compatible with Tao. Set an
// argument-domain override before NSApplication starts; never edit or delete the
// user's persistent defaults/saved-state files during the migration.
pub fn ignore_previous_windows() {
    unsafe {
        use objc2::runtime::AnyObject;
        use objc2_foundation::{
            NSArgumentDomain, NSMutableCopying, NSNumber, NSString, NSUserDefaults,
        };
        let defaults = NSUserDefaults::standardUserDefaults();
        let arguments = defaults
            .volatileDomainForName(NSArgumentDomain)
            .mutableCopy();
        let yes = NSNumber::new_bool(true);
        let key = NSString::from_str("ApplePersistenceIgnoreState");
        arguments.setObject_forKey(
            &*yes as &AnyObject,
            objc2::runtime::ProtocolObject::from_ref(&*key),
        );
        defaults.setVolatileDomain_forName(&arguments, NSArgumentDomain);
    }
}
