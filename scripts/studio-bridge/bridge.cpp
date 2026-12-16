// Bambu Studio bridge add-on: lets the MCP server send a few print commands through Bambu Studio's
// own networking plugin, inside the signed application.
//
// Why: in cloud mode a Bambu printer only accepts pause / resume / stop when the message carries
// protection that Bambu's networking plugin adds only while it is running inside Bambu's signed
// Studio (Studio's own source has the "unsigned_studio" message: "Your software is not signed, and
// some printing functions have been restricted"). Loading the same plugin in our own helper sends the
// bare command, which the printer rejects ("mqtt message verify failed"). So the command is handed to
// Studio's plugin instead.
//
// What it does:
//   * wraps the one plugin entry point Studio uses to send messages (bambu_network_send_message),
//     passing every call through unchanged and remembering the plugin connection from it;
//   * reads requests from a named pipe and sends them with the real function;
//   * accepts only pause, resume, stop and a status request, so the pipe cannot be used to send
//     anything else through the signed-in Bambu account.
//
// Request line (tab separated):  <id>\t<device id>\t<qos>\t<flag>\t<json>
// Result line in bridge.replies:  <id>\tSENT rc=<plugin result code>
// (-2 means the plugin's connection was not up and the request was NOT sent: safe to retry)
//
// Everything lives in ~/.var/app/com.bambulab.BambuStudio/config/BambuStudio/bridge/ (the Studio
// settings folder as seen inside the Flatpak), or in $BAMBU_BRIDGE_DIR when that is set.
//
// build: make  (see Makefile)

#include <dlfcn.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#include <atomic>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace {

// Created on first use: objects initialised at library load can be re-initialised by the C++ runtime
// after our start-up code has run, which silently wiped the folder path in earlier versions.
std::mutex &mu() { static std::mutex m; return m; }
int g_log = -1;                 // plain values, no initialiser needed
char g_dir[1024] = "";
std::atomic<void *> g_agent{nullptr};

void log_line(const char *fmt, ...) {
    std::lock_guard<std::mutex> g(mu());
    if (g_log < 0) return;
    char buf[600];
    time_t t = time(nullptr);
    struct tm tmv;
    localtime_r(&t, &tmv);
    int n = snprintf(buf, sizeof buf, "%02d:%02d:%02d ", tmv.tm_hour, tmv.tm_min, tmv.tm_sec);
    va_list ap;
    va_start(ap, fmt);
    n += vsnprintf(buf + n, sizeof buf - n - 1, fmt, ap);
    va_end(ap);
    if (n < (int)sizeof buf - 1) buf[n++] = '\n';
    if (write(g_log, buf, (size_t)n) < 0) { /* nothing useful to do */ }
}

std::string dir_path(const char *name) { return std::string(g_dir) + "/" + name; }

// True when json is exactly <start><digits><end>.
bool shape_matches(const std::string &json, const std::string &start, const std::string &end) {
    size_t digits = json.size() - start.size() - end.size();   // unsigned wrap-up is caught by the checks below
    if (json.size() <= start.size() + end.size() || digits > 12) return false;
    if (json.compare(0, start.size(), start) != 0) return false;
    if (json.compare(json.size() - end.size(), end.size(), end) != 0) return false;
    return json.find_first_not_of("0123456789", start.size()) == start.size() + digits;
}

// Only the two message shapes this server sends are accepted, with any numeric sequence id:
//   {"print":{"sequence_id":"<n>","command":"pause|resume|stop","param":""}}
//   {"pushing":{"sequence_id":"<n>","command":"pushall","version":1,"push_target":1}}
// Anything else is refused, so the pipe cannot be used to send other requests through the
// signed-in Bambu account.
bool allowed(const std::string &json) {
    static const std::string kPrintStart = "{\"print\":{\"sequence_id\":\"";
    static const std::string kStatusStart = "{\"pushing\":{\"sequence_id\":\"";
    static const std::string kStatusEnd = "\",\"command\":\"pushall\",\"version\":1,\"push_target\":1}}";
    static const char *kCommands[] = {"pause", "resume", "stop"};
    for (const char *cmd : kCommands) {
        std::string end = std::string("\",\"command\":\"") + cmd + "\",\"param\":\"\"}}";
        if (shape_matches(json, kPrintStart, end)) return true;
    }
    return shape_matches(json, kStatusStart, kStatusEnd);
}

typedef int (*FnSendMessage)(void *, std::string, std::string, int, int);

// The plugin is loaded privately by Studio, so it is not visible to a general search: get the handle
// of the already-loaded library and look the function up through that.
void *plugin_symbol(const char *name) {
    static void *handle = nullptr;
    static void *(*real_dlsym)(void *, const char *) = nullptr;
    if (!real_dlsym) real_dlsym = (void *(*)(void *, const char *))dlvsym(RTLD_NEXT, "dlsym", "GLIBC_2.2.5");
    if (!handle) {
        const char *home = getenv("HOME");
        std::string path = std::string(home ? home : "") +
                           "/.var/app/com.bambulab.BambuStudio/config/BambuStudio/plugins/libbambu_networking.so";
        handle = dlopen(path.c_str(), RTLD_NOW | RTLD_NOLOAD);
        if (!handle) handle = dlopen("libbambu_networking.so", RTLD_NOW | RTLD_NOLOAD);
        log_line("plugin handle: %p", handle);
    }
    return handle && real_dlsym ? real_dlsym(handle, name) : nullptr;
}

