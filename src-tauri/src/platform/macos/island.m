#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreText/CoreText.h>
#import <ImageIO/ImageIO.h>
#import <QuartzCore/QuartzCore.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#import <math.h>
#import <stdint.h>

// WindowServer normally displays only the foreground application's cursor.
// Weak-imported optional symbols mirror context/menu_cursor.m so hovering buttons
// in the passive Dynamic Island displays a crisp pointing-hand cursor without stealing focus.
extern int CGSMainConnectionID(void) __attribute__((weak_import));
extern CGError CGSCopyConnectionProperty(int, int, CFStringRef, CFTypeRef *) __attribute__((weak_import));
extern CGError CGSSetConnectionProperty(int, int, CFStringRef, CFTypeRef) __attribute__((weak_import));

typedef void (*KeylineIslandHoverCallback)(int inside);
typedef void (*KeylineIslandPointerCallback)(int inside, double local_x, double local_y);
typedef void (*KeylineIslandOutsideClickCallback)(void);
typedef void (*KeylineIslandClickExpandCallback)(void);
typedef void (*KeylineIslandHoverExpandCallback)(void);
typedef void (*KeylineIslandScreenChangedCallback)(int follow_cursor);

static NSColor *keylineToneColor(int tone) {
    switch (tone) {
        case 1: // ok
            return [NSColor colorWithSRGBRed:48.0 / 255.0 green:209.0 / 255.0 blue:88.0 / 255.0 alpha:1.0];
        case 2: // accent
            return [NSColor colorWithSRGBRed:10.0 / 255.0 green:132.0 / 255.0 blue:255.0 / 255.0 alpha:1.0];
        case 3: // warn
            return [NSColor colorWithSRGBRed:255.0 / 255.0 green:159.0 / 255.0 blue:10.0 / 255.0 alpha:1.0];
        case 4: // danger
            return [NSColor colorWithSRGBRed:255.0 / 255.0 green:69.0 / 255.0 blue:58.0 / 255.0 alpha:1.0];
        default: // neutral
            return [NSColor colorWithSRGBRed:156.0 / 255.0 green:163.0 / 255.0 blue:175.0 / 255.0 alpha:1.0];
    }
}

static NSColor *keylineToneTextColor(int tone) {
    switch (tone) {
        case 1:
            return [NSColor colorWithSRGBRed:48.0 / 255.0 green:209.0 / 255.0 blue:88.0 / 255.0 alpha:1.0];
        case 2:
            return [NSColor colorWithSRGBRed:100.0 / 255.0 green:210.0 / 255.0 blue:255.0 / 255.0 alpha:1.0];
        case 3:
            return [NSColor colorWithSRGBRed:255.0 / 255.0 green:214.0 / 255.0 blue:10.0 / 255.0 alpha:1.0];
        case 4:
            return [NSColor colorWithSRGBRed:255.0 / 255.0 green:105.0 / 255.0 blue:97.0 / 255.0 alpha:1.0];
        default:
            return [NSColor colorWithSRGBRed:245.0 / 255.0 green:247.0 / 255.0 blue:250.0 / 255.0 alpha:0.92];
    }
}

// Single closed 9-segment Bezier topology (M, C, L, C, L, C, L, C, Z) in standard bottom-left
// AppKit/CoreAnimation coordinates (topY = stageH, botY = stageH - bodyH).
// Identical topology across collapsed / peek / expanded guarantees locked 120Hz GPU interpolation
// in WindowServer with zero hairline seams between ears and body.
static CGPathRef keylineCreateIslandPath(
    double stageW,
    double stageH,
    double bodyW,
    double bodyH,
    double earR,
    double botR
) {
    double effBodyW = MAX(40.0, MIN(bodyW, stageW - 8.0));
    double effBodyH = MAX(18.0, MIN(bodyH, stageH));
    double maxEarByWidth = MAX(4.0, (stageW - effBodyW) * 0.5);
    double effEar = MAX(4.0, MIN(earR, MIN(effBodyH * 0.55, maxEarByWidth)));
    double effBotR = MAX(4.0, MIN(botR, MIN(effBodyH - effEar, effBodyW * 0.45)));

    double cx = stageW * 0.5;
    double leftX = cx - effBodyW * 0.5;
    double rightX = cx + effBodyW * 0.5;
    double topY = stageH;
    double botY = stageH - effBodyH;
    const double k = 0.5522847498;

    CGMutablePathRef path = CGPathCreateMutable();
    // 1. Top-left outer ear tip (flush with top bezel)
    CGPathMoveToPoint(path, NULL, leftX - effEar, topY);
    // 2. Concave outward-flaring left ear
    CGPathAddCurveToPoint(
        path, NULL,
        leftX - effEar + effEar * k, topY,
        leftX, topY - effEar + effEar * k,
        leftX, topY - effEar
    );
    // 3. Left vertical wall
    CGPathAddLineToPoint(path, NULL, leftX, botY + effBotR);
    // 4. Bottom-left rounded corner
    CGPathAddCurveToPoint(
        path, NULL,
        leftX, botY + effBotR - effBotR * k,
        leftX + effBotR - effBotR * k, botY,
        leftX + effBotR, botY
    );
    // 5. Bottom horizontal edge
    CGPathAddLineToPoint(path, NULL, rightX - effBotR, botY);
    // 6. Bottom-right rounded corner
    CGPathAddCurveToPoint(
        path, NULL,
        rightX - effBotR + effBotR * k, botY,
        rightX, botY + effBotR - effBotR * k,
        rightX, botY + effBotR
    );
    // 7. Right vertical wall
    CGPathAddLineToPoint(path, NULL, rightX, topY - effEar);
    // 8. Concave outward-flaring right ear
    CGPathAddCurveToPoint(
        path, NULL,
        rightX, topY - effEar + effEar * k,
        rightX + effEar - effEar * k, topY,
        rightX + effEar, topY
    );
    // 9. Top bezel closure
    CGPathCloseSubpath(path);
    return path;
}

static CTLineRef keylineCreateFittedPillLine(
    NSString *text,
    NSFont *font,
    NSColor *color,
    double maxW,
    double *outWidth
) {
    if (outWidth) *outWidth = 0.0;
    if (!text || text.length == 0 || !font || !color || maxW <= 1.0) {
        return NULL;
    }
    NSDictionary *attrs = @{
        (__bridge NSString *)kCTFontAttributeName: font,
        (__bridge NSString *)kCTForegroundColorAttributeName: (__bridge id)color.CGColor,
    };
    NSAttributedString *attrStr = [[NSAttributedString alloc] initWithString:text attributes:attrs];
    CTLineRef rawLine = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)attrStr);
    if (!rawLine) {
        return NULL;
    }
    double width = CTLineGetTypographicBounds(rawLine, NULL, NULL, NULL);
    CTLineRef finalLine = rawLine;
    if (width > maxW + 0.5) {
        NSAttributedString *ellAttr = [[NSAttributedString alloc] initWithString:@"…" attributes:attrs];
        CTLineRef ellLine = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)ellAttr);
        CTLineRef truncated = ellLine
            ? CTLineCreateTruncatedLine(rawLine, maxW, kCTLineTruncationEnd, ellLine)
            : NULL;
        if (ellLine) CFRelease(ellLine);
        if (truncated) {
            CFRelease(rawLine);
            finalLine = truncated;
            width = CTLineGetTypographicBounds(finalLine, NULL, NULL, NULL);
        } else {
            CFRelease(rawLine);
            return NULL;
        }
    }
    if (outWidth) *outWidth = width;
    return finalLine;
}

static double keylinePillOpticalBaselineY(CGContextRef ctx, double cy, NSFont *refFont) {
    CGSize unitDev = CGContextConvertSizeToDeviceSpace(ctx, CGSizeMake(1.0, 1.0));
    double scale = fabs(unitDev.width);
    if (scale < 1.0) scale = 2.0;
    double capH = (refFont && refFont.capHeight > 1.0) ? refFont.capHeight : 7.75;
    return round((cy + capH * 0.5) * scale) / scale;
}

static void keylineDrawPillLine(
    CGContextRef ctx,
    CTLineRef line,
    double x,
    double baselineY,
    double clipWidth,
    double viewHeight
) {
    if (!ctx || !line) return;
    CGContextSaveGState(ctx);
    if (clipWidth > 0.0 && viewHeight > 0.0) {
        CGContextClipToRect(ctx, CGRectMake(x - 1.0, 0.0, clipWidth + 2.0, viewHeight));
    }
    CGContextSetAllowsAntialiasing(ctx, true);
    CGContextSetShouldAntialias(ctx, true);
    CGContextSetShouldSmoothFonts(ctx, false);
    // Flipped NSView context already has Y pointing down; invert text matrix Y so
    // CoreText glyphs render upright with the typographic baseline anchored at baselineY.
    CGContextSetTextMatrix(ctx, CGAffineTransformMakeScale(1.0, -1.0));
    CGContextSetTextPosition(ctx, x, baselineY);
    CTLineDraw(line, ctx);
    CGContextRestoreGState(ctx);
}

static CGImageRef keylineCreateCGImageFromPNGBytes(const uint8_t *bytes, size_t len) {
    if (!bytes || len == 0 || len > 262144) return NULL;
    CFDataRef data = CFDataCreate(kCFAllocatorDefault, bytes, (CFIndex)len);
    if (!data) return NULL;
    CGImageSourceRef source = CGImageSourceCreateWithData(data, NULL);
    CFRelease(data);
    if (!source) return NULL;
    CGImageRef image = CGImageSourceCreateImageAtIndex(source, 0, NULL);
    CFRelease(source);
    return image;
}

static NSMutableDictionary<NSString *, id> *gPillIconCache = nil;

static CGImageRef keylineResolveCachedPillIcon(
    NSString *iconKey,
    const uint8_t *pngBytes,
    size_t pngLen
) {
    if (!iconKey || iconKey.length == 0) return NULL;
    if (!gPillIconCache) {
        gPillIconCache = [NSMutableDictionary dictionary];
    }
    id cached = gPillIconCache[iconKey];
    if (cached) {
        return (__bridge CGImageRef)cached;
    }
    if (!pngBytes || pngLen == 0) return NULL;
    CGImageRef decoded = keylineCreateCGImageFromPNGBytes(pngBytes, pngLen);
    if (!decoded) return NULL;
    if (gPillIconCache.count >= 48) {
        [gPillIconCache removeAllObjects];
    }
    gPillIconCache[iconKey] = (__bridge_transfer id)decoded;
    return (__bridge CGImageRef)gPillIconCache[iconKey];
}

@interface KeylineIslandPillView : NSView
@property (nonatomic, assign) double pillWidth;
@property (nonatomic, assign) double barHeight;
@property (nonatomic, assign) double earRadius;
@property (nonatomic, assign) double notchWidth;
@property (nonatomic, assign) BOOL drawsPillBackground;
@property (nonatomic, assign) int leftTone;
@property (nonatomic, copy) NSString *leftText;
@property (nonatomic, assign) int rightTone;
@property (nonatomic, copy) NSString *rightIconKey;
@property (nonatomic, assign) CGImageRef rightIconImage;
@property (nonatomic, copy) NSString *rightLabel;
@property (nonatomic, copy) NSString *rightText;
@property (nonatomic, assign) double rightPercent;
@end

