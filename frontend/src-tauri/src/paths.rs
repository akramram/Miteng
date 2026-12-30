//! Platform-safe local path resolution.
//!
//! Windows and Linux prefer a self-contained `data` directory beside the
//! executable. macOS always uses `~/Library/Application Support/Miteng` because
//! its executable lives inside the signed app bundle; writing runtime data there
//! invalidates the bundle signature.
//!
//! On portable platforms, everything is placed under `<exe_dir>/data`. If that
//! directory is not writable (for example, under `C:\Program Files`), storage
//! transparently falls back to the OS data directory.

use std::path::PathBuf;
use std::sync::OnceLock;

/// The subfolder (relative to the executable) that holds portable app data.
#[cfg(not(target_os = "macos"))]
const DATA_SUBDIR: &str = "data";
/// Folder name used under the OS data directory.
const FALLBACK_APP_NAME: &str = "Miteng";

static ROOT: OnceLock<PathBuf> = OnceLock::new();

/// Returns the app-managed data root, creating it if needed. Resolved once and
/// cached for the lifetime of the process.
///
/// This is the single source of truth that replaces every previous use of
/// Tauri's `app_data_dir()` and `dirs::data_dir()` for app-managed storage.
pub fn install_data_root() -> PathBuf {
    ROOT.get_or_init(|| {
        #[cfg(target_os = "macos")]
        {
            let root = os_data_root();
            log::info!("📁 macOS data root: {}", root.display());
            root
        }

        #[cfg(not(target_os = "macos"))]
        {
            // Preferred: next to the executable, under `data/`.
            if let Some(exe_dir) = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            {
                let candidate = exe_dir.join(DATA_SUBDIR);
                if ensure_writable(&candidate) {
                    log::info!("📁 Portable data root: {}", candidate.display());
                    return candidate;
                }
                log::warn!(
                    "Install directory not writable ({}); falling back to OS data dir",
                    candidate.display()
                );
            }

            let fallback = os_data_root();
            log::info!("📁 Fallback data root: {}", fallback.display());
            fallback
        }
    })
    .clone()
}

fn os_data_root() -> PathBuf {
    let root = dirs::data_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(FALLBACK_APP_NAME);
    let _ = std::fs::create_dir_all(&root);
    root
}

