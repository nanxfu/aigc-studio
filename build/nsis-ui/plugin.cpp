// AigcSetupUI — Minimalist darkroom NSIS UI plugin (pure Win32 + GDI+ + DWM).
// Designed for x86-unicode NSIS 3 used by electron-builder.
// Zero third-party DLL dependencies; compiles cleanly with both MinGW-w64 (i686) and MSVC (x86).

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif

#include <windows.h>
#include <commctrl.h>
#include <dwmapi.h>
#include <gdiplus.h>
#include <objidl.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>

#include "nsis_api.h"

#ifndef DWMWA_WINDOW_CORNER_PREFERENCE
#define DWMWA_WINDOW_CORNER_PREFERENCE 33
#endif
#ifndef DWMWA_BORDER_COLOR
#define DWMWA_BORDER_COLOR 34
#endif
#ifndef DWMWCP_ROUND
#define DWMWCP_ROUND 2
#endif
#ifndef DWMWA_USE_IMMERSIVE_DARK_MODE
#define DWMWA_USE_IMMERSIVE_DARK_MODE 20
#endif
#ifndef PBM_GETRANGE
#define PBM_GETRANGE (WM_USER + 7)
#endif
#ifndef PBM_GETPOS
#define PBM_GETPOS (WM_USER + 8)
#endif

using Gdiplus::Bitmap;
using Gdiplus::Color;
using Gdiplus::Font;
using Gdiplus::FontFamily;
using Gdiplus::Graphics;
using Gdiplus::GraphicsPath;
using Gdiplus::Image;
using Gdiplus::LinearGradientBrush;
using Gdiplus::Pen;
using Gdiplus::PointF;
using Gdiplus::RectF;
using Gdiplus::SolidBrush;
using Gdiplus::StringAlignmentCenter;
using Gdiplus::StringAlignmentNear;
using Gdiplus::StringFormat;
using Gdiplus::StringTrimmingEllipsisPath;

namespace {

// ---- Layout constants (logical px @ 96 DPI) ----
constexpr int kWinW = 520;
constexpr int kWinH = 360;
constexpr float kCornerR = 16.0f;

// ---- Brand palette (darkroom minimal) ----
const Color kBgTop(255, 22, 22, 26);         // #16161A
const Color kBgBot(255, 14, 14, 17);         // #0E0E11
const Color kSurface(255, 29, 29, 34);       // #1D1D22
const Color kSurfaceHover(255, 42, 42, 50);  // #2A2A32
const Color kBorderWin(26, 255, 255, 255);
const Color kBorderField(32, 255, 255, 255);
const Color kBorderFieldHover(58, 255, 255, 255);
const Color kAccent(255, 230, 97, 62);       // #E6613E safelight
const Color kAccentHover(255, 240, 110, 75);
const Color kAccentDown(255, 212, 85, 53);
const Color kTrackBg(255, 44, 44, 52);
const Color kTextPri(255, 245, 245, 242);
const Color kTextSec(255, 150, 150, 158);
const Color kTextMuted(255, 112, 112, 122);
const Color kCtrlIcon(205, 148, 148, 158);
const Color kCtrlIconHover(255, 240, 240, 242);

constexpr UINT kMsgSetMode = WM_APP + 10;
constexpr UINT kMsgCloseUi = WM_APP + 11;
constexpr UINT kMsgSetProgress = WM_APP + 12;
constexpr UINT kMsgAttachProg = WM_APP + 13;
constexpr UINT_PTR kTimerAnim = 1;

enum UiMode {
    MODE_INSTALL_START = 0,
    MODE_INSTALL_CUSTOM = 1,
    MODE_INSTALLING = 2,
    MODE_INSTALL_DONE = 3,
    MODE_UNINSTALL_CONFIRM = 4,
    MODE_UNINSTALLING = 5,
    MODE_UNINSTALL_DONE = 6
};

enum HitId {
    HIT_NONE = 0,
    HIT_MIN = 1,
    HIT_CLOSE = 2,
    HIT_PRIMARY = 3,
    HIT_CUSTOM_LINK = 4,
    HIT_CHANGE_DIR = 5,
    HIT_CHECK_DESKTOP = 6,
    HIT_CHECK_STARTMENU = 7,
    HIT_BACK = 8
};

struct UiState {
    HINSTANCE hInst = nullptr;
    HWND hwnd = nullptr;
    HWND nsisParent = nullptr;
    HWND nsisProgress = nullptr;
    HANDLE thread = nullptr;
    HANDLE readyEvent = nullptr;
    HANDLE decisionEvent = nullptr;
    CRITICAL_SECTION lock;
    bool lockInit = false;

    ULONG_PTR gdipToken = 0;
    Bitmap* iconBmp = nullptr;

    UiMode mode = MODE_INSTALL_START;
    float dpiScale = 1.0f;
    bool isWin11Rounded = false;

    std::wstring iconPath;
    std::wstring appName = L"AIGC Studio";
    std::wstring appFolder = L"AIGC Studio";
    std::wstring installDir = L"";
    std::wstring freeSpaceText = L"";

    bool createDesktop = true;
    bool createStartMenu = true;

    // Progress (0.0 .. 100.0)
    float targetPct = 0.0f;
    float displayPct = 0.0f;
    float softCeiling = 88.0f;
    int lastRawPos = -1;
    DWORD installStartTick = 0;
    bool manualProgress = false;

    // Interaction
    HitId hover = HIT_NONE;
    HitId pressed = HIT_NONE;
    bool trackingMouse = false;