@implementation KeylineIslandPillView

- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (self) {
        _drawsPillBackground = YES;
        _rightIconImage = NULL;
    }
    return self;
}

- (void)setRightIconImage:(CGImageRef)rightIconImage {
    if (_rightIconImage == rightIconImage) return;
    if (_rightIconImage) {
        CGImageRelease(_rightIconImage);
    }
    _rightIconImage = rightIconImage ? CGImageRetain(rightIconImage) : NULL;
}

- (void)dealloc {
    if (_rightIconImage) {
        CGImageRelease(_rightIconImage);
        _rightIconImage = NULL;
    }
}

- (BOOL)isFlipped {
    return YES;
}

- (BOOL)isOpaque {
    return NO;
}

- (NSView *)hitTest:(NSPoint)point {
    (void)point;
    return nil;
}

- (void)drawRect:(NSRect)dirtyRect {
    (void)dirtyRect;
    CGContextRef ctx = [[NSGraphicsContext currentContext] CGContext];
    if (!ctx) return;

    CGContextClearRect(ctx, self.bounds);
    double w = self.bounds.size.width;
    double h = self.bounds.size.height;
    if (w < 20.0 || h < 12.0) return;

    double earR = MAX(6.0, MIN(self.earRadius > 0.5 ? self.earRadius : 10.0, h * 0.55));
    double bodyX = earR;
    double bodyW = MAX(40.0, w - earR * 2.0);
    double cornerR = MAX(4.0, MIN(13.0, MIN(h - earR, bodyW * 0.25)));

    if (self.drawsPillBackground) {
        // Draw exact same unified Bezier silhouette as the CoreAnimation morph shell
        // (flipping Y inside this flipped NSView context for 0.000px geometric identity).
        CGContextSaveGState(ctx);
        CGContextTranslateCTM(ctx, 0.0, h);
        CGContextScaleCTM(ctx, 1.0, -1.0);
        CGPathRef pillPath = keylineCreateIslandPath(w, h, bodyW, h, earR, cornerR);
        CGContextSetRGBFillColor(ctx, 0.0, 0.0, 0.0, 1.0);
        CGContextAddPath(ctx, pillPath);
        CGContextFillPath(ctx);
        CGPathRelease(pillPath);
        CGContextRestoreGState(ctx);
    }

    double cy = h * 0.5;
    BOOL hasNotch = self.notchWidth > 1.0;
    double leftAvailW = hasNotch
        ? MAX(36.0, (bodyW - self.notchWidth) * 0.5 - 16.0)
        : MAX(44.0, bodyW * 0.46 - 12.0);

    NSFont *leftFont = [NSFont systemFontOfSize:11.0 weight:NSFontWeightMedium];
    NSFont *rightFont = [NSFont monospacedDigitSystemFontOfSize:11.0 weight:NSFontWeightMedium];
    NSFont *labelFont = [NSFont systemFontOfSize:11.0 weight:NSFontWeightMedium];
    double baselineY = keylinePillOpticalBaselineY(ctx, cy, leftFont);

    // Left wing: glowing status dot + label
    NSColor *dotColor = keylineToneColor(self.leftTone);
    double dotCx = bodyX + 15.5;
    CGContextSaveGState(ctx);
    CGContextSetFillColorWithColor(ctx, [dotColor colorWithAlphaComponent:0.26].CGColor);
    CGContextFillEllipseInRect(ctx, CGRectMake(dotCx - 5.5, cy - 5.5, 11.0, 11.0));
    CGContextSetFillColorWithColor(ctx, dotColor.CGColor);
    CGContextFillEllipseInRect(ctx, CGRectMake(dotCx - 3.2, cy - 3.2, 6.4, 6.4));
    CGContextRestoreGState(ctx);

    double leftEndX = dotCx + 5.5;
    if (self.leftText.length > 0) {
        BOOL isIdleBrand = (self.leftTone == 1 && [self.leftText isEqualToString:@"Keyline"]);
        NSColor *leftColor = isIdleBrand ? keylineToneTextColor(0) : keylineToneTextColor(self.leftTone);
        double maxTextW = MAX(24.0, leftAvailW - 14.0);
        double drawLeftW = 0.0;
        CTLineRef leftLine = keylineCreateFittedPillLine(self.leftText, leftFont, leftColor, maxTextW, &drawLeftW);
        if (leftLine) {
            double textX = dotCx + 7.5;
            keylineDrawPillLine(ctx, leftLine, textX, baselineY, maxTextW, h);
            CFRelease(leftLine);
            leftEndX = textX + drawLeftW;
        }
    }

    // Right wing: Scheme B (Engine Icon + 12pt Mini Ring + Tabular %) when icon is present,
    // falling back to [12pt Mini Ring + rightLabel + rightText] when no icon is available.
    double rightEdgeX = bodyX + bodyW - 12.0;
    double rightAvailW = hasNotch
        ? MAX(36.0, (bodyW - self.notchWidth) * 0.5 - 16.0)
        : MAX(40.0, rightEdgeX - (leftEndX + 10.0));

    BOOL hasRing = (self.rightPercent >= 0.0);
    BOOL hasIcon = (self.rightIconImage != NULL);
    double ringOuterD = 12.0;
    double ringStrokeW = 1.85;
    double ringR = (ringOuterD - ringStrokeW) * 0.5;
    double iconSize = (h >= 30.0) ? 13.5 : 12.5;
    double elemGap = 4.0;

    double ringReserve = hasRing ? (ringOuterD + elemGap) : 0.0;
    double iconGap = hasRing ? elemGap : (self.rightText.length > 0 ? 4.5 : 0.0);
    double iconReserve = hasIcon ? (iconSize + iconGap) : 0.0;
    BOOL showIcon = hasIcon && (rightAvailW >= iconReserve + ringReserve + 20.0);

    double rightCursor = rightEdgeX;
    double valueW = 0.0;
    if (self.rightText.length > 0) {
        double maxValueW = MAX(20.0, rightAvailW - ringReserve - (showIcon ? iconReserve : 0.0));
        double drawW = 0.0;
        CTLineRef valueLine = keylineCreateFittedPillLine(
            self.rightText,
            rightFont,
            keylineToneTextColor(self.rightTone),
            maxValueW,
            &drawW
        );
        if (valueLine) {
            rightCursor -= drawW;
            valueW = drawW;
            keylineDrawPillLine(ctx, valueLine, rightCursor, baselineY, maxValueW, h);
            CFRelease(valueLine);
        }
    }

    if (showIcon) {
        if (hasRing) {
            double pct = MAX(0.0, MIN(100.0, self.rightPercent));
            double visualPct = pct > 0.0 ? MAX(8.0, pct) : 0.0;
            double gapToVal = valueW > 0.0 ? elemGap : 0.0;
            double ringCx = rightCursor - gapToVal - ringOuterD * 0.5;
            NSColor *ringColor = keylineToneColor(self.rightTone);

            CGContextSaveGState(ctx);
            CGContextSetLineWidth(ctx, ringStrokeW);
            CGContextSetLineCap(ctx, kCGLineCapRound);
            CGContextSetStrokeColorWithColor(ctx, [ringColor colorWithAlphaComponent:0.22].CGColor);
            CGContextAddArc(ctx, ringCx, cy, ringR, 0.0, M_PI * 2.0, false);
            CGContextStrokePath(ctx);

            if (visualPct > 0.0) {
                CGContextSetStrokeColorWithColor(ctx, ringColor.CGColor);
                double startAngle = -M_PI_2;
                double endAngle = startAngle + (M_PI * 2.0 * (visualPct / 100.0));
                CGContextAddArc(ctx, ringCx, cy, ringR, startAngle, endAngle, false);
                CGContextStrokePath(ctx);
            }
            CGContextRestoreGState(ctx);
            rightCursor = ringCx - ringOuterD * 0.5;
        }

        double gapToNext = hasRing ? elemGap : (valueW > 0.0 ? 4.5 : 0.0);
        CGSize unitDev = CGContextConvertSizeToDeviceSpace(ctx, CGSizeMake(1.0, 1.0));
        double scale = fabs(unitDev.width);
        if (scale < 1.0) scale = 2.0;
        double iconX = round((rightCursor - gapToNext - iconSize) * scale) / scale;
        double iconY = round((cy - iconSize * 0.5) * scale) / scale;
        double minIconLeftX = hasNotch
            ? (bodyX + (bodyW + self.notchWidth) * 0.5 + 4.0)
            : (leftEndX + 10.0);

        if (iconX >= minIconLeftX - 0.5) {
            CGContextSaveGState(ctx);
            CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
            // Flipped NSView (Y-down): flip locally around icon rect so CGImage draws upright.
            CGContextTranslateCTM(ctx, iconX, iconY + iconSize);
            CGContextScaleCTM(ctx, 1.0, -1.0);
            CGContextDrawImage(ctx, CGRectMake(0.0, 0.0, iconSize, iconSize), self.rightIconImage);
            CGContextRestoreGState(ctx);
        }
    } else {
        double labelGap = valueW > 0.0 ? 3.5 : 0.0;
        double labelBudget = rightAvailW - valueW - ringReserve - labelGap;
        if (self.rightLabel.length > 0 && labelBudget >= 18.0) {
            NSColor *labelColor = [NSColor colorWithSRGBRed:235.0 / 255.0 green:235.0 / 255.0 blue:245.0 / 255.0 alpha:0.68];
            double drawLW = 0.0;
            CTLineRef labelLine = keylineCreateFittedPillLine(self.rightLabel, labelFont, labelColor, labelBudget, &drawLW);
            if (labelLine) {
                rightCursor -= (labelGap + drawLW);
                keylineDrawPillLine(ctx, labelLine, rightCursor, baselineY, labelBudget, h);
                CFRelease(labelLine);
            }
        }

        if (hasRing) {
            double pct = MAX(0.0, MIN(100.0, self.rightPercent));
            double visualPct = pct > 0.0 ? MAX(8.0, pct) : 0.0;
            double ringCx = rightCursor - 5.0 - ringR;
            NSColor *ringColor = keylineToneColor(self.rightTone);

            CGContextSaveGState(ctx);
            CGContextSetLineWidth(ctx, ringStrokeW);
            CGContextSetLineCap(ctx, kCGLineCapRound);
            CGContextSetStrokeColorWithColor(ctx, [ringColor colorWithAlphaComponent:0.22].CGColor);
            CGContextAddArc(ctx, ringCx, cy, ringR, 0.0, M_PI * 2.0, false);
            CGContextStrokePath(ctx);

            if (visualPct > 0.0) {
                CGContextSetStrokeColorWithColor(ctx, ringColor.CGColor);
                double startAngle = -M_PI_2;
                double endAngle = startAngle + (M_PI * 2.0 * (visualPct / 100.0));
                CGContextAddArc(ctx, ringCx, cy, ringR, startAngle, endAngle, false);
                CGContextStrokePath(ctx);
            }
            CGContextRestoreGState(ctx);
        }
    }
}