/// Directory that holds all downloaded speech/LLM models
/// (`<root>/models`). Mirrors the previous `app_data_dir/models` layout.
pub fn models_dir() -> PathBuf {
    let dir = install_data_root().join("models");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Returns a verified, writable temporary directory, checked on every call.
///
/// Desktop apps launched from a short-lived shell or agent worker can inherit a
/// `TMPDIR` that is later deleted while the app is still running. We never
/// recreate an inherited `TMPDIR`; if it is missing or unwritable, we fall back
/// to macOS's per-user temp directory (`confstr(_CS_DARWIN_USER_TEMP_DIR)`),
/// then the app cache folder, then `<install_data_root>/tmp`.
pub fn temp_dir() -> PathBuf {
    let env_temp = std::env::temp_dir();
    let mut candidates = Vec::with_capacity(4);
    candidates.push((env_temp.clone(), false));

    #[cfg(target_os = "macos")]
    if let Some(darwin_tmp) = darwin_user_temp_dir() {
        candidates.push((darwin_tmp, true));
    }

    if let Some(cache) = dirs::cache_dir() {
        candidates.push((cache.join(FALLBACK_APP_NAME).join("tmp"), true));
    }

    candidates.push((install_data_root().join("tmp"), true));

    match pick_writable_temp_dir(&candidates) {
        Some(resolved) => {
            if resolved != env_temp {
                log::warn!(
                    "Inherited temp dir '{}' is unavailable or not writable; using '{}' instead",
                    env_temp.display(),
                    resolved.display()
                );
            }
            resolved
        }
        None => {
            log::error!(
                "No writable temp dir found among fallback candidates; returning '{}'",
                env_temp.display()
            );
            env_temp
        }
    }
}

/// Sets temp-directory environment variables on a child process (e.g. ffmpeg)
/// to the verified directory from [`temp_dir`] and returns that path.
pub fn configure_command_temp_dir(command: &mut std::process::Command) -> PathBuf {
    let dir = temp_dir();
    command.env("TMPDIR", &dir);
    #[cfg(target_os = "windows")]
    {
        command.env("TEMP", &dir);
        command.env("TMP", &dir);
    }
    dir
}

pub(crate) fn pick_writable_temp_dir(candidates: &[(PathBuf, bool)]) -> Option<PathBuf> {
    for (dir, allow_create) in candidates {
        if is_dir_writable(dir, *allow_create) {
            return Some(dir.clone());
        }
    }
    None
}

fn is_dir_writable(dir: &std::path::Path, allow_create: bool) -> bool {
    if !dir.is_dir() {
        if !allow_create || std::fs::create_dir_all(dir).is_err() {
            return false;
        }
    }
    tempfile::NamedTempFile::new_in(dir).is_ok()
}

#[cfg(target_os = "macos")]
fn darwin_user_temp_dir() -> Option<PathBuf> {
    use std::ffi::{CStr, OsString};
    use std::os::unix::ffi::OsStringExt;

    extern "C" {
        fn confstr(name: i32, buf: *mut std::ffi::c_char, len: usize) -> usize;
    }
    // From <unistd.h> in the macOS SDK: #define _CS_DARWIN_USER_TEMP_DIR 65537
    const CS_DARWIN_USER_TEMP_DIR: i32 = 65537;

    // SAFETY: Passing a null buffer and zero length queries the required size.
    let len = unsafe { confstr(CS_DARWIN_USER_TEMP_DIR, std::ptr::null_mut(), 0) };
    if len == 0 {
        return None;
    }
    let mut buf = vec![0u8; len];
    // SAFETY: `buf` is allocated with `len` bytes as requested by confstr.
    let written = unsafe { confstr(CS_DARWIN_USER_TEMP_DIR, buf.as_mut_ptr().cast(), len) };
    if written == 0 || written > len {
        return None;
    }
    let bytes = CStr::from_bytes_until_nul(&buf[..written]).ok()?.to_bytes();
    if bytes.is_empty() {
        return None;
    }
    Some(PathBuf::from(OsString::from_vec(bytes.to_vec())))
}

/// One-time, non-destructive migration of a previous (scattered) install.
///
/// Earlier builds stored data under the OS application-data directory
/// (`%APPDATA%\<id>` / `~/Library/Application Support/<id>`). To honor the
/// current layout without forcing users to re-download gigabytes of models or
/// lose meeting history, on first run we COPY the known legacy items into the
/// current data root. The original files are left
/// untouched (users can delete the old folder afterward). Guarded by a marker
/// file so it only ever runs once, and best-effort so it can never break start.
pub fn migrate_legacy_data<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;

    let root = install_data_root();
    let marker = root.join(".migrated_from_appdata");
    if marker.exists() {
        return;
    }

    // The legacy OS app-data directory (what old builds used).
    let legacy = match app.path().app_data_dir() {
        Ok(p) => p,
        Err(_) => {
            let _ = std::fs::write(&marker, b"no-legacy");
            return;
        }
    };

    if legacy == root || !legacy.exists() {
        let _ = std::fs::write(&marker, b"no-legacy");
        return;
    }

    log::info!(
        "🚚 Portable migration: checking legacy data at {}",
        legacy.display()
    );

    // Known app-managed items. Only copied when missing locally, so re-running
    // (marker deleted) never clobbers newer local data.
    const ITEMS: [&str; 6] = [
        "models",
        "templates",
        "meeting_minutes.sqlite",
        "meeting_minutes.db",
        "notifications.json",
        "recordings",
    ];

    let mut copied_any = false;
    for item in ITEMS {
        let src = legacy.join(item);
        let dst = root.join(item);
        if src.exists() && !dst.exists() {
            log::info!("🚚 Migrating '{}' → {}", item, dst.display());
            match copy_path_recursive(&src, &dst) {
                Ok(_) => copied_any = true,
                Err(e) => log::warn!("Migration of '{}' failed (skipping): {}", item, e),
            }
        }
    }

    if copied_any {
        log::info!("✅ Portable migration complete. You can delete the old folder: {}", legacy.display());
    } else {
        log::info!("Portable migration: nothing to migrate.");
    }

    let _ = std::fs::write(&marker, b"done");
}

/// Recursively copy a file or directory. Best-effort: per-entry failures are
/// propagated so the caller can log, but partial progress is retained.
fn copy_path_recursive(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    if src.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            let from = entry.path();
            let to = dst.join(entry.file_name());
            copy_path_recursive(&from, &to)?;
        }
    } else {
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(src, dst)?;
    }
    Ok(())
}