    // Decision returned to NSIS main thread
    std::wstring decision = L"cancel";
    bool waitingDecision = false;
    bool pluginCallbackRegistered = false;
    bool closing = false;
};

UiState g;

void EnsureLock() {
    if (!g.lockInit) {
        InitializeCriticalSection(&g.lock);
        g.lockInit = true;
    }
}

bool CheckIsWin11OrLater() {
    using RtlGetVersionFn = LONG(WINAPI*)(OSVERSIONINFOW*);
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (!ntdll) return false;
    auto fn = reinterpret_cast<RtlGetVersionFn>(GetProcAddress(ntdll, "RtlGetVersion"));
    if (!fn) return false;
    OSVERSIONINFOW info{};
    info.dwOSVersionInfoSize = sizeof(info);
    if (fn(&info) != 0) return false;
    return (info.dwMajorVersion > 10) || (info.dwMajorVersion == 10 && info.dwBuildNumber >= 22000);
}

bool TryEnablePerMonitorDpi() {
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (!user32) return false;

    using SetThreadCtxFn = HANDLE(WINAPI*)(HANDLE);
    auto setThreadCtx = reinterpret_cast<SetThreadCtxFn>(GetProcAddress(user32, "SetThreadDpiAwarenessContext"));
    if (setThreadCtx) {
        // Thread-level DPI awareness works even after NSIS creates its hidden host window.
        // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)-4
        HANDLE prev = setThreadCtx(reinterpret_cast<HANDLE>(static_cast<INT_PTR>(-4)));
        if (prev != nullptr) return true;
        // Fallback: DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE = (HANDLE)-3
        prev = setThreadCtx(reinterpret_cast<HANDLE>(static_cast<INT_PTR>(-3)));
        if (prev != nullptr) return true;
    }

    using SetProcCtxFn = BOOL(WINAPI*)(HANDLE);
    auto setProcCtx = reinterpret_cast<SetProcCtxFn>(GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
    if (setProcCtx && setProcCtx(reinterpret_cast<HANDLE>(static_cast<INT_PTR>(-4)))) {
        return true;
    }
    return false;
}

bool IsCurrentThreadDpiAware() {
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (!user32) return false;
    using GetThreadCtxFn = HANDLE(WINAPI*)();
    using GetAwarenessFn = int(WINAPI*)(HANDLE);
    auto getThreadCtx = reinterpret_cast<GetThreadCtxFn>(GetProcAddress(user32, "GetThreadDpiAwarenessContext"));
    auto getAwareness = reinterpret_cast<GetAwarenessFn>(GetProcAddress(user32, "GetAwarenessFromDpiAwarenessContext"));
    if (getThreadCtx && getAwareness) {
        // DPI_AWARENESS_UNAWARE = 0
        return getAwareness(getThreadCtx()) != 0;
    }
    return false;
}

float QueryDpiScale(HWND hwnd) {
    if (!IsCurrentThreadDpiAware()) {
        // System already bitmap-scales unaware threads; drawing with >1.0f would double-scale!
        return 1.0f;
    }
    using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (user32) {
        auto fn = reinterpret_cast<GetDpiForWindowFn>(GetProcAddress(user32, "GetDpiForWindow"));
        if (fn && hwnd) {
            UINT dpi = fn(hwnd);
            if (dpi >= 72 && dpi <= 480) return static_cast<float>(dpi) / 96.0f;
        }
    }
    HDC hdc = GetDC(hwnd);
    if (!hdc) return 1.0f;
    int dpi = GetDeviceCaps(hdc, LOGPIXELSY);
    ReleaseDC(hwnd, hdc);
    return (dpi >= 72 && dpi <= 480) ? static_cast<float>(dpi) / 96.0f : 1.0f;
}

void UpdateFreeSpaceText(const std::wstring& dir) {
    std::wstring probe = dir;
    while (!probe.empty()) {
        DWORD attr = GetFileAttributesW(probe.c_str());
        if (attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY)) {
            break;
        }
        size_t pos = probe.find_last_of(L"\\/");
        if (pos == std::wstring::npos) {
            if (probe.size() >= 2 && probe[1] == L':') {
                probe = probe.substr(0, 2) + L"\\";
            }
            break;
        }
        if (pos <= 2 && probe.size() >= 2 && probe[1] == L':') {
            probe = probe.substr(0, 2) + L"\\";
            break;
        }
        probe.resize(pos);
    }
    if (probe.empty() && dir.size() >= 2 && dir[1] == L':') {
        probe = dir.substr(0, 2) + L"\\";
    }
    ULARGE_INTEGER avail{};
    if (GetDiskFreeSpaceExW(probe.c_str(), &avail, nullptr, nullptr)) {
        double gb = static_cast<double>(avail.QuadPart) / (1024.0 * 1024.0 * 1024.0);
        wchar_t buf[64]{};
        if (gb >= 100.0) {
            swprintf(buf, 64, L"可用 %.0f GB", gb);
        } else if (gb >= 10.0) {
            swprintf(buf, 64, L"可用 %.1f GB", gb);
        } else if (gb >= 1.0) {
            swprintf(buf, 64, L"可用 %.2f GB", gb);
        } else {
            double mb = static_cast<double>(avail.QuadPart) / (1024.0 * 1024.0);
            swprintf(buf, 64, L"可用 %.0f MB", mb);
        }
        g.freeSpaceText = buf;
    } else {
        g.freeSpaceText.clear();
    }
}

void EnsureAppFolderSuffix(std::wstring& path) {
    while (path.size() > 3 && (path.back() == L'\\' || path.back() == L'/')) {
        path.pop_back();
    }
    if (path.empty() || g.appFolder.empty()) return;
    std::wstring lowerPath = path;
    std::wstring lowerName = g.appFolder;
    std::transform(lowerPath.begin(), lowerPath.end(), lowerPath.begin(), ::towlower);
    std::transform(lowerName.begin(), lowerName.end(), lowerName.begin(), ::towlower);
    if (lowerPath.find(lowerName) == std::wstring::npos) {
        if (path.back() != L'\\' && path.back() != L'/') path += L'\\';
        path += g.appFolder;
    }
}

void LoadBrandIcon() {
    if (g.iconBmp) {
        delete g.iconBmp;
        g.iconBmp = nullptr;
    }
    if (!g.iconPath.empty()) {
        auto* bmp = new Bitmap(g.iconPath.c_str());
        if (bmp->GetLastStatus() == Gdiplus::Ok) {
            g.iconBmp = bmp;
            return;
        }
        delete bmp;
    }
}

void MakeRoundRectPath(GraphicsPath& path, const RectF& r, float radius) {
    float d = radius * 2.0f;
    if (d > r.Width) d = r.Width;
    if (d > r.Height) d = r.Height;
    path.Reset();
    path.AddArc(r.X, r.Y, d, d, 180.0f, 90.0f);
    path.AddArc(r.X + r.Width - d, r.Y, d, d, 270.0f, 90.0f);
    path.AddArc(r.X + r.Width - d, r.Y + r.Height - d, d, d, 0.0f, 90.0f);
    path.AddArc(r.X, r.Y + r.Height - d, d, d, 90.0f, 90.0f);
    path.CloseFigure();
}

RectF ScaledRect(float x, float y, float w, float h) {
    float s = g.dpiScale;
    return RectF(x * s, y * s, w * s, h * s);
}

RectF GetHitRect(HitId id, UiMode mode) {
    if (id == HIT_MIN) return ScaledRect(kWinW - 68, 8, 28, 28);
    if (id == HIT_CLOSE) return ScaledRect(kWinW - 38, 8, 28, 28);

    switch (mode) {
        case MODE_INSTALL_START:
            if (id == HIT_PRIMARY) return ScaledRect(164, 232, 192, 44);
            if (id == HIT_CUSTOM_LINK) return ScaledRect(190, 292, 140, 28);
            break;
        case MODE_INSTALL_CUSTOM:
            if (id == HIT_CHANGE_DIR) return ScaledRect(kWinW - 114, 117, 65, 28);
            if (id == HIT_CHECK_DESKTOP) return ScaledRect(40, 204, 180, 28);
            if (id == HIT_CHECK_STARTMENU) return ScaledRect(40, 238, 180, 28);
            if (id == HIT_BACK) return ScaledRect(34, 296, 68, 36);
            if (id == HIT_PRIMARY) return ScaledRect(kWinW - 164, 294, 124, 42);
            break;
        case MODE_INSTALL_DONE:
        case MODE_UNINSTALL_CONFIRM:
        case MODE_UNINSTALL_DONE:
            if (id == HIT_PRIMARY) return ScaledRect(164, 234, 192, 44);
            break;
        default:
            break;
    }
    return RectF(0, 0, 0, 0);
}

HitId HitTest(POINT pt, UiMode mode) {
    static const HitId kIds[] = {
        HIT_CLOSE, HIT_MIN, HIT_PRIMARY, HIT_CUSTOM_LINK,
        HIT_CHANGE_DIR, HIT_CHECK_DESKTOP, HIT_CHECK_STARTMENU, HIT_BACK
    };
    float px = static_cast<float>(pt.x);
    float py = static_cast<float>(pt.y);
    for (HitId id : kIds) {
        if (id == HIT_CLOSE && (mode == MODE_INSTALLING || mode == MODE_UNINSTALLING)) {
            continue;
        }
        RectF r = GetHitRect(id, mode);
        if (r.Width > 0 && r.Contains(px, py)) return id;
    }
    return HIT_NONE;
}

void DrawCenteredText(Graphics& gr, const wchar_t* text, const Font& font, float yLogical, const Color& color) {
    float s = g.dpiScale;
    StringFormat fmt;
    fmt.SetAlignment(StringAlignmentCenter);
    fmt.SetLineAlignment(StringAlignmentNear);
    SolidBrush br(color);
    RectF box(0, yLogical * s, kWinW * s, 60.0f * s);
    gr.DrawString(text, -1, &font, box, &fmt, &br);
}

void DrawIconWithShadow(Graphics& gr, float sizeLogical, float yLogical, bool showBadge) {
    float s = g.dpiScale;
    float sz = sizeLogical * s;
    float x = (kWinW * s - sz) * 0.5f;
    float y = yLogical * s;

    // Soft layered drop shadow behind the tile
    for (int i = 3; i >= 1; --i) {
        float expand = static_cast<float>(i) * 3.0f * s;
        float dy = (5.0f + i * 2.0f) * s;
        RectF sr(x - expand * 0.5f, y + dy - expand * 0.25f, sz + expand, sz + expand * 0.5f);
        GraphicsPath sp;
        MakeRoundRectPath(sp, sr, sz * 0.22f + expand * 0.25f);
        SolidBrush sb(Color(static_cast<BYTE>(28 - i * 6), 0, 0, 0));
        gr.FillPath(&sb, &sp);
    }

    if (g.iconBmp) {
        gr.DrawImage(g.iconBmp, RectF(x, y, sz, sz));
    } else {
        // Minimal geometric fallback
        RectF fr(x, y, sz, sz);
        GraphicsPath fp;
        MakeRoundRectPath(fp, fr, sz * 0.22f);
        SolidBrush fb(Color(255, 25, 25, 29));
        gr.FillPath(&fb, &fp);
        Pen pen(Color(40, 255, 255, 255), 1.0f * s);
        gr.DrawPath(&pen, &fp);
    }

    if (showBadge) {
        float br = 13.0f * s;
        float cx = x + sz - 4.0f * s;
        float cy = y + sz - 6.0f * s;
        SolidBrush ring(kBgTop);
        gr.FillEllipse(&ring, cx - br - 2.5f * s, cy - br - 2.5f * s, (br + 2.5f * s) * 2.0f, (br + 2.5f * s) * 2.0f);
        SolidBrush fill(kAccent);
        gr.FillEllipse(&fill, cx - br, cy - br, br * 2.0f, br * 2.0f);
        Pen ck(Color(255, 255, 255, 255), 2.2f * s);
        ck.SetStartCap(Gdiplus::LineCapRound);
        ck.SetEndCap(Gdiplus::LineCapRound);
        ck.SetLineJoin(Gdiplus::LineJoinRound);
        PointF pts[3] = {
            PointF(cx - 5.5f * s, cy + 0.2f * s),
            PointF(cx - 1.8f * s, cy + 4.0f * s),
            PointF(cx + 5.8f * s, cy - 3.8f * s)
        };
        gr.DrawLines(&ck, pts, 3);
    }
}

void DrawPrimaryButton(Graphics& gr, const RectF& r, const wchar_t* label, const Font& font, bool isHover, bool isDown) {
    float s = g.dpiScale;
    GraphicsPath path;
    MakeRoundRectPath(path, r, 10.0f * s);
    SolidBrush br(isDown ? kAccentDown : (isHover ? kAccentHover : kAccent));
    gr.FillPath(&br, &path);

    StringFormat fmt;
    fmt.SetAlignment(StringAlignmentCenter);
    fmt.SetLineAlignment(StringAlignmentCenter);
    SolidBrush tb(Color(255, 255, 255, 255));
    gr.DrawString(label, -1, &font, r, &fmt, &tb);
}

void DrawCheckboxRow(Graphics& gr, const RectF& row, bool checked, const wchar_t* label, const Font& font, bool isHover) {
    float s = g.dpiScale;
    float boxSz = 16.0f * s;
    RectF box(row.X + 2.0f * s, row.Y + (row.Height - boxSz) * 0.5f, boxSz, boxSz);
    GraphicsPath bp;
    MakeRoundRectPath(bp, box, 4.0f * s);
    if (checked) {
        SolidBrush fb(isHover ? kAccentHover : kAccent);
        gr.FillPath(&fb, &bp);
        Pen ck(Color(255, 255, 255, 255), 1.9f * s);
        ck.SetStartCap(Gdiplus::LineCapRound);
        ck.SetEndCap(Gdiplus::LineCapRound);
        ck.SetLineJoin(Gdiplus::LineJoinRound);
        PointF pts[3] = {
            PointF(box.X + 3.8f * s, box.Y + 8.0f * s),
            PointF(box.X + 6.9f * s, box.Y + 11.2f * s),
            PointF(box.X + 12.2f * s, box.Y + 5.0f * s)
        };
        gr.DrawLines(&ck, pts, 3);
    } else {
        SolidBrush fb(kSurface);
        gr.FillPath(&fb, &bp);
        Pen pen(isHover ? kBorderFieldHover : kBorderField, 1.0f * s);
        gr.DrawPath(&pen, &bp);
    }

    StringFormat fmt;
    fmt.SetAlignment(StringAlignmentNear);
    fmt.SetLineAlignment(StringAlignmentCenter);
    SolidBrush tb(isHover ? Color(255, 255, 255, 255) : Color(242, 245, 245, 242));
    RectF tr(box.X + box.Width + 11.0f * s, row.Y, row.Width - box.Width - 11.0f * s, row.Height);
    gr.DrawString(label, -1, &font, tr, &fmt, &tb);
}

void DrawChromeControls(Graphics& gr, UiMode mode) {
    float s = g.dpiScale;
    bool allowClose = (mode != MODE_INSTALLING && mode != MODE_UNINSTALLING);

    // Minimize
    RectF rm = GetHitRect(HIT_MIN, mode);
    if (g.hover == HIT_MIN || g.pressed == HIT_MIN) {
        GraphicsPath hp;
        MakeRoundRectPath(hp, rm, 6.0f * s);
        SolidBrush hb(Color(g.pressed == HIT_MIN ? 38 : 22, 255, 255, 255));
        gr.FillPath(&hb, &hp);
    }
    Pen pm(g.hover == HIT_MIN ? kCtrlIconHover : kCtrlIcon, 1.5f * s);
    float mcx = rm.X + rm.Width * 0.5f;
    float mcy = rm.Y + rm.Height * 0.5f;
    gr.DrawLine(&pm, mcx - 5.2f * s, mcy, mcx + 5.2f * s, mcy);

    // Close
    RectF rc = GetHitRect(HIT_CLOSE, mode);
    if (allowClose && (g.hover == HIT_CLOSE || g.pressed == HIT_CLOSE)) {
        GraphicsPath hp;
        MakeRoundRectPath(hp, rc, 6.0f * s);
        SolidBrush hb(Color(g.pressed == HIT_CLOSE ? 210 : 175, 210, 62, 52));
        gr.FillPath(&hb, &hp);
    }
    Color closeCol = !allowClose ? Color(80, 120, 120, 130)
                                 : (g.hover == HIT_CLOSE ? Color(255, 255, 255, 255) : kCtrlIcon);
    Pen pc(closeCol, 1.5f * s);
    pc.SetStartCap(Gdiplus::LineCapRound);
    pc.SetEndCap(Gdiplus::LineCapRound);
    float ccx = rc.X + rc.Width * 0.5f;
    float ccy = rc.Y + rc.Height * 0.5f;
    gr.DrawLine(&pc, ccx - 4.6f * s, ccy - 4.6f * s, ccx + 4.6f * s, ccy + 4.6f * s);
    gr.DrawLine(&pc, ccx + 4.6f * s, ccy - 4.6f * s, ccx - 4.6f * s, ccy + 4.6f * s);
}

void DrawProgressBar(Graphics& gr, float pct) {
    float s = g.dpiScale;
    float clamped = (std::max)(0.0f, (std::min)(100.0f, pct));
    RectF track = ScaledRect(96, 236, kWinW - 192, 6);
    GraphicsPath tp;
    MakeRoundRectPath(tp, track, 3.0f * s);
    SolidBrush tb(kTrackBg);
    gr.FillPath(&tb, &tp);

    if (clamped > 0.5f) {
        float fw = (std::max)(track.Height, track.Width * (clamped / 100.0f));
        RectF fill(track.X, track.Y, fw, track.Height);
        GraphicsPath fp;
        MakeRoundRectPath(fp, fill, 3.0f * s);
        SolidBrush fb(kAccent);
        gr.FillPath(&fb, &fp);
    }
}

void PaintWindow(HWND hwnd) {
    PAINTSTRUCT ps{};
    HDC hdc = BeginPaint(hwnd, &ps);
    RECT rc{};
    GetClientRect(hwnd, &rc);
    int pw = rc.right - rc.left;
    int ph = rc.bottom - rc.top;
    if (pw <= 0 || ph <= 0) {
        EndPaint(hwnd, &ps);
        return;
    }

    // Double buffer
    HDC memDC = CreateCompatibleDC(hdc);
    HBITMAP memBmp = CreateCompatibleBitmap(hdc, pw, ph);
    HGDIOBJ oldBmp = SelectObject(memDC, memBmp);

    {
        Graphics gr(memDC);
        gr.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
        gr.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
        gr.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);
        gr.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);

