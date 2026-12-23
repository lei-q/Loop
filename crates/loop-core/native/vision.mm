// Apple Vision runs its bundled text model locally. No image or result leaves this call.
#import <Vision/Vision.h>
#include <algorithm>
#include <cmath>

using Emit = void (*)(void *, const char *, int, int, int, int);

extern "C" bool loop_recognize(const uint8_t *pixels, uint32_t width, uint32_t height,
                               void *context, Emit emit) {
    if (!width || !height || !pixels || !context || !emit) return false;
    if (@available(macOS 11.0, *)) {
        @autoreleasepool {
            CGColorSpaceRef gray = CGColorSpaceCreateDeviceGray();
            CGDataProviderRef data = CGDataProviderCreateWithData(nullptr, pixels, size_t(width) * height, nullptr);
            CGImageRef frame = CGImageCreate(width, height, 8, 8, width, gray, kCGImageAlphaNone,
                                             data, nullptr, false, kCGRenderingIntentDefault);
            CGDataProviderRelease(data);
            CGColorSpaceRelease(gray);
            if (!frame) return false;
            VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:frame options:@{}];
            CGImageRelease(frame);
            VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
            request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
            request.recognitionLanguages = @[@"zh-Hans", @"en-US"];
            request.usesLanguageCorrection = NO;
            if (![handler performRequests:@[request] error:nil]) return false;
            for (VNRecognizedTextObservation *line in request.results) {
                VNRecognizedText *candidate = [line topCandidates:1].firstObject;
                if (!candidate.string.length || candidate.confidence < 0.5) continue;
                CGRect box = VNImageRectForNormalizedRect(line.boundingBox, width, height);
                int left = std::max(0, int(std::floor(CGRectGetMinX(box))));
                int right = std::min(int(width), int(std::ceil(CGRectGetMaxX(box))));
                int top = std::max(0, int(std::floor(height - CGRectGetMaxY(box))));
                int bottom = std::min(int(height), int(std::ceil(height - CGRectGetMinY(box))));
                if (left < right && top < bottom) emit(context, candidate.string.UTF8String, left, top, right, bottom);
            }
            return true;
        }
    }
    return false;
}