/// Copy `src` into `dst`, file by file, skipping anything `dst` already has.
/// A missing `src` is not an error. On APFS `fs::copy` clones, so large model
/// files cost no extra disk space.
pub(crate) fn copy_missing(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    if src.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_missing(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else if src.is_file() && !dst.exists() {
        std::fs::copy(src, dst)?;
    }
    Ok(())
}

/// Ensure `dir` exists and is writable by probing an actual file write.
#[cfg(not(target_os = "macos"))]
fn ensure_writable(dir: &PathBuf) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".write_test");
    match std::fs::write(&probe, b"ok") {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::sync::{Mutex, MutexGuard};

    /// Serializes tests that mutate process-wide temp environment variables.
    pub(crate) static TEMP_ENV_LOCK: Mutex<()> = Mutex::new(());

    pub(crate) struct TempEnvGuard {
        _lock: MutexGuard<'static, ()>,
        previous: Option<OsString>,
    }

    impl TempEnvGuard {
        pub(crate) fn set_tmpdir(path: &std::path::Path) -> Self {
            let lock = TEMP_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let previous = std::env::var_os("TMPDIR");
            std::env::set_var("TMPDIR", path);
            Self { _lock: lock, previous }
        }
    }

    impl Drop for TempEnvGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(value) => std::env::set_var("TMPDIR", value),
                None => std::env::remove_var("TMPDIR"),
            }
        }
    }

    #[test]
    fn temp_dir_falls_back_when_tmpdir_is_missing_and_never_recreates_it() {
        let missing = PathBuf::from(format!("/tmp/miteng-nonexistent-tmpdir-{}", uuid::Uuid::new_v4()));
        assert!(!missing.exists());
        let _guard = TempEnvGuard::set_tmpdir(&missing);

        let resolved = temp_dir();
        assert_ne!(resolved, missing);
        assert!(!missing.exists(), "must not recreate a vanished inherited TMPDIR");
        assert!(resolved.is_dir());
        assert!(tempfile::NamedTempFile::new_in(&resolved).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn temp_dir_falls_back_when_tmpdir_is_unwritable() {
        use std::os::unix::fs::PermissionsExt;

        let base = darwin_user_temp_dir().unwrap_or_else(|| install_data_root().join("tmp"));
        let holder = tempfile::Builder::new()
            .prefix("miteng-readonly-tmp-")
            .tempdir_in(&base)
            .expect("create holder dir");
        let readonly_dir = holder.path().join("locked");
        std::fs::create_dir(&readonly_dir).unwrap();
        let original_mode = std::fs::metadata(&readonly_dir).unwrap().permissions();
        let mut perms = original_mode.clone();
        perms.set_mode(0o555);
        std::fs::set_permissions(&readonly_dir, perms).unwrap();

        // Root can still write into 0555 directories; skip the assertion only if so.
        let actually_unwritable = tempfile::NamedTempFile::new_in(&readonly_dir).is_err();
        let result = if actually_unwritable {
            let _guard = TempEnvGuard::set_tmpdir(&readonly_dir);
            let resolved = temp_dir();
            Some(resolved)
        } else {
            None
        };

        std::fs::set_permissions(&readonly_dir, original_mode).unwrap();
        if let Some(resolved) = result {
            assert_ne!(resolved, readonly_dir);
            assert!(resolved.is_dir());
            assert!(tempfile::NamedTempFile::new_in(&resolved).is_ok());
        }
    }

    #[test]
    fn temp_dir_rechecks_when_tmpdir_is_deleted_between_runs() {
        let base = {
            #[cfg(target_os = "macos")]
            {
                darwin_user_temp_dir().unwrap_or_else(|| install_data_root().join("tmp"))
            }
            #[cfg(not(target_os = "macos"))]
            {
                install_data_root().join("tmp")
            }
        };
        let ephemeral = base.join(format!("miteng-ephemeral-tmp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&ephemeral).unwrap();
        let _guard = TempEnvGuard::set_tmpdir(&ephemeral);

        let first = temp_dir();
        assert_eq!(first, ephemeral);

        // Simulate the launching shell disappearing while Miteng stays open.
        std::fs::remove_dir_all(&ephemeral).unwrap();
        assert!(!ephemeral.exists());

        let second = temp_dir();
        assert_ne!(second, ephemeral);
        assert!(!ephemeral.exists(), "must not recreate deleted TMPDIR");
        assert!(second.is_dir());
        assert!(tempfile::NamedTempFile::new_in(&second).is_ok());
    }

    #[test]
    fn pick_writable_temp_dir_skips_missing_uncreatable_candidate() {
        let missing = PathBuf::from(format!("/tmp/miteng-skip-{}", uuid::Uuid::new_v4()));
        let fallback_holder = tempfile::tempdir().unwrap();
        let fallback = fallback_holder.path().join("app-tmp");
        let chosen = pick_writable_temp_dir(&[
            (missing.clone(), false),
            (fallback.clone(), true),
        ])
        .expect("should pick creatable fallback");
        assert_eq!(chosen, fallback);
        assert!(!missing.exists());
        assert!(fallback.is_dir());
    }
}