        float s = g.dpiScale;
        RectF full(0, 0, static_cast<float>(pw), static_cast<float>(ph));

        // Background gradient
        LinearGradientBrush bgBrush(
            PointF(0, 0),
            PointF(0, static_cast<float>(ph)),
            kBgTop,
            kBgBot
        );
        gr.FillRectangle(&bgBrush, full);

        EnterCriticalSection(&g.lock);
        UiMode mode = g.mode;
        float dispPct = g.displayPct;
        std::wstring dir = g.installDir;
        std::wstring freeText = g.freeSpaceText;
        std::wstring appName = g.appName;
        bool desk = g.createDesktop;
        bool menu = g.createStartMenu;
        LeaveCriticalSection(&g.lock);

        // Very subtle safelight aura on hero screens
        if (mode != MODE_INSTALL_CUSTOM) {
            float gcx = full.Width * 0.5f;
            float gcy = full.Height * 0.30f;
            float maxR = 148.0f * s;
            Gdiplus::GraphicsPath gp;
            gp.AddEllipse(gcx - maxR, gcy - maxR, maxR * 2.0f, maxR * 2.0f);
            Gdiplus::PathGradientBrush pgb(&gp);
            pgb.SetCenterPoint(PointF(gcx, gcy));
            pgb.SetCenterColor(Color(24, 230, 97, 62));
            Color surr[1] = { Color(0, 230, 97, 62) };
            int count = 1;
            pgb.SetSurroundColors(surr, &count);
            gr.FillPath(&pgb, &gp);
        }