@end

@interface KeylineIslandRootView : NSView
@end

@implementation KeylineIslandRootView
- (BOOL)isOpaque { return NO; }
@end

@interface KeylineIslandBackdropView : NSView
@property (nonatomic, strong) CALayer *shadowLayer;
@property (nonatomic, strong) CAGradientLayer *gradientLayer;
@property (nonatomic, strong) CAShapeLayer *fillMaskLayer;
@property (nonatomic, strong) CAShapeLayer *rimLayer;
@property (nonatomic, strong) CALayer *rimClipLayer;
@property (nonatomic, strong) KeylineIslandPillView *pillOverlayView;
@property (nonatomic, weak) CAShapeLayer *webMaskLayer;
@property (nonatomic, assign) double currentBodyW;
@property (nonatomic, assign) double currentBodyH;
@property (nonatomic, assign) double currentEarR;
@property (nonatomic, assign) double currentBotR;
@property (nonatomic, assign) BOOL currentExpandedStyle;
@end

@implementation KeylineIslandBackdropView

- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (self) {
        self.wantsLayer = YES;
        self.layer.backgroundColor = [NSColor clearColor].CGColor;
        self.layer.masksToBounds = NO;

        _shadowLayer = [CALayer layer];
        _shadowLayer.shadowColor = [NSColor blackColor].CGColor;
        _shadowLayer.shadowRadius = 22.0;
        _shadowLayer.shadowOffset = CGSizeMake(0.0, -14.0);
        _shadowLayer.shadowOpacity = 0.0f;
        [self.layer addSublayer:_shadowLayer];

        _gradientLayer = [CAGradientLayer layer];
        _gradientLayer.startPoint = CGPointMake(0.5, 1.0); // Top in bottom-left Y-up
        _gradientLayer.endPoint = CGPointMake(0.5, 0.0);   // Bottom
        _gradientLayer.colors = @[
            (__bridge id)[NSColor colorWithSRGBRed:0.0 green:0.0 blue:0.0 alpha:1.0].CGColor,
            (__bridge id)[NSColor colorWithSRGBRed:0.0 green:0.0 blue:0.0 alpha:1.0].CGColor,
            (__bridge id)[NSColor colorWithSRGBRed:7.0 / 255.0 green:8.0 / 255.0 blue:11.0 / 255.0 alpha:1.0].CGColor,
            (__bridge id)[NSColor colorWithSRGBRed:11.0 / 255.0 green:12.0 / 255.0 blue:16.0 / 255.0 alpha:1.0].CGColor,
        ];
        _gradientLayer.locations = @[@0.0, @0.045, @0.45, @1.0];
        _fillMaskLayer = [CAShapeLayer layer];
        _fillMaskLayer.fillColor = [NSColor whiteColor].CGColor;
        _gradientLayer.mask = _fillMaskLayer;
        [self.layer addSublayer:_gradientLayer];

        _rimLayer = [CAShapeLayer layer];
        _rimLayer.fillColor = nil;
        _rimLayer.strokeColor = [NSColor colorWithWhite:1.0 alpha:0.125].CGColor;
        _rimLayer.lineWidth = 0.75;
        _rimLayer.opacity = 0.0f;
        _rimClipLayer = [CALayer layer];
        _rimClipLayer.backgroundColor = [NSColor whiteColor].CGColor;
        _rimLayer.mask = _rimClipLayer;
        [self.layer addSublayer:_rimLayer];

        _pillOverlayView = [[KeylineIslandPillView alloc] initWithFrame:NSMakeRect(0.0, 0.0, 240.0, 25.0)];
        _pillOverlayView.drawsPillBackground = NO;
        _pillOverlayView.wantsLayer = YES;
        _pillOverlayView.layer.opacity = 1.0f;
        [self addSubview:_pillOverlayView];

        _currentBodyW = 220.0;
        _currentBodyH = 25.0;
        _currentEarR = 10.0;
        _currentBotR = 13.0;
        _currentExpandedStyle = NO;
    }
    return self;
}

- (BOOL)isOpaque {
    return NO;
}

- (NSView *)hitTest:(NSPoint)point {
    (void)point;
    return nil;
}

- (void)syncSublayerFrames {
    CGRect b = self.bounds;
    if (b.size.width < 20.0 || b.size.height < 20.0) return;

    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.shadowLayer.frame = b;
    self.gradientLayer.frame = b;
    self.fillMaskLayer.frame = b;
    self.rimLayer.frame = b;
    // Clip top 2px of rim stroke so the screen bezel top line stays pure seamless black
    self.rimClipLayer.frame = CGRectMake(0.0, 0.0, b.size.width, MAX(0.0, b.size.height - 2.0));
    if (self.webMaskLayer) {
        self.webMaskLayer.frame = b;
    }

    double pillTotalW = MAX(160.0, MIN(self.pillOverlayView.pillWidth + self.pillOverlayView.earRadius * 2.0, b.size.width));
    double pillTotalH = MAX(22.0, MIN(self.pillOverlayView.barHeight, 48.0));
    double pillX = floor((b.size.width - pillTotalW) * 0.5);
    double pillY = b.size.height - pillTotalH;
    self.pillOverlayView.frame = NSMakeRect(pillX, pillY, pillTotalW, pillTotalH);
    [CATransaction commit];
}

- (void)applyStaticPathForCurrentState {
    CGRect b = self.bounds;
    if (b.size.width < 20.0 || b.size.height < 20.0) return;
    CGPathRef path = keylineCreateIslandPath(
        b.size.width, b.size.height,
        self.currentBodyW, self.currentBodyH,
        self.currentEarR, self.currentBotR
    );
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    [self.fillMaskLayer removeAllAnimations];
    [self.rimLayer removeAllAnimations];
    [self.shadowLayer removeAllAnimations];
    if (self.webMaskLayer) [self.webMaskLayer removeAllAnimations];
    [self.pillOverlayView.layer removeAllAnimations];

    self.fillMaskLayer.path = path;
    self.rimLayer.path = path;
    self.shadowLayer.shadowPath = path;
    if (self.webMaskLayer) self.webMaskLayer.path = path;

    self.shadowLayer.shadowOpacity = self.currentExpandedStyle ? 0.56f : 0.0f;
    self.rimLayer.opacity = self.currentExpandedStyle ? 1.0f : 0.0f;
    self.pillOverlayView.layer.opacity = self.currentExpandedStyle ? 0.0f : 1.0f;
    [CATransaction commit];
    CGPathRelease(path);
}

- (void)layout {
    [super layout];
    [self syncSublayerFrames];
    if ([self.fillMaskLayer animationForKey:@"islandMorph"] == nil) {
        [self applyStaticPathForCurrentState];
    }
}

- (void)animateToBodyW:(double)targetW
                 bodyH:(double)targetH
                  earR:(double)earR
                  botR:(double)botR
         expandedStyle:(BOOL)expandedStyle
            isCollapse:(BOOL)isCollapse
              animated:(BOOL)animated
{
    self.currentBodyW = targetW;
    self.currentBodyH = targetH;
    self.currentEarR = earR;
    self.currentBotR = botR;
    self.currentExpandedStyle = expandedStyle;

    [self syncSublayerFrames];
    CGRect b = self.bounds;
    if (b.size.width < 20.0 || b.size.height < 20.0) return;

    if (!animated) {
        [self applyStaticPathForCurrentState];
        return;
    }

    CGPathRef toPath = keylineCreateIslandPath(b.size.width, b.size.height, targetW, targetH, earR, botR);
    CGPathRef fromFillPath = self.fillMaskLayer.presentationLayer
        ? ((CAShapeLayer *)self.fillMaskLayer.presentationLayer).path
        : self.fillMaskLayer.path;
    if (!fromFillPath) fromFillPath = toPath;
    CGPathRetain(fromFillPath);

    CGPathRef fromShadowPath = self.shadowLayer.presentationLayer
        ? ((CALayer *)self.shadowLayer.presentationLayer).shadowPath
        : self.shadowLayer.shadowPath;
    if (!fromShadowPath) fromShadowPath = fromFillPath;
    CGPathRetain(fromShadowPath);

    float fromShadowOp = self.shadowLayer.presentationLayer
        ? ((CALayer *)self.shadowLayer.presentationLayer).shadowOpacity
        : self.shadowLayer.shadowOpacity;
    float toShadowOp = expandedStyle ? 0.56f : 0.0f;

    float fromRimOp = self.rimLayer.presentationLayer
        ? ((CALayer *)self.rimLayer.presentationLayer).opacity
        : self.rimLayer.opacity;
    float toRimOp = expandedStyle ? 1.0f : 0.0f;

    float fromPillOp = self.pillOverlayView.layer.presentationLayer
        ? ((CALayer *)self.pillOverlayView.layer.presentationLayer).opacity
        : self.pillOverlayView.layer.opacity;
    float toPillOp = expandedStyle ? 0.0f : 1.0f;

    // Critically-damped native Apple spring (zeta ~ 0.96 expand, ~ 0.995 collapse):
    // 100% GPU WindowServer thread (60/120Hz ProMotion), zero harsh overshoot pop, zero layout stutter!
    CASpringAnimation *(^makePathSpring)(NSString *, CGPathRef) = ^CASpringAnimation *(NSString *keyPath, CGPathRef fromP) {
        CASpringAnimation *anim = [CASpringAnimation animationWithKeyPath:keyPath];
        anim.mass = 1.0;
        anim.stiffness = isCollapse ? 500.0 : 295.0;
        anim.damping = isCollapse ? 44.5 : 33.2;
        anim.initialVelocity = 0.0;
        anim.fromValue = (__bridge id)fromP;
        anim.toValue = (__bridge id)toPath;
        anim.duration = anim.settlingDuration;
        anim.fillMode = kCAFillModeBoth;
        return anim;
    };

    [CATransaction begin];
    [CATransaction setDisableActions:YES];

    self.fillMaskLayer.path = toPath;
    [self.fillMaskLayer addAnimation:makePathSpring(@"path", fromFillPath) forKey:@"islandMorph"];

    self.rimLayer.path = toPath;
    [self.rimLayer addAnimation:makePathSpring(@"path", fromFillPath) forKey:@"islandMorph"];

    self.shadowLayer.shadowPath = toPath;
    [self.shadowLayer addAnimation:makePathSpring(@"shadowPath", fromShadowPath) forKey:@"islandMorph"];

    if (self.webMaskLayer) {
        self.webMaskLayer.path = toPath;
        [self.webMaskLayer addAnimation:makePathSpring(@"path", fromFillPath) forKey:@"islandMorph"];
    }

    CABasicAnimation *shadowOpAnim = [CABasicAnimation animationWithKeyPath:@"shadowOpacity"];
    shadowOpAnim.fromValue = @(fromShadowOp);
    shadowOpAnim.toValue = @(toShadowOp);
    shadowOpAnim.duration = expandedStyle ? 0.22 : 0.16;
    shadowOpAnim.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
    self.shadowLayer.shadowOpacity = toShadowOp;
    [self.shadowLayer addAnimation:shadowOpAnim forKey:@"shadowOp"];

    CABasicAnimation *rimOpAnim = [CABasicAnimation animationWithKeyPath:@"opacity"];
    rimOpAnim.fromValue = @(fromRimOp);
    rimOpAnim.toValue = @(toRimOp);
    rimOpAnim.duration = expandedStyle ? 0.20 : 0.14;
    rimOpAnim.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
    self.rimLayer.opacity = toRimOp;
    [self.rimLayer addAnimation:rimOpAnim forKey:@"rimOp"];

    CABasicAnimation *pillOpAnim = [CABasicAnimation animationWithKeyPath:@"opacity"];
    pillOpAnim.fromValue = @(fromPillOp);
    pillOpAnim.toValue = @(toPillOp);
    if (expandedStyle) {
        pillOpAnim.duration = 0.08;
        pillOpAnim.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
    } else {
        pillOpAnim.beginTime = CACurrentMediaTime() + 0.14;
        pillOpAnim.duration = 0.14;
        pillOpAnim.fillMode = kCAFillModeBackwards;
        pillOpAnim.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
    }
    self.pillOverlayView.layer.opacity = toPillOp;
    [self.pillOverlayView.layer addAnimation:pillOpAnim forKey:@"pillOp"];

    [CATransaction commit];

    CGPathRelease(fromFillPath);
    CGPathRelease(fromShadowPath);
    CGPathRelease(toPath);
}

