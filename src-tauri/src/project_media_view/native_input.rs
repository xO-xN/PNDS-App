//! AppKit input ownership for native project documents.
use super::*;

thread_local! {
    static INPUT:RefCell<Option<Retained<AnyObject>>>=const {RefCell::new(None)};
    static POINTERS:RefCell<BTreeMap<usize,bool>>=const {RefCell::new(BTreeMap::new())};
}

fn pointer_hits_page(page: &Page, location: NSPoint) -> bool {
    if !page.visible {
        return false;
    }
    // hitTest takes superview coordinates and respects the App notice holes.
    unsafe {
        let point: NSPoint =
            msg_send![&*page.parent,convertPoint:location,fromView:std::ptr::null::<AnyObject>()];
        let hit: *mut AnyObject = msg_send![&*page.view,hitTest:point];
        !hit.is_null()
    }
}
pub(super) fn install<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSEventType};
    use std::ptr::NonNull;
    if INPUT.with(|input| input.borrow().is_some()) {
        return Ok(());
    }
    let _app = app.clone();
    let handler = RcBlock::new(move |pointer: NonNull<NSEvent>| -> *mut NSEvent {
        let event = unsafe { pointer.as_ref() };
        let kind = event.r#type();
        let command = event
            .modifierFlags()
            .contains(NSEventModifierFlags::Command);
        PAGES.with(|pages| {
            for page in pages
                .borrow()
                .values()
                .filter(|page| !page.closed && (page.gate)())
            {
                if kind == NSEventType::FlagsChanged && !command {
                    (page.sink)("input", json!({"command":false,"interacting":page.guest_interacting.get()}));
                    continue;
                }
                let window: Option<Retained<NSWindow>> = unsafe { msg_send![&*page.view, window] };
                let Some(window) =
                    window.filter(|window| window.windowNumber() == event.windowNumber())
                else {
                    if kind == NSEventType::MouseMoved && page.last_edge.take().is_some() {
                        (page.sink)("input", json!({"edge":null}));
                    }
                    if matches!(kind, NSEventType::LeftMouseDown | NSEventType::LeftMouseDragged | NSEventType::LeftMouseUp) {
                        page.score_pressed.set(false);
                    }
                    continue;
                };
                if kind == NSEventType::FlagsChanged {
                    let inside=pointer_hits_page(page,window.mouseLocationOutsideOfEventStream());
                    POINTERS.with(|pointers| pointers.borrow_mut().insert(Retained::as_ptr(&page.view) as usize,inside));
                    (page.sink)("input", json!({"command":command,"pointerInside":inside,"interacting":page.guest_interacting.get()}));
                } else if kind == NSEventType::MouseMoved {
                    let inside=pointer_hits_page(page,window.mouseLocationOutsideOfEventStream());
                    let changed=POINTERS.with(|pointers| pointers.borrow_mut().insert(Retained::as_ptr(&page.view) as usize,inside)!=Some(inside));
                    if changed {
                        (page.sink)("input",json!({"command":command,"pointerInside":inside,"interacting":page.guest_interacting.get()}));
                    }
                    let edge = if page.visible {
                        window.contentView().and_then(|view| {
                            ClientPointerEdge::at_window_x(
                                event.locationInWindow().x,
                                view.frame().size.width,
                                14.0,
                            )
                        })
                    } else {
                        None
                    };
                    if page.last_edge.replace(edge) != edge {
                        (page.sink)("input", json!({"edge":edge}));
                    }
                } else if page.target.role == ProjectMediaRole::Monitor {
                    if kind == NSEventType::LeftMouseDown {
                        page.score_pressed.set(pointer_hits_page(page, event.locationInWindow()));
                    } else if kind == NSEventType::LeftMouseDragged {
                        page.score_pressed.set(false);
                    } else if kind == NSEventType::LeftMouseUp
                        && page.score_pressed.replace(false)
                        && pointer_hits_page(page, event.locationInWindow())
                    {
                        (page.sink)("input", json!({"scoreClicked":true}));
                    }
                }
            }
        });
        pointer.as_ptr()
    });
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
    .ok_or("Native project input observer unavailable")?;
    INPUT.with(|input| *input.borrow_mut() = Some(token));
    Ok(())
}

pub(super) fn teardown_if_empty() {
    POINTERS.with(|pointers| {
        pointers.borrow_mut().retain(|key, _| {
            PAGES.with(|pages| {
                pages
                    .borrow()
                    .values()
                    .any(|page| Retained::as_ptr(&page.view) as usize == *key)
            })
        })
    });
    if PAGES.with(|pages| pages.borrow().is_empty()) {
        POINTERS.with(|pointers| pointers.borrow_mut().clear());
        INPUT.with(|input| {
            if let Some(token) = input.borrow_mut().take() {
                unsafe {
                    objc2_app_kit::NSEvent::removeMonitor(&token);
                }
            }
        });
    }
}
