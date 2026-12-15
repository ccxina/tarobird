// No pixel readback. Pin the CVPixelBuffer, not just its IOSurface: the
// producer must not recycle it while another process is reading the frame.
#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreVideo/CoreVideo.h>
#import <unistd.h>
#ifdef SCREEN_LAB
#import <AppKit/AppKit.h>
#endif

typedef void (*Publish)(const void *, uintptr_t, uintptr_t, uint64_t);
typedef void (*Done)(const void *);

API_AVAILABLE(macos(13.0))
@interface TaroBirdScreenSource : NSObject <SCStreamOutput, SCStreamDelegate>
@property (nonatomic) const void *context;
@property (nonatomic) Publish publish;
@property (nonatomic) Done done;
@property (nonatomic) SCStream *stream;
@property (nonatomic) BOOL stopped;
@property (nonatomic) uint32_t width, height;
@end

@implementation TaroBirdScreenSource
- (void)dealloc { self.done(self.context); }

- (void)failed {
    @synchronized(self) {
        if (!self.stopped) self.publish(self.context, 0, 0, 0);
    }
}

- (void)stop {
    SCStream *stream;
    @synchronized(self) {
        self.stopped = YES;
        stream = self.stream;
        self.stream = nil;
    }
    [stream stopCaptureWithCompletionHandler:nil];
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error { [self failed]; }

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
    NSArray *info = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSNumber *status = info.firstObject[SCStreamFrameInfoStatus];
    if (!status) return;
    if (status.intValue == SCFrameStatusIdle) return;
#ifdef SCREEN_LAB
    // A test window can be briefly suspended when first ordered.
    if (status.intValue == SCFrameStatusSuspended) return;
#endif
    if (status.intValue != SCFrameStatusComplete && status.intValue != SCFrameStatusStarted) {
        [self failed]; return;
    }
    if (status.intValue == SCFrameStatusStarted && !CMSampleBufferGetImageBuffer(sample)) return;
    CVPixelBufferRef buffer = CMSampleBufferGetImageBuffer(sample);
    IOSurfaceRef surface = buffer ? CVPixelBufferGetIOSurface(buffer) : NULL;
    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sample);
    if (!surface || CVPixelBufferGetWidth(buffer) != self.width || CVPixelBufferGetHeight(buffer) != self.height ||
        CVPixelBufferGetPixelFormatType(buffer) != kCVPixelFormatType_32BGRA || !CMTIME_IS_NUMERIC(pts)) {
        [self failed]; return;
    }
    @synchronized(self) {
        if (!self.stopped) {
            self.publish(self.context, (uintptr_t)CVPixelBufferRetain(buffer), (uintptr_t)surface,
                         CMTimeConvertScale(pts, 1000000, kCMTimeRoundingMethod_Default).value);
        }
    }
}

- (void)begin:(SCContentFilter *)filter fps:(uint32_t)fps {
    if (!filter) { [self failed]; return; }
    SCStreamConfiguration *config = [SCStreamConfiguration new];
    config.width = self.width;
    config.height = self.height;
    // Leave a little room around nominal refresh timestamps. At an
    // exact 1/60 interval SCK skipped slightly early 60 Hz samples.
    // TCP and RTC enforce the negotiated output ceiling independently.
    config.minimumFrameInterval = CMTimeMake(1, fps + 4);
    config.queueDepth = 5;
    config.pixelFormat = kCVPixelFormatType_32BGRA;
    config.colorSpaceName = kCGColorSpaceSRGB;
    config.capturesAudio = NO;
    config.showsCursor = YES;
    if (@available(macOS 14.0, *)) config.captureResolution = SCCaptureResolutionBest;
#ifdef SCREEN_LAB
    config.showsCursor = NO;
    if (@available(macOS 14.0, *)) config.ignoreShadowsSingleWindow = YES;
#endif
    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
    dispatch_queue_t queue = dispatch_queue_create("TaroBird.screen.samples", DISPATCH_QUEUE_SERIAL);
    if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:nil]) {
        [self failed]; return;
    }
    @synchronized(self) {
        if (self.stopped) return;
        self.stream = stream;
        [stream startCaptureWithCompletionHandler:^(NSError *error) {
            if (error) [self failed];
        }];
    }
}
@end

uintptr_t tb_surface_start(uint32_t display, uint32_t window, uint32_t width, uint32_t height,
                           uint32_t fps, const void *context, Publish publish, Done done) {
    if (@available(macOS 13.0, *)) {
#ifdef SCREEN_LAB
        if (@available(macOS 14.4, *)) { if (!window) return 0; } else return 0;
        NSWindow *owned = [NSApp windowWithWindowNumber:window];
        if (!owned) return 0;
        owned.ignoresMouseEvents = YES;
        owned.level = CGWindowLevelForKey(kCGDesktopWindowLevelKey) - 1;
        [owned orderBack:nil];
#else
        if (!display || window || !CGPreflightScreenCaptureAccess()) return 0;
#endif
        TaroBirdScreenSource *source = [TaroBirdScreenSource new];
        source.context = context;
        source.publish = publish;
        source.done = done;
        source.width = width;
        source.height = height;
        void (^ready)(SCShareableContent *, NSError *) = ^(SCShareableContent *content, NSError *error) {
            SCContentFilter *filter = nil;
#ifdef SCREEN_LAB
            for (SCWindow *candidate in content.windows) {
                if (candidate.windowID == window && candidate.owningApplication.processID == getpid()) {
                    filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:candidate];
                    break;
                }
            }
#else
            for (SCDisplay *candidate in content.displays) {
                if (candidate.displayID == display) {
                    filter = [[SCContentFilter alloc] initWithDisplay:candidate excludingWindows:@[]];
                    break;
                }
            }
#endif
            [source begin:filter fps:fps];
        };
#ifdef SCREEN_LAB
        if (@available(macOS 14.4, *)) [SCShareableContent getCurrentProcessShareableContentWithCompletionHandler:ready];
#else
        [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES completionHandler:ready];
#endif
        return (uintptr_t)(__bridge_retained void *)source;
    }
    return 0;
}

void tb_surface_stop(uintptr_t handle) {
    if (@available(macOS 13.0, *)) {
        TaroBirdScreenSource *source = (__bridge_transfer TaroBirdScreenSource *)(void *)handle;
        [source stop];
    }
}