@end

// Non-activating NSPanel subclasses are required on macOS so the Dynamic Island
// (both the compact notch pill and the expanded WebView stage) stays visible
// inside native Full-Screen Spaces (NSWindowCollectionBehaviorFullScreenAuxiliary
// is ignored by WindowServer for plain NSWindow instances).
@interface KeylineIslandPillPanel : NSPanel
@end

@implementation KeylineIslandPillPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
- (NSRect)constrainFrameRect:(NSRect)frameRect toScreen:(NSScreen *)screen {
    (void)screen;
    return frameRect;
}
@end

@interface KeylineIslandStagePanel : NSPanel
@end

@implementation KeylineIslandStagePanel
- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)canBecomeMainWindow { return NO; }
- (NSRect)constrainFrameRect:(NSRect)frameRect toScreen:(NSScreen *)screen {
    (void)screen;
    return frameRect;
}
@end

// Global Dynamic Island native state (all access on AppKit main thread)
static __weak NSWindow *gTauriIslandWindow = nil;
static KeylineIslandStagePanel *gStagePanel = nil;
static __weak NSWindow *gIslandWindow = nil;
static KeylineIslandBackdropView *gBackdropView = nil;
static CAShapeLayer *gWebMaskLayer = nil;
static KeylineIslandPillPanel *gPillWindow = nil;
static KeylineIslandPillView *gPillView = nil;

static BOOL gIslandEnabled = NO;
static BOOL gStageActive = NO;
static int gCurMorphMode = 0; // 0 = collapsed, 1 = peek, 2 = expanded
static uint64_t gStageToken = 0;
static uint64_t gHoverTimerToken = 0;
static CFTimeInterval gSuppressHoverUntil = 0.0;

static double gHitX = 0.0;
static double gHitY = 0.0;
static double gHitW = 240.0;
static double gHitH = 25.0;
static double gRequestedStageW = 632.0;
static double gRequestedStageH = 740.0;
static double gRequestedTopOffset = 0.0;
static double gPillWidth = 220.0;
static double gPillBarH = 25.0;
static double gPillEarR = 10.0;
static double gRememberedExpandedW = 520.0;
static double gRememberedExpandedH = 300.0;

static BOOL gFollowCursorDisplay = NO;
static BOOL gHoverToExpand = YES;
static int gHoverDelayMs = 220;
static uint32_t gActiveDisplayId = 0;
static NSRect gActiveScreenFrame = {{0.0, 0.0}, {0.0, 0.0}};
static BOOL gIslandExpanded = NO;
static BOOL gMouseInside = NO;
static BOOL gPointerDownInside = NO;
static BOOL gPointerInteractive = NO;
static BOOL gCursorOverridden = NO;
static BOOL gEnabledBackgroundCursor = NO;
static NSCursor *gPreviousCursor = nil;
static double gLastPointerX = -10000.0;
static double gLastPointerY = -10000.0;
static BOOL gLastPointerInside = NO;
static id gGlobalMouseMonitor = nil;
static id gLocalMouseMonitor = nil;
static id gAppActiveObserver = nil;
static id gAppResignObserver = nil;
static id gScreenParamsObserver = nil;
static id gActiveSpaceObserver = nil;
static id gEnterFullScreenObserver = nil;
static id gExitFullScreenObserver = nil;

static KeylineIslandHoverCallback gHoverCallback = NULL;
static KeylineIslandPointerCallback gPointerCallback = NULL;
static KeylineIslandOutsideClickCallback gOutsideClickCallback = NULL;
static KeylineIslandClickExpandCallback gClickExpandCallback = NULL;
static KeylineIslandHoverExpandCallback gHoverExpandCallback = NULL;
static KeylineIslandScreenChangedCallback gScreenChangedCallback = NULL;

static NSMutableDictionary<NSString *, NSValue *> *gOrigAcceptsFirstMouseMap = nil;
static NSMutableDictionary<NSString *, NSValue *> *gOrigConstrainFrameMap = nil;

static void keylineUpdateIslandHitState(BOOL forceSync);
void keyline_island_morph_stage(void *ns_window_ptr, int mode, double width, double height, double ear_r, double bot_r, int animated);

static NSRect keylineDynamicConstrainFrameRect(id self, SEL _cmd, NSRect frameRect, NSScreen *screen) {
    if (gIslandWindow && self == gIslandWindow) {
        return frameRect;
    }
    NSString *clsName = NSStringFromClass(object_getClass(self));
    NSValue *origVal = gOrigConstrainFrameMap[clsName];
    if (origVal) {
        NSRect (*origFn)(id, SEL, NSRect, NSScreen *) = (NSRect (*)(id, SEL, NSRect, NSScreen *))[origVal pointerValue];
        if (origFn) return origFn(self, _cmd, frameRect, screen);
    }
    Class superCls = class_getSuperclass(object_getClass(self));
    if (superCls) {
        Method superMethod = class_getInstanceMethod(superCls, _cmd);
        if (superMethod) {
            NSRect (*superFn)(id, SEL, NSRect, NSScreen *) = (NSRect (*)(id, SEL, NSRect, NSScreen *))method_getImplementation(superMethod);
            if (superFn && superFn != keylineDynamicConstrainFrameRect) {
                return superFn(self, _cmd, frameRect, screen);
            }
        }
    }
    return frameRect;
}

static void keylineSwizzleConstrainFrameOnWindow(NSWindow *win) {
    if (!win) return;
    Class cls = object_getClass(win);
    if (!cls || cls == [NSObject class]) return;
    if (!gOrigConstrainFrameMap) {
        gOrigConstrainFrameMap = [NSMutableDictionary dictionary];
    }
    NSString *clsName = NSStringFromClass(cls);
    if (!clsName || gOrigConstrainFrameMap[clsName]) return;

    SEL sel = @selector(constrainFrameRect:toScreen:);
    Method existing = class_getInstanceMethod(cls, sel);
    IMP origImp = existing ? method_getImplementation(existing) : NULL;
    if (origImp == (IMP)keylineDynamicConstrainFrameRect) return;

    const char *types = existing ? method_getTypeEncoding(existing) : "{CGRect={CGPoint=dd}{CGSize=dd}}@:{CGRect={CGPoint=dd}{CGSize=dd}}@";
    BOOL added = class_addMethod(cls, sel, (IMP)keylineDynamicConstrainFrameRect, types);
    if (added) {
        gOrigConstrainFrameMap[clsName] = [NSValue valueWithPointer:(void *)origImp];
    } else if (existing) {
        gOrigConstrainFrameMap[clsName] = [NSValue valueWithPointer:(void *)origImp];
        method_setImplementation(existing, (IMP)keylineDynamicConstrainFrameRect);
    }
}

static BOOL keylineDynamicAcceptsFirstMouse(id self, SEL _cmd, NSEvent *event) {
    NSView *view = (NSView *)self;
    if (gIslandWindow && view.window == gIslandWindow) {
        return YES;
    }
    NSString *clsName = NSStringFromClass(object_getClass(self));
    NSValue *origVal = gOrigAcceptsFirstMouseMap[clsName];
    if (origVal) {
        BOOL (*origFn)(id, SEL, NSEvent *) = (BOOL (*)(id, SEL, NSEvent *))[origVal pointerValue];
        if (origFn) return origFn(self, _cmd, event);
    }
    Class superCls = class_getSuperclass(object_getClass(self));
    if (superCls) {
        Method superMethod = class_getInstanceMethod(superCls, _cmd);
        if (superMethod) {
            BOOL (*superFn)(id, SEL, NSEvent *) = (BOOL (*)(id, SEL, NSEvent *))method_getImplementation(superMethod);
            if (superFn && superFn != keylineDynamicAcceptsFirstMouse) {
                return superFn(self, _cmd, event);
            }
        }
    }
    return NO;
}

static void keylineSwizzleAcceptsFirstMouseOnClass(Class cls) {
    if (!cls || cls == [NSView class] || cls == [NSObject class]) return;
    if (!gOrigAcceptsFirstMouseMap) {
        gOrigAcceptsFirstMouseMap = [NSMutableDictionary dictionary];
    }
    NSString *clsName = NSStringFromClass(cls);
    if (!clsName || gOrigAcceptsFirstMouseMap[clsName]) return;

    SEL sel = @selector(acceptsFirstMouse:);
    Method existing = class_getInstanceMethod(cls, sel);
    IMP origImp = existing ? method_getImplementation(existing) : NULL;
    if (origImp == (IMP)keylineDynamicAcceptsFirstMouse) return;

    BOOL added = class_addMethod(cls, sel, (IMP)keylineDynamicAcceptsFirstMouse, "B@:@");
    if (added) {
        gOrigAcceptsFirstMouseMap[clsName] = [NSValue valueWithPointer:(void *)origImp];
    } else if (existing) {
        gOrigAcceptsFirstMouseMap[clsName] = [NSValue valueWithPointer:(void *)origImp];
        method_setImplementation(existing, (IMP)keylineDynamicAcceptsFirstMouse);
    }
}

static void keylineInstallAcceptsFirstMouseForViewTree(NSView *rootView) {
    keylineSwizzleAcceptsFirstMouseOnClass([WKWebView class]);
    if (!rootView) return;
    NSMutableArray<NSView *> *stack = [NSMutableArray arrayWithObject:rootView];
    while (stack.count > 0) {
        NSView *v = stack.lastObject;
        [stack removeLastObject];
        if (v == gBackdropView || v == gBackdropView.pillOverlayView) continue;
        keylineSwizzleAcceptsFirstMouseOnClass(object_getClass(v));
        for (NSView *sub in v.subviews) {
            [stack addObject:sub];
        }
    }
}

