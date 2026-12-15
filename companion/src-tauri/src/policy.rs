use url::Url;
pub const METHODS: &[&str] = &[
    "state",
    "profiles",
    "save",
    "preferences",
    "desktop-control",
    "desktop-permission",
    "workspace",
    "settings-page",
    "site",
    "vps-install",
    "vps-mobile",
    "vps-pick-key",
    "vps-account",
    "chat-reload",
    "browser-login",
    "update",
    "auto-updates",
    "add-root",
    "open-root",
    "discover",
    "connect",
    "disconnect",
    "ready",
];
pub fn shell_url(url: &Url) -> bool {
    url.scheme() == "tauri"
        && url.host_str() == Some("localhost")
        && ["", "/", "/index.html"].contains(&url.path())
        && url.query().is_none()
        && url.fragment().is_none()
}
pub fn same_site(url: &Url, site: &str) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.origin().ascii_serialization() == site
}
pub fn site(value: &str) -> Result<Url, String> {
    let u = Url::parse(value).map_err(|_| "Некорректный адрес сайта")?;
    if !same_site(&u, &u.origin().ascii_serialization())
        || u.path() != "/"
        || u.query().is_some()
        || u.fragment().is_some()
    {
        return Err("Укажите HTTPS-адрес без пути и параметров".into());
    }
    Ok(u)
}
pub fn login_link(url: &Url, site: &str) -> bool {
    same_site(url, site) && url.path() == "/desktop-login/start"
}
pub fn settings_link(url: &Url) -> Option<&str> {
    if url.scheme() != "aiweb"
        || url.host_str() != Some("settings")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    match url.path() {
        "/app" => Some("app"),
        "/accounts" => Some("accounts"),
        _ => None,
    }
}
pub fn download_allowed(url: &Url, site: &str) -> bool {
    same_site(url, site)
        || (url.scheme() == "blob"
            && Url::parse(url.path()).is_ok_and(|inner| same_site(&inner, site)))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remote_never_shell() {
        for s in [
            "https://localhost/index.html",
            "https://example.com/index.html",
            "tauri://localhost/other",
            "tauri://localhost/index.html?x=1",
        ] {
            assert!(!shell_url(&Url::parse(s).unwrap()));
        }
        assert!(shell_url(&Url::parse("tauri://localhost").unwrap()));
        assert!(shell_url(
            &Url::parse("tauri://localhost/index.html").unwrap()
        ));
    }
    #[test]
    fn settings_links_only_select_fixed_pages() {
        assert_eq!(
            settings_link(&Url::parse("aiweb://settings/accounts").unwrap()),
            Some("accounts")
        );
        for value in [
            "aiweb://user@settings/app",
            "aiweb://settings/app?run=x",
            "aiweb://settings/app#x",
            "aiweb://settings/command",
            "https://settings/accounts",
        ] {
            assert_eq!(settings_link(&Url::parse(value).unwrap()), None);
        }
    }
    #[test]
    fn origin_policy() {
        let s = "https://example.com";
        for u in [
            "http://example.com",
            "https://other.example.com",
            "https://user@example.com",
            "https://example.com:444",
            "file:///tmp/x",
        ] {
            assert!(!same_site(&Url::parse(u).unwrap(), s));
        }
        assert!(same_site(
            &Url::parse("https://example.com/s/123").unwrap(),
            s
        ));
        assert!(download_allowed(
            &Url::parse("blob:https://example.com/123").unwrap(),
            s
        ));
        assert!(!download_allowed(
            &Url::parse("blob:https://elsewhere/123").unwrap(),
            s
        ));
    }
}
