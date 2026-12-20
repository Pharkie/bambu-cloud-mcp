// dlopen/dlsym/dlerror for both helpers. POSIX: <dlfcn.h>. Windows: LoadLibraryExW + GetProcAddress, the way
// Bambu Studio loads its plugins, with UTF-8 paths converted to UTF-16 and errors from GetLastError.
#pragma once
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <cstdlib>
#include <filesystem>
#include <string>

#define RTLD_LAZY 0
#define RTLD_GLOBAL 0
#define RTLD_LOCAL 0

inline std::wstring u8_to_wide(const std::string &s) {
    if (s.empty()) return std::wstring();
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    std::wstring w(n > 0 ? n : 0, L'\0');
    if (n > 0) MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), &w[0], n);
    return w;
}
inline std::string wide_to_u8(const std::wstring &w) {
    if (w.empty()) return std::string();
    int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string s(n > 0 ? n : 0, '\0');
    if (n > 0) WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), &s[0], n, nullptr, nullptr);
    return s;
}
// getenv() returns the ANSI code page; a profile like C:\Users\Jörg needs the wide variable.
inline bool env_u8(const char *name, std::string &out) {
    const wchar_t *v = _wgetenv(u8_to_wide(name).c_str());
    if (!v) return false;
    out = wide_to_u8(v);
    return true;
}

inline std::string &dl_error_text() { static std::string e; return e; }
inline void *dlopen(const char *path, int) {
    std::wstring rel = u8_to_wide(path);
    for (auto &c : rel) if (c == L'/') c = L'\\';
    wchar_t full[MAX_PATH * 4];
    DWORD len = GetFullPathNameW(rel.c_str(), MAX_PATH * 4, full, nullptr);
    HMODULE h = nullptr;
    if (len && len < MAX_PATH * 4) {
        // The plugins' own DLLs (agora, live555, ...) sit beside them. Search only that folder, the exe's
        // folder and System32, never the current directory or PATH: this process holds the access code.
        static const bool restricted = SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS) != 0;
        std::wstring dir(full);
        dir.resize(dir.find_last_of(L'\\'));
        if (restricted) AddDllDirectory(dir.c_str());
        h = LoadLibraryExW(full, nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    } else {
        SetLastError(ERROR_FILENAME_EXCED_RANGE);
    }
    if (!h) {
        DWORD code = GetLastError();
        wchar_t *msg = nullptr;
        FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
                       nullptr, code, 0, reinterpret_cast<LPWSTR>(&msg), 0, nullptr);
        std::string text = msg ? wide_to_u8(msg) : std::string();
        if (msg) LocalFree(msg);
        while (!text.empty() && (text.back() == '\r' || text.back() == '\n' || text.back() == ' ' || text.back() == '.'))
            text.pop_back();
        dl_error_text() = "LoadLibraryExW error " + std::to_string(code) + (text.empty() ? "" : ": " + text);
    }
    return h;
}
inline void *dlsym(void *module, const char *name) {
    return reinterpret_cast<void *>(GetProcAddress(static_cast<HMODULE>(module), name));
}
inline const char *dlerror() { return dl_error_text().c_str(); }
// std::fstream path: a char path would be read in the ANSI code page, a filesystem::path from UTF-16 is not
inline std::filesystem::path fs_path(const std::string &s) { return std::filesystem::path(u8_to_wide(s)); }
// Exit without any teardown once a plugin is loaded: _Exit/ExitProcess still run DLL_PROCESS_DETACH, which
// crashes the plugin while its threads run (0xC0000409). Flush whatever must reach the parent first.
[[noreturn]] inline void quit(int code) { TerminateProcess(GetCurrentProcess(), (UINT)code); std::abort(); }
#else
#include <dlfcn.h>
#include <cstdlib>
#include <string>
inline const std::string &fs_path(const std::string &s) { return s; }
[[noreturn]] inline void quit(int code) { std::_Exit(code); }
#endif
