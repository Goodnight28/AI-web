use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;
const MAX_FRAME: usize = 24 * 1024 * 1024;
pub struct Worker {
    input: Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    sequence: AtomicU64,
    child: Mutex<Child>,
}
impl Worker {
    pub fn start(
        app: &AppHandle,
        resources: &Path,
        profile: &Path,
        isolated: bool,
    ) -> Result<Arc<Self>, Box<dyn std::error::Error>> {
        let exe = std::env::current_exe()?;
        let mut command = Command::new(resources.join("runtime/node"));
        command
            .arg(resources.join("service/main.mjs"))
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env("AI_WEB_CONNECT_DATA_DIR", profile)
            .env("AI_WEB_APP_VERSION", app.package_info().version.to_string())
            .env("AI_WEB_APP_EXE", &exe)
            .env("AI_WEB_HOST_PID", std::process::id().to_string())
            .env(
                "AI_WEB_PACKAGED",
                if exe.to_string_lossy().contains(".app/Contents/MacOS/") {
                    "1"
                } else {
                    "0"
                },
            )
            .env("AI_WEB_ISOLATED", if isolated { "1" } else { "0" })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(
                if std::env::var("AI_WEB_DEBUG_STARTUP").as_deref() == Ok("1") {
                    Stdio::inherit()
                } else {
                    Stdio::null()
                },
            );
        if let Some(token) = std::env::args()
            .find_map(|v| v.strip_prefix("--ai-web-update-token=").map(str::to_owned))
        {
            command.env("AI_WEB_UPDATE_TOKEN", token);
        }
        let mut child = command.spawn()?;
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let worker = Arc::new(Self {
            input: Mutex::new(input),
            pending: Mutex::new(HashMap::new()),
            sequence: AtomicU64::new(1),
            child: Mutex::new(child),
        });
        *app.state::<crate::State>().worker.lock().unwrap() = Some(worker.clone());
        let own = worker.clone();
        let app = app.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(output);
            let mut line = Vec::new();
            loop {
                line.clear(); // A byte limit is enforced while reading, before allocating an unbounded frame.
                let read = reader
                    .by_ref()
                    .take((MAX_FRAME + 1) as u64)
                    .read_until(b'\n', &mut line);
                match read {
                    Ok(0) | Err(_) => break,
                    _ => {}
                }
                if line.len() > MAX_FRAME || line.last() != Some(&b'\n') {
                    break;
                }
                let Ok(value) = serde_json::from_slice::<Value>(&line) else {
                    break;
                };
                if let Some(id) = value["id"].as_u64() {
                    if let Some(sender) = own.pending.lock().unwrap().remove(&id) {
                        let result = if let Some(error) = value["error"].as_str() {
                            Err(error.to_owned())
                        } else {
                            Ok(value["result"].clone())
                        };
                        let _ = sender.send(result);
                    }
                } else if value["hostId"].is_u64() {
                    crate::host_request(&app, value);
                } else if let Some(event) = value["event"].as_str() {
                    crate::worker_event(&app, event, value["value"].clone());
                }
            }
            own.pending.lock().unwrap().drain().for_each(|(_, tx)| {
                let _ = tx.send(Err("Локальный Connect остановился".into()));
            });
            if !app.state::<crate::State>().quitting.load(Ordering::SeqCst) {
                crate::worker_event(&app,"fatal",json!("Локальный Connect остановился. Закройте AI-web через меню и откройте снова."));
            }
        });
        Ok(worker)
    }
    pub fn send(&self, value: Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
        if line.len() > MAX_FRAME {
            return Err("Слишком большое сообщение".into());
        }
        line.push(b'\n');
        self.input
            .lock()
            .unwrap()
            .write_all(&line)
            .map_err(|e| e.to_string())
    }
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(error) = self.send(json!({"id":id,"method":method,"params":params})) {
            self.pending.lock().unwrap().remove(&id);
            return Err(error);
        }
        let result = tokio::time::timeout(Duration::from_secs(180), rx).await;
        self.pending.lock().unwrap().remove(&id);
        result
            .map_err(|_| "Приложение не отвечает".to_owned())?
            .map_err(|_| "Connect остановился".to_owned())?
    }
    pub fn tell(self: &Arc<Self>, method: &str, params: Value) {
        let own = self.clone();
        let method = method.to_owned();
        tauri::async_runtime::spawn(async move {
            let _ = own.request(&method, params).await;
        });
    }
    pub fn kill(&self) {
        let mut child = self.child.lock().unwrap();
        let _ = child.kill();
        let _ = child.wait();
    }
}
