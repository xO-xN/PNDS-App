//! Native sibling pages cannot forward their physical input to the host DOM.
//! This narrow AppKit adapter never handles musical keys or consumes events.
use tauri::{AppHandle, Runtime};

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use crate::events::{ClientPointerEdge, ClientViewInputEvent};
    use block2::RcBlock;
    use objc2::{rc::Retained, runtime::AnyObject};
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSEventType, NSWindow};
    use std::cell::{Cell, RefCell};
    use std::ptr::NonNull;
    use tauri::Manager;
    use tauri_specta::Event;

    thread_local! {
        static MONITOR: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
        static LAST_EDGE: Cell<Option<ClientPointerEdge>> = const { Cell::new(None) };
        static PRESSED_SCORE_PAGE: RefCell<Option<String>> = const { RefCell::new(None) };
    }

    pub(super) fn install<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
        if MONITOR.with(|monitor| monitor.borrow().is_some()) {
            return Ok(());
        }
        let main = app
            .get_webview_window("main")
            .ok_or("main window missing")?;
        let pointer = main.ns_window().map_err(|error| error.to_string())?;
        // SAFETY: install is called on AppKit's main thread; Tauri owns NSWindow.
        unsafe { (&*pointer.cast::<NSWindow>()).setAcceptsMouseMovedEvents(true) };
        let app = app.clone();
        let handler = RcBlock::new(move |pointer: NonNull<NSEvent>| -> *mut NSEvent {
            // SAFETY: AppKit supplies a valid event only during this callback.
            let event = unsafe { pointer.as_ref() };
            let kind = event.r#type();
            if !crate::client_score_view::client_input_owner(&app) {
                PRESSED_SCORE_PAGE.with(RefCell::take);
                return pointer.as_ptr();
            }
            let Some(main) = app.get_webview_window("main") else {
                return pointer.as_ptr();
            };
            let Ok(native) = main.ns_window() else {
                return pointer.as_ptr();
            };
            // SAFETY: local event monitors run on the main thread.
            let window = unsafe { &*native.cast::<NSWindow>() };
            let in_main = event.windowNumber() == window.windowNumber();
            // A guest-owned sheet or a newly focused App window may receive
            // the release after the guest was hidden. Never latch that peek.
            if kind == NSEventType::FlagsChanged {
                let command = event
                    .modifierFlags()
                    .contains(NSEventModifierFlags::Command);
                if in_main || !command {
                    let _ = ClientViewInputEvent {
                        command: Some(command),
                        edge: None,
                        clicked_score_page: None,
                    }
                    .emit_to(&app, "main");
                }
            } else if kind == NSEventType::MouseMoved {
                let edge = if in_main && crate::client_score_view::client_input_visible(&app) {
                    window.contentView().and_then(|view| {
                        ClientPointerEdge::at_window_x(
                            event.locationInWindow().x,
                            view.frame().size.width,
                            14.0 * crate::client_score_view::client_input_scale(&app),
                        )
                    })
                } else {
                    None
                };
                let changed = LAST_EDGE.with(|last| last.replace(edge) != edge);
                if changed {
                    let _ = ClientViewInputEvent {
                        command: None,
                        edge,
                        clicked_score_page: None,
                    }
                    .emit_to(&app, "main");
                }
            } else if kind == NSEventType::LeftMouseDown {
                let page = score_at_click(in_main, &app, event);
                PRESSED_SCORE_PAGE.with(|pressed| pressed.replace(page));
            } else if kind == NSEventType::LeftMouseDragged {
                PRESSED_SCORE_PAGE.with(RefCell::take);
            } else if kind == NSEventType::LeftMouseUp {
                let pressed = PRESSED_SCORE_PAGE.with(RefCell::take);
                if let Some(page_url) = pressed
                    .filter(|page| score_at_click(in_main, &app, event).as_ref() == Some(page))
                {
                    let _ = ClientViewInputEvent {
                        command: None,
                        edge: None,
                        clicked_score_page: Some(page_url),
                    }
                    .emit_to(&app, "main");
                }
            }
            pointer.as_ptr()
        });
        // SAFETY: the callback always returns the original valid event, and
        // AppKit retains its block until the matching monitor is removed.
        let token = unsafe {
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(
                NSEventMask::FlagsChanged
                    | NSEventMask::MouseMoved
                    | NSEventMask::LeftMouseDown
                    | NSEventMask::LeftMouseDragged
                    | NSEventMask::LeftMouseUp,
                &handler,
            )
        }
        .ok_or("native Client input monitor unavailable")?;
        MONITOR.with(|monitor| *monitor.borrow_mut() = Some(token));
        Ok(())
    }

    fn score_at_click<R: Runtime>(
        in_main: bool,
        app: &AppHandle<R>,
        event: &NSEvent,
    ) -> Option<String> {
        if !in_main {
            return None;
        }
        crate::client_score_view::client_input_score_at(app, event.locationInWindow())
    }

    pub(super) fn teardown<R: Runtime>(app: &AppHandle<R>) {
        MONITOR.with(|monitor| {
            if let Some(token) = monitor.borrow_mut().take() {
                // SAFETY: this is the token returned by AppKit, on its UI thread.
                unsafe { NSEvent::removeMonitor(&token) };
            }
        });
        LAST_EDGE.with(|edge| edge.set(None));
        PRESSED_SCORE_PAGE.with(RefCell::take);
        let _ = ClientViewInputEvent {
            command: Some(false),
            edge: None,
            clicked_score_page: None,
        }
        .emit_to(app, "main");
    }
}

/// Called on the main thread after a Client view has a current native owner.
pub(crate) fn install<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        macos::install(app)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

/// Called on the main thread before the owning child is destroyed.
pub(crate) fn teardown<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "macos")]
    macos::teardown(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}
