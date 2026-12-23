// A non-interactive Core Animation surface above the WebView. The WebView
// continues to receive pointer/keyboard input. Compressed frames never enter JS.
#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <Metal/Metal.h>
#import <VideoToolbox/VideoToolbox.h>

@interface LoopSurface : NSView
@property(strong) AVSampleBufferDisplayLayer *video;
@end
@implementation LoopSurface
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (void)layout {
    [super layout];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.video.frame = self.bounds;
    [CATransaction commit];
}
@end

// The retained handle belongs to one Rust subscription. Only the main queue
// changes the view hierarchy. A single producer submits samples in decode order.
@interface LoopMirror : NSObject
@property(strong) LoopSurface *surface;
@property(assign) CMVideoFormatDescriptionRef format;
@property(assign) VTDecompressionSessionRef decoder;
@property(strong) AVSampleBufferDisplayLayer *display;
@end
@implementation LoopMirror
- (void)dealloc {
    if (_decoder) {
        VTDecompressionSessionInvalidate(_decoder);
        CFRelease(_decoder);
    }
    if (_format) CFRelease(_format);
}
@end

extern "C" void *loop_surface_new(void *raw) {
    if (@available(macOS 14.0, *)) {} else { return nullptr; }
    if (![NSThread isMainThread] || !MTLCreateSystemDefaultDevice() ||
        !VTIsHardwareDecodeSupported(kCMVideoCodecType_H264)) return nullptr;
    NSView *web = (__bridge NSView *)raw;
    if (!web) return nullptr;
    LoopMirror *mirror = [LoopMirror new];
    LoopSurface *view = [[LoopSurface alloc] initWithFrame:NSZeroRect];
    view.wantsLayer = YES;
    view.video = [AVSampleBufferDisplayLayer layer];
    view.video.videoGravity = AVLayerVideoGravityResizeAspect;
    [view.layer addSublayer:view.video];
    [web addSubview:view];
    mirror.surface = view;
    mirror.display = view.video;
    return (__bridge_retained void *)mirror;
}

extern "C" void loop_surface_frame(void *raw, double x, double y, double width, double height,
                                   double viewportWidth, double viewportHeight) {
    LoopMirror *mirror = (__bridge LoopMirror *)raw;
    dispatch_async(dispatch_get_main_queue(), ^{
        LoopSurface *view = mirror.surface;
        NSView *parent = view.superview;
        if (!parent || viewportWidth <= 0 || viewportHeight <= 0) return;
        const double sx = parent.bounds.size.width / viewportWidth;
        const double sy = parent.bounds.size.height / viewportHeight;
        double top = parent.isFlipped ? y : viewportHeight - y - height;
        view.frame = NSMakeRect(x * sx, top * sy, width * sx, height * sy);
        view.needsLayout = YES;
    });
}

extern "C" void loop_surface_drop(void *raw) {
    LoopMirror *mirror = (__bridge_transfer LoopMirror *)raw;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (@available(macOS 14.0, *)) [mirror.display.sampleBufferRenderer flush];
        [mirror.surface removeFromSuperview];
    });
}

extern "C" bool loop_surface_config(void *raw, const uint8_t *sps, size_t spsLen,
                                    const uint8_t *pps, size_t ppsLen) {
    @autoreleasepool {
        LoopMirror *mirror = (__bridge LoopMirror *)raw;
        const uint8_t *sets[] = {sps, pps};
        const size_t sizes[] = {spsLen, ppsLen};
        CMVideoFormatDescriptionRef format = nullptr;
        if (CMVideoFormatDescriptionCreateFromH264ParameterSets(kCFAllocatorDefault, 2,
                sets, sizes, 4, &format) != noErr) return false;
        VTDecompressionSessionRef decoder = nullptr;
        NSDictionary *spec = @{(__bridge NSString *)kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: @YES};
        NSDictionary *attrs = @{(__bridge NSString *)kCVPixelBufferMetalCompatibilityKey: @YES,
                                (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{}};
        OSStatus status = VTDecompressionSessionCreate(nullptr, format,
            (__bridge CFDictionaryRef)spec, (__bridge CFDictionaryRef)attrs, nullptr, &decoder);
        if (status != noErr) { CFRelease(format); return false; }
        if (mirror.decoder) {
            VTDecompressionSessionInvalidate(mirror.decoder);
            CFRelease(mirror.decoder);
        }
        mirror.decoder = decoder;
        if (mirror.format) CFRelease(mirror.format);
        mirror.format = format;
        if (@available(macOS 14.0, *)) [mirror.display.sampleBufferRenderer flush];
        return true;
    }
}

extern "C" bool loop_surface_push(void *raw, const uint8_t *bytes, size_t size, int64_t pts) {
    @autoreleasepool {
        LoopMirror *mirror = (__bridge LoopMirror *)raw;
        if (@available(macOS 14.0, *)) {
            AVSampleBufferVideoRenderer *layer = mirror.display.sampleBufferRenderer;
            if (!mirror.format || layer.status == AVQueuedSampleBufferRenderingStatusFailed ||
                !layer.readyForMoreMediaData || !size) return false;
            CMBlockBufferRef block = nullptr;
            if (CMBlockBufferCreateWithMemoryBlock(kCFAllocatorDefault, nullptr, size,
                kCFAllocatorDefault, nullptr, 0, size, 0, &block) != noErr) return false;
            CMSampleBufferRef sample = nullptr;
            CMSampleTimingInfo timing = {kCMTimeInvalid, CMTimeMake(pts, 1000000), kCMTimeInvalid};
            OSStatus status = CMBlockBufferReplaceDataBytes(bytes, block, 0, size);
            if (status == noErr) status = CMSampleBufferCreateReady(kCFAllocatorDefault, block,
                mirror.format, 1, 1, &timing, 1, &size, &sample);
            CFRelease(block);
            if (status != noErr) return false;
            // Synchronous low-latency decode keeps exactly one output sample in flight.
            // The IOSurface goes directly from the hardware decoder to Core Animation.
            __block bool rendered = false;
            status = VTDecompressionSessionDecodeFrameWithOutputHandler(mirror.decoder, sample,
                kVTDecodeFrame_1xRealTimePlayback, nullptr,
                ^(OSStatus error, VTDecodeInfoFlags, CVImageBufferRef image, CMTime presentation, CMTime) {
                    if (error != noErr || !image) return;
                    CMVideoFormatDescriptionRef decoded = nullptr;
                    if (CMVideoFormatDescriptionCreateForImageBuffer(nullptr, image, &decoded) != noErr) return;
                    CMSampleTimingInfo time = {kCMTimeInvalid, presentation, kCMTimeInvalid};
                    CMSampleBufferRef output = nullptr;
                    OSStatus created = CMSampleBufferCreateReadyWithImageBuffer(nullptr, image, decoded, &time, &output);
                    CFRelease(decoded);
                    if (created != noErr) return;
                    CFArrayRef attrs = CMSampleBufferGetSampleAttachmentsArray(output, true);
                    auto dict = (CFMutableDictionaryRef)CFArrayGetValueAtIndex(attrs, 0);
                    CFDictionarySetValue(dict, kCMSampleAttachmentKey_DisplayImmediately, kCFBooleanTrue);
                    [layer enqueueSampleBuffer:output];
                    rendered = layer.status != AVQueuedSampleBufferRenderingStatusFailed;
                    CFRelease(output);
                });
            CFRelease(sample);
            return status == noErr && rendered;
        }
        return false;
    }
}
