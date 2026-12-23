#include "Adapter.hpp"
#include <filesystem>
#include <stdexcept>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <cstdlib>
#else
#include <dlfcn.h>
#endif

namespace nts {
namespace {
namespace fs = std::filesystem;
const char anchor = 0;
constexpr const char* missing =
    "Basler unavailable. Install the matching pylon runtime with GigE support and restart CrewTimer Recorder.";

const Adapter* load(const char*& status) {
#ifdef _WIN32
    HMODULE self = nullptr;
    wchar_t filename[32768];
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                            GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            reinterpret_cast<LPCWSTR>(&anchor), &self))
        throw std::runtime_error("Cannot locate recorder module");
    const auto length = GetModuleFileNameW(self, filename, 32768);
    if (!length || length >= 32768) throw std::runtime_error("Invalid recorder module path");
    const auto path = fs::path(filename).parent_path() / L"crewtimer_basler.dll";
    if (!fs::is_regular_file(path)) throw std::runtime_error("Basler adapter missing from this build.");

    // Limit dependency lookup to system directories and the installed runtime.
    // Do not change PATH or resolve pylon from the application or current directory.
    const auto* custom = _wgetenv(L"CREWTIMER_PYLON_RUNTIME");
    const auto* programFiles = _wgetenv(L"ProgramFiles");
    HMODULE module = nullptr;
    auto tryRuntime = [&](const fs::path& dir) {
        if (!dir.is_absolute() || !fs::is_directory(dir)) return;
        const auto cookie = AddDllDirectory(dir.c_str());
        if (!cookie) return;
        module = LoadLibraryExW(path.c_str(), nullptr,
            LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_USER_DIRS);
        RemoveDllDirectory(cookie);
    };
    if (custom) {
        tryRuntime(custom);
    } else if (programFiles) {
        const auto root = fs::path(programFiles) / L"Basler";
        tryRuntime(root / L"pylon/Runtime/x64");
        if (!module) tryRuntime(root / L"pylon 8/Runtime/x64");
    }
    if (!module) {
        status = "no-runtime";
        throw std::runtime_error(missing);
    }
    auto entry = reinterpret_cast<LoadAdapter>(GetProcAddress(module, adapterEntry));
#else
    Dl_info info{};
    if (!dladdr(&anchor, &info) || !info.dli_fname)
        throw std::runtime_error("Cannot locate recorder module");
#ifdef __APPLE__
    constexpr auto library = "crewtimer_basler.dylib";
#else
    constexpr auto library = "crewtimer_basler.so";
#endif
    const auto path = fs::path(info.dli_fname).parent_path() / library;
    if (!fs::is_regular_file(path)) throw std::runtime_error("Basler adapter missing from this build.");
    auto module = dlopen(path.c_str(), RTLD_NOW | RTLD_LOCAL);
    if (!module) {
        status = "no-runtime";
        throw std::runtime_error(missing);
    }
    auto entry = reinterpret_cast<LoadAdapter>(dlsym(module, adapterEntry));
#endif
    const auto* api = entry ? entry() : nullptr;
    if (!api || !api->discover || !api->capture)
        throw std::runtime_error("Incompatible Basler adapter. Reinstall CrewTimer Recorder.");
    status = "ok";
    return api;
}
}

// Keep the module loaded while discovery and capture threads may hold callbacks.
// Cache failures as well so missing pylon is not retried on every network scan.
struct AdapterState {
    const Adapter* api = nullptr;
    const char* status = "incompatible";
    std::string error;
    AdapterState() {
        try { api = load(status); }
        catch (const std::exception& e) { error = e.what(); }
    }
};

static const AdapterState& state() {
    static const AdapterState cached;
    return cached;
}

const char* adapterStatus(std::string& error) {
    error = state().error;
    return state().status;
}

const Adapter* adapter() {
    if (!state().api) throw std::runtime_error(state().error);
    return state().api;
}
}