        // Fonts
        FontFamily ffCn(L"Microsoft YaHei UI");
        FontFamily ffUi(L"Segoe UI");
        const FontFamily& ffMain = ffCn.IsAvailable() ? ffCn : ffUi;
        const FontFamily& ffBrand = ffUi.IsAvailable() ? ffUi : ffMain;

        Font fBrand(&ffBrand, 26.0f * s, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
        Font fHead(&ffMain, 20.0f * s, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
        Font fHeadSm(&ffMain, 18.0f * s, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
        Font fBtn(&ffMain, 15.0f * s, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
        Font fBtnSm(&ffMain, 14.0f * s, Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
        Font fBody(&ffMain, 14.0f * s, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
        Font fPath(&ffBrand, 14.0f * s, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
        Font fMeta(&ffMain, 12.5f * s, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
        Font fSmallBtn(&ffMain, 12.5f * s, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);

        // Minimal top-right window controls
        DrawChromeControls(gr, mode);

        switch (mode) {
            case MODE_INSTALL_START: {
                DrawIconWithShadow(gr, 80.0f, 72.0f, false);
                DrawCenteredText(gr, appName.c_str(), fBrand, 174.0f, kTextPri);
                DrawPrimaryButton(
                    gr, GetHitRect(HIT_PRIMARY, mode), L"安装", fBtn,
                    g.hover == HIT_PRIMARY, g.pressed == HIT_PRIMARY
                );
                DrawCenteredText(
                    gr, L"自定义安装位置", fMeta, 297.0f,
                    g.hover == HIT_CUSTOM_LINK ? kTextPri : kTextMuted
                );
                break;
            }

            case MODE_INSTALL_CUSTOM: {
                // Header
                if (g.iconBmp) {
                    gr.DrawImage(g.iconBmp, ScaledRect(40, 42, 28, 28));
                }
                {
                    SolidBrush tb(kTextPri);
                    StringFormat fmt;
                    fmt.SetAlignment(StringAlignmentNear);
                    fmt.SetLineAlignment(StringAlignmentCenter);
                    gr.DrawString(L"安装位置", -1, &fHeadSm, ScaledRect(78, 40, 260, 32), &fmt, &tb);
                }

                // Path card
                RectF field = ScaledRect(40, 108, kWinW - 80, 46);
                GraphicsPath fp;
                MakeRoundRectPath(fp, field, 10.0f * s);
                SolidBrush fbg(kSurface);
                gr.FillPath(&fbg, &fp);
                Pen fpen(g.hover == HIT_CHANGE_DIR ? kBorderFieldHover : kBorderField, 1.0f * s);
                gr.DrawPath(&fpen, &fp);

                {
                    StringFormat fmt;
                    fmt.SetAlignment(StringAlignmentNear);
                    fmt.SetLineAlignment(StringAlignmentCenter);
                    fmt.SetTrimming(StringTrimmingEllipsisPath);
                    fmt.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
                    SolidBrush tb(kTextPri);
                    RectF pathBox(field.X + 16.0f * s, field.Y, field.Width - 102.0f * s, field.Height);
                    gr.DrawString(dir.c_str(), -1, &fPath, pathBox, &fmt, &tb);
                }

                // Change button
                RectF cb = GetHitRect(HIT_CHANGE_DIR, mode);
                GraphicsPath cp;
                MakeRoundRectPath(cp, cb, 7.0f * s);
                SolidBrush cbg(g.hover == HIT_CHANGE_DIR ? Color(255, 56, 56, 66) : kSurfaceHover);
                gr.FillPath(&cbg, &cp);
                {
                    StringFormat fmt;
                    fmt.SetAlignment(StringAlignmentCenter);
                    fmt.SetLineAlignment(StringAlignmentCenter);
                    SolidBrush tb(kTextPri);
                    gr.DrawString(L"更改", -1, &fSmallBtn, cb, &fmt, &tb);
                }

                // Single clean free-space readout
                if (!freeText.empty()) {
                    SolidBrush tb(kTextMuted);
                    StringFormat fmt;
                    fmt.SetAlignment(StringAlignmentNear);
                    fmt.SetLineAlignment(StringAlignmentNear);
                    gr.DrawString(freeText.c_str(), -1, &fMeta, ScaledRect(42, 166, 260, 24), &fmt, &tb);
                }

                // 2 clean shortcut toggles
                DrawCheckboxRow(gr, GetHitRect(HIT_CHECK_DESKTOP, mode), desk, L"桌面快捷方式", fBody, g.hover == HIT_CHECK_DESKTOP);
                DrawCheckboxRow(gr, GetHitRect(HIT_CHECK_STARTMENU, mode), menu, L"开始菜单", fBody, g.hover == HIT_CHECK_STARTMENU);

                // Bottom actions (no divider clutter)
                {
                    StringFormat fmt;
                    fmt.SetAlignment(StringAlignmentNear);
                    fmt.SetLineAlignment(StringAlignmentCenter);
                    SolidBrush tb(g.hover == HIT_BACK ? kTextPri : kTextSec);
                    gr.DrawString(L"返回", -1, &fBody, ScaledRect(42, 294, 60, 40), &fmt, &tb);
                }
                DrawPrimaryButton(
                    gr, GetHitRect(HIT_PRIMARY, mode), L"开始安装", fBtnSm,
                    g.hover == HIT_PRIMARY, g.pressed == HIT_PRIMARY
                );
                break;
            }

            case MODE_INSTALLING:
            case MODE_UNINSTALLING: {
                DrawIconWithShadow(gr, 72.0f, 92.0f, false);
                DrawCenteredText(gr, mode == MODE_INSTALLING ? L"正在安装" : L"正在卸载", fHeadSm, 188.0f, kTextPri);
                DrawProgressBar(gr, dispPct);
                wchar_t pctBuf[16]{};
                swprintf(pctBuf, 16, L"%d%%", static_cast<int>(std::round((std::max)(0.0f, (std::min)(100.0f, dispPct)))));
                DrawCenteredText(gr, pctBuf, fMeta, 258.0f, kTextMuted);
                break;
            }

            case MODE_INSTALL_DONE: {
                DrawIconWithShadow(gr, 80.0f, 72.0f, true);
                DrawCenteredText(gr, L"已就绪", fHead, 178.0f, kTextPri);
                DrawPrimaryButton(
                    gr, GetHitRect(HIT_PRIMARY, mode), L"启动", fBtn,
                    g.hover == HIT_PRIMARY, g.pressed == HIT_PRIMARY
                );
                break;
            }

            case MODE_UNINSTALL_CONFIRM: {
                DrawIconWithShadow(gr, 80.0f, 72.0f, false);
                std::wstring title = L"卸载 " + appName;
                DrawCenteredText(gr, title.c_str(), fHead, 176.0f, kTextPri);
                DrawPrimaryButton(
                    gr, GetHitRect(HIT_PRIMARY, mode), L"卸载", fBtn,
                    g.hover == HIT_PRIMARY, g.pressed == HIT_PRIMARY
                );
                break;
            }

            case MODE_UNINSTALL_DONE: {
                DrawIconWithShadow(gr, 80.0f, 72.0f, true);
                DrawCenteredText(gr, L"已卸载", fHead, 178.0f, kTextPri);
                DrawPrimaryButton(
                    gr, GetHitRect(HIT_PRIMARY, mode), L"完成", fBtn,
                    g.hover == HIT_PRIMARY, g.pressed == HIT_PRIMARY
                );
                break;
            }
        }

        // Crisp 1px inner border on top of everything
        if (!g.isWin11Rounded) {
            GraphicsPath bp;
            MakeRoundRectPath(bp, RectF(0.5f, 0.5f, full.Width - 1.5f, full.Height - 1.5f), kCornerR * s);
            Pen pen(kBorderWin, 1.0f * s);
            gr.DrawPath(&pen, &bp);
        } else {
            Pen pen(kBorderWin, 1.0f);
            gr.DrawRectangle(&pen, 0.0f, 0.0f, full.Width - 1.0f, full.Height - 1.0f);
        }
    }

    BitBlt(hdc, 0, 0, pw, ph, memDC, 0, 0, SRCCOPY);
    SelectObject(memDC, oldBmp);
    DeleteObject(memBmp);
    DeleteDC(memDC);
    EndPaint(hwnd, &ps);
}

void PickInstallFolder(HWND owner) {
    IFileOpenDialog* dlg = nullptr;
    HRESULT hr = CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dlg));
    if (FAILED(hr) || !dlg) return;

    DWORD opts = 0;
    dlg->GetOptions(&opts);
    dlg->SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
    dlg->SetTitle(L"选择安装位置");

    std::wstring currentDir;
    EnterCriticalSection(&g.lock);
    currentDir = g.installDir;
    LeaveCriticalSection(&g.lock);

    // Pre-select parent folder if current path doesn't exist yet
    std::wstring startDir = currentDir;
    while (!startDir.empty()) {
        DWORD attr = GetFileAttributesW(startDir.c_str());
        if (attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY)) break;
        size_t pos = startDir.find_last_of(L"\\/");
        if (pos == std::wstring::npos || (pos <= 2 && startDir.size() >= 2 && startDir[1] == L':')) {
            if (startDir.size() >= 2 && startDir[1] == L':') startDir = startDir.substr(0, 2) + L"\\";
            break;
        }
        startDir.resize(pos);
    }

    if (!startDir.empty()) {
        IShellItem* initItem = nullptr;
        if (SUCCEEDED(SHCreateItemFromParsingName(startDir.c_str(), nullptr, IID_PPV_ARGS(&initItem))) && initItem) {
            dlg->SetFolder(initItem);
            initItem->Release();
        }
    }

    if (SUCCEEDED(dlg->Show(owner))) {
        IShellItem* result = nullptr;
        if (SUCCEEDED(dlg->GetResult(&result)) && result) {
            PWSTR rawPath = nullptr;
            if (SUCCEEDED(result->GetDisplayName(SIGDN_FILESYSPATH, &rawPath)) && rawPath) {
                std::wstring chosen(rawPath);
                CoTaskMemFree(rawPath);
                EnsureAppFolderSuffix(chosen);
                EnterCriticalSection(&g.lock);
                g.installDir = chosen;
                UpdateFreeSpaceText(g.installDir);
                LeaveCriticalSection(&g.lock);
                InvalidateRect(owner, nullptr, FALSE);
            }
            result->Release();
        }
    }
    dlg->Release();
}

void CompleteDecision(const wchar_t* result) {
    EnterCriticalSection(&g.lock);
    g.decision = result;
    g.waitingDecision = false;
    LeaveCriticalSection(&g.lock);
    if (g.decisionEvent) SetEvent(g.decisionEvent);
}

void HandleClick(HWND hwnd, HitId id) {
    EnterCriticalSection(&g.lock);
    UiMode mode = g.mode;
    LeaveCriticalSection(&g.lock);

    if (id == HIT_MIN) {
        ShowWindow(hwnd, SW_MINIMIZE);
        return;
    }
    if (id == HIT_CLOSE) {
        if (mode == MODE_INSTALLING || mode == MODE_UNINSTALLING) return;
        if (mode == MODE_INSTALL_DONE || mode == MODE_UNINSTALL_DONE) {
            CompleteDecision(L"close");
        } else {
            CompleteDecision(L"cancel");
        }
        return;
    }

    switch (mode) {
        case MODE_INSTALL_START:
            if (id == HIT_CUSTOM_LINK) {
                EnterCriticalSection(&g.lock);
                g.mode = MODE_INSTALL_CUSTOM;
                UpdateFreeSpaceText(g.installDir);
                g.hover = HIT_NONE;
                g.pressed = HIT_NONE;
                LeaveCriticalSection(&g.lock);
                InvalidateRect(hwnd, nullptr, FALSE);
            } else if (id == HIT_PRIMARY) {
                EnterCriticalSection(&g.lock);
                g.mode = MODE_INSTALLING;
                g.targetPct = 4.0f;
                g.displayPct = 0.0f;
                g.softCeiling = 88.0f;
                g.lastRawPos = -1;
                g.installStartTick = GetTickCount();
                g.manualProgress = false;
                g.hover = HIT_NONE;
                g.pressed = HIT_NONE;
                LeaveCriticalSection(&g.lock);
                SetTimer(hwnd, kTimerAnim, 40, nullptr);
                InvalidateRect(hwnd, nullptr, FALSE);
                CompleteDecision(L"install");
            }
            break;

        case MODE_INSTALL_CUSTOM:
            if (id == HIT_BACK) {
                EnterCriticalSection(&g.lock);
                g.mode = MODE_INSTALL_START;
                g.hover = HIT_NONE;
                g.pressed = HIT_NONE;
                LeaveCriticalSection(&g.lock);
                InvalidateRect(hwnd, nullptr, FALSE);
            } else if (id == HIT_CHANGE_DIR) {
                PickInstallFolder(hwnd);
            } else if (id == HIT_CHECK_DESKTOP) {
                EnterCriticalSection(&g.lock);
                g.createDesktop = !g.createDesktop;
                LeaveCriticalSection(&g.lock);
                InvalidateRect(hwnd, nullptr, FALSE);
            } else if (id == HIT_CHECK_STARTMENU) {
                EnterCriticalSection(&g.lock);
                g.createStartMenu = !g.createStartMenu;
                LeaveCriticalSection(&g.lock);
                InvalidateRect(hwnd, nullptr, FALSE);
            } else if (id == HIT_PRIMARY) {
                EnterCriticalSection(&g.lock);
                g.mode = MODE_INSTALLING;
                g.targetPct = 4.0f;
                g.displayPct = 0.0f;
                g.softCeiling = 88.0f;
                g.lastRawPos = -1;
                g.installStartTick = GetTickCount();
                g.manualProgress = false;
                g.hover = HIT_NONE;
                g.pressed = HIT_NONE;
                LeaveCriticalSection(&g.lock);
                SetTimer(hwnd, kTimerAnim, 40, nullptr);
                InvalidateRect(hwnd, nullptr, FALSE);
                CompleteDecision(L"install");
            }
            break;

        case MODE_INSTALL_DONE:
            if (id == HIT_PRIMARY) {
                CompleteDecision(L"launch");
            }
            break;

        case MODE_UNINSTALL_CONFIRM:
            if (id == HIT_PRIMARY) {
                EnterCriticalSection(&g.lock);
                g.mode = MODE_UNINSTALLING;
                g.targetPct = 8.0f;
                g.displayPct = 0.0f;
                g.softCeiling = 90.0f;
                g.lastRawPos = -1;
                g.installStartTick = GetTickCount();
                g.manualProgress = false;
                g.hover = HIT_NONE;
                g.pressed = HIT_NONE;
                LeaveCriticalSection(&g.lock);
                SetTimer(hwnd, kTimerAnim, 40, nullptr);
                InvalidateRect(hwnd, nullptr, FALSE);
                CompleteDecision(L"uninstall");
            }
            break;

        case MODE_UNINSTALL_DONE:
            if (id == HIT_PRIMARY) {
                CompleteDecision(L"close");
            }
            break;

        default:
            break;
    }
}

void UpdateProgressTick(HWND hwnd) {
    EnterCriticalSection(&g.lock);
    UiMode mode = g.mode;
    if (mode != MODE_INSTALLING && mode != MODE_UNINSTALLING) {
        LeaveCriticalSection(&g.lock);
        KillTimer(hwnd, kTimerAnim);
        return;
    }

    HWND hProg = g.nsisProgress;
    if (!g.manualProgress && hProg && IsWindow(hProg)) {
        PBRANGE rng{};
        SendMessageW(hProg, PBM_GETRANGE, 0, reinterpret_cast<LPARAM>(&rng));
        int span = rng.iHigh - rng.iLow;
        if (span <= 0) span = 30000;
        int pos = static_cast<int>(SendMessageW(hProg, PBM_GETPOS, 0, 0));
        if (pos > rng.iLow) {
            float rawPct = (static_cast<float>(pos - rng.iLow) / static_cast<float>(span)) * 96.0f;
            rawPct = (std::max)(0.0f, (std::min)(96.0f, rawPct));
            if (rawPct > g.targetPct) g.targetPct = rawPct;
            g.lastRawPos = pos;
        }
    }

    // Gentle asymptotic drift during heavy 7z extraction so bar never appears frozen
    DWORD elapsedMs = GetTickCount() - g.installStartTick;
    float timeConst = (mode == MODE_UNINSTALLING) ? 1800.0f : 45000.0f;
    float drift = g.softCeiling * (1.0f - std::exp(-static_cast<float>(elapsedMs) / timeConst));
    if (drift > g.targetPct && g.targetPct < g.softCeiling) {
        g.targetPct = (std::min)(g.softCeiling, drift);
    }

    float prev = g.displayPct;
    g.displayPct += (g.targetPct - g.displayPct) * 0.16f;
    if (std::fabs(g.targetPct - g.displayPct) < 0.08f) g.displayPct = g.targetPct;
    bool changed = (std::fabs(g.displayPct - prev) >= 0.05f) ||
                   (static_cast<int>(std::round(g.displayPct)) != static_cast<int>(std::round(prev)));
    LeaveCriticalSection(&g.lock);

    if (changed) {
        InvalidateRect(hwnd, nullptr, FALSE);
    }
}

LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_PAINT:
            PaintWindow(hwnd);
            return 0;

        case WM_ERASEBKGND:
            return 1;

        case WM_NCHITTEST: {
            POINT pt{ static_cast<short>(LOWORD(lParam)), static_cast<short>(HIWORD(lParam)) };
            ScreenToClient(hwnd, &pt);
            EnterCriticalSection(&g.lock);
            UiMode mode = g.mode;
            LeaveCriticalSection(&g.lock);
            if (HitTest(pt, mode) != HIT_NONE) {
                return HTCLIENT;
            }
            return HTCAPTION;
        }

        case WM_SETCURSOR: {
            if (LOWORD(lParam) == HTCLIENT) {
                POINT pt{};
                GetCursorPos(&pt);
                ScreenToClient(hwnd, &pt);
                EnterCriticalSection(&g.lock);
                UiMode mode = g.mode;
                LeaveCriticalSection(&g.lock);
                HitId id = HitTest(pt, mode);
                if (id != HIT_NONE) {
                    SetCursor(LoadCursorW(nullptr, IDC_HAND));
                    return TRUE;
                }
            }
            return DefWindowProcW(hwnd, msg, wParam, lParam);
        }

        case WM_MOUSEMOVE: {
            if (!g.trackingMouse) {
                TRACKMOUSEEVENT tme{ sizeof(tme), TME_LEAVE, hwnd, 0 };
                TrackMouseEvent(&tme);
                g.trackingMouse = true;
            }
            POINT pt{ static_cast<short>(LOWORD(lParam)), static_cast<short>(HIWORD(lParam)) };
            EnterCriticalSection(&g.lock);
            UiMode mode = g.mode;
            LeaveCriticalSection(&g.lock);
            HitId id = HitTest(pt, mode);
            if (id != g.hover) {
                g.hover = id;
                InvalidateRect(hwnd, nullptr, FALSE);
            }
            return 0;
        }

        case WM_MOUSELEAVE:
            g.trackingMouse = false;
            if (g.hover != HIT_NONE) {
                g.hover = HIT_NONE;
                InvalidateRect(hwnd, nullptr, FALSE);
            }
            return 0;

        case WM_LBUTTONDOWN: {
            POINT pt{ static_cast<short>(LOWORD(lParam)), static_cast<short>(HIWORD(lParam)) };
            EnterCriticalSection(&g.lock);
            UiMode mode = g.mode;
            LeaveCriticalSection(&g.lock);
            HitId id = HitTest(pt, mode);
            if (id != HIT_NONE) {
                g.pressed = id;
                SetCapture(hwnd);
                InvalidateRect(hwnd, nullptr, FALSE);
            }
            return 0;
        }

        case WM_LBUTTONUP: {
            POINT pt{ static_cast<short>(LOWORD(lParam)), static_cast<short>(HIWORD(lParam)) };
            HitId wasPressed = g.pressed;
            g.pressed = HIT_NONE;
            ReleaseCapture();
            EnterCriticalSection(&g.lock);
            UiMode mode = g.mode;
            LeaveCriticalSection(&g.lock);
            HitId nowHit = HitTest(pt, mode);
            InvalidateRect(hwnd, nullptr, FALSE);
            if (wasPressed != HIT_NONE && wasPressed == nowHit) {
                HandleClick(hwnd, wasPressed);
            }
            return 0;
        }

        case WM_KEYDOWN: {
            if (wParam == VK_ESCAPE) {
                EnterCriticalSection(&g.lock);
                UiMode mode = g.mode;
                LeaveCriticalSection(&g.lock);
                if (mode == MODE_INSTALL_CUSTOM) {
                    HandleClick(hwnd, HIT_BACK);
                } else if (mode != MODE_INSTALLING && mode != MODE_UNINSTALLING) {
                    HandleClick(hwnd, HIT_CLOSE);
                }
            } else if (wParam == VK_RETURN) {
                HandleClick(hwnd, HIT_PRIMARY);
            }
            return 0;
        }

        case WM_TIMER:
            if (wParam == kTimerAnim) {
                UpdateProgressTick(hwnd);
            }
            return 0;

        case kMsgSetMode: {
            auto nextMode = static_cast<UiMode>(wParam);
            EnterCriticalSection(&g.lock);
            g.mode = nextMode;
            g.hover = HIT_NONE;
            g.pressed = HIT_NONE;
            if (nextMode == MODE_INSTALL_DONE || nextMode == MODE_UNINSTALL_DONE) {
                g.displayPct = 100.0f;
                g.targetPct = 100.0f;
                KillTimer(hwnd, kTimerAnim);
            }
            LeaveCriticalSection(&g.lock);
            InvalidateRect(hwnd, nullptr, FALSE);
            SetForegroundWindow(hwnd);
            return 0;
        }

        case kMsgSetProgress: {
            float pct = static_cast<float>(wParam);
            EnterCriticalSection(&g.lock);
            g.manualProgress = true;
            if (pct > g.targetPct) g.targetPct = (std::min)(100.0f, pct);
            LeaveCriticalSection(&g.lock);
            return 0;
        }

        case kMsgAttachProg: {
            EnterCriticalSection(&g.lock);
            g.nsisParent = reinterpret_cast<HWND>(wParam);
            g.nsisProgress = reinterpret_cast<HWND>(lParam);
            LeaveCriticalSection(&g.lock);
            return 0;
        }

        case kMsgCloseUi:
            DestroyWindow(hwnd);
            return 0;

        case WM_DESTROY:
            KillTimer(hwnd, kTimerAnim);
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

DWORD WINAPI UiThreadProc(LPVOID) {
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    TryEnablePerMonitorDpi();

    Gdiplus::GdiplusStartupInput gdipIn{};
    Gdiplus::GdiplusStartup(&g.gdipToken, &gdipIn, nullptr);
    LoadBrandIcon();

    g.isWin11Rounded = CheckIsWin11OrLater();

    const wchar_t* clsName = L"AigcStudioSetupUiWnd";
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = WndProc;
    wc.hInstance = g.hInst;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hIcon = LoadIconW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(103));
    wc.lpszClassName = clsName;
    RegisterClassExW(&wc);

    // Restore exact scale for primary monitor via screen DC if window doesn't exist yet
    if (IsCurrentThreadDpiAware()) {
        POINT pt{ 0, 0 };
        HMONITOR mon = MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY);
        HMODULE shcore = LoadLibraryW(L"shcore.dll");
        if (shcore) {
            using GetDpiForMonFn = HRESULT(WINAPI*)(HMONITOR, int, UINT*, UINT*);
            auto fn = reinterpret_cast<GetDpiForMonFn>(GetProcAddress(shcore, "GetDpiForMonitor"));
            UINT dx = 96, dy = 96;
            if (fn && SUCCEEDED(fn(mon, 0, &dx, &dy)) && dx >= 72 && dx <= 480) {
                g.dpiScale = static_cast<float>(dx) / 96.0f;
            } else {
                g.dpiScale = QueryDpiScale(nullptr);
            }
            FreeLibrary(shcore);
        } else {
            g.dpiScale = QueryDpiScale(nullptr);
        }
    } else {
        g.dpiScale = 1.0f;
    }
    int w = static_cast<int>(std::round(kWinW * g.dpiScale));
    int h = static_cast<int>(std::round(kWinH * g.dpiScale));

    RECT work{};
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.top + ((work.bottom - work.top) - h) / 2;

    DWORD style = WS_POPUP | WS_SYSMENU | WS_MINIMIZEBOX;
    HWND hwnd = CreateWindowExW(
        WS_EX_APPWINDOW,
        clsName,
        g.appName.c_str(),
        style,
        x, y, w, h,
        nullptr, nullptr, g.hInst, nullptr
    );
    g.hwnd = hwnd;

    if (hwnd) {
        // Re-check per-window DPI after creation
        float actualScale = QueryDpiScale(hwnd);
        if (std::fabs(actualScale - g.dpiScale) > 0.01f) {
            g.dpiScale = actualScale;
            w = static_cast<int>(std::round(kWinW * g.dpiScale));
            h = static_cast<int>(std::round(kWinH * g.dpiScale));
            x = work.left + ((work.right - work.left) - w) / 2;
            y = work.top + ((work.bottom - work.top) - h) / 2;
            SetWindowPos(hwnd, nullptr, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE);
        }

        if (g.isWin11Rounded) {
            BOOL dark = TRUE;
            DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
            int corner = DWMWCP_ROUND;
            DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &corner, sizeof(corner));
            COLORREF borderCol = RGB(48, 48, 56);
            DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, &borderCol, sizeof(borderCol));
        } else {
            int rad = static_cast<int>(std::round(kCornerR * g.dpiScale * 2.0f));
            HRGN rgn = CreateRoundRectRgn(0, 0, w + 1, h + 1, rad, rad);
            SetWindowRgn(hwnd, rgn, TRUE);
        }

        ShowWindow(hwnd, SW_SHOW);
        UpdateWindow(hwnd);
        SetForegroundWindow(hwnd);
    }

