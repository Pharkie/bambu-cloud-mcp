// Read-only version probe. The parent runs this with network and writes denied.
// Bambu Studio's public NetworkAgent.hpp defines get_version as std::string(void).
#include <dlfcn.h>
#include <unistd.h>
#include <iostream>
#include <string>

extern "C" int sandbox_check(pid_t, const char*, int, ...);

int main(int argc, char** argv) {
    if (argc != 2) return 2;
    // Refuse a direct launch without the parent sandbox.
    if (sandbox_check(getpid(), "network-outbound", 0) != 1 ||
        sandbox_check(getpid(), "file-write-data", 0) != 1) return 7;
    void* library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!library) return 3;
    using Version = std::string (*)();
    auto version = reinterpret_cast<Version>(dlsym(library, "bambu_network_get_version"));
    if (!version) return 4;
    try {
        const auto text = version();
        if (text.empty() || text.size() > 64 ||
            text.find_first_not_of("0123456789.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_+") != std::string::npos)
            return 5;
        std::cout << text << '\n';
    } catch (...) { return 6; }
    return 0;
}
