// Compile and run with a single Annex B key frame as described in doc/ARCHITECTURE.md.
#import "../src-tauri/native/mirror.mm"
#include <fstream>
#include <vector>

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    std::ifstream file(argv[1], std::ios::binary);
    std::vector<uint8_t> data((std::istreambuf_iterator<char>(file)), {});
    std::vector<size_t> starts;
    for (size_t i = 0; i + 3 < data.size(); ++i) {
        if (!data[i] && !data[i+1] && data[i+2] == 1) starts.push_back(i+3);
    }
    std::vector<uint8_t> sps, pps, avcc;
    for (size_t i = 0; i < starts.size(); i++) {
        auto start = starts[i];
        auto end = i + 1 < starts.size() ? starts[i+1] - 3 : data.size();
        while (end > start && !data[end-1]) --end;
        if (end <= start) return 1;
        auto kind = data[start] & 31;
        if (kind == 7) sps.assign(data.begin()+start, data.begin()+end);
        else if (kind == 8) pps.assign(data.begin()+start, data.begin()+end);
        else {
            for (int j = 3; j >= 0; j--) avcc.push_back((end-start) >> (8*j));
            avcc.insert(avcc.end(), data.begin()+start, data.begin()+end);
        }
    }
    if (sps.empty() || pps.empty() || avcc.empty()) return 1;
    @autoreleasepool {
        [NSApplication sharedApplication];
        auto view = [[NSView alloc] initWithFrame:NSMakeRect(0,0,640,480)];
        auto window = [[NSWindow alloc] initWithContentRect:NSMakeRect(-3000,-3000,640,480)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        window.contentView = view;
        [window orderFront:nil];
        void *handle = loop_surface_new((__bridge void *)view);
        if (!handle) return 2;
        loop_surface_frame(handle, 0, 0, 320, 240, 640, 480);
        if (!loop_surface_config(handle, sps.data(), sps.size(), pps.data(), pps.size())) return 3;
        if (!loop_surface_push(handle, avcc.data(), avcc.size(), 0)) return 4;
        LoopMirror *mirror = (__bridge LoopMirror *)handle;
        for (int i = 0; i < 100; ++i) {
            [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
            if (mirror.surface.video.readyForDisplay && mirror.surface.frame.size.width == 320 &&
                mirror.surface.frame.size.height == 240) {
                puts("VideoToolbox hardware decode and 320x240 native layer ready");
                loop_surface_drop(handle);
                return 0;
            }
        }
        loop_surface_drop(handle);
        return 5;
    }
}