    if (g.readyEvent) SetEvent(g.readyEvent);

    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    if (g.iconBmp) {
        delete g.iconBmp;
        g.iconBmp = nullptr;
    }
    if (g.gdipToken) {
        Gdiplus::GdiplusShutdown(g.gdipToken);
        g.gdipToken = 0;
    }
    g.hwnd = nullptr;
    UnregisterClassW(clsName, g.hInst);
    CoUninitialize();
    return 0;
}

void ShutdownUiThread() {
    if (g.closing) return;
    g.closing = true;
    if (g.hwnd && IsWindow(g.hwnd)) {
        PostMessageW(g.hwnd, kMsgCloseUi, 0, 0);
    }
    if (g.thread) {
        WaitForSingleObject(g.thread, 3000);
        CloseHandle(g.thread);
        g.thread = nullptr;
    }
    if (g.readyEvent) {
        CloseHandle(g.readyEvent);
        g.readyEvent = nullptr;
    }
    if (g.decisionEvent) {
        CloseHandle(g.decisionEvent);
        g.decisionEvent = nullptr;
    }
    g.closing = false;
}

UINT_PTR PluginCallback(int msg) {
    if (msg == NSPIM_UNLOAD || msg == NSPIM_GUIUNLOAD) {
        ShutdownUiThread();
    }
    return 0;
}

