#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod addon_environment;
mod addons;
mod app;
mod app_update_handoff;
mod app_updates;
mod backups;
mod code_fonts;
mod composer_installer;
mod console_php;
mod console_runtime;
mod database_update;
mod db;
mod db_profile_backup;
mod documentation;
mod download_progress;
mod error;
mod example_install;
mod go_versions;
mod hosts;
mod locales;
mod mail;
mod menu;
mod module_actions;
mod module_health;
mod module_profiles;
mod module_ram;
mod module_releases;
mod module_removal;
mod module_updates;
mod node_package_manager;
mod node_package_manager_install;
mod node_package_manager_update;
mod node_releases;
mod offline;
mod panel_api;
mod paths;
mod php_components;
mod php_module_install;
mod php_releases;
mod project_activity;
mod project_application;
mod project_database;
mod project_diagnostics;
mod project_docker;
mod project_docker_import;
mod project_editors;
mod project_modules;
mod project_starter_locale;
mod project_starters;
mod project_tasks;
mod project_templates;
mod project_workspace;
mod projects;
mod python_addon;
mod rust_addon;
mod services;
mod settings;
mod shell;
mod starter_install;
mod starter_setup;
mod system_runtimes;
mod tray_panel;
mod update_files;
mod update_sources;
mod window_backdrop;
mod window_idle;
#[cfg(windows)]
mod windows_environment;

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Manager, PhysicalPosition, PhysicalSize, Position, RunEvent, Size, WebviewWindow, WindowEvent};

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
    position: Mutex<Option<PhysicalPosition<i32>>>,
    maximized: AtomicBool,
}

