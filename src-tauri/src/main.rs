#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod addons;
mod app;
mod app_update_handoff;
mod app_updates;
mod backups;
mod code_fonts;
mod composer_installer;
mod database_update;
mod db;
mod db_profile_backup;
mod documentation;
mod error;
mod hosts;
mod locales;
mod menu;
mod mail;
mod module_actions;
mod module_health;
mod module_profiles;
mod module_ram;
mod module_releases;
mod module_removal;
mod module_updates;
mod node_package_manager;
mod node_releases;
mod offline;
mod panel_api;
mod paths;
mod php_components;
mod php_releases;
mod project_activity;
mod project_database;
mod project_diagnostics;
mod project_docker;
mod project_docker_import;
mod project_application;
mod project_editors;
mod project_modules;
mod project_starter_locale;
mod project_starters;
mod project_tasks;
mod project_templates;
mod project_workspace;
mod projects;
mod services;
mod settings;
mod shell;
mod starter_install;
mod starter_setup;
mod tray_panel;
mod update_files;
mod update_sources;

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Manager, PhysicalPosition, PhysicalSize, Position, Size, WindowEvent};

use app::{TrayState, set_tray};
use settings::SettingsStore;

// Fraction of the primary monitor working area the window occupies on its first
// launch. The working area already excludes the taskbar and other reserved space.
const INITIAL_WINDOW_AREA_RATIO: f64 = 0.86;

// Natural layout width in logical pixels: 248px sidebar + 1190px content maximum
// (.content-wrap) + ~120px of breathing room so the centered content does not
// touch the window edges. Wider windows only add empty side space, so this caps
// the initial width even on ultrawide monitors.
const MAX_WINDOW_WIDTH_LOGICAL: f64 = 1560.0;

// On first launch the window is sized relative to the primary monitor's working
// area (which excludes the taskbar) and centered on it. Sizes and positions are
// physical pixels, so the result is correct regardless of the display scaling
// factor. The window config only provides fallback defaults for when no monitor
// can be queried.
fn size_window_to_work_area(window: &tauri::WebviewWindow) {
    let Some(monitor) = window.primary_monitor().ok().flatten() else {
        return;
    };
    let work = monitor.work_area();

    // Decorated-frame thickness. Measured from the default window so the outer
    // size can be kept inside the working area.
    let decoration = match (window.outer_size(), window.inner_size()) {
        (Ok(outer), Ok(inner)) => PhysicalSize::new(
            outer.width.saturating_sub(inner.width),
            outer.height.saturating_sub(inner.height),
        ),
        _ => PhysicalSize::default(),
    };
    let scale = monitor.scale_factor();
    let mut target = PhysicalSize::new(
        (work.size.width as f64 * INITIAL_WINDOW_AREA_RATIO).round() as u32,
        (work.size.height as f64 * INITIAL_WINDOW_AREA_RATIO).round() as u32,
    );
    // Cap the width at the UI's natural layout width (scaled for this display).
    // Past this point the content is centered and further width only adds empty
    // space on the sides, which is pointless on wide monitors.
    let width_cap = (MAX_WINDOW_WIDTH_LOGICAL * scale).round() as u32;
    target.width = target.width.min(width_cap);
    // Never exceed the working area, so the taskbar and other reserved space stay
    // visible even on small screens.
    target.width = target.width.min(work.size.width.saturating_sub(decoration.width));
    target.height = target.height.min(work.size.height.saturating_sub(decoration.height));

    if let Err(error) = window.set_size(Size::Physical(target)) {
        eprintln!("initial window resize failed: {error}");
        return;
    }
    center_window(window);
}

// Centers the window on the primary monitor's working area using its real outer
// size, so the decorated frame is accounted for.
fn center_window(window: &tauri::WebviewWindow) {
    let Some(monitor) = window.primary_monitor().ok().flatten() else {
        return;
    };
    let work = monitor.work_area();
    if let Ok(outer) = window.outer_size() {
        let center = PhysicalPosition::new(
            work.position.x + work.size.width as i32 / 2,
            work.position.y + work.size.height as i32 / 2,
        );
        let origin =
            PhysicalPosition::new(center.x - outer.width as i32 / 2, center.y - outer.height as i32 / 2);
        if let Err(error) = window.set_position(Position::Physical(origin)) {
            eprintln!("initial window centering failed: {error}");
        }
    }
}

#[derive(Clone, Copy)]
struct LogicalWindowSize {
    width: f64,
    height: f64,
}