void EnsureCallbackRegistered(extra_parameters* extra) {
    if (extra && extra->RegisterPluginCallback && !g.pluginCallbackRegistered) {
        extra->RegisterPluginCallback(g.hInst, PluginCallback);
        g.pluginCallbackRegistered = true;
    }
}

void StartUiWindow(UiMode initialMode) {
    if (g.thread) {
        if (g.hwnd) PostMessageW(g.hwnd, kMsgSetMode, static_cast<WPARAM>(initialMode), 0);
        return;
    }
    g.mode = initialMode;
    g.decision = L"cancel";
    g.waitingDecision = true;
    g.readyEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    g.decisionEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    g.thread = CreateThread(nullptr, 0, UiThreadProc, nullptr, 0, nullptr);
    if (g.readyEvent) {
        WaitForSingleObject(g.readyEvent, 5000);
    }
}

void WaitForDecisionWithPump() {
    if (!g.decisionEvent) return;
    // Pump parent messages lightly so Windows never marks the installer process Not Responding
    for (;;) {
        DWORD res = MsgWaitForMultipleObjects(1, &g.decisionEvent, FALSE, INFINITE, QS_ALLINPUT);
        if (res == WAIT_OBJECT_0) break;
        if (res == WAIT_OBJECT_0 + 1) {
            MSG msg{};
            while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        } else {
            break;
        }
    }
}

