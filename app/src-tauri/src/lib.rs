/// Переместить пути в СИСТЕМНУЮ корзину (Finder / Проводник / Trash).
///
/// Плагин fs умеет только безвозвратное remove, а удаление заметки должно быть
/// обратимым: восстановление делается штатными средствами ОС. Несуществующие
/// пути пропускаем — sidecar'а или share-меты у заметки может не быть.
#[tauri::command]
fn move_to_trash(paths: Vec<String>) -> Result<(), String> {
  let existing: Vec<String> = paths
    .into_iter()
    .filter(|p| std::path::Path::new(p).exists())
    .collect();
  if existing.is_empty() {
    return Ok(());
  }
  trash::delete_all(&existing).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .invoke_handler(tauri::generate_handler![move_to_trash])
    .setup(|app| {
      #[cfg(desktop)]
      {
        app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
        app.handle().plugin(tauri_plugin_process::init())?;
      }
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