static uint32_t keylineDisplayIdForScreen(NSScreen *screen) {
    if (!screen) return 0;
    NSNumber *num = screen.deviceDescription[@"NSScreenNumber"];
    return num ? [num unsignedIntValue] : 0;
}

static NSScreen *keylineResolveIslandScreen(int follow_cursor) {
    NSArray<NSScreen *> *screens = [NSScreen screens];
    if (screens.count == 0) {
        return [NSScreen mainScreen];
    }
    if (follow_cursor) {
        NSPoint mouse = [NSEvent mouseLocation];
        for (NSScreen *screen in screens) {
            if (NSPointInRect(mouse, screen.frame)) {
                return screen;
            }
        }
        for (NSScreen *screen in screens) {
            NSRect f = screen.frame;
            if (mouse.x >= NSMinX(f) - 1.0 && mouse.x <= NSMaxX(f) + 1.0
                && mouse.y >= NSMinY(f) - 1.0 && mouse.y <= NSMaxY(f) + 1.0) {
                return screen;
            }
        }
    }
    return screens.firstObject;
}

static double keylineToEven(double val) {
    long rounded = (long)ceil(val);
    if (rounded % 2 != 0) rounded += 1;
    return (double)rounded;
}

static double keylineScreenNotchWidth(NSScreen *screen) {
    if (!screen) return 0.0;
    if (@available(macOS 12.0, *)) {
        NSEdgeInsets safe = screen.safeAreaInsets;
        NSRect auxLeft = screen.auxiliaryTopLeftArea;
        NSRect auxRight = screen.auxiliaryTopRightArea;
        if (safe.top > 0.5 && auxLeft.size.width > 0.5 && auxRight.size.width > 0.5) {
            double gap = screen.frame.size.width - auxLeft.size.width - auxRight.size.width;
            if (gap < 120.0) gap = 180.0;
            if (gap > 320.0) gap = 320.0;
            return gap;
        }
    }
    return 0.0;
}

static double keylinePillCornerR(double barH, double earR) {
    return MAX(4.0, MIN(13.0, barH - earR));
}

static void keylineSyncPillViewProps(KeylineIslandPillView *view) {
    if (!view) return;
    view.pillWidth = gPillWidth;
    view.barHeight = gPillBarH;
    view.earRadius = gPillEarR;
    [view setNeedsDisplay:YES];
}

static NSWindowCollectionBehavior keylineIslandCollectionBehavior(void) {
    return NSWindowCollectionBehaviorCanJoinAllSpaces
        | NSWindowCollectionBehaviorFullScreenAuxiliary
        | NSWindowCollectionBehaviorStationary
        | NSWindowCollectionBehaviorIgnoresCycle;
}

static void keylineApplyPanelOverlayAttrs(NSPanel *panel, NSWindowLevel level, BOOL ignoresMouseEvents) {
    if (!panel) return;
    panel.releasedWhenClosed = NO;
    panel.opaque = NO;
    panel.backgroundColor = [NSColor clearColor];
    panel.hasShadow = NO;
    panel.animationBehavior = NSWindowAnimationBehaviorNone;
    panel.floatingPanel = YES;
    panel.becomesKeyOnlyIfNeeded = YES;
    panel.hidesOnDeactivate = NO;
    panel.worksWhenModal = YES;
    panel.excludedFromWindowsMenu = YES;
    panel.movableByWindowBackground = NO;
    panel.ignoresMouseEvents = ignoresMouseEvents;
    panel.level = level;
    panel.collectionBehavior = keylineIslandCollectionBehavior();
}

static void keylineEnsurePillWindow(void) {
    if (gPillWindow) {
        keylineApplyPanelOverlayAttrs(gPillWindow, NSMainMenuWindowLevel + 3, YES);
        return;
    }
    NSRect initFrame = NSMakeRect(0.0, 0.0, 240.0, 25.0);
    gPillWindow = [[KeylineIslandPillPanel alloc] initWithContentRect:initFrame
                                                            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
                                                              backing:NSBackingStoreBuffered
                                                                defer:NO];
    keylineApplyPanelOverlayAttrs(gPillWindow, NSMainMenuWindowLevel + 3, YES);

    gPillView = [[KeylineIslandPillView alloc] initWithFrame:NSMakeRect(0.0, 0.0, 240.0, 25.0)];
    gPillView.drawsPillBackground = YES;
    gPillView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    gPillView.pillWidth = gPillWidth;
    gPillView.barHeight = gPillBarH;
    gPillView.earRadius = gPillEarR;
    gPillView.notchWidth = 0.0;
    gPillView.leftTone = 1;
    gPillView.leftText = @"Keyline";
    gPillView.rightTone = 0;
    gPillView.rightIconKey = @"";
    gPillView.rightIconImage = NULL;
    gPillView.rightLabel = @"";
    gPillView.rightText = @"";
    gPillView.rightPercent = -1.0;
    gPillWindow.contentView = gPillView;
}

static void keylineSilenceCarrierWindow(NSWindow *carrierWin) {
    if (!carrierWin || carrierWin == gStagePanel || carrierWin == gPillWindow) return;
    carrierWin.excludedFromWindowsMenu = YES;
    carrierWin.ignoresMouseEvents = YES;
    carrierWin.alphaValue = 0.0;
    [carrierWin orderOut:nil];
}

static void keylineEnsureBackdropHierarchy(NSWindow *carrierWin) {
    if (!carrierWin) return;
    if (!gStagePanel) {
        NSRect initFrame = carrierWin.frame;
        if (initFrame.size.width < 100.0 || initFrame.size.height < 100.0) {
            initFrame = NSMakeRect(0.0, 0.0, gRequestedStageW, gRequestedStageH);
        }
        gStagePanel = [[KeylineIslandStagePanel alloc] initWithContentRect:initFrame
                                                                 styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
                                                                   backing:NSBackingStoreBuffered
                                                                     defer:NO];
        gStagePanel.acceptsMouseMovedEvents = YES;
    }
    keylineApplyPanelOverlayAttrs(gStagePanel, NSMainMenuWindowLevel + 4, gStagePanel.ignoresMouseEvents);
    gIslandWindow = gStagePanel;

    if (carrierWin == gStagePanel) {
        return;
    }
    if (gTauriIslandWindow == carrierWin
        && [gStagePanel.contentView isKindOfClass:[KeylineIslandRootView class]]
        && gBackdropView != nil) {
        keylineSilenceCarrierWindow(carrierWin);
        return;
    }

    gTauriIslandWindow = carrierWin;
    NSView *existingContent = carrierWin.contentView;
    if (!existingContent) {
        keylineSilenceCarrierWindow(carrierWin);
        return;
    }

    NSRect bounds = existingContent.bounds;
    if (bounds.size.width < 20.0 || bounds.size.height < 20.0) {
        bounds = NSMakeRect(0.0, 0.0, gStagePanel.frame.size.width, gStagePanel.frame.size.height);
    }

    // Detach the Tauri WebView container from the plain NSWindow carrier before mounting it
    // inside our non-activating NSPanel so AppKit transfers window ownership cleanly.
    NSView *placeholder = [[NSView alloc] initWithFrame:bounds];
    carrierWin.contentView = placeholder;
    keylineSilenceCarrierWindow(carrierWin);

    KeylineIslandRootView *root = [[KeylineIslandRootView alloc] initWithFrame:bounds];
    root.wantsLayer = YES;
    root.layer.backgroundColor = [NSColor clearColor].CGColor;
    root.autoresizesSubviews = YES;
    root.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;

    KeylineIslandBackdropView *backdrop = [[KeylineIslandBackdropView alloc] initWithFrame:bounds];
    backdrop.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    gBackdropView = backdrop;

    NSView *webHost = [[NSView alloc] initWithFrame:bounds];
    webHost.wantsLayer = YES;
    webHost.layer.backgroundColor = [NSColor clearColor].CGColor;
    webHost.autoresizesSubviews = YES;
    webHost.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;

    CAShapeLayer *maskLayer = [CAShapeLayer layer];
    maskLayer.fillColor = [NSColor whiteColor].CGColor;
    maskLayer.frame = bounds;
    webHost.layer.mask = maskLayer;
    gWebMaskLayer = maskLayer;
    backdrop.webMaskLayer = maskLayer;

    existingContent.frame = webHost.bounds;
    existingContent.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;

    [root addSubview:backdrop];
    [webHost addSubview:existingContent];
    [root addSubview:webHost positioned:NSWindowAbove relativeTo:backdrop];
    gStagePanel.contentView = root;

    // Copy initial pill overlay state
    keylineEnsurePillWindow();
    backdrop.pillOverlayView.leftTone = gPillView.leftTone;
    backdrop.pillOverlayView.leftText = gPillView.leftText;
    backdrop.pillOverlayView.rightTone = gPillView.rightTone;
    backdrop.pillOverlayView.rightIconKey = gPillView.rightIconKey;
    backdrop.pillOverlayView.rightIconImage = gPillView.rightIconImage;
    backdrop.pillOverlayView.rightLabel = gPillView.rightLabel;
    backdrop.pillOverlayView.rightText = gPillView.rightText;
    backdrop.pillOverlayView.rightPercent = gPillView.rightPercent;
    backdrop.pillOverlayView.notchWidth = gPillView.notchWidth;
    keylineSyncPillViewProps(backdrop.pillOverlayView);

    backdrop.currentBodyW = gPillWidth;
    backdrop.currentBodyH = gPillBarH;
    backdrop.currentEarR = gPillEarR;
    backdrop.currentBotR = keylinePillCornerR(gPillBarH, gPillEarR);
    backdrop.currentExpandedStyle = NO;
    [backdrop syncSublayerFrames];
    [backdrop applyStaticPathForCurrentState];
    keylineInstallAcceptsFirstMouseForViewTree(gStagePanel.contentView);
}

static NSWindow *keylineResolveStageWindow(void *ns_window_ptr) {
    if (ns_window_ptr) {
        NSWindow *incoming = (__bridge NSWindow *)ns_window_ptr;
        if (incoming != gStagePanel) {
            keylineEnsureBackdropHierarchy(incoming);
        }
    }
    if (gStagePanel) {
        gIslandWindow = gStagePanel;
    }
    return gIslandWindow;
}