// Window-geometry bookkeeping. The window is initially sized by the app; until the
// user resizes it nothing is persisted. Manual resizes are recorded here and written
// to settings.toml by a short debounced worker so dragging does not hammer the disk.
struct WindowGeometry {
    suppress_resize: AtomicBool,
    saver_waiting: AtomicBool,
    pending: Mutex<Option<LogicalWindowSize>>,
}

fn record_window_size(app: &tauri::AppHandle, window: &tauri::Window, size: tauri::PhysicalSize<u32>) {
    let geometry = app.state::<WindowGeometry>();
    if geometry.suppress_resize.load(Ordering::SeqCst) {
        return;
    }
    let scale = window.scale_factor().unwrap_or(1.0);
    *geometry.pending.lock().unwrap() =
        Some(LogicalWindowSize { width: size.width as f64 / scale, height: size.height as f64 / scale });
    if !geometry.saver_waiting.swap(true, Ordering::SeqCst) {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(400));
            let geometry = app.state::<WindowGeometry>();
            geometry.saver_waiting.store(false, Ordering::SeqCst);
            let snapshot = *geometry.pending.lock().unwrap();
            if let Some(LogicalWindowSize { width, height }) = snapshot {
                let store = app.state::<SettingsStore>();
                let _ = store.save_window_size(width, height);
            }
        });
    }
}

fn flush_window_size(app: &tauri::AppHandle) {
    let geometry = app.state::<WindowGeometry>();
    if let Some(LogicalWindowSize { width, height }) = *geometry.pending.lock().unwrap() {
        let store = app.state::<SettingsStore>();
        let _ = store.save_window_size(width, height);
    }
}

