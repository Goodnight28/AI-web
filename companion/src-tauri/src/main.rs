#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod macos;
mod policy;
#[cfg(feature = "smoke-test")]
mod smoke;
mod worker;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::webview::{
    Cookie, DownloadEvent, NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse,
    WebviewBuilder,
};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, RunEvent, Theme, Webview,
    WebviewUrl, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::DialogExt;
struct State {
    worker: Mutex<Option<Arc<worker::Worker>>>,
    snapshot: Mutex<Value>,
    site: Mutex<String>,
    chat_label: Mutex<Option<String>>,
    settings_label: Mutex<Option<String>>,
    profile: PathBuf,
    isolated: bool,
    visible: AtomicBool,
    settings_visible: AtomicBool,
    minimize_to_menu: AtomicBool,
    quitting: AtomicBool,
    revision: AtomicU64,
    chat_sequence: AtomicU64,
    load_sequence: AtomicU64,
    settings_load_sequence: AtomicU64,
    toggle: Mutex<Option<MenuItem<tauri::Wry>>>,
    status: Mutex<Option<MenuItem<tauri::Wry>>>,
    stop: Mutex<Option<MenuItem<tauri::Wry>>>,
}
fn worker(app: &AppHandle) -> Option<Arc<worker::Worker>> {
    app.state::<State>().worker.lock().unwrap().clone()
}
fn tell(app: &AppHandle, method: &str, value: Value) {
    if let Some(w) = worker(app) {
        w.tell(method, value);
    }
}
#[tauri::command]
async fn bridge(
    webview: Webview,
    app: AppHandle,
    method: String,
    params: Value,
) -> Result<Value, String> {
    // An explicit origin AND label check remains even if capabilities are misconfigured later.
    if webview.label() != "shell" || !policy::shell_url(&webview.url().map_err(|e| e.to_string())?)
    {
        return Err("Доступ к локальному Mac запрещён".into());
    }
    let name = method
        .strip_prefix("computer:")
        .ok_or("Неизвестная команда")?;
    if !policy::METHODS.contains(&name) {
        return Err("Неизвестная команда".into());
    }
    let w = worker(&app).ok_or("Connect запускается")?;
    w.request(&method, params).await
}
fn external(value: &str) -> Result<(), String> {
    let url = url::Url::parse(value).map_err(|_| "Некорректная ссылка")?;
    if !["https", "http"].contains(&url.scheme())
        && ![
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        ]
        .contains(&value)
    {
        return Err("Недопустимая ссылка".into());
    }
    Command::new("/usr/bin/open")
        .arg("--")
        .arg(value)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}