static void keylineAnchorPillToScreen(NSScreen *screen) {
    if (!screen) return;
    keylineEnsurePillWindow();
    NSRect frame = screen.frame;
    double totalW = keylineToEven(MAX(160.0, MIN(gPillWidth + gPillEarR * 2.0, frame.size.width - 16.0)));
    double totalH = MAX(22.0, MIN(gPillBarH, 48.0));
    double originX = frame.origin.x + floor((frame.size.width - totalW) / 2.0);
    double originY = NSMaxY(frame) - totalH;
    gPillWindow.level = NSMainMenuWindowLevel + 3;
    [gPillWindow setFrame:NSMakeRect(originX, originY, totalW, totalH) display:YES animate:NO];
    double notchW = keylineScreenNotchWidth(screen);
    gPillView.frame = NSMakeRect(0.0, 0.0, totalW, totalH);
    gPillView.pillWidth = totalW - gPillEarR * 2.0;
    gPillView.barHeight = totalH;
    gPillView.earRadius = gPillEarR;
    gPillView.notchWidth = notchW;
    [gPillView setNeedsDisplay:YES];

    if (gBackdropView) {
        gBackdropView.pillOverlayView.pillWidth = totalW - gPillEarR * 2.0;
        gBackdropView.pillOverlayView.barHeight = totalH;
        gBackdropView.pillOverlayView.earRadius = gPillEarR;
        gBackdropView.pillOverlayView.notchWidth = notchW;
        [gBackdropView syncSublayerFrames];
        [gBackdropView.pillOverlayView setNeedsDisplay:YES];
    }
}

static void keylineAnchorStageToScreen(NSWindow *win, NSScreen *screen) {
    if (!win || !screen) return;
    NSRect frame = screen.frame;
    double reqW = gRequestedStageW > 100.0 ? gRequestedStageW : win.frame.size.width;
    double reqH = gRequestedStageH >= 120.0 ? gRequestedStageH : win.frame.size.height;
    double clampedW = keylineToEven(MAX(360.0, MIN(reqW, frame.size.width - 16.0)));
    double clampedH = MAX(240.0, MIN(reqH, frame.size.height - 24.0));
    double originX = frame.origin.x + floor((frame.size.width - clampedW) / 2.0);
    double topY = NSMaxY(frame) - MAX(0.0, gRequestedTopOffset);
    double originY = topY - clampedH;

    if (gHitW > 1.0) {
        double effHitW = MIN(gHitW, clampedW);
        gHitX = MAX(0.0, floor((clampedW - effHitW) / 2.0));
    }

    win.level = NSMainMenuWindowLevel + 4;
    NSRect targetFrame = NSMakeRect(originX, originY, clampedW, clampedH);
    if (!NSEqualRects(win.frame, targetFrame)) {
        [win setFrame:targetFrame display:YES animate:NO];
        if (gBackdropView) {
            [gBackdropView syncSublayerFrames];
            if ([gBackdropView.fillMaskLayer animationForKey:@"islandMorph"] == nil) {
                [gBackdropView applyStaticPathForCurrentState];
            }
        }
    }
}

static void keylineAnchorBothToScreen(NSScreen *screen) {
    if (!screen) return;
    keylineAnchorPillToScreen(screen);
    if (gIslandWindow) {
        keylineAnchorStageToScreen(gIslandWindow, screen);
    }
    gActiveDisplayId = keylineDisplayIdForScreen(screen);
    gActiveScreenFrame = screen.frame;
}

static BOOL keylinePointInIslandHitRect(NSPoint mouseScreen) {
    if (!gIslandEnabled) return NO;
    if (!gStageActive) {
        if (!gPillWindow || !gPillWindow.visible) return NO;
        NSRect pf = gPillWindow.frame;
        NSRect hitScreen = NSMakeRect(pf.origin.x, pf.origin.y, pf.size.width, pf.size.height + 6.0);
        return NSPointInRect(mouseScreen, hitScreen);
    }
    NSWindow *win = gIslandWindow;
    if (!win || !win.visible || gHitW <= 1.0 || gHitH <= 1.0) {
        return NO;
    }
    NSRect wf = win.frame;
    double topExtra = gHitY <= 2.0 ? 6.0 : 0.0;
    NSRect hitScreen = NSMakeRect(
        wf.origin.x + gHitX,
        NSMaxY(wf) - gHitY - gHitH,
        gHitW,
        gHitH + topExtra
    );
    return NSPointInRect(mouseScreen, hitScreen);
}

static void keylineReleaseBackgroundCursorProperty(void) {
    if (!gEnabledBackgroundCursor) return;
    if (CGSMainConnectionID && CGSSetConnectionProperty) {
        int connection = CGSMainConnectionID();
        CGSSetConnectionProperty(connection, connection, CFSTR("SetsCursorInBackground"), kCFBooleanFalse);
    }
    gEnabledBackgroundCursor = NO;
}

static void keylineSyncIslandCursor(void) {
    NSWindow *win = gIslandWindow;
    BOOL appActive = [NSApp isActive];
    if (appActive) {
        keylineReleaseBackgroundCursorProperty();
    }
    BOOL overCompactPill = !gStageActive && gIslandEnabled && gMouseInside && gPillWindow != nil && gPillWindow.visible;
    BOOL overActiveStageBtn = gStageActive
        && gMouseInside
        && gPointerInteractive
        && win != nil
        && win.visible
        && (!appActive || !win.isKeyWindow);
    BOOL wantOverride = overCompactPill || overActiveStageBtn;

    if (!wantOverride) {
        if (gCursorOverridden) {
            if (NSCursor.currentCursor == NSCursor.pointingHandCursor) {
                if (gPreviousCursor) {
                    [gPreviousCursor set];
                } else {
                    [[NSCursor arrowCursor] set];
                }
            }
            keylineReleaseBackgroundCursorProperty();
            gPreviousCursor = nil;
            gCursorOverridden = NO;
        }
        return;
    }

    if (!appActive) {
        if (!CGSMainConnectionID || !CGSCopyConnectionProperty || !CGSSetConnectionProperty) return;
        int connection = CGSMainConnectionID();
        CFStringRef key = CFSTR("SetsCursorInBackground");
        CFTypeRef value = NULL;
        CGSCopyConnectionProperty(connection, connection, key, &value);
        BOOL alreadyEnabled = value && CFEqual(value, kCFBooleanTrue);
        if (value) CFRelease(value);
        if (!alreadyEnabled) {
            if (CGSSetConnectionProperty(connection, connection, key, kCFBooleanTrue) != kCGErrorSuccess) {
                return;
            }
            gEnabledBackgroundCursor = YES;
        }
    }
    if (!gCursorOverridden) {
        gPreviousCursor = NSCursor.currentCursor;
    }
    [NSCursor.pointingHandCursor set];
    gCursorOverridden = YES;
}

static void keylineEmitPointerIfNeeded(BOOL inside, double localX, double localY, BOOL forceSync) {
    if (!gPointerCallback) return;
    if (!inside) {
        if (gLastPointerInside || forceSync) {
            gLastPointerInside = NO;
            gLastPointerX = -10000.0;
            gLastPointerY = -10000.0;
            gPointerCallback(0, -1.0, -1.0);
        }
        return;
    }
    BOOL movedEnough = !gLastPointerInside
        || forceSync
        || fabs(localX - gLastPointerX) >= 2.0
        || fabs(localY - gLastPointerY) >= 2.0;
    if (movedEnough) {
        gLastPointerInside = YES;
        gLastPointerX = localX;
        gLastPointerY = localY;
        gPointerCallback(1, localX, localY);
    }
}

static void keylineScheduleNativeHoverExpandIfNeeded(void) {
    if (!gIslandEnabled || gStageActive || !gHoverToExpand || !gMouseInside) return;
    if (CACurrentMediaTime() < gSuppressHoverUntil) return;
    uint64_t tok = ++gHoverTimerToken;
    int delayMs = MAX(60, MIN(gHoverDelayMs, 1500));
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)delayMs * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (tok != gHoverTimerToken || !gMouseInside || gStageActive || !gIslandEnabled) return;
        if (CACurrentMediaTime() < gSuppressHoverUntil) return;
        // Start native 120Hz GPU CoreAnimation spring immediately at t=0 BEFORE notifying JS!
        keyline_island_morph_stage(NULL, 2, gRememberedExpandedW, gRememberedExpandedH, 15.0, 28.0, 1);
        if (gHoverExpandCallback) {
            gHoverExpandCallback();
        }
    });
}

static void keylineUpdateIslandHitState(BOOL forceSync) {
    NSWindow *win = gIslandWindow;
    if (!gIslandEnabled || (!gStageActive && (!gPillWindow || !gPillWindow.visible)) || (gStageActive && (!win || !win.visible))) {
        gPointerDownInside = NO;
        gPointerInteractive = NO;
        ++gHoverTimerToken;
        if (gMouseInside) {
            gMouseInside = NO;
            if (gHoverCallback) gHoverCallback(0);
        }
        keylineEmitPointerIfNeeded(NO, -1.0, -1.0, NO);
        keylineSyncIslandCursor();
        return;
    }

    NSPoint mouse = [NSEvent mouseLocation];
    BOOL inside = keylinePointInIslandHitRect(mouse);

    if (gStageActive && win) {
        BOOL shouldReceiveMouse = inside || gPointerDownInside;
        BOOL targetIgnores = !shouldReceiveMouse;
        if (forceSync || win.ignoresMouseEvents != targetIgnores) {
            win.ignoresMouseEvents = targetIgnores;
        }
    }

    if (inside != gMouseInside) {
        gMouseInside = inside;
        if (!inside) {
            gPointerInteractive = NO;
            ++gHoverTimerToken;
        } else if (!gStageActive) {
            keylineScheduleNativeHoverExpandIfNeeded();
        }
        if (gHoverCallback) gHoverCallback(inside ? 1 : 0);
    }

    if (gStageActive && gCurMorphMode > 0 && inside && win) {
        NSRect wf = win.frame;
        double localX = mouse.x - wf.origin.x;
        double localY = MAX(0.0, NSMaxY(wf) - mouse.y);
        keylineEmitPointerIfNeeded(YES, localX, localY, forceSync);
    } else {
        keylineEmitPointerIfNeeded(NO, -1.0, -1.0, NO);
    }
    keylineSyncIslandCursor();
}

static void keylineSyncIslandScreenIfNeeded(BOOL forceReposition) {
    if (!gIslandEnabled) return;
    if (!forceReposition && (gPointerDownInside || gIslandExpanded || gStageActive)) {
        return;
    }
    NSScreen *target = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
    if (!target) return;
    uint32_t targetId = keylineDisplayIdForScreen(target);
    NSRect targetFrame = target.frame;
    BOOL sameDisplay = (targetId != 0 && targetId == gActiveDisplayId)
        && NSEqualRects(targetFrame, gActiveScreenFrame);
    if (!forceReposition && sameDisplay) {
        return;
    }
    keylineAnchorBothToScreen(target);
    keylineUpdateIslandHitState(YES);
    if (gScreenChangedCallback) {
        gScreenChangedCallback(gFollowCursorDisplay ? 1 : 0);
    }
}

