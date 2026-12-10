// Compiled only with --features smoke-test; no test IPC or evaluation endpoint ships.
use super::*;
use std::sync::mpsc;
fn eval(view: &Webview, js: &str) -> Result<Value, String> {
    let (tx, rx) = mpsc::channel();
    view.eval_with_callback(js.to_owned(), move |value| {
        let _ = tx.send(value);
    })
    .map_err(|e| e.to_string())?;
    let text = rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("{e}: {text}"))
}
fn wait(view: &Webview, js: &str) -> Result<Value, String> {
    for _ in 0..200 {
        if let Ok(value) = eval(view, js) {
            if value != false && value != Value::Null {
                return Ok(value);
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(format!("Timed out: {js}; {:?}",eval(view,"JSON.stringify({url:location.href,text:document.body?.innerText,bridge:typeof window.computer})")))
}
fn call(app: &AppHandle, method: &str, value: Value) -> Result<Value, String> {
    let w = worker(app).ok_or("no worker")?;
    tauri::async_runtime::block_on(w.request(method, value))
}
fn screenshot(view: &Webview, file: PathBuf) -> Result<(), String> {
    use objc2::{rc::Retained, AnyThread};
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError, NSString};
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
    let (tx, rx) = mpsc::channel();
    view.with_webview(move |platform| unsafe {
        let wk = &*(platform.inner() as *const WKWebView);
        let configuration = WKSnapshotConfiguration::new(objc2::MainThreadMarker::new().unwrap());
        let block = block2::RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let result = (|| {
                if !error.is_null() {
                    return Err("Snapshot error".to_owned());
                }
                let image = Retained::retain(image).ok_or("No image")?;
                let tiff = image.TIFFRepresentation().ok_or("No TIFF")?;
                let rep = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &tiff)
                    .ok_or("No bitmap")?;
                let data = rep
                    .representationUsingType_properties(
                        NSBitmapImageFileType::PNG,
                        &NSDictionary::new(),
                    )
                    .ok_or("No PNG")?;
                if !data.writeToFile_atomically(&NSString::from_str(&file.to_string_lossy()), true)
                {
                    return Err("Cannot save snapshot".into());
                }
                Ok(())
            })();
            let _ = tx.send(result);
        });
        wk.takeSnapshotWithConfiguration_completionHandler(Some(&configuration), &block);
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(15))
        .map_err(|e| e.to_string())?
}
fn run(app: &AppHandle) -> Result<Value, String> {
    let shell = app.get_webview("shell").ok_or("no shell")?;
    let window = app.get_window("main").ok_or("no window")?;
    wait(&shell, "Boolean(document.querySelector('.desktop-nav'))")?;
    let initial = call(app, "computer:state", Value::Null)?;
    if initial["settings"]["id"] != "tauri-fixture" {
        return Err("Unsafe fixture profile".into());
    }
    wait(&shell, "document.querySelectorAll('.setup-choices button').length === 2")?;
    eval(&shell, "document.querySelector('.setup-choices button').click();true")?;
    wait(&shell, "document.querySelector('.setup-target input[type=number]')?.value === '22'")?;
    screenshot(&shell, app.state::<State>().profile.join("new-vps.png"))?;
    eval(&shell, "Array.from(document.querySelectorAll('.setup-actions button')).find(b => b.textContent === 'Назад').click();true")?;
    wait(&shell, "document.querySelectorAll('.setup-choices button').length === 2")?;
    eval(&shell, "document.querySelector('.setup-choices button:last-child').click();true")?;
    wait(&shell, "document.querySelector('.setup-panel h1')?.textContent === 'Открыть готовый AI-web'")?;
    let bounds = (
        window.outer_position().map_err(|e| e.to_string())?,
        window.inner_size().map_err(|e| e.to_string())?,
    );
    for name in [
        "Настройки",
        "Этот Mac",
        "Чаты",
        "Этот Mac",
        "Чаты",
        "Настройки",
    ] {
        eval(&shell,&format!("Array.from(document.querySelectorAll('.desktop-nav button')).find(b=>b.textContent==={}).click();true",json!(name)))?;
        wait(
            &shell,
            &format!(
                "document.querySelector('.desktop-nav button.active')?.textContent === {}",
                json!(name)
            ),
        )?;
        if bounds
            != (
                window.outer_position().unwrap(),
                window.inner_size().unwrap(),
            )
        {
            return Err("Tab changed native window bounds".into());
        }
    }
    eval(&shell, "Array.from(document.querySelectorAll('.preferences-nav button')).find(b=>b.textContent==='Аккаунты и доступ').click();true")?;
    wait(&shell, "document.querySelector('.preferences-nav button.active')?.textContent==='Аккаунты и доступ'")?;
    if eval(
        &shell,
        "document.querySelectorAll('.desktop-nav button.active').length",
    )? != json!(1)
    {
        return Err("Duplicate active desktop navigation".into());
    }
    eval(&shell, "Array.from(document.querySelectorAll('.preferences-nav button')).find(b=>b.textContent==='Приложение').click();true")?;
    wait(
        &shell,
        "document.querySelector('input[name=theme]')?.offsetParent !== null",
    )?;
    if bounds
        != (
            window.outer_position().unwrap(),
            window.inner_size().unwrap(),
        )
    {
        return Err("Settings sections changed window bounds".into());
    }
    eval(
        &shell,
        "document.querySelector('input[name=theme][value=dark]').click();true",
    )?;
    wait(&shell, "document.documentElement.dataset.theme==='dark'")?;
    screenshot(&shell, app.state::<State>().profile.join("dark.png"))?;
    eval(
        &shell,
        "document.querySelector('input[name=theme][value=light]').click();true",
    )?;
    wait(&shell, "document.documentElement.dataset.theme==='light'")?;
    screenshot(&shell, app.state::<State>().profile.join("light.png"))?;
    // A second webview cannot invoke Connect, even when it uses the bundled local origin.
    let own = app.clone();
    let (tx, rx) = mpsc::channel();
    app.run_on_main_thread(move || {
        let result = own.get_window("main").unwrap().add_child(
            WebviewBuilder::new("remote-fixture", WebviewUrl::App("index.html".into()))
                .incognito(true),
            LogicalPosition::new(0., 92.),
            LogicalSize::new(100., 100.),
        );
        let _ = tx.send(result.map_err(|e| e.to_string()));
    })
    .map_err(|e| e.to_string())?;
    let remote = rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())??;
    wait(&remote, "Boolean(window.__TAURI_INTERNALS__)")?;
    eval(&remote,"window.__denied=null;window.__TAURI_INTERNALS__.invoke('bridge',{method:'computer:state',params:null}).then(()=>window.__denied=false,()=>window.__denied=true);true")?;
    wait(&remote, "window.__denied===true")?;
    let cookie = Cookie::build(("__Host-cw", "fixture-only"))
        .domain("fixture.invalid")
        .path("/")
        .secure(true)
        .http_only(true)
        .build();
    remote.set_cookie(cookie).map_err(|e| e.to_string())?;
    let cookies = remote.cookies().map_err(|e| e.to_string())?;
    if !cookies.iter().any(|c| {
        c.name() == "__Host-cw"
            && c.value() == "fixture-only"
            && c.http_only() == Some(true)
            && c.secure() == Some(true)
    }) {
        return Err("WK session cookie was not stored".into());
    }
    if eval(&remote, "document.cookie.includes('fixture-only')")? != false {
        return Err("HttpOnly session leaked into page JS".into());
    }
    remote.close().map_err(|e| e.to_string())?;
    let own = app.clone();
    let (tx, rx) = mpsc::channel();
    app.run_on_main_thread(move || {
        hide(&own);
        let hidden = !own.get_window("main").unwrap().is_visible().unwrap();
        show(&own);
        let _ = tx.send(hidden);
    })
    .map_err(|e| e.to_string())?;
    if !rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())?
    {
        return Err("Tray hide failed".into());
    }
    window.minimize().map_err(|e| e.to_string())?;
    for _ in 0..40 {
        if !window.is_visible().unwrap_or(true) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if window.is_visible().unwrap_or(true) {
        return Err("Minimize did not hide into tray".into());
    }
    let own = app.clone();
    app.run_on_main_thread(move || show(&own))
        .map_err(|e| e.to_string())?;
    Ok(
        json!({"passed":true,"version":initial["version"],"tabsKeepBounds":true,"themes":true,"remoteIpcDenied":true,"nativeCookieStore":true,"tray":true,"minimizeToTray":true,"nativeModule":initial["desktop"]["error"].is_null()}),
    )
}
pub fn start(app: &AppHandle) {
    if !app.state::<State>().isolated {
        return;
    }
    let own = app.clone();
    std::thread::spawn(move || {
        let result = run(&own);
        let report = match result {
            Ok(value) => value,
            Err(error) => json!({"passed":false,"error":error}),
        };
        let _ = std::fs::write(
            own.state::<State>().profile.join("smoke.json"),
            report.to_string(),
        );
        quit(&own);
    });
}