fn main() {
    project_application::early_mode();
    if hosts::early_mode() {
        return;
    }
    if app_updates::early_mode() {
        return;
    }
    tauri::Builder::default()
        // Register first so duplicate launches exit before other plugins and setup run.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            app::show_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .register_uri_scheme_protocol(documentation::SCHEME, documentation::serve)
        .setup(|app| {
            // The tray icon is needed right at startup if the setting was enabled.
            let store = SettingsStore::for_app(app.handle()).map_err(|e| std::io::Error::other(e.code))?;
            // Invalid settings are reported by the frontend; startup itself remains usable.
            let settings = store.load().ok().map(|s| s.values).unwrap_or_default();
            let close_to_tray = settings.get("ospanel.closeToTray").is_some_and(|v| v == "1");
            app.manage(store);
            app.manage(module_ram::ModuleRamHistory::start()?);
            app.manage(TrayState { close_to_tray: AtomicBool::new(close_to_tray) });
            // State for geometry bookkeeping must exist before the window fires its
            // initial resize events. It starts with resize recording suppressed.
            app.manage(WindowGeometry {
                suppress_resize: AtomicBool::new(true),
                saver_waiting: AtomicBool::new(false),
                pending: Mutex::new(None),
            });

            // The window title comes from productName in tauri.conf.json (via
            // package_info), so the product name does not have to be duplicated in
            // the window config: the title field is deliberately omitted there.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title(&app.package_info().name);
                // The window starts hidden; restore the saved size or choose a
                // sensible one for this display before showing so there is no
                // flash of the default-size window. Programmatic resizes are
                // still suppressed here, so they are never persisted.
                let saved_width = settings.get("ospanel.windowWidth").and_then(|s| s.parse::<f64>().ok());
                let saved_height = settings.get("ospanel.windowHeight").and_then(|s| s.parse::<f64>().ok());
                match (saved_width, saved_height) {
                    (Some(width), Some(height)) => {
                        let scale = window.scale_factor().unwrap_or(1.0);
                        let physical = PhysicalSize::new(
                            (width * scale).round() as u32,
                            (height * scale).round() as u32,
                        );
                        let _ = window.set_size(Size::Physical(physical));
                        center_window(&window);
                    }
                    _ => {
                        size_window_to_work_area(&window);
                    }
                }
                let _ = window.show();
                let _ = window.set_focus();
                app.state::<WindowGeometry>().suppress_resize.store(false, Ordering::SeqCst);
            }

            if close_to_tray {
                if let Err(error) = set_tray(app.handle(), true) {
                    app.state::<TrayState>().close_to_tray.store(false, Ordering::SeqCst);
                    eprintln!("tray init failed: {}", error.code);
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            let app = window.app_handle();
            match event {
                // With the setting enabled, the close button hides the window to the
                // tray instead of exiting. Either way the latest size is flushed
                // first so a quick close does not lose a recent manual resize.
                WindowEvent::CloseRequested { api, .. } => {
                    flush_window_size(&app);
                    if app.state::<TrayState>().close_to_tray.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                    } else if let Some(docs) = app.get_webview_window(documentation::WINDOW_LABEL) {
                        let _ = docs.close();
                    }
                }
                // Remember manual resizes; the debounced background saver persists them.
                WindowEvent::Resized(size) => {
                    record_window_size(&app, window, *size);
                }
                _ => {}
            }
        })
        .invoke_handler(documentation::guard_ipc(tauri::generate_handler![
            settings::load_settings,
            settings::save_settings,
            settings::migrate_settings,
            code_fonts::list_monospace_fonts,
            app_updates::check_app_update,
            app_updates::install_app_update,
            app_update_handoff::app_update_startup,
            module_updates::check_module_updates,
            module_updates::install_module_update,
            module_updates::recover_module_update,
            services::discover_ospanel,
            services::panel_online,
            services::start_ospanel,
            services::overview_metrics,
            module_ram::module_ram_history,
            services::service_action,
            module_removal::remove_module,
            module_removal::restore_module,
            mail::delete_mail,
            mail::list_mail,
            mail::mail_unread_count,
            mail::read_mail,
            module_actions::open_module,
            module_actions::open_project_console,
            module_profiles::list_module_profiles,
            php_components::list_php_components,
            php_components::check_php_component_update,
            php_components::update_php_component,
            module_profiles::read_module_profile,
            module_profiles::read_profile_file,
            module_profiles::save_profile_file,
            module_profiles::create_module_profile,
            module_profiles::rename_module_profile,
            module_profiles::delete_module_profile,
            module_profiles::activate_module_profile,
            projects::project_module_options,
            projects::read_project_settings,
            project_workspace::read_project_workspace,
            project_diagnostics::diagnose_project,
            project_docker::preview_project_docker,
            project_docker::export_project_docker,
            project_docker_import::preview_docker_import,
            project_docker_import::import_docker_project,
            project_docker_import::cancel_docker_import,
            project_docker_import::restore_docker_dependencies,
            project_application::project_application_status,
            project_application::set_project_application_running,
            project_workspace::read_project_file,
            project_workspace::save_project_file,
            project_tasks::run_project_task,
            project_tasks::run_starter_node_action,
            project_tasks::run_project_node_action,
            project_tasks::update_project_composer_dependencies,
            project_workspace::read_project_menu,
            project_workspace::write_project_menu,
            projects::write_project_settings,
            projects::global_project_engines,
            addons::get_addons,
            node_package_manager::get_node_package_managers,
            node_package_manager::save_project_node_package_manager,
            addons::open_addon_folder,
            addons::change_node_version,
            node_releases::get_node_releases,
            projects::create_project,
            project_starters::list_project_starters,
            project_starters::read_project_starter,
            project_starters::save_project_starter,
            project_starters::delete_project_starter,
            project_starters::open_project_starters_folder,
            starter_install::project_starter_module_statuses,
            starter_install::install_project_starter,
            projects::delete_project,
            projects::project_database_for_deletion,
            projects::rename_project,
            project_activity::project_activity,
            project_activity::open_project_activity_file,
            project_editors::list_project_editors,
            project_editors::open_project_editor,
            project_editors::list_tray_programs,
            project_editors::open_tray_program,
            shell::list_editors,
            shell::open_in_editor,
            services::restart_ospanel,
            shell::read_config,
            shell::list_configs,
            menu::read_menu,
            hosts::read_hosts,
            hosts::write_hosts,
            hosts::flush_hosts_dns,
            menu::write_menu,
            menu::create_menu_backup,
            menu::restore_menu_backup,
            shell::open_in_browser,
            documentation::open_documentation,
            shell::open_folder,
            shell::open_panel_folder,
            backups::open_backups_folder,
            shell::open_file,
            locales::read_locale,
            locales::list_locales,
            shell::list_log_sources,
            shell::read_log_tail,
            shell::clear_logs,
            backups::list_backups_command,
            backups::create_backup,
            backups::restore_backup,
            backups::delete_backup,
            db::create_db_backup,
            db::restore_db_backup,
            backups::create_project_backup,
            backups::restore_project_backup,
            app::set_autostart,
            app::autostart_enabled,
            projects::autostart_from_projects,
            app::get_user_info,
            app::set_ui_zoom,
            app::set_close_to_tray,
            app::close_to_tray_enabled,
            tray_panel::tray_window_action
        ]))
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