static void keylineEnsureMouseMonitorsInstalled(void) {
    if (!gGlobalMouseMonitor) {
        NSEventMask globalMask = NSEventMaskMouseMoved
            | NSEventMaskLeftMouseDragged
            | NSEventMaskLeftMouseDown
            | NSEventMaskRightMouseDown
            | NSEventMaskLeftMouseUp;
        gGlobalMouseMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:globalMask handler:^(NSEvent *event) {
            NSEventType type = event.type;
            if (type == NSEventTypeLeftMouseUp) {
                gPointerDownInside = NO;
                if (gFollowCursorDisplay) keylineSyncIslandScreenIfNeeded(NO);
                keylineUpdateIslandHitState(NO);
                return;
            }
            if (gFollowCursorDisplay && type == NSEventTypeMouseMoved) {
                keylineSyncIslandScreenIfNeeded(NO);
            }
            keylineUpdateIslandHitState(NO);
            if (type == NSEventTypeLeftMouseDown && !gStageActive && !gIslandExpanded && gMouseInside && gIslandEnabled) {
                ++gHoverTimerToken;
                keyline_island_morph_stage(NULL, 2, gRememberedExpandedW, gRememberedExpandedH, 15.0, 28.0, 1);
                if (gClickExpandCallback) gClickExpandCallback();
            } else if ((type == NSEventTypeLeftMouseDown || type == NSEventTypeRightMouseDown)
                && gIslandExpanded
                && !gMouseInside) {
                if (gOutsideClickCallback) gOutsideClickCallback();
            }
        }];
    }
    if (!gLocalMouseMonitor) {
        NSEventMask localMask = NSEventMaskMouseMoved
            | NSEventMaskLeftMouseDragged
            | NSEventMaskLeftMouseDown
            | NSEventMaskRightMouseDown
            | NSEventMaskLeftMouseUp;
        gLocalMouseMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:localMask handler:^NSEvent *(NSEvent *event) {
            NSEventType type = event.type;
            if (type == NSEventTypeLeftMouseUp) {
                gPointerDownInside = NO;
                if (gFollowCursorDisplay) keylineSyncIslandScreenIfNeeded(NO);
                keylineUpdateIslandHitState(NO);
                return event;
            }
            if (type == NSEventTypeLeftMouseDown || type == NSEventTypeRightMouseDown) {
                BOOL inside = keylinePointInIslandHitRect([NSEvent mouseLocation]);
                if (type == NSEventTypeLeftMouseDown) {
                    gPointerDownInside = inside;
                }
                keylineUpdateIslandHitState(NO);
                if (type == NSEventTypeLeftMouseDown && inside && !gStageActive && !gIslandExpanded && gIslandEnabled) {
                    ++gHoverTimerToken;
                    keyline_island_morph_stage(NULL, 2, gRememberedExpandedW, gRememberedExpandedH, 15.0, 28.0, 1);
                    if (gClickExpandCallback) gClickExpandCallback();
                } else if (gIslandExpanded && !inside) {
                    if (gOutsideClickCallback) gOutsideClickCallback();
                }
                return event;
            }
            if (gFollowCursorDisplay && type == NSEventTypeMouseMoved) {
                keylineSyncIslandScreenIfNeeded(NO);
            }
            keylineUpdateIslandHitState(NO);
            return event;
        }];
    }
    if (!gAppActiveObserver) {
        gAppActiveObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:NSApplicationDidBecomeActiveNotification
            object:nil
            queue:[NSOperationQueue mainQueue]
            usingBlock:^(__unused NSNotification *note) {
                keylineSyncIslandCursor();
            }];
    }
    if (!gAppResignObserver) {
        gAppResignObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:NSApplicationDidResignActiveNotification
            object:nil
            queue:[NSOperationQueue mainQueue]
            usingBlock:^(__unused NSNotification *note) {
                keylineSyncIslandCursor();
            }];
    }
    if (!gScreenParamsObserver) {
        gScreenParamsObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:NSApplicationDidChangeScreenParametersNotification
            object:nil
            queue:[NSOperationQueue mainQueue]
            usingBlock:^(__unused NSNotification *note) {
                keylineSyncIslandScreenIfNeeded(YES);
            }];
    }
    void (^reassertForActiveSpace)(void) = ^{
        if (!gIslandEnabled) return;
        keylineSilenceCarrierWindow(gTauriIslandWindow);
        if (gPillWindow) {
            keylineApplyPanelOverlayAttrs(gPillWindow, NSMainMenuWindowLevel + 3, YES);
        }
        if (gStagePanel) {
            keylineApplyPanelOverlayAttrs(gStagePanel, NSMainMenuWindowLevel + 4, gStagePanel.ignoresMouseEvents);
        }
        NSScreen *screen = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
        if (screen) {
            keylineAnchorBothToScreen(screen);
        }
        if (gStageActive && gStagePanel) {
            [gStagePanel orderFrontRegardless];
        } else if (gPillWindow) {
            [gPillWindow orderFrontRegardless];
        }
        keylineUpdateIslandHitState(YES);
    };
    void (^scheduleReassertForSpaceTransition)(void) = ^{
        reassertForActiveSpace();
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(160 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            reassertForActiveSpace();
        });
    };
    if (!gActiveSpaceObserver) {
        gActiveSpaceObserver = [[NSWorkspace sharedWorkspace].notificationCenter
            addObserverForName:NSWorkspaceActiveSpaceDidChangeNotification
            object:nil
            queue:[NSOperationQueue mainQueue]
            usingBlock:^(__unused NSNotification *note) {
                scheduleReassertForSpaceTransition();
            }];
    }
    if (!gEnterFullScreenObserver) {
        gEnterFullScreenObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:NSWindowDidEnterFullScreenNotification
            object:nil
            queue:[NSOperationQueue mainQueue]
            usingBlock:^(__unused NSNotification *note) {
                scheduleReassertForSpaceTransition();
            }];
    }
    if (!gExitFullScreenObserver) {
        gExitFullScreenObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:NSWindowDidExitFullScreenNotification
            object:nil
            queue:[NSOperationQueue mainQueue]
            usingBlock:^(__unused NSNotification *note) {
                scheduleReassertForSpaceTransition();
            }];
    }
}

void keyline_island_set_callbacks(
    KeylineIslandHoverCallback hover_cb,
    KeylineIslandPointerCallback pointer_cb,
    KeylineIslandOutsideClickCallback outside_click_cb,
    KeylineIslandClickExpandCallback click_expand_cb,
    KeylineIslandHoverExpandCallback hover_expand_cb,
    KeylineIslandScreenChangedCallback screen_changed_cb
) {
    gHoverCallback = hover_cb;
    gPointerCallback = pointer_cb;
    gOutsideClickCallback = outside_click_cb;
    gClickExpandCallback = click_expand_cb;
    gHoverExpandCallback = hover_expand_cb;
    gScreenChangedCallback = screen_changed_cb;
}

void keyline_island_set_pointer_cursor(int interactive) {
    gPointerInteractive = interactive != 0;
    keylineSyncIslandCursor();
}

void keyline_island_set_hover_config(int hover_to_expand, int hover_delay_ms) {
    gHoverToExpand = hover_to_expand != 0;
    gHoverDelayMs = MAX(60, MIN(hover_delay_ms, 1500));
    if (!gHoverToExpand) {
        ++gHoverTimerToken;
    }
}

void keyline_island_set_follow_cursor(void *ns_window_ptr, int follow_cursor) {
    keylineResolveStageWindow(ns_window_ptr);
    gFollowCursorDisplay = follow_cursor != 0;
    keylineSyncIslandScreenIfNeeded(YES);
}

void keyline_island_set_enabled(void *ns_window_ptr, int enabled, int initial_boot) {
    keylineResolveStageWindow(ns_window_ptr);
    ++gHoverTimerToken;
    ++gStageToken;
    gIslandEnabled = enabled != 0;
    if (!gIslandEnabled) {
        gStageActive = NO;
        gCurMorphMode = 0;
        gIslandExpanded = NO;
        gPointerDownInside = NO;
        gPointerInteractive = NO;
        if (gPillWindow) [gPillWindow orderOut:nil];
        if (gIslandWindow) [gIslandWindow orderOut:nil];
        keylineSilenceCarrierWindow(gTauriIslandWindow);
        keylineUpdateIslandHitState(YES);
        return;
    }

    NSScreen *screen = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
    if (screen) {
        keylineAnchorBothToScreen(screen);
    }
    keylineEnsurePillWindow();
    keylineSilenceCarrierWindow(gTauriIslandWindow);
    [gPillWindow orderFrontRegardless];

    if (initial_boot && gIslandWindow) {
        gStageActive = YES;
        gCurMorphMode = 0;
        double minHitW = keylineToEven(gPillWidth + gPillEarR * 2.0);
        gHitW = MAX(gHitW, minHitW);
        gHitH = MAX(gHitH, MAX(gPillBarH, 24.0));
        gHitY = 0.0;
        gHitX = MAX(0.0, floor((gIslandWindow.frame.size.width - gHitW) / 2.0));
        if (gBackdropView) {
            [gBackdropView animateToBodyW:gPillWidth
                                    bodyH:gPillBarH
                                     earR:gPillEarR
                                     botR:keylinePillCornerR(gPillBarH, gPillEarR)
                            expandedStyle:NO
                               isCollapse:NO
                                 animated:NO];
        }
        [gIslandWindow orderFrontRegardless];
    } else {
        gStageActive = NO;
        gCurMorphMode = 0;
        if (gIslandWindow) [gIslandWindow orderOut:nil];
    }
    keylineUpdateIslandHitState(YES);
}

