#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

// roundtrip.py supplies a private score URL and the connected Rack patch.
static NSWindow *window;
static WKWebView *page;

static void after(double seconds, dispatch_block_t block) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC)),
                   dispatch_get_main_queue(), block);
}

static void waitFor(NSString *condition, dispatch_block_t ready) {
    [page evaluateJavaScript:condition completionHandler:^(id value, NSError *error) {
        if (!error && [value boolValue])
            ready();
        else
            after(0.03, ^{ waitFor(condition, ready); });
    }];
}

static void mouse(NSPoint point, NSEventType type) {
    NSEvent *event = [NSEvent mouseEventWithType:type location:point modifierFlags:0
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
        context:nil eventNumber:1 clickCount:1 pressure:type == NSEventTypeLeftMouseDown ? 1 : 0];
    NSView *target = [page hitTest:[page convertPoint:point fromView:nil]];
    if (type == NSEventTypeLeftMouseDown) [target mouseDown:event];
    else [target mouseUp:event];
}

static void clickGate(BOOL open, dispatch_block_t done) {
    NSString *locate = @"(() => { const r = document.createRange();"
        "r.selectNodeContents(document.getElementById('hold')); const b = r.getBoundingClientRect();"
        "return [b.x + b.width/2, b.y + b.height/2, window.stateReads]; })()";
    [page evaluateJavaScript:locate completionHandler:^(NSArray *values, NSError *error) {
        if (error || values.count != 3) { NSLog(@"Cannot locate Gate label: %@", error); exit(1); }
        CGFloat y = [values[1] doubleValue];
        NSPoint local = NSMakePoint([values[0] doubleValue], page.isFlipped ? y : NSHeight(page.bounds) - y);
        NSPoint point = [page convertPoint:local toView:nil];
        mouse(point, NSEventTypeLeftMouseDown);
        NSString *polled = [NSString stringWithFormat:@"window.stateReads >= %ld", [values[2] integerValue] + 3];
        waitFor(polled, ^{
            mouse(point, NSEventTypeLeftMouseUp);
            NSString *returned = [NSString stringWithFormat:
                @"document.getElementById('hold').getAttribute('aria-pressed') === '%@' && "
                 "[...document.querySelectorAll('#returns dt')].some(t => t.textContent === 'Held' && "
                 "t.nextElementSibling.textContent === '%@')",
                open ? @"true" : @"false", open ? @"开启" : @"关闭"];
            waitFor(returned, done);
        });
    }];
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 2) return 2;
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        NSString *counter = @"window.stateReads = 0; const originalFetch = window.fetch.bind(window);"
            "window.fetch = async (...args) => { const response = await originalFetch(...args);"
            "if (args[0] === 'state') window.stateReads++; return response; };";
        [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:counter
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
        NSRect frame = NSMakeRect(0, 0, 800, 680);
        page = [[WKWebView alloc] initWithFrame:frame configuration:config];
        window = [[NSWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskTitled
                                               backing:NSBackingStoreBuffered defer:NO];
        window.title = @"PNDS Gate 回环测试";
        window.contentView = page;
        [NSApp finishLaunching];
        [NSApp activateIgnoringOtherApps:YES];
        [window center];
        [window makeKeyAndOrderFront:nil];
        [window makeFirstResponder:page];
        NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:argv[1]]];
        [page loadRequest:[NSURLRequest requestWithURL:url]];
        waitFor(@"document.getElementById('hold')?.disabled === false", ^{
            clickGate(YES, ^{ clickGate(NO, ^{
                puts("PASS: native WebKit clicks across polls opened and closed the Rack Gate.");
                exit(0);
            }); });
        });
        after(12, ^{ fputs("Timed out waiting for native Gate click and Rack Held return.\n", stderr); exit(1); });
        [NSApp run];
    }
    return 0;
}
