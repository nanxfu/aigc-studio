#pragma once

#include <windows.h>
#include <cwchar>

// Minimal NSIS 3 Unicode (x86-unicode) plugin ABI.
// Avoids depending on external NSIS SDK headers during CI / local builds.

typedef struct _stack_t {
    struct _stack_t* next;
    wchar_t text[1];
} stack_t;

enum {
    NSPIM_UNLOAD = 0,
    NSPIM_GUIUNLOAD = 1
};

typedef UINT_PTR (*NSISPLUGINCALLBACK)(int);

typedef struct {
    int autoclose;
    int all_user_var;
    int exec_error;
    int abort;
    int exec_reboot;
    int reboot_called;
    int XXX_cur_insttype;
    int plugin_api_version;
    int silent;
    int instdir_error;
    int rtl;
    int errlvl;
    int alter_reg_view;
    int status_update;
} exec_flags_t;

typedef struct {
    exec_flags_t* exec_flags;
    int (__stdcall *ExecuteCodeSegment)(int, HWND);
    void (__stdcall *validate_filename)(wchar_t*);
    int (__stdcall *RegisterPluginCallback)(HMODULE, NSISPLUGINCALLBACK);
} extra_parameters;

static inline int nsis_popstring(stack_t** stacktop, wchar_t* out, int max_chars) {
    if (!stacktop || !*stacktop || !out || max_chars <= 0) {
        if (out && max_chars > 0) out[0] = L'\0';
        return 1;
    }
    stack_t* th = *stacktop;
    wcsncpy(out, th->text, static_cast<size_t>(max_chars - 1));
    out[max_chars - 1] = L'\0';
    *stacktop = th->next;
    GlobalFree(static_cast<HGLOBAL>(th));
    return 0;
}

static inline void nsis_pushstring(stack_t** stacktop, const wchar_t* str, int string_size) {
    if (!stacktop || string_size <= 0) return;
    if (!str) str = L"";
    size_t bytes = sizeof(stack_t) + static_cast<size_t>(string_size) * sizeof(wchar_t);
    stack_t* th = static_cast<stack_t*>(GlobalAlloc(GPTR, bytes));
    if (!th) return;
    wcsncpy(th->text, str, static_cast<size_t>(string_size - 1));
    th->text[string_size - 1] = L'\0';
    th->next = *stacktop;
    *stacktop = th;
}