void keyline_island_morph_stage(
    void *ns_window_ptr,
    int mode,
    double width,
    double height,
    double ear_r,
    double bot_r,
    int animated
) {
    keylineResolveStageWindow(ns_window_ptr);
    if (!gIslandEnabled || !gIslandWindow) return;

    if (mode == 2) {
        gRememberedExpandedW = MAX(320.0, MIN(width, 760.0));
        gRememberedExpandedH = MAX(140.0, MIN(height, 700.0));
    }

    if (mode > 0) {
        ++gStageToken;
        BOOL wasStageActive = gStageActive;
        BOOL sameTarget = wasStageActive
            && gCurMorphMode == mode
            && gBackdropView != nil
            && fabs(gBackdropView.currentBodyW - width) < 1.5
            && fabs(gBackdropView.currentBodyH - height) < 1.5;
        if (sameTarget) {
            return;
        }

        gStageActive = YES;
        gCurMorphMode = mode;
        gIslandExpanded = (mode == 2);

        NSScreen *screen = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
        if (screen) {
            keylineAnchorStageToScreen(gIslandWindow, screen);
        }

        // Immediately extend hit-rect to the target footprint so moving the cursor down
        // into the expanding panel NEVER triggers a false mouse-exit mid-animation!
        double stageW = gIslandWindow.frame.size.width;
        double targetHitW = MIN(stageW, width + 28.0);
        gHitW = MAX(gHitW, targetHitW);
        gHitH = MAX(gHitH, height);
        gHitY = 0.0;
        gHitX = MAX(0.0, floor((stageW - gHitW) * 0.5));

        if (!wasStageActive) {
            // Start from pixel-exact pill geometry on frame 0 so handoff from gPillWindow is 100% invisible!
            uint64_t expandTok = gStageToken;
            [gBackdropView animateToBodyW:gPillWidth
                                    bodyH:gPillBarH
                                     earR:gPillEarR
                                     botR:keylinePillCornerR(gPillBarH, gPillEarR)
                            expandedStyle:NO
                               isCollapse:NO
                                 animated:NO];
            gIslandWindow.animationBehavior = NSWindowAnimationBehaviorNone;
            gIslandWindow.level = NSMainMenuWindowLevel + 4;
            [gIslandWindow orderFrontRegardless];
            // Keep gPillWindow underneath for 1 frame (16ms) while WindowServer commits gIslandWindow -> 0 blank frames!
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(16 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                if (expandTok != gStageToken || !gStageActive) return;
                if (gPillWindow) {
                    gPillWindow.animationBehavior = NSWindowAnimationBehaviorNone;
                    [gPillWindow orderOut:nil];
                }
            });
        }

        [gBackdropView animateToBodyW:width
                                bodyH:height
                                 earR:ear_r
                                 botR:bot_r
                        expandedStyle:YES
                           isCollapse:NO
                             animated:(animated != 0)];
        keylineUpdateIslandHitState(YES);
        return;
    }

    // mode == 0: Collapse smoothly back to pill silhouette, then silently hand off to tiny gPillWindow
    uint64_t tok = ++gStageToken;
    int prevMode = gCurMorphMode;
    gCurMorphMode = 0;
    gIslandExpanded = NO;
    gPointerInteractive = NO;
    if (prevMode == 1) {
        // After a Peek notification dismisses/finishes, briefly suppress auto-hover-expand so a cursor
        // resting near the Peek banner doesn't accidentally pop open the full dashboard.
        gSuppressHoverUntil = CACurrentMediaTime() + 0.65;
    }

    if (!gStageActive) {
        if (gPillWindow) {
            gPillWindow.animationBehavior = NSWindowAnimationBehaviorNone;
            [gPillWindow orderFrontRegardless];
        }
        return;
    }

    double pillBotR = keylinePillCornerR(gPillBarH, gPillEarR);
    BOOL shouldAnimate = (animated != 0) && (prevMode > 0);
    [gBackdropView animateToBodyW:gPillWidth
                            bodyH:gPillBarH
                             earR:gPillEarR
                             botR:pillBotR
                    expandedStyle:NO
                       isCollapse:YES
                         animated:shouldAnimate];

    double stageW = gIslandWindow.frame.size.width;
    gHitW = keylineToEven(gPillWidth + gPillEarR * 2.0);
    gHitH = MAX(gPillBarH, 24.0);
    gHitY = 0.0;
    gHitX = MAX(0.0, floor((stageW - gHitW) * 0.5));
    keylineUpdateIslandHitState(YES);

    // Wait until the critically-damped collapse spring (stiffness 500, damping 44.5) has settled to <0.2px
    // before silently swapping to gPillWindow with animationBehavior=None -> 0.000px visual discontinuity!
    int settleMs = shouldAnimate ? 390 : 16;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)settleMs * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (tok != gStageToken || gCurMorphMode > 0 || !gIslandEnabled) return;
        gStageActive = NO;
        NSScreen *screen = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
        if (screen) {
            keylineAnchorPillToScreen(screen);
        }
        keylineEnsurePillWindow();
        gPillWindow.animationBehavior = NSWindowAnimationBehaviorNone;
        [gPillWindow orderFrontRegardless];
        [gPillWindow displayIfNeeded];
        keylineUpdateIslandHitState(YES);

        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(24 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            if (tok != gStageToken || gStageActive || gCurMorphMode > 0) return;
            if (gIslandWindow) {
                gIslandWindow.animationBehavior = NSWindowAnimationBehaviorNone;
                [gIslandWindow orderOut:nil];
            }
            if (gFollowCursorDisplay) {
                keylineSyncIslandScreenIfNeeded(NO);
            }
            keylineUpdateIslandHitState(YES);
        });
    });
}

void keyline_island_set_stage_active(void *ns_window_ptr, int mode) {
    if (mode == 0) {
        keyline_island_morph_stage(ns_window_ptr, 0, gPillWidth, gPillBarH, gPillEarR, keylinePillCornerR(gPillBarH, gPillEarR), 0);
    } else if (mode == 1) {
        keyline_island_morph_stage(ns_window_ptr, 2, gRememberedExpandedW, gRememberedExpandedH, 15.0, 28.0, 1);
    }
}

void keyline_island_sync_pill(
    double pill_width,
    double bar_height,
    double expanded_width,
    double expanded_height,
    int left_tone,
    const char *left_text,
    int right_tone,
    const char *right_icon_key,
    const uint8_t *right_icon_png_bytes,
    size_t right_icon_png_len,
    const char *right_label,
    const char *right_text,
    double right_percent
) {
    gPillWidth = MAX(140.0, MIN(pill_width, 520.0));
    gPillBarH = MAX(22.0, MIN(bar_height, 48.0));
    if (expanded_width >= 320.0 && expanded_width <= 760.0) {
        gRememberedExpandedW = expanded_width;
    }
    if (expanded_height >= 140.0 && expanded_height <= 700.0) {
        gRememberedExpandedH = expanded_height;
    }

    NSString *leftStr = left_text ? [NSString stringWithUTF8String:left_text] : @"";
    NSString *rightIconKeyStr = right_icon_key ? [NSString stringWithUTF8String:right_icon_key] : @"";
    NSString *rightLabelStr = right_label ? [NSString stringWithUTF8String:right_label] : @"";
    NSString *rightStr = right_text ? [NSString stringWithUTF8String:right_text] : @"";
    CGImageRef resolvedIcon = keylineResolveCachedPillIcon(
        rightIconKeyStr,
        right_icon_png_bytes,
        right_icon_png_len
    );

    keylineEnsurePillWindow();
    gPillView.leftTone = left_tone;
    gPillView.leftText = leftStr;
    gPillView.rightTone = right_tone;
    gPillView.rightIconKey = rightIconKeyStr;
    gPillView.rightIconImage = resolvedIcon;
    gPillView.rightLabel = rightLabelStr;
    gPillView.rightText = rightStr;
    gPillView.rightPercent = right_percent;

    if (gBackdropView) {
        gBackdropView.pillOverlayView.leftTone = left_tone;
        gBackdropView.pillOverlayView.leftText = leftStr;
        gBackdropView.pillOverlayView.rightTone = right_tone;
        gBackdropView.pillOverlayView.rightIconKey = rightIconKeyStr;
        gBackdropView.pillOverlayView.rightIconImage = resolvedIcon;
        gBackdropView.pillOverlayView.rightLabel = rightLabelStr;
        gBackdropView.pillOverlayView.rightText = rightStr;
        gBackdropView.pillOverlayView.rightPercent = right_percent;
    }

    NSScreen *screen = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
    if (screen) {
        keylineAnchorPillToScreen(screen);
    } else {
        [gPillView setNeedsDisplay:YES];
        if (gBackdropView) [gBackdropView.pillOverlayView setNeedsDisplay:YES];
    }
    if (!gStageActive) {
        keylineUpdateIslandHitState(NO);
    }
}

void keyline_island_configure_window(void *ns_window_ptr) {
    if (!ns_window_ptr) return;
    NSWindow *carrierWin = (__bridge NSWindow *)ns_window_ptr;

    keylineEnsurePillWindow();
    keylineEnsureBackdropHierarchy(carrierWin);
    if (gStagePanel) {
        keylineSwizzleConstrainFrameOnWindow(gStagePanel);
        keylineInstallAcceptsFirstMouseForViewTree(gStagePanel.contentView);
    }
    keylineEnsureMouseMonitorsInstalled();
    keylineUpdateIslandHitState(YES);
}

void keyline_island_set_hit_rect(
    void *ns_window_ptr,
    double x,
    double y,
    double w,
    double h,
    int expanded
) {
    NSWindow *stageWin = keylineResolveStageWindow(ns_window_ptr);
    if (stageWin) {
        keylineInstallAcceptsFirstMouseForViewTree(stageWin.contentView);
    }
    gHitX = x;
    gHitY = y;
    gHitW = MAX(0.0, w);
    gHitH = MAX(0.0, h);
    gIslandExpanded = expanded != 0;
    keylineUpdateIslandHitState(YES);
}

int keyline_island_screen_metrics(
    int follow_cursor,
    double *screen_x,
    double *screen_y,
    double *screen_w,
    double *screen_h,
    double *menu_bar_h,
    double *notch_w,
    double *notch_h,
    double *scale,
    int *has_notch
) {
    NSScreen *screen = keylineResolveIslandScreen(follow_cursor);
    if (!screen) return 0;

    NSRect frame = screen.frame;
    NSRect visible = screen.visibleFrame;
    double topInset = MAX(0.0, NSMaxY(frame) - NSMaxY(visible));
    double statusThickness = [NSStatusBar systemStatusBar].thickness;
    double exactBarH = topInset > 0.5 ? topInset : (statusThickness > 0.5 ? statusThickness : 24.0);
    double backingScale = screen.backingScaleFactor > 0.0 ? screen.backingScaleFactor : 2.0;

    int detectedNotch = 0;
    double detectedNotchW = 0.0;
    double detectedNotchH = exactBarH;

    if (@available(macOS 12.0, *)) {
        NSEdgeInsets safe = screen.safeAreaInsets;
        NSRect auxLeft = screen.auxiliaryTopLeftArea;
        NSRect auxRight = screen.auxiliaryTopRightArea;
        if (safe.top > 0.5 && auxLeft.size.width > 0.5 && auxRight.size.width > 0.5) {
            detectedNotch = 1;
            detectedNotchH = safe.top;
            double gap = frame.size.width - auxLeft.size.width - auxRight.size.width;
            if (gap < 120.0) gap = 180.0;
            if (gap > 320.0) gap = 320.0;
            detectedNotchW = gap;
            exactBarH = topInset > 0.5 ? topInset : safe.top;
        }
    }

    if (screen_x) *screen_x = frame.origin.x;
    if (screen_y) *screen_y = frame.origin.y;
    if (screen_w) *screen_w = frame.size.width;
    if (screen_h) *screen_h = frame.size.height;
    if (menu_bar_h) *menu_bar_h = exactBarH;
    if (notch_w) *notch_w = detectedNotchW;
    if (notch_h) *notch_h = detectedNotchH;
    if (scale) *scale = backingScale;
    if (has_notch) *has_notch = detectedNotch;
    return 1;
}

int keyline_island_set_frame_top_center(
    void *ns_window_ptr,
    double width,
    double height,
    double top_offset,
    int follow_cursor
) {
    if (!ns_window_ptr) return 0;
    keylineResolveStageWindow(ns_window_ptr);
    gFollowCursorDisplay = follow_cursor != 0;
    gRequestedStageW = width;
    gRequestedStageH = height;
    gRequestedTopOffset = MAX(0.0, top_offset);

    NSScreen *screen = keylineResolveIslandScreen(follow_cursor);
    if (!screen) return 0;
    keylineAnchorBothToScreen(screen);
    keylineUpdateIslandHitState(YES);
    return 1;
}