fn show(app: &AppHandle) {
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(w) = app.get_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}
fn hide(app: &AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.hide();
    }
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}
fn chat(app: &AppHandle) -> Option<Webview> {
    app.state::<State>()
        .chat_label
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|s| app.get_webview(s))
}
fn account_settings(app: &AppHandle) -> Option<Webview> {
    app.state::<State>()
        .settings_label
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|label| app.get_webview(label))
}
fn remote_theme(app: &AppHandle) -> String {
    let value = app.state::<State>().snapshot.lock().unwrap()["resolvedTheme"]
        .as_str()
        .map(str::to_owned);
    value.unwrap_or_else(|| {
        if app.get_window("main").and_then(|w| w.theme().ok()) == Some(Theme::Dark) {
            "dark".into()
        } else {
            "light".into()
        }
    })
}
fn resize(app: &AppHandle) {
    if let Some(w) = app.get_window("main") {
        if let Ok(size) = w.inner_size() {
            let factor = w.scale_factor().unwrap_or(1.);
            let logical: LogicalSize<f64> = size.to_logical(factor);
            for (view, top) in [(chat(app), 92.), (account_settings(app), 148.)] {
                if let Some(view) = view {
                    let _ = view.set_bounds(tauri::Rect {
                        position: LogicalPosition::new(0., top).into(),
                        size: LogicalSize::new(logical.width, (logical.height - top).max(0.))
                            .into(),
                    });
                }
            }
        }
    }
}
fn quit(app: &AppHandle) {
    if app.state::<State>().quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    let own = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(w) = worker(&own) {
            let _ = tokio::time::timeout(
                Duration::from_secs(12),
                w.request("native:quit", Value::Null),
            )
            .await;
            w.kill();
        }
        own.exit(0);
    });
}
fn login_item(app: &AppHandle, enabled: bool) -> Result<Value, String> {
    if !app.state::<State>().isolated {
        let manager = app.autolaunch();
        if enabled {
            manager.enable()
        } else {
            manager.disable()
        }
        .map_err(|e| e.to_string())?;
    }
    Ok(Value::Null)
}
fn host_main(app: &AppHandle, method: &str, value: Value) -> Result<Value, String> {
    let state = app.state::<State>();
    match method {
        "show" => {
            show(app);
            Ok(Value::Null)
        }
        "quit" => {
            quit(app);
            Ok(Value::Null)
        }
        "external" => {
            external(value.as_str().ok_or("Некорректная ссылка")?)?;
            Ok(Value::Null)
        }
        "open-root" => {
            let path = value.as_str().ok_or("Некорректная папка")?;
            Command::new("/usr/bin/open")
                .arg("--")
                .arg(path)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "login-item" => login_item(app, value.as_bool().ok_or("Некорректная настройка")?),
        "appearance" => {
            state
                .minimize_to_menu
                .store(value["minimizeToMenu"] != false, Ordering::SeqCst);
            let theme = match value["theme"].as_str() {
                Some("light") => Some(Theme::Light),
                Some("dark") => Some(Theme::Dark),
                _ => None,
            };
            app.set_theme(theme);
            if let Some(w) = app.get_window("main") {
                w.set_theme(theme).map_err(|e| e.to_string())?;
            }
            let resolved = value["resolvedTheme"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| remote_theme(app));
            let script = format!("window.__AI_WEB_DESKTOP_THEME__={};window.dispatchEvent(new Event('ai-web-native-theme'));", json!(resolved));
            for view in [chat(app), account_settings(app)].into_iter().flatten() {
                let _ = view.eval(&script);
            }
            Ok(Value::Null)
        }
        "settings-open" => {
            if value["site"].as_str() != Some(state.site.lock().unwrap().as_str()) {
                return Err("Недопустимый сайт настроек".into());
            }
            let mut request = value;
            request["settings"] = json!(true);
            open_chat(app, request)?;
            Ok(Value::Null)
        }
        "settings-visible" => {
            let visible = value == true;
            state.settings_visible.store(visible, Ordering::SeqCst);
            if let Some(view) = account_settings(app) {
                if visible { view.show() } else { view.hide() }.map_err(|e| e.to_string())?;
                if visible {
                    let _ = view.set_focus();
                }
            }
            Ok(Value::Null)
        }
        "settings-close" => {
            if let Some(view) = account_settings(app) {
                view.close().map_err(|e| e.to_string())?;
            }
            *state.settings_label.lock().unwrap() = None;
            state.settings_visible.store(false, Ordering::SeqCst);
            Ok(Value::Null)
        }
        "chat-open" => {
            open_chat(app, value)?;
            Ok(Value::Null)
        }
        "chat-visible" => {
            let visible = value == true;
            state.visible.store(visible, Ordering::SeqCst);
            if let Some(v) = chat(app) {
                if visible { v.show() } else { v.hide() }.map_err(|e| e.to_string())?;
                if visible {
                    let _ = v.set_focus();
                }
            }
            Ok(Value::Null)
        }
        "chat-close" => {
            if let Some(v) = chat(app) {
                v.close().map_err(|e| e.to_string())?;
            }
            *state.chat_label.lock().unwrap() = None;
            if let Some(view) = account_settings(app) {
                view.close().map_err(|e| e.to_string())?;
            }
            *state.settings_label.lock().unwrap() = None;
            state.settings_visible.store(false, Ordering::SeqCst);
            state.site.lock().unwrap().clear();
            Ok(Value::Null)
        }
        "chat-reload" => {
            if let Some(v) = chat(app) {
                loading_timeout(app, v.label());
                v.reload().map_err(|e| e.to_string())?;
            }
            Ok(Value::Null)
        }
        "chat-navigate" => {
            let url = url::Url::parse(value.as_str().ok_or("Некорректный адрес")?)
                .map_err(|e| e.to_string())?;
            if !policy::same_site(&url, &state.site.lock().unwrap()) {
                return Err("Недопустимый сайт".into());
            }
            if let Some(v) = chat(app) {
                v.navigate(url).map_err(|e| e.to_string())?;
            }
            Ok(Value::Null)
        }
        "auth-revision" => {
            state.revision.store(
                value.as_u64().ok_or("Некорректный запрос входа")?,
                Ordering::SeqCst,
            );
            Ok(Value::Null)
        }
        "auth-cookie" => {
            let site = value["site"].as_str().ok_or("Не задан сайт")?;
            if *state.site.lock().unwrap() != site
                || value["revision"].as_u64() != Some(state.revision.load(Ordering::SeqCst))
            {
                return Err("Вход отменён".into());
            }
            let source = value["cookie"]
                .as_str()
                .filter(|s| s.len() < 8192)
                .ok_or("Некорректный ответ входа")?;
            let mut cookie = Cookie::parse(source.to_owned()).map_err(|_| "Некорректный cookie")?;
            if cookie.name() != "__Host-cw"
                || cookie.secure() != Some(true)
                || cookie.http_only() != Some(true)
                || cookie.path() != Some("/")
                || cookie.domain().is_some()
            {
                return Err("Некорректный cookie входа".into());
            }
            // WKHTTPCookieStore requires the host when a response isn't tied to a WK navigation.
            cookie.set_domain(
                url::Url::parse(site)
                    .map_err(|e| e.to_string())?
                    .host_str()
                    .ok_or("Не задан домен")?
                    .to_owned(),
            );
            chat(app)
                .ok_or("Окно чатов закрыто")?
                .set_cookie(cookie)
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        _ => Err("Неизвестная команда нативного приложения".into()),
    }
}
fn host_request(app: &AppHandle, value: Value) {
    let id = value["hostId"].clone();
    let method = value["method"].as_str().unwrap_or("").to_owned();
    let params = value["params"].clone();
    let own = app.clone();
    let reply = move |result: Result<Value, String>| {
        if let Some(w) = worker(&own) {
            let response = match result {
                Ok(result) => json!({"hostId":id,"result":result}),
                Err(error) => json!({"hostId":id,"error":error}),
            };
            let _ = w.send(response);
        }
    };
    if method == "pick-roots" {
        let own = app.clone();
        std::thread::spawn(move || {
            let folders = own
                .dialog()
                .file()
                .set_title("Папки, доступные из AI-web")
                .blocking_pick_folders()
                .unwrap_or_default();
            let values: Vec<String> = folders
                .into_iter()
                .filter_map(|p| p.into_path().ok())
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            reply(Ok(json!(values)));
        });
    } else if method == "pick-ssh-key" {
        let own = app.clone();
        std::thread::spawn(move || {
            let file = own
                .dialog()
                .file()
                .set_title("Приватный SSH-ключ для VPS")
                .blocking_pick_file()
                .and_then(|p| p.into_path().ok());
            reply(Ok(json!(file)));
        });
    } else if method == "restrict-ssh-key" {
        let own = app.clone();
        std::thread::spawn(move || {
            let Some(file) = params.as_str() else {
                return reply(Err("Не выбран файл ключа".into()));
            };
            let approved = own.dialog()
                .message(format!("Файл {file} доступен другим пользователям. Разрешить чтение ключа только владельцу для подключения через SSH?"))
                .title("Права доступа к SSH-ключу")
                .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("Ограничить доступ".into(), "Отмена".into()))
                .blocking_show();
            reply(Ok(json!(approved)));
        });
    } else {
        let own = app.clone();
        let _ = app.run_on_main_thread(move || reply(host_main(&own, &method, params)));
    }
}
fn worker_event(app: &AppHandle, event: &str, value: Value) {
    let own = app.clone();
    let event = event.to_owned();
    let _ = app.run_on_main_thread(move || {
        let state = own.state::<State>();
        match event.as_str() {
            "state" => {
                *state.snapshot.lock().unwrap() = value.clone();
                let text = format!("AI-web · {}", value["state"].as_str().unwrap_or(""));
                if let Some(item) = state.status.lock().unwrap().as_ref() {
                    let _ = item.set_text(text);
                }
                if let Some(item) = state.toggle.lock().unwrap().as_ref() {
                    let _ = item.set_text(if value["connectionWanted"] == true {
                        "Приостановить подключение"
                    } else {
                        "Подключить"
                    });
                    let _ = item.set_enabled(
                        value["settings"]["host"]
                            .as_str()
                            .is_some_and(|v| !v.is_empty()),
                    );
                }
                if let Some(item) = state.stop.lock().unwrap().as_ref() {
                    let enabled = value["settings"]["mcps"].as_array().is_some_and(|items| {
                        items
                            .iter()
                            .any(|v| v["id"] == "connect-desktop" && v["enabled"] == true)
                    });
                    let _ = item.set_enabled(enabled);
                }
                let _ = own.emit_to("shell", "computer:state", value);
            }
            "navigate" => {
                let _ = own.emit_to("shell", "computer:navigate", value);
            }
            "fatal" => {
                show(&own);
                own.dialog()
                    .message(value.as_str().unwrap_or("Не удалось запустить Connect"))
                    .title("AI-web")
                    .show(|_| {});
            }
            _ => {}
        }
    });
}
fn loading_timeout(app: &AppHandle, label: &str) {
    let settings = label.starts_with("settings-");
    let state = app.state::<State>();
    let counter = if settings {
        &state.settings_load_sequence
    } else {
        &state.load_sequence
    };
    let generation = counter.fetch_add(1, Ordering::SeqCst) + 1;
    let own = app.clone();
    let label = label.to_owned();
    let site = app.state::<State>().site.lock().unwrap().clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let state = own.state::<State>();
        let counter = if settings {
            &state.settings_load_sequence
        } else {
            &state.load_sequence
        };
        let current = if settings {
            &state.settings_label
        } else {
            &state.chat_label
        };
        if counter.load(Ordering::SeqCst) == generation
            && current.lock().unwrap().as_ref() == Some(&label)
        {
            tell(
                &own,
                if settings {
                    "native:settings"
                } else {
                    "native:chat"
                },
                json!({"state":"error","url":site,"error":"Не удалось открыть сайт AI-web. Проверьте сеть, адрес и сертификат сервера."}),
            );
        }
    });
}
fn open_chat(app: &AppHandle, value: Value) -> Result<(), String> {
    let state = app.state::<State>();
    let settings = value["settings"] == true;
    let channel = if settings {
        "native:settings"
    } else {
        "native:chat"
    };
    let site = value["site"].as_str().ok_or("Не задан сайт")?.to_owned();
    policy::site(&site)?;
    let url = url::Url::parse(value["url"].as_str().ok_or("Не задан адрес")?)
        .map_err(|e| e.to_string())?;
    if !policy::same_site(&url, &site) {
        return Err("Недопустимый сайт".into());
    }
    if let Some(v) = if settings {
        account_settings(app)
    } else {
        chat(app)
    } {
        v.close().map_err(|e| e.to_string())?;
    }
    if !settings {
        *state.site.lock().unwrap() = site.clone();
        state
            .revision
            .store(value["revision"].as_u64().unwrap_or(0), Ordering::SeqCst);
    }
    let n = state.chat_sequence.fetch_add(1, Ordering::SeqCst);
    let label = format!("{}-{n}", if settings { "settings" } else { "chat" });
    *(if settings {
        &state.settings_label
    } else {
        &state.chat_label
    })
    .lock()
    .unwrap() = Some(label.clone());
    let own = app.clone();
    let origin = site.clone();
    let navigation = move |url: &url::Url| {
        if let Some(page) = policy::settings_link(url) {
            tell(&own, "native:settings-open", json!(page));
            return false;
        }
        if policy::login_link(url, &origin) {
            tell(&own, channel, json!({"login":true,"url":url.as_str()}));
            return false;
        }
        if policy::same_site(url, &origin) {
            true
        } else {
            if url.scheme() == "http" || url.scheme() == "https" {
                let _ = external(url.as_str());
            }
            false
        }
    };
    let own = app.clone();
    let origin = site.clone();
    let popup = move |url: url::Url, _features| {
        if let Some(page) = policy::settings_link(&url) {
            tell(&own, "native:settings-open", json!(page));
        } else if policy::login_link(&url, &origin) {
            tell(&own, channel, json!({"login":true,"url":url.as_str()}));
        } else if policy::same_site(&url, &origin) {
            if let Some(v) = if settings {
                account_settings(&own)
            } else {
                chat(&own)
            } {
                let _ = v.navigate(url);
            }
        } else if url.scheme() == "https" || url.scheme() == "http" {
            let _ = external(url.as_str());
        }
        NewWindowResponse::Deny
    };
    let own = app.clone();
    let origin = site.clone();
    let current = label.clone();
    let loaded = move |view: Webview, payload: tauri::webview::PageLoadPayload<'_>| {
        let state = own.state::<State>();
        let label = if settings {
            &state.settings_label
        } else {
            &state.chat_label
        };
        if label.lock().unwrap().as_ref() != Some(&current)
            || !policy::same_site(payload.url(), &origin)
        {
            return;
        }
        if matches!(payload.event(), PageLoadEvent::Started) {
            loading_timeout(&own, &current);
        } else {
            (if settings {
                &state.settings_load_sequence
            } else {
                &state.load_sequence
            })
            .fetch_add(1, Ordering::SeqCst);
        }
        let phase = match payload.event() {
            PageLoadEvent::Started => "loading",
            PageLoadEvent::Finished => "ready",
        };
        if phase == "loading" {
            let _ = view.hide();
        }
        tell(
            &own,
            channel,
            json!({"state":phase,"url":payload.url().as_str()}),
        );
    };
    let origin = site.clone();
    let download = move |view: Webview, event: DownloadEvent<'_>| {
        if let DownloadEvent::Requested { url, destination } = event {
            if !policy::download_allowed(&url, &origin) {
                return false;
            }
            let filename = destination
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("download")
                .to_owned();
            let _ = view; // WKDownload invokes this on the AppKit main thread.
            if let Some(path) = macos::download_destination(&filename) {
                *destination = path;
                true
            } else {
                false
            }
        } else {
            true
        }
    };
    let origin = site.clone();
    let permission = move |view: Webview, kind: PermissionKind| {
        if !view.url().is_ok_and(|u| policy::same_site(&u, &origin)) {
            return PermissionResponse::Deny;
        }
        match kind {
            PermissionKind::Microphone => PermissionResponse::Default,
            _ => PermissionResponse::Deny,
        }
    };
    let hash = Sha256::digest(format!("{}\0{}", state.profile.display(), site).as_bytes());
    let mut store = [0; 16];
    store.copy_from_slice(&hash[..16]);
    let agent = if settings {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15 AIWebDesktop/2 AIWebSettings/1"
    } else {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15 AIWebDesktop/2"
    };
    let theme = format!(
        "window.__AI_WEB_DESKTOP_THEME__={};",
        json!(remote_theme(app))
    );
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .data_store_identifier(store)
        .disable_drag_drop_handler()
        .on_navigation(navigation)
        .on_new_window(popup)
        .on_page_load(loaded)
        .on_download(download)
        .on_permission_request(permission)
        .user_agent(agent)
        .initialization_script(theme)
        .devtools(cfg!(debug_assertions));
    let builder = if state.isolated {
        builder.incognito(true)
    } else {
        builder
    };
    let w = app.get_window("main").ok_or("Окно закрыто")?;
    let size = w
        .inner_size()
        .map_err(|e| e.to_string())?
        .to_logical::<f64>(w.scale_factor().unwrap_or(1.));
    loading_timeout(app, &label);
    let top = if settings { 148. } else { 92. };
    let view = w
        .add_child(
            builder,
            LogicalPosition::new(0., top),
            LogicalSize::new(size.width, (size.height - top).max(0.)),
        )
        .map_err(|e| e.to_string())?;
    view.hide().map_err(|e| e.to_string())?;
    Ok(())
}
fn menu(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "AI-web · Запускается…", false, None::<&str>)?;
    let chats = MenuItem::with_id(app, "chats", "Чаты", true, Some("CmdOrCtrl+1"))?;
    let new_chat = MenuItem::with_id(app, "new-chat", "Новый чат", true, Some("CmdOrCtrl+N"))?;
    let mac = MenuItem::with_id(app, "mac", "Этот Mac", true, Some("CmdOrCtrl+2"))?;
    let prefs = MenuItem::with_id(app, "prefs", "Настройки…", true, Some("CmdOrCtrl+,"))?;
    let updates = MenuItem::with_id(app, "updates", "Проверить обновления…", true, None::<&str>)?;
    let toggle = MenuItem::with_id(app, "toggle", "Подключить", false, None::<&str>)?;
    let stop = MenuItem::with_id(
        app,
        "stop",
        "Остановить управление Mac",
        false,
        None::<&str>,
    )?;
    let exit = MenuItem::with_id(app, "quit", "Выйти из AI-web", true, Some("CmdOrCtrl+Q"))?;
    let sep = PredefinedMenuItem::separator(app)?;
    let tray_menu = Menu::with_items(
        app,
        &[
            &status, &chats, &mac, &prefs, &sep, &toggle, &stop, &sep, &updates, &exit,
        ],
    )?;
    let application = Submenu::with_items(
        app,
        "AI-web",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("Об AI-web"), None)?,
            &chats,
            &new_chat,
            &mac,
            &prefs,
            &updates,
            &sep,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &sep,
            &exit,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Правка",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Окно",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    app.set_menu(Menu::with_items(app, &[&application, &edit, &window])?)?;
    let icon =
        tauri::image::Image::from_bytes(include_bytes!("../../dist/assets/trayTemplate@2x.png"))?;
    tauri::tray::TrayIconBuilder::with_id("connect")
        .icon(icon)
        .icon_as_template(true)
        .tooltip("AI-web")
        .menu(&tray_menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                tauri::tray::TrayIconEvent::Click {
                    button: tauri::tray::MouseButton::Left,
                    button_state: tauri::tray::MouseButtonState::Up,
                    ..
                }
            ) {
                tell(tray.app_handle(), "native:show", Value::Null);
            }
        })
        .build(app)?;
    let state = app.state::<State>();
    *state.toggle.lock().unwrap() = Some(toggle);
    *state.status.lock().unwrap() = Some(status);
    *state.stop.lock().unwrap() = Some(stop);
    Ok(())
}
fn startup(stage: &str) {
    if std::env::var("AI_WEB_DEBUG_STARTUP").as_deref() == Ok("1") {
        eprintln!("AI-web: {stage}");
    }
}
fn main() {
    macos::ignore_previous_windows();
    // Keep Tauri's executable-path protection, but fail before its setup panic.
    if tauri::utils::platform::current_exe().is_err() {
        let _=Command::new("/usr/bin/osascript").args(["-e",r#"display alert "Не удалось открыть AI-web из этой папки" message "Перенесите приложение в Программы и откройте его оттуда.""#]).status();
        return;
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .expect("HOME is required");
    let legacy = home.join("Library/Application Support/AI-web Connect");
    let profile = std::env::var_os("AI_WEB_CONNECT_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| legacy.clone());
    let isolated = profile != legacy;
    // An old Electron instance uses this lock. Do not run two Connect transports on the same profile.
    if let Ok(target) = std::fs::read_link(profile.join("SingletonLock")) {
        if let Some(pid) = target
            .to_string_lossy()
            .rsplit('-')
            .next()
            .and_then(|s| s.parse::<u32>().ok())
        {
            if Command::new("/bin/kill")
                .args(["-0", &pid.to_string()])
                .status()
                .is_ok_and(|s| s.success())
            {
                let _=Command::new("/usr/bin/osascript").args(["-e","display alert \"AI-web уже работает\" message \"Завершите прежний AI-web через значок в строке меню → Выйти, затем откройте новую версию.\""]).status();
                return;
            }
        }
    }
    let mut builder = tauri::Builder::default();
    if !isolated {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if let Some(link) = args.iter().find(|s| s.starts_with("aiweb:")) {
                tell(app, "native:link", json!(link));
            } else {
                tell(app, "native:show", Value::Null);
            }
        }));
    }
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .macos_launcher(tauri_plugin_autostart::MacosLauncher::LaunchAgent)
                .arg("--background")
                .build(),
        )
        .manage(State {
            worker: Mutex::new(None),
            snapshot: Mutex::new(Value::Null),
            site: Mutex::new(String::new()),
            chat_label: Mutex::new(None),
            settings_label: Mutex::new(None),
            profile: profile.clone(),
            isolated,
            visible: AtomicBool::new(false),
            settings_visible: AtomicBool::new(false),
            minimize_to_menu: AtomicBool::new(true),
            quitting: AtomicBool::new(false),
            revision: AtomicU64::new(0),
            chat_sequence: AtomicU64::new(1),
            load_sequence: AtomicU64::new(0),
            settings_load_sequence: AtomicU64::new(0),
            toggle: Mutex::new(None),
            status: Mutex::new(None),
            stop: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![bridge])
        .setup(move |app| {
            startup("creating window");
            let w = tauri::window::WindowBuilder::new(app, "main")
                .title("AI-web")
                .inner_size(1200., 820.)
                .min_inner_size(800., 600.)
                .visible(false)
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .build()?;
            startup("window created");
            let saved: Value = std::fs::read(profile.join("settings.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or(Value::Null);
            let initial_dark = match saved["appearance"]["theme"].as_str() {
                Some("dark") => true,
                Some("light") => false,
                _ => w.theme().ok() == Some(Theme::Dark),
            };
            let shell = WebviewBuilder::new("shell", WebviewUrl::App("index.html".into()))
                .initialization_script(format!(
                    "window.__AI_WEB_THEME__={};",
                    json!(if initial_dark { "dark" } else { "light" })
                ))
                .on_navigation(policy::shell_url)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .devtools(cfg!(debug_assertions));
            let shell = if isolated {
                shell.incognito(true)
            } else {
                shell
            };
            w.add_child(
                shell,
                LogicalPosition::new(0., 0.),
                LogicalSize::new(1200., 820.),
            )?
            .set_auto_resize(true)?;
            startup("creating menus");
            menu(app.handle())?;
            startup("menus created");
            macos::observe(app.handle());
            macos::observe_minimize(app.handle());
            macos::observe_lock(app.handle());
            startup("observers registered");
            let resources = if cfg!(debug_assertions) {
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist")
            } else {
                app.path().resource_dir()?
            };
            startup("starting Connect");
            let service = worker::Worker::start(app.handle(), &resources, &profile, isolated)?;
            *app.state::<State>().worker.lock().unwrap() = Some(service);
            startup("Connect started");
            let dark = w.theme().ok() == Some(Theme::Dark);
            tell(app.handle(), "native:theme", json!(dark));
            let own = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    tell(&own, "native:link", json!(url.as_str()));
                }
            });
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                for url in urls {
                    tell(app.handle(), "native:link", json!(url.as_str()));
                }
            }
            startup("setup complete");
            #[cfg(feature = "smoke-test")]
            smoke::start(app.handle());
            Ok(())
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "chats" => tell(app, "native:show", Value::Null),
            "new-chat" => tell(app, "native:new-chat", Value::Null),
            "mac" => tell(app, "native:show", json!("overview")),
            "prefs" => tell(app, "native:show", json!("preferences")),
            "updates" => {
                tell(app, "native:show", json!("preferences"));
                tell(app, "computer:update", json!("check"));
            }
            "stop" => tell(
                app,
                "computer:desktop-control",
                json!({"enabled":false,"input":false}),
            ),
            "toggle" => {
                let wanted =
                    app.state::<State>().snapshot.lock().unwrap()["connectionWanted"] == true;
                tell(
                    app,
                    if wanted {
                        "computer:disconnect"
                    } else {
                        "computer:connect"
                    },
                    Value::Null,
                );
            }
            "quit" => quit(app),
            _ => {}
        })
        .on_window_event(|w, event| {
            let app = w.app_handle();
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    hide(app);
                }
                WindowEvent::Resized(_) => {
                    resize(app);
                    if w.is_minimized().unwrap_or(false)
                        && app.state::<State>().minimize_to_menu.load(Ordering::SeqCst)
                    {
                        hide(app);
                    }
                }
                WindowEvent::ThemeChanged(theme) => {
                    tell(app, "native:theme", json!(*theme == Theme::Dark))
                }
                WindowEvent::Focused(true) => tell(app, "native:invalidate", Value::Null),
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("Не удалось запустить AI-web")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, .. } => {
                if !app.state::<State>().quitting.load(Ordering::SeqCst) {
                    api.prevent_exit();
                    quit(app);
                }
            }
            RunEvent::Reopen { .. } => tell(app, "native:show", Value::Null),
            RunEvent::Exit => {
                if let Some(w) = worker(app) {
                    w.kill();
                }
            }
            _ => {}
        });
}