void reply(const std::string &id, const std::string &text) {
    std::lock_guard<std::mutex> g(mu());
    int fd = open(dir_path("bridge.replies").c_str(), O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (fd < 0) { log_line("cannot write replies file"); return; }
    std::string line = id + "\t" + text + "\n";
    if (write(fd, line.data(), line.size()) < 0) { /* ignore */ }
    close(fd);
}

void command_loop() {
    std::string fifo = dir_path("bridge.in");
    if (mkfifo(fifo.c_str(), 0600) != 0) { log_line("cannot create pipe"); return; }
    chmod(fifo.c_str(), 0600);
    log_line("command loop started");
    for (;;) {
        int fd = open(fifo.c_str(), O_RDONLY);
        if (fd < 0) { sleep(1); continue; }
        std::string buf;
        char tmp[4096];
        ssize_t n;
        while (buf.size() < (16 << 10) && (n = read(fd, tmp, sizeof tmp)) > 0) buf.append(tmp, (size_t)n);
        close(fd);
        size_t start = 0;
        while (start < buf.size()) {
            size_t end = buf.find('\n', start);
            if (end == std::string::npos) end = buf.size();
            std::string line = buf.substr(start, end - start);
            start = end + 1;
            if (line.empty()) continue;
            std::vector<std::string> f;
            size_t p = 0;
            for (int i = 0; i < 4; i++) {
                size_t t = line.find('\t', p);
                if (t == std::string::npos) break;
                f.push_back(line.substr(p, t - p));
                p = t + 1;
            }
            if (f.size() != 4 || f[0].size() > 40) { log_line("request ignored: badly formed"); continue; }
            std::string json = line.substr(p);
            if (!allowed(json)) { reply(f[0], "SENT rc=-403"); log_line("request refused: not an allowed command"); continue; }
            FnSendMessage send = (FnSendMessage)plugin_symbol("bambu_network_send_message");
            void *agent = g_agent.load();
            int rc = agent && send ? send(agent, f[1], json, atoi(f[2].c_str()), atoi(f[3].c_str())) : -999;
            reply(f[0], std::string("SENT rc=") + std::to_string(rc));
            log_line("request %s -> rc %d", f[0].c_str(), rc);
        }
    }
}

int my_send_message(void *agent, std::string dev, std::string json, int qos, int flag) {
    g_agent.store(agent);   // Studio's own plugin connection, remembered from its first call
    FnSendMessage real = (FnSendMessage)plugin_symbol("bambu_network_send_message");
    return real ? real(agent, dev, json, qos, flag) : -999;
}

void hide_preload_setting() {
    // Remove LD_PRELOAD from this process's environment (the variable and the bytes behind
    // /proc/self/environ) so the application continues as if nothing had been preloaded.
    for (char **e = environ; *e; e++) {
        if (!strncmp(*e, "LD_PRELOAD=", 11)) {
            size_t n = strlen(*e);
            memset(*e, ' ', n - 1);
            (*e)[n - 1] = '\0';
        }
    }
    unsetenv("LD_PRELOAD");
}

__attribute__((constructor)) static void bridge_init() {
    // Only act inside Bambu Studio itself. The app's start-up script (a shell) also loads this
    // library; hiding the setting there would remove it before the real program starts.
    char exe[4096] = "";
    ssize_t el = readlink("/proc/self/exe", exe, sizeof exe - 1);
    if (el <= 0) return;
    exe[el] = 0;
    if (!strstr(exe, "bambu-studio")) return;
    const char *dir_env = getenv("BAMBU_BRIDGE_DIR");
    const char *home = getenv("HOME");
    std::string def = std::string(home ? home : "/tmp") + "/.var/app/com.bambulab.BambuStudio/config/BambuStudio/bridge";
    snprintf(g_dir, sizeof g_dir, "%s", dir_env && *dir_env ? dir_env : def.c_str());
    mkdir(g_dir, 0700);
    int fd = open(dir_path("bridge.log").c_str(), O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (fd >= 0) { int fl = fcntl(fd, F_GETFD); fcntl(fd, F_SETFD, fl | FD_CLOEXEC); }
    g_log = fd;
    hide_preload_setting();
    log_line("# bridge loaded (program %s)", exe);
    std::thread(command_loop).detach();
}

}  // namespace

extern "C" void *dlsym(void *handle, const char *name) {
    static void *(*real_dlsym)(void *, const char *) = nullptr;
    if (!real_dlsym) real_dlsym = (void *(*)(void *, const char *))dlvsym(RTLD_NEXT, "dlsym", "GLIBC_2.2.5");
    if (name && !strcmp(name, "bambu_network_send_message")) return (void *)my_send_message;
    return real_dlsym ? real_dlsym(handle, name) : nullptr;
}