HWND ParseHwnd(const wchar_t* s) {
    if (!s || !s[0]) return nullptr;
    return reinterpret_cast<HWND>(static_cast<UINT_PTR>(_wcstoui64(s, nullptr, 0)));
}

} // namespace

BOOL WINAPI DllMain(HINSTANCE hInst, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        g.hInst = hInst;
        DisableThreadLibraryCalls(hInst);
    }
    return TRUE;
}

extern "C" {

// Stack in (pop order): iconPath, defaultDir, appName, appFolder, desktopDefault("1"/"0"), startMenuDefault("1"/"0")
// Stack out (pop order): decision("install"/"cancel"), installDir, createDesktop("1"/"0"), createStartMenu("1"/"0")
__declspec(dllexport) void __cdecl ShowInstall(
    HWND hwndParent, int string_size, wchar_t*, stack_t** stacktop, extra_parameters* extra
) {
    EnsureLock();
    EnsureCallbackRegistered(extra);

    wchar_t buf[1024]{};
    nsis_popstring(stacktop, buf, 1024);
    g.iconPath = buf;
    nsis_popstring(stacktop, buf, 1024);
    g.installDir = buf;
    nsis_popstring(stacktop, buf, 1024);
    if (buf[0]) g.appName = buf;
    nsis_popstring(stacktop, buf, 1024);
    if (buf[0]) g.appFolder = buf;
    nsis_popstring(stacktop, buf, 1024);
    g.createDesktop = (buf[0] != L'0');
    nsis_popstring(stacktop, buf, 1024);
    g.createStartMenu = (buf[0] != L'0');

    g.nsisParent = hwndParent;
    UpdateFreeSpaceText(g.installDir);

    StartUiWindow(MODE_INSTALL_START);
    WaitForDecisionWithPump();

    EnterCriticalSection(&g.lock);
    std::wstring dec = g.decision;
    std::wstring outDir = g.installDir;
    bool desk = g.createDesktop;
    bool menu = g.createStartMenu;
    LeaveCriticalSection(&g.lock);

    if (dec != L"install") {
        ShutdownUiThread();
        nsis_pushstring(stacktop, L"0", string_size);
        nsis_pushstring(stacktop, L"0", string_size);
        nsis_pushstring(stacktop, L"", string_size);
        nsis_pushstring(stacktop, L"cancel", string_size);
        return;
    }

    nsis_pushstring(stacktop, menu ? L"1" : L"0", string_size);
    nsis_pushstring(stacktop, desk ? L"1" : L"0", string_size);
    nsis_pushstring(stacktop, outDir.c_str(), string_size);
    nsis_pushstring(stacktop, L"install", string_size);
}

// Stack in (pop order): hwndParent, hwndProgress
__declspec(dllexport) void __cdecl AttachProgress(
    HWND hwndParent, int, wchar_t*, stack_t** stacktop, extra_parameters* extra
) {
    EnsureLock();
    EnsureCallbackRegistered(extra);
    wchar_t bParent[64]{};
    wchar_t bProg[64]{};
    nsis_popstring(stacktop, bParent, 64);
    nsis_popstring(stacktop, bProg, 64);
    HWND hPar = bParent[0] ? ParseHwnd(bParent) : hwndParent;
    HWND hProg = ParseHwnd(bProg);
    if (g.hwnd && IsWindow(g.hwnd)) {
        PostMessageW(g.hwnd, kMsgAttachProg, reinterpret_cast<WPARAM>(hPar), reinterpret_cast<LPARAM>(hProg));
    }
}

// Stack in (pop order): percent(0..100)
__declspec(dllexport) void __cdecl SetProgress(
    HWND, int, wchar_t*, stack_t** stacktop, extra_parameters* extra
) {
    EnsureLock();
    EnsureCallbackRegistered(extra);
    wchar_t buf[32]{};
    nsis_popstring(stacktop, buf, 32);
    int pct = _wtoi(buf);
    if (pct < 0) pct = 0;
    if (pct > 100) pct = 100;
    if (g.hwnd && IsWindow(g.hwnd)) {
        PostMessageW(g.hwnd, kMsgSetProgress, static_cast<WPARAM>(pct), 0);
    }
}

// Stack out (pop order): "launch" or "close"
__declspec(dllexport) void __cdecl ShowDone(
    HWND, int string_size, wchar_t*, stack_t** stacktop, extra_parameters* extra
) {
    EnsureLock();
    EnsureCallbackRegistered(extra);
    if (!g.hwnd || !IsWindow(g.hwnd)) {
        nsis_pushstring(stacktop, L"close", string_size);
        return;
    }
    ResetEvent(g.decisionEvent);
    EnterCriticalSection(&g.lock);
    g.decision = L"close";
    g.waitingDecision = true;
    LeaveCriticalSection(&g.lock);
    PostMessageW(g.hwnd, kMsgSetMode, static_cast<WPARAM>(MODE_INSTALL_DONE), 0);
    WaitForDecisionWithPump();

    std::wstring dec;
    EnterCriticalSection(&g.lock);
    dec = g.decision;
    LeaveCriticalSection(&g.lock);
    ShutdownUiThread();
    nsis_pushstring(stacktop, dec == L"launch" ? L"launch" : L"close", string_size);
}

// Stack in (pop order): iconPath, appName
// Stack out (pop order): "uninstall" or "cancel"
__declspec(dllexport) void __cdecl ShowUninstall(
    HWND hwndParent, int string_size, wchar_t*, stack_t** stacktop, extra_parameters* extra
) {
    EnsureLock();
    EnsureCallbackRegistered(extra);
    wchar_t buf[1024]{};
    nsis_popstring(stacktop, buf, 1024);
    g.iconPath = buf;
    nsis_popstring(stacktop, buf, 1024);
    if (buf[0]) g.appName = buf;
    g.nsisParent = hwndParent;

    StartUiWindow(MODE_UNINSTALL_CONFIRM);
    WaitForDecisionWithPump();

    std::wstring dec;
    EnterCriticalSection(&g.lock);
    dec = g.decision;
    LeaveCriticalSection(&g.lock);
    if (dec != L"uninstall") {
        ShutdownUiThread();
        nsis_pushstring(stacktop, L"cancel", string_size);
        return;
    }
    nsis_pushstring(stacktop, L"uninstall", string_size);
}

// Stack out (pop order): "close"
__declspec(dllexport) void __cdecl ShowUninstallDone(
    HWND, int string_size, wchar_t*, stack_t** stacktop, extra_parameters* extra
) {
    EnsureLock();
    EnsureCallbackRegistered(extra);
    if (!g.hwnd || !IsWindow(g.hwnd)) {
        nsis_pushstring(stacktop, L"close", string_size);
        return;
    }
    ResetEvent(g.decisionEvent);
    EnterCriticalSection(&g.lock);
    g.decision = L"close";
    g.waitingDecision = true;
    LeaveCriticalSection(&g.lock);
    PostMessageW(g.hwnd, kMsgSetMode, static_cast<WPARAM>(MODE_UNINSTALL_DONE), 0);
    WaitForDecisionWithPump();
    ShutdownUiThread();
    nsis_pushstring(stacktop, L"close", string_size);
}

__declspec(dllexport) void __cdecl Close(
    HWND, int, wchar_t*, stack_t**, extra_parameters*
) {
    ShutdownUiThread();
}

} // extern "C"