fn record_window_size(app: &tauri::AppHandle, window: &tauri::Window, size: tauri::PhysicalSize<u32>) {
    let geometry = app.state::<WindowGeometry>();
    if geometry.suppress_resize.load(Ordering::SeqCst)
        || window.is_maximized().unwrap_or(false)
        || window.is_minimized().unwrap_or(false)
    {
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

fn restore_window_geometry(
    window: &WebviewWindow,
    saved_width: Option<&String>,
    saved_height: Option<&String>,
) {
    let geometry = window.state::<WindowGeometry>();
    let width = saved_width.and_then(|value| value.parse::<f64>().ok());
    let height = saved_height.and_then(|value| value.parse::<f64>().ok());
    if let (Some(width), Some(height)) = (width, height) {
        let scale = window.scale_factor().unwrap_or(1.0);
        let physical = PhysicalSize::new((width * scale).round() as u32, (height * scale).round() as u32);
        let _ = window.set_size(Size::Physical(physical));
        center_window(window);
    } else {
        size_window_to_work_area(window);
    }
    let position = *geometry.position.lock().unwrap();
    if let Some(position) = position {
        if matches!(window.monitor_from_point(position.x as f64, position.y as f64), Ok(Some(_))) {
            let _ = window.set_position(position);
        }
    }
    if geometry.maximized.load(Ordering::SeqCst) {
        let _ = window.maximize();
    }
}

fn configure_main_window(window: &WebviewWindow, settings: &BTreeMap<String, String>) {
    let geometry = window.state::<WindowGeometry>();
    geometry.suppress_resize.store(true, Ordering::SeqCst);
    let _ = window.set_title(&window.app_handle().package_info().name);
    restore_window_geometry(
        window,
        settings.get("ospanel.windowWidth"),
        settings.get("ospanel.windowHeight"),
    );
    geometry.suppress_resize.store(false, Ordering::SeqCst);
}

pub(crate) fn recreate_main_window(app: &tauri::AppHandle) -> tauri::Result<WebviewWindow> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == window_idle::MAIN)
        .expect("main window config");
    let settings =
        app.state::<SettingsStore>().load().ok().map(|snapshot| snapshot.values).unwrap_or_default();
    // Suppress resize events emitted while Tauri builds the replacement frame.
    app.state::<WindowGeometry>().suppress_resize.store(true, Ordering::SeqCst);
    let window = tauri::WebviewWindowBuilder::from_config(app, config)?.build()?;
    #[cfg(windows)]
    if let Some(backdrop) = settings.get("ospanel.windowBackdrop") {
        window_idle::prepare_backdrop(&window, backdrop);
    }
    configure_main_window(&window, &settings);
    Ok(window)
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
            app::show_main_window(app, None);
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
            app.manage(window_idle::WindowIdle::default());
            // State for geometry bookkeeping must exist before the window fires its
            // initial resize events. It starts with resize recording suppressed.
            app.manage(WindowGeometry {
                suppress_resize: AtomicBool::new(true),
                saver_waiting: AtomicBool::new(false),
                pending: Mutex::new(None),
                position: Mutex::new(None),
                maximized: AtomicBool::new(false),
            });

            if let Some(window) = app.get_webview_window(window_idle::MAIN) {
                configure_main_window(&window, &settings);
                let _ = window.show();
                let _ = window.set_focus();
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
            let app = window.app_handle();
            if let WindowEvent::Focused(focused) = event {
                // A transparent main window can still be on screen while another app has focus.
                if (*focused || window.label() != window_idle::MAIN || window.is_minimized().unwrap_or(false))
                    && let Some(webview) = app.get_webview_window(window.label())
                {
                    window_idle::set_memory_saving(&webview, !focused);
                }
            }
            if window.label() != window_idle::MAIN {
                return;
            }
            match event {
                // With the setting enabled, the close button hides the window to the
                // tray instead of exiting. Either way the latest size is flushed
                // first so a quick close does not lose a recent manual resize.
                WindowEvent::CloseRequested { api, .. } => {
                    flush_window_size(app);
                    if app.state::<TrayState>().close_to_tray.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let maximized = window.is_maximized().unwrap_or(false);
                        app.state::<WindowGeometry>().maximized.store(maximized, Ordering::SeqCst);
                        if let Some(webview) = app.get_webview_window(window_idle::MAIN) {
                            window_idle::hide(&webview);
                        }
                    } else if let Some(docs) = app.get_webview_window(documentation::WINDOW_LABEL) {
                        let _ = docs.close();
                    }
                }
                // Remember manual resizes; the debounced background saver persists them.
                WindowEvent::Resized(size) => {
                    record_window_size(app, window, *size);
                }
                WindowEvent::Moved(position) => {
                    let geometry = app.state::<WindowGeometry>();
                    if !geometry.suppress_resize.load(Ordering::SeqCst)
                        && !window.is_maximized().unwrap_or(false)
                        && !window.is_minimized().unwrap_or(false)
                    {
                        *geometry.position.lock().unwrap() = Some(*position);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(documentation::guard_ipc(tauri::generate_handler![
            settings::load_settings,
            settings::save_settings,
            settings::migrate_settings,
            window_backdrop::set_window_backdrop,
            code_fonts::list_monospace_fonts,
            app_updates::check_app_update,
            app_updates::install_app_update,
            app_update_handoff::app_update_startup,
            module_updates::check_module_updates,
            module_updates::install_module_update,
            module_updates::recover_module_update,
            php_module_install::install_php_module,
            paths::validate_ospanel_path,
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
            console_php::get_console_php,
            console_php::set_console_php,
            console_php::clear_console_php_conflict,
            console_runtime::get_console_runtime,
            console_runtime::set_console_runtime,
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
            module_actions::open_addon_terminal,
            go_versions::get_go_versions,
            system_runtimes::get_system_runtime,
            system_runtimes::update_system_runtime,
            system_runtimes::set_system_node_primary,
            go_versions::set_system_go_primary,
            go_versions::get_go_releases,
            go_versions::change_go_version,
            rust_addon::get_rust_addon,
            rust_addon::get_rust_releases,
            rust_addon::change_rust_addon,
            rust_addon::open_rust_addon,
            python_addon::get_python_versions,
            python_addon::get_python_releases,
            python_addon::change_python_version,
            python_addon::open_python_terminal,
            node_package_manager::get_node_package_managers,
            node_package_manager::get_node_package_manager_details,
            node_package_manager_install::get_node_package_manager_releases,
            node_package_manager_install::change_node_package_manager,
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
            example_install::install_project_example,
            example_install::build_project_example,
            example_install::install_project_example_tool,
            projects::delete_project,
            projects::preview_project_deletion,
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
            shell::find_project_log_source,
            shell::read_log_tail,
            shell::clear_logs,
            backups::list_backups_command,
            backups::create_backup,
            backups::restore_backup,
            backups::delete_backup,
            db::create_db_backup,
            db::restore_db_backup,
            backups::create_project_backup,
            backups::create_all_project_backups,
            backups::restore_project_backup,
            app::set_autostart,
            app::autostart_enabled,
            projects::autostart_from_projects,
            app::get_user_info,
            app::set_ui_zoom,
            app::set_close_to_tray,
            app::close_to_tray_enabled,
            tray_panel::tray_window_action,
            window_idle::unload_idle_window,
            window_idle::take_main_view,
            window_idle::take_tray_navigation,
            window_idle::tray_context,
            window_idle::begin_standalone_tray_action,
            window_idle::end_standalone_tray_action
        ]))
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, code: None, .. } if app.tray_by_id(app::TRAY_ID).is_some() => {
                api.prevent_exit();
            }
            RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } => {
                window_idle::window_destroyed(app, &label);
            }
            _ => {}
        });
}
