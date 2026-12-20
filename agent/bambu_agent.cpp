#include <set>
#include <algorithm>
#include <iterator>
#include <memory>
// bambu_agent: long-running bridge to Bambu Lab's own networking plugins, used by the Bambu MCP.
// Loads libbambu_networking (cloud login, MQTT, print jobs, task history) the way Bambu Studio does
// (BambuStudio v02.08.02.61: GUI_App::on_init_network, DeviceManager::publish_json, PrintJob::process).
// The printer stays in normal cloud mode.
//
// Protocol: one JSON object per line on stdin -> one JSON line on stdout {"id":..,"ok":bool,...}.
//   {"id":1,"cmd":"check"}
//   {"id":2,"cmd":"status","dev":"SERIAL"}                      -> latest merged push_status "print" JSON
//   {"id":3,"cmd":"send","dev":"SERIAL","json":"{...}"}           -> raw printer command over cloud MQTT
//   {"id":4,"cmd":"print","dev":..,"ip":..,"file":..,"slot":0,"plate":1,"name":"..","level":true,"timelapse":false}
//       multi-colour: add "ams_mapping":"[-1,9,-1,-1,3]","ams_mapping2":"[{\"ams_id\":255,...}]" (JSON arrays as
//       strings, one entry per project filament, as Bambu Studio sends them); they replace "slot".
//   {"id":5,"cmd":"tasks","dev":"SERIAL","limit":10}               -> cloud print history JSON
//   {"id":7,"cmd":"firmware","dev":"SERIAL"}
//   {"id":8,"cmd":"auth"}                                         -> Studio's MakerWorld login payload
// Access code comes from env BAMBU_ACCESS_CODE (never on the command line / stdout).
#include "dl_compat.h"
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <functional>
#include <iostream>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#include "third_party/bambustudio/bambu_networking.hpp"


using namespace BBL;
using namespace std::chrono;

#if defined(_WIN32)
static constexpr auto networking_lib = "\\plugins\\bambu_networking.dll";
static constexpr auto source_lib = "\\plugins\\BambuSource.dll";
#elif defined(__APPLE__)
static constexpr auto networking_lib = "/plugins/libbambu_networking.dylib";
static constexpr auto source_lib = "/plugins/libBambuSource.dylib";
#else
static constexpr auto networking_lib = "/plugins/libbambu_networking.so";
static constexpr auto source_lib = "/plugins/libBambuSource.so";
#endif

static void *net;
template <class T> T sym(void *l, const char *n) {
    void *p = dlsym(l, n);
    if (!p) { printf("{\"ok\":false,\"error\":\"missing symbol %s\"}\n", n); fflush(stdout); quit(3); }
    return reinterpret_cast<T>(p);
}
#define NET(T, n) sym<T>(net, "bambu_network_" n)
// optional calls: Bambu Studio makes them, but a plugin build without them should still work
template <class T> T sym_opt(void *l, const char *n) { return reinterpret_cast<T>(dlsym(l, n)); }
#define NET_OPT(T, n) sym_opt<T>(net, "bambu_network_" n)


static std::string esc(const std::string &s) {
    std::string o;
    for (unsigned char c : s) {
        if (c == '"' || c == '\\') { o += '\\'; o += c; }
        else if (c == '\n') o += "\\n";
        else if (c == '\r') o += "\\r";
        else if (c == '\t') o += "\\t";
        else if (c < 0x20) { char b[8]; snprintf(b, 8, "\\u%04x", c); o += b; }
        else o += c;
    }
    return o;
}
// tiny JSON field readers (inputs are produced by our own MCP, flat objects only)
static std::string jstr(const std::string &j, const std::string &k, const std::string &def = "") {
    auto p = j.find("\"" + k + "\"");
    if (p == std::string::npos) return def;
    p = j.find(':', p);
    while (p < j.size() && (j[p] == ':' || j[p] == ' ')) p++;
    if (p >= j.size()) return def;
    if (j[p] != '"') {  // number / bool
        auto e = j.find_first_of(",}", p);
        return j.substr(p, e - p);
    }
    std::string o;
    for (p++; p < j.size() && j[p] != '"'; p++) {
        if (j[p] == '\\' && p + 1 < j.size()) {
            p++;
            if (j[p] == 'n') o += '\n'; else if (j[p] == 't') o += '\t'; else o += j[p];
        } else o += j[p];
    }
    return o;
}
static long jnum(const std::string &j, const std::string &k, long def) {
    std::string v = jstr(j, k, "");
    return v.empty() ? def : atol(v.c_str());
}
static bool jbool(const std::string &j, const std::string &k, bool def) {
    std::string v = jstr(j, k, "");
    return v.empty() ? def : v == "true";
}

static void *agent;
static std::mutex mu;
static std::condition_variable cv;
static std::map<std::string, std::string> last_msg;      // dev -> last raw message
static std::map<std::string, std::string> last_print;    // dev -> last message containing "print"
static std::map<std::string, std::string> last_info;     // dev -> last get_version reply
static std::map<std::string, int> msg_count;

static std::string oneline(std::string s) {  // printer JSON is pretty-printed; keep one reply per line
    std::string o; o.reserve(s.size());
    for (char c : s) if (c != '\n' && c != '\r') o += c;
    return o;
}
static void reply(long id, bool ok, const std::string &body_json_in) {
    std::string body_json = oneline(body_json_in);
    printf("{\"id\":%ld,\"ok\":%s%s%s}\n", id, ok ? "true" : "false", body_json.empty() ? "" : ",", body_json.c_str());
    fflush(stdout);
}

static std::vector<std::string> subscribed;
static std::set<std::string> connected_devs, cert_ready;
static std::map<std::string, std::string> plugin_notice;
static void ensure_subscribed(const std::string &dev) {
    for (auto &d : subscribed) if (d == dev) return;
    subscribed.push_back(dev);
    NET(int (*)(void *, std::vector<std::string>), "add_subscribe")(agent, subscribed);
    std::this_thread::sleep_for(milliseconds(800));
}
static int send_cloud(const std::string &dev, const std::string &json) {
    // -2 (CONNECT_FAILED) happens while the plugin re-establishes the printer channel; retry briefly
    int rc = -2;
    for (int i = 0; i < 3; i++) {
        rc = NET(int (*)(void *, std::string, std::string, int, int), "send_message")(agent, dev, json, 1, 0);
        if (getenv("BAMBU_AGENT_DEBUG")) fprintf(stderr, "send rc %d: %.80s\n", rc, json.c_str());
        if (rc != -2) break;
        std::this_thread::sleep_for(seconds(3));
    }
    return rc;
}

static std::set<std::string> primed;
// Get the plugin into the state Bambu Studio's device page reaches before Send/Stop are usable:
// subscribed, printer connected, device certificate installed, and one full status report received
// over the cloud channel (the plugin reads the printer's file-encryption flag from it; without it
// print jobs fail with -3140 ENC_FLAG_NOT_READY and control commands may be refused).
static void prime(const std::string &dev) {
    ensure_subscribed(dev);
    {
        std::lock_guard<std::mutex> g(mu);
        if (primed.count(dev)) return;
    }
    if (auto f = NET_OPT(int (*)(void *, std::string), "set_user_selected_machine")) f(agent, dev);
    {
        std::unique_lock<std::mutex> lk(mu);
        cv.wait_for(lk, seconds(10), [&] { return connected_devs.count(dev) > 0; });
    }
    if (auto f = NET_OPT(void (*)(void *, std::string, bool), "install_device_cert")) f(agent, dev, false);
    bool got = false;
    for (int attempt = 0; attempt < 3 && !got; attempt++) {
        int before;
        { std::lock_guard<std::mutex> g(mu); before = msg_count[dev]; last_print[dev].clear(); }
        send_cloud(dev, "{\"pushing\":{\"sequence_id\":\"1\",\"command\":\"pushall\",\"version\":1,\"push_target\":1}}");
        std::unique_lock<std::mutex> lk(mu);
        got = cv.wait_for(lk, seconds(12), [&] { return !last_print[dev].empty() && msg_count[dev] > before; });
    }
    send_cloud(dev, "{\"info\":{\"sequence_id\":\"2\",\"command\":\"get_version\"}}");
    std::this_thread::sleep_for(seconds(3));
    if (getenv("BAMBU_AGENT_DEBUG")) fprintf(stderr, "primed %s: full status %s\n", dev.c_str(), got ? "yes" : "no");
    std::lock_guard<std::mutex> g(mu);
    if (got) primed.insert(dev);
}

// ---------------------------------------------------------------- camera (no Bambu Studio app needed)
// Mirrors bambu_networking + libBambuSource usage in BambuStudio's MediaPlayCtrl.cpp / gstbambusrc.c.
struct BambuSample { int itrack; int size; int flags; unsigned char const *buffer; unsigned long long decode_time; };
struct BambuStreamInfo {
    int type; int sub_type; union { struct { int width, height, frame_rate; } video; struct { int a, b, c; } audio; } format;
    int format_type; int format_size; int max_frame_size; unsigned char const *format_buffer;
};
enum { BAMBU_OK = 0, BAMBU_END = 1, BAMBU_WOULD_BLOCK = 2 };
enum { FMT_AVC_PACKET = 0, FMT_AVC_BYTESTREAM = 1, FMT_JPEG = 2 };

static std::string firmware_of(const std::string &dev) {
    ensure_subscribed(dev);
    { std::lock_guard<std::mutex> g(mu); last_info[dev].clear(); }
    send_cloud(dev, "{\"info\":{\"sequence_id\":\"2\",\"command\":\"get_version\"}}");
    std::unique_lock<std::mutex> lk(mu);
    cv.wait_for(lk, seconds(8), [&] { return !last_info[dev].empty(); });
    std::string m = last_info[dev];
    lk.unlock();
    auto p = m.find("\"ota\"");
    if (p == std::string::npos) return "";
    p = m.find("\"sw_ver\"", p);
    if (p == std::string::npos) return "";
    p = m.find('"', m.find(':', p) + 1);
    auto e = m.find('"', p + 1);
    return (p == std::string::npos || e == std::string::npos) ? "" : m.substr(p + 1, e - p - 1);
}

static std::string conf_value(const std::string &cfg, const std::string &key) {
    std::ifstream f(fs_path(cfg + "/BambuStudio.conf"));
    std::string s((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    auto app = s.find("\"app\"");  // Studio's own settings block, not a preset's "version"
    return app == std::string::npos ? "" : jstr(s.substr(app), key);
}

// Report only a fixed label: LAN-style URLs put the access code in the path, not just the query.
static std::string tunnel_label(const std::string &url) {
    for (const char *t : {"tutk", "agora", "local", "rtsps", "rtsp"})
        if (url.rfind(std::string("bambu:///") + t, 0) == 0) return t;
    return url.empty() ? "empty" : "other";
}

static std::pair<bool, std::string> camera_frame(const std::string &cfg, const std::string &net_ver,
                                                 const std::string &dev, const std::string &out) {
    auto get_url = NET_OPT(int (*)(void *, std::string, std::function<void(std::string)>), "get_camera_url");
    if (!get_url) return {false, "\"error\":\"plugin has no get_camera_url\""};
    prime(dev);  // Studio has the machine selected, subscribed and its device cert installed before playing
    std::string dev_ver = firmware_of(dev);
    if (dev_ver.empty()) return {false, "\"error\":\"no firmware version from printer\""};

    // Studio: dev_id + "|" + dev_ver + "|" + protocols[remote_proto]; X1/P/H/A series list tutk remote liveview
    // shared state: the plugin may call back after we have given up waiting
    struct UrlReply { std::string url; bool done = false; };
    auto st = std::make_shared<UrlReply>();
    const char *proto = getenv("BAMBU_CAMERA_PROTO") ? getenv("BAMBU_CAMERA_PROTO") : "\"tutk\"";
    int rc = get_url(agent, dev + "|" + dev_ver + "|" + proto, [st](std::string u) {
        std::lock_guard<std::mutex> g(mu); st->url = std::move(u); st->done = true; cv.notify_all(); });
    std::string url; bool done;
    {
        std::unique_lock<std::mutex> lk(mu);
        cv.wait_for(lk, seconds(15), [&] { return st->done; });
        url = st->url; done = st->done;
    }
    if (rc != 0 || url.rfind("bambu:///", 0) != 0) {
        std::string kind = tunnel_label(url);
        return {false, "\"error\":\"no camera url\",\"rc\":" + std::to_string(rc) + ",\"answered\":" + (done ? "true" : "false") +
                       ",\"got\":\"" + esc(kind) + "\",\"dev_ver\":\"" + esc(dev_ver) + "\""};
    }
    url += "&device=" + dev + "&net_ver=" + net_ver + "&dev_ver=" + dev_ver +
           "&cli_id=" + conf_value(cfg, "slicer_uuid") + "&cli_ver=" + conf_value(cfg, "version");
    std::string tunnel = tunnel_label(url);

    static void *src = dlopen((cfg + source_lib).c_str(), RTLD_LAZY | RTLD_LOCAL);
    if (!src) return {false, "\"error\":\"dlopen libBambuSource: " + esc(dlerror()) + "\""};
    auto Init = sym_opt<int (*)()>(src, "Bambu_Init");
    auto Create = sym_opt<int (*)(void **, char const *)>(src, "Bambu_Create");
    auto Open = sym_opt<int (*)(void *)>(src, "Bambu_Open");
    auto Start = sym_opt<int (*)(void *, bool)>(src, "Bambu_StartStream");
    auto Count = sym_opt<int (*)(void *)>(src, "Bambu_GetStreamCount");
    auto Info = sym_opt<int (*)(void *, int, BambuStreamInfo *)>(src, "Bambu_GetStreamInfo");
    auto Read = sym_opt<int (*)(void *, BambuSample *)>(src, "Bambu_ReadSample");
    auto Close = sym_opt<void (*)(void *)>(src, "Bambu_Close");
    auto Destroy = sym_opt<void (*)(void *)>(src, "Bambu_Destroy");
    auto LastErr = sym_opt<char const *(*)()>(src, "Bambu_GetLastErrorMsg");
    if (!Create || !Open || !Start || !Read || !Close || !Destroy) return {false, "\"error\":\"libBambuSource missing functions\""};
    static bool inited = false;
    if (Init && !inited) { Init(); inited = true; }

    void *t = nullptr;
    auto fail = [&](const std::string &stage, int r) {
        std::string m = LastErr ? (LastErr() ? LastErr() : "") : "";
        if (t) { Close(t); Destroy(t); }
        return std::make_pair(false, "\"error\":\"" + stage + " failed\",\"rc\":" + std::to_string(r) +
                                     ",\"tunnel\":\"" + esc(tunnel) + "\",\"detail\":\"" + esc(m.substr(0, 200)) + "\"");
    };
    if ((rc = Create(&t, url.c_str())) != BAMBU_OK) return fail("create", rc);
    auto deadline = steady_clock::now() + seconds(20);
    while ((rc = Open(t)) == BAMBU_WOULD_BLOCK && steady_clock::now() < deadline) std::this_thread::sleep_for(milliseconds(100));
    if (rc != BAMBU_OK) return fail("open", rc);
    while ((rc = Start(t, true)) == BAMBU_WOULD_BLOCK && steady_clock::now() < deadline) std::this_thread::sleep_for(milliseconds(100));
    if (rc != BAMBU_OK) return fail("start", rc);

    int fmt = FMT_AVC_BYTESTREAM, vtrack = 0, w = 0, hgt = 0;
    std::string header;  // SPS/PPS for length-prefixed AVC
    if (Count && Info) {
        for (int i = 0, n = Count(t); i < n; i++) {
            BambuStreamInfo si{};
            if (Info(t, i, &si) == BAMBU_OK && si.type == 0) {
                vtrack = i; fmt = si.format_type; w = si.format.video.width; hgt = si.format.video.height;
                if (fmt == FMT_AVC_PACKET && si.format_buffer && si.format_size > 8) {
                    // avcC -> Annex B SPS/PPS
                    const unsigned char *b = si.format_buffer; int pos = 5, nsps = b[pos++] & 0x1f;
                    for (int k = 0; k < nsps && pos + 2 <= si.format_size; k++) {
                        int len = (b[pos] << 8) | b[pos + 1]; pos += 2;
                        if (len <= 0 || pos + len > si.format_size) { header.clear(); break; }
                        header.append("\0\0\0\1", 4); header.append((const char *)b + pos, len); pos += len;
                    }
                    int npps = pos < si.format_size ? b[pos++] : 0;
                    for (int k = 0; k < npps && pos + 2 <= si.format_size; k++) {
                        int len = (b[pos] << 8) | b[pos + 1]; pos += 2;
                        if (len <= 0 || pos + len > si.format_size) { header.clear(); break; }
                        header.append("\0\0\0\1", 4); header.append((const char *)b + pos, len); pos += len;
                    }
                }
                break;
            }
        }
    }
    // a keyframe; for H.264 also keep a few following frames so the decoder has a complete picture
    std::string data = header; int frames = 0; bool have_key = false;
    while (steady_clock::now() < deadline) {
        BambuSample s{};
        rc = Read(t, &s);
        if (rc == BAMBU_WOULD_BLOCK) { std::this_thread::sleep_for(milliseconds(20)); continue; }
        if (rc != BAMBU_OK) break;
        if (s.itrack != vtrack || !s.buffer || s.size <= 0) continue;
        if (!have_key && !(s.flags & 1) && fmt != FMT_JPEG) continue;
        have_key = true;
        if (fmt == FMT_AVC_PACKET) {
            for (int p = 0; p + 4 <= s.size;) {
                uint32_t ulen = ((uint32_t)s.buffer[p] << 24) | ((uint32_t)s.buffer[p + 1] << 16) | ((uint32_t)s.buffer[p + 2] << 8) | s.buffer[p + 3];
                p += 4; if (ulen == 0 || ulen > (uint32_t)(s.size - p)) break;
                int len = (int)ulen;
                data.append("\0\0\0\1", 4); data.append((const char *)s.buffer + p, len); p += len;
            }
        } else data.append((const char *)s.buffer, s.size);
        if (fmt == FMT_JPEG || ++frames >= 3) break;
    }
    Close(t); Destroy(t); t = nullptr;
    if (!have_key || data.empty()) return {false, "\"error\":\"no keyframe\",\"rc\":" + std::to_string(rc) + ",\"tunnel\":\"" + esc(tunnel) + "\""};
    std::ofstream f(fs_path(out), std::ios::binary | std::ios::trunc);
    f.write(data.data(), data.size());
    if (!f) return {false, "\"error\":\"write failed\""};
    return {true, "\"format\":\"" + std::string(fmt == FMT_JPEG ? "jpeg" : "h264") + "\",\"bytes\":" + std::to_string(data.size()) +
                  ",\"width\":" + std::to_string(w) + ",\"height\":" + std::to_string(hgt) + ",\"tunnel\":\"" + esc(tunnel) + "\""};
}

int main(int argc, char **argv) {
    const bool check_plugin = argc == 2 && std::string(argv[1]) == "--check-plugin";
    if (argc != 1 && !check_plugin) {
        fprintf(stderr, "Usage: bambu_agent [--check-plugin]\n");
        return 2;
    }
#ifdef _WIN32
    const char *opt_in = getenv("BAMBU_WIN_AGENT");
    if (!check_plugin && (!opt_in || std::strcmp(opt_in, "1") != 0)) {
        fprintf(stderr, "Windows agent disabled. Set BAMBU_WIN_AGENT=1 to opt in.\n");
        return 2;
    }
    // never HOME: BAMBU_CFG, else Studio's %APPDATA%\BambuStudio (read as UTF-16, kept as UTF-8 like Studio)
    std::string cfg, res, appdata;
    if (!env_u8("BAMBU_CFG", cfg)) {
        if (!env_u8("APPDATA", appdata)) {
            printf("{\"ok\":false,\"error\":\"set BAMBU_CFG or APPDATA to the Bambu Studio config folder\"}\n");
            return 2;
        }
        cfg = appdata + "\\BambuStudio";
    }
    env_u8("BAMBU_RES", res);  // required below, after --check-plugin
#else
    const char *home = getenv("HOME");
    if (!home && !getenv("BAMBU_CFG")) return 2;
#ifdef __APPLE__
    const char *opt_in = getenv("BAMBU_MAC_AGENT");
    if (!check_plugin && (!opt_in || std::strcmp(opt_in, "1") != 0)) {
        fprintf(stderr, "Mac agent disabled. See README for experimental Mac support.\n");
        return 2;
    }
    std::string cfg = getenv("BAMBU_CFG") ? getenv("BAMBU_CFG") : std::string(home) + "/Library/Application Support/BambuStudio";
    std::string res = getenv("BAMBU_RES") ? getenv("BAMBU_RES") : "/Applications/BambuStudio.app/Contents/Resources";
#else
    std::string cfg = getenv("BAMBU_CFG") ? getenv("BAMBU_CFG") : std::string(home) + "/.var/app/com.bambulab.BambuStudio/config/BambuStudio";
    std::string res = getenv("BAMBU_RES") ? getenv("BAMBU_RES") : "/app/share/BambuStudio";
#endif
#endif
    net = dlopen((cfg + networking_lib).c_str(), RTLD_LAZY | RTLD_GLOBAL);
    if (!net) { printf("{\"ok\":false,\"error\":\"dlopen networking: %s\"}\n", esc(dlerror()).c_str()); return 2; }
    std::string version = NET(std::string (*)(), "get_version")();

    // Offline installation check. Return before creating an agent or starting discovery.
    if (check_plugin) {
#ifdef _WIN32
        // the camera's DLL chain (BambuSource -> live555, agora) under the restricted DLL search
        void *src = dlopen((cfg + source_lib).c_str(), RTLD_LAZY | RTLD_LOCAL);
        printf("{\"ok\":true,\"plugin\":\"%s\",\"source\":%s}\n", esc(version).c_str(),
               src ? "true" : ("\"" + esc(dlerror()) + "\"").c_str());
        quit(fflush(stdout) == 0 ? 0 : 1);  // BambuSource's dependencies may run threads: no DLL teardown
#else
        printf("{\"ok\":true,\"plugin\":\"%s\"}\n", esc(version).c_str());
#endif
        return 0;
    }

#ifdef _WIN32
    if (res.empty()) {
        printf("{\"ok\":false,\"error\":\"BAMBU_RES must name Bambu Studio's resources folder\"}\n");
        return 2;
    }
    const char *os_type = "windows";
#else
    const char *os_type = "linux";  // macOS too, for now
#endif
    agent = NET(void *(*)(std::string), "create_agent")(cfg + "/log");
    NET(int (*)(void *, std::string), "set_config_dir")(agent, cfg);
    NET(int (*)(void *), "init_log")(agent);
    NET(int (*)(void *, std::string, std::string), "set_cert_file")(agent, res + "/cert", "slicer_base64.cer");
    std::string uuid = getenv("BAMBU_SLICER_UUID") ? getenv("BAMBU_SLICER_UUID") : "";
    NET(int (*)(void *, std::map<std::string, std::string>), "set_extra_http_header")(agent, {
        {"X-BBL-Client-Type", "slicer"}, {"X-BBL-Client-Name", "BambuStudio"},
        {"X-BBL-Client-Version", "02.08.02.61"}, {"X-BBL-OS-Type", os_type},
        {"X-BBL-Device-ID", uuid}, {"X-BBL-Language", "en"}});
    std::atomic<int> server{-1};
    NET(int (*)(void *, OnServerConnectedFn), "set_on_server_connected_fn")(agent, [&](int rc, int) { server = rc; });
    // Bambu Studio installs the device certificate as soon as a printer's cloud channel connects; without it
    // the plugin cannot read the printer's file-encryption flag and print jobs fail with -3140
    if (auto on_conn = NET_OPT(int (*)(void *, OnPrinterConnectedFn), "set_on_printer_connected_fn"))
    on_conn(agent, [](std::string dev) {
        std::thread([dev] {
            if (auto f = NET_OPT(void (*)(void *, std::string, bool), "install_device_cert")) f(agent, dev, false);
            std::lock_guard<std::mutex> g(mu);
            connected_devs.insert(dev);
            cv.notify_all();
        }).detach();
    });
    auto on_msg = [](std::string dev, std::string msg) {
        std::lock_guard<std::mutex> g(mu);
        if (!msg.empty() && msg[0] != '{') {
            // plugin notices (Bambu Studio's process_network_msg): device_cert_installed, wait_info, cert_expired...
            fprintf(stderr, "plugin notice for %s: %s\n", dev.c_str(), msg.c_str());
            if (msg == "device_cert_installed") cert_ready.insert(dev);
            if (msg == "device_cert_uninstalled") cert_ready.erase(dev);
            plugin_notice[dev] = msg;
            cv.notify_all();
            return;
        }
        last_msg[dev] = msg;
        msg_count[dev]++;
        if (getenv("BAMBU_AGENT_DEBUG") && msg.find("push_status") == std::string::npos)
            fprintf(stderr, "msg %s: %.600s\n", dev.c_str(), msg.c_str());
        if (msg.find("\"print\"") != std::string::npos) {
            // keep the most complete push_status (pushall replies are full, periodic ones are deltas)
            if (msg.find("push_status") != std::string::npos &&
                (last_print[dev].empty() || msg.size() > last_print[dev].size() / 2))
                last_print[dev] = msg;
        }
        if (msg.find("\"get_version\"") != std::string::npos) last_info[dev] = msg;
        cv.notify_all();
    };
    NET(int (*)(void *, OnMessageFn), "set_on_message_fn")(agent, on_msg);
    // remaining callbacks Bambu Studio registers at start-up (GUI_App::on_init_network)
    if (auto f = NET_OPT(int (*)(void *, OnMessageFn), "set_on_user_message_fn"))
        f(agent, [](std::string user, std::string msg) {
            if (getenv("BAMBU_AGENT_DEBUG")) fprintf(stderr, "user msg: %.300s\n", msg.c_str());
        });
    if (auto f = NET_OPT(int (*)(void *, OnServerErrFn), "set_server_callback"))
        f(agent, [](std::string url, int status) {
            if (getenv("BAMBU_AGENT_DEBUG")) fprintf(stderr, "server callback %d %s\n", status, url.c_str());
        });
    if (auto f = NET_OPT(int (*)(void *, GetCountryCodeFn), "set_get_country_code_fn"))
        f(agent, []() { return std::string(getenv("BAMBU_COUNTRY") ? getenv("BAMBU_COUNTRY") : "Others"); });
    if (auto f = NET_OPT(int (*)(void *, GetSubscribeFailureFn), "set_on_subscribe_failure_fn"))
        f(agent, [](std::string dev) {
            if (getenv("BAMBU_AGENT_DEBUG")) fprintf(stderr, "subscribe failure %s\n", dev.c_str());
        });
    // Studio posts plugin callbacks to its UI thread (CallAfter); we just run them on a helper thread
    NET(int (*)(void *, QueueOnMainFn), "set_queue_on_main_fn")(agent, [](std::function<void()> f) {
        std::thread([f] { f(); }).detach(); });
    NET(int (*)(void *, std::string), "set_country_code")(agent, getenv("BAMBU_COUNTRY") ? getenv("BAMBU_COUNTRY") : "Others");
    NET(int (*)(void *), "start")(agent);
    auto is_login = NET(bool (*)(void *), "is_user_login");
    for (int i = 0; i < 60 && !is_login(agent); i++) std::this_thread::sleep_for(milliseconds(500));
    bool logged = is_login(agent);
    if (logged) {
        NET(int (*)(void *), "connect_server")(agent);
        for (int i = 0; i < 40 && server.load() < 0; i++) std::this_thread::sleep_for(milliseconds(500));
    }
    // the rest of Bambu Studio's start-up: certificate check, bound-printer list, SSDP discovery
    {
        unsigned int hc = 0; std::string body;
        if (auto f = NET_OPT(int (*)(void *, unsigned int *, std::string *), "get_user_print_info")) f(agent, &hc, &body);
    }
    if (auto f = NET_OPT(int (*)(void *, OnMsgArrivedFn), "set_on_ssdp_msg_fn")) f(agent, [](std::string) {});
    if (auto f = NET_OPT(bool (*)(void *, bool, bool), "start_discovery")) f(agent, true, false);
    if (logged) {
        // GUI_App::check_cert(): Studio's NetworkAgent maps check_cert to the plugin's update_cert.
        // (print.* control commands are still refused for this program in cloud mode; see README Limits.)
        if (auto f = NET_OPT(int (*)(void *), "update_cert")) {
            int rc = f(agent);
            if (getenv("BAMBU_AGENT_DEBUG")) fprintf(stderr, "update_cert rc %d\n", rc);
        }
        // Studio subscribes the user ("app") channel whenever its window is active
        if (auto f = NET_OPT(int (*)(void *, std::string), "start_subscribe")) f(agent, "app");
    }
    printf("{\"ready\":true,\"plugin\":\"%s\",\"logged_in\":%s,\"server_rc\":%d}\n", version.c_str(), logged ? "true" : "false", server.load());
    fflush(stdout);

    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        long id = jnum(line, "id", 0);
        std::string cmd = jstr(line, "cmd");
        std::string dev = jstr(line, "dev");
        if (cmd == "check") {
            reply(id, logged, "\"plugin\":\"" + version + "\",\"logged_in\":" + (logged ? "true" : "false") +
                                  ",\"server_rc\":" + std::to_string(server.load()));
        } else if (cmd == "status") {
            ensure_subscribed(dev);
            int before;
            { std::lock_guard<std::mutex> g(mu); before = msg_count[dev]; last_print[dev].clear(); }
            int rc = send_cloud(dev, "{\"pushing\":{\"sequence_id\":\"1\",\"command\":\"pushall\",\"version\":1,\"push_target\":1}}");
            std::unique_lock<std::mutex> lk(mu);
            cv.wait_for(lk, seconds(12), [&] { return !last_print[dev].empty() && msg_count[dev] > before; });
            std::string m = last_print[dev];
            lk.unlock();
            if (m.empty()) reply(id, false, "\"error\":\"no status from printer over cloud\",\"send_rc\":" + std::to_string(rc));
            else reply(id, true, "\"message\":" + m);
        } else if (cmd == "send") {
            prime(dev);
            std::string js = jstr(line, "json");
            int before;
            { std::lock_guard<std::mutex> g(mu); before = msg_count[dev]; }
            int rc = send_cloud(dev, js);
            // collect the printer's reply (same command name) for a few seconds
            std::string want = jstr(js, "command");
            std::string got;
            std::unique_lock<std::mutex> lk(mu);
            cv.wait_for(lk, seconds(6), [&] {
                if (msg_count[dev] > before && !want.empty() && last_msg[dev].find("\"" + want + "\"") != std::string::npos) {
                    got = last_msg[dev]; return true; }
                return false; });
            lk.unlock();
            reply(id, rc == 0, "\"send_rc\":" + std::to_string(rc) + (got.empty() ? "" : ",\"reply\":" + got));
        } else if (cmd == "firmware") {
            ensure_subscribed(dev);
            { std::lock_guard<std::mutex> g(mu); last_info[dev].clear(); }
            send_cloud(dev, "{\"info\":{\"sequence_id\":\"2\",\"command\":\"get_version\"}}");
            std::unique_lock<std::mutex> lk(mu);
            cv.wait_for(lk, seconds(8), [&] { return !last_info[dev].empty(); });
            std::string m = last_info[dev];
            lk.unlock();
            reply(id, !m.empty(), m.empty() ? "\"error\":\"no reply\"" : "\"message\":" + m);
        } else if (cmd == "tasks") {
            TaskQueryParams q;
            q.dev_id = dev;
            q.limit = (int)jnum(line, "limit", 10);
            std::string body;
            int rc = NET(int (*)(void *, TaskQueryParams, std::string *), "get_user_tasks")(agent, q, &body);
            reply(id, rc == 0, "\"rc\":" + std::to_string(rc) + ",\"body\":\"" + esc(body) + "\"");
        } else if (cmd == "print") {
            // multi-colour mapping, built and validated by the MCP; only check that both are arrays
            std::string map1 = jstr(line, "ams_mapping"), map2 = jstr(line, "ams_mapping2");
            auto is_array = [](const std::string &v) { return v.size() >= 2 && v.front() == '[' && v.back() == ']'; };
            if ((!map1.empty() || !map2.empty()) && !(is_array(map1) && is_array(map2))) {
                reply(id, false, "\"error\":\"ams_mapping and ams_mapping2 must both be JSON arrays\"");
                continue;
            }
            // as Bambu Studio does when a printer connects: fetch the device certificate so the plugin can
            // parse the printer's file-encryption flag (otherwise start_print returns -3140, ENC_FLAG_NOT_READY)
            prime(dev);
            std::this_thread::sleep_for(seconds(10));  // let the plugin finish parsing the report
            PrintParams p{};
            int slot = (int)jnum(line, "slot", 0);
            std::string file = jstr(line, "file"), name = jstr(line, "name", "job");
            const char *code = getenv("BAMBU_ACCESS_CODE");
            p.dev_id = dev; p.dev_ip = jstr(line, "ip"); p.username = "bblp"; p.password = code ? code : "";
            p.use_ssl_for_ftp = true; p.use_ssl_for_mqtt = true;
            p.task_name = name; p.project_name = name;
            p.filename = file; p.config_filename = file; p.plate_index = (int)jnum(line, "plate", 1);
            p.preset_name = name + "_plate_" + std::to_string(p.plate_index);
            if (!map1.empty()) {
                p.ams_mapping = map1; p.ams_mapping2 = map2;
            } else {
                p.ams_mapping = "[" + std::to_string(slot) + "]";
                p.ams_mapping2 = "[{\"ams_id\":" + std::to_string(slot / 4) + ",\"slot_id\":" + std::to_string(slot % 4) + "}]";
            }
            // nozzle_mapping / nozzles_info stay empty: Studio fills them on dual-extruder printers (H2D/H2C),
            // but which values the printer needs from the client is not known yet (see README).
            p.connection_type = "cloud"; p.print_type = "from_normal"; p.task_use_ams = true;
            p.task_bed_type = jstr(line, "bed", "textured_plate");
            p.task_bed_leveling = jbool(line, "level", true); p.task_flow_cali = false; p.task_vibration_cali = false;
            p.task_layer_inspect = true; p.task_record_timelapse = jbool(line, "timelapse", false);
            p.task_timelapse_use_internal = false; p.extruder_cali_manual_mode = -1;
            p.task_ext_change_assist = false; p.try_emmc_print = false;
            std::string log;
            int last_st = -999;
            auto upd = [&](int st, int code, std::string msg) {
                if (st != last_st || code < 0) log += "status " + std::to_string(st) + "/" + std::to_string(code) + " " + msg + "; ";
                last_st = st; };
            auto cancel = []() { return false; };
            auto wait = [&](int st, std::string info) { log += "wait " + std::to_string(st) + "; "; return true; };
            // Choose the route before submitting. A failure may be ambiguous; do not resend via a different route.
            typedef int (*StartFn)(void *, PrintParams, OnUpdateStatusFn, WasCancelledFn, OnWaitFn);
            int r = -1;
            std::string route, tried;
            bool lan = !p.password.empty() && !p.dev_ip.empty();
            if (lan) {
                route = "local_with_record"; log += "[local_with_record] ";
                // -3140 (ENC_FLAG_NOT_READY) means the plugin is still fetching printer details after
                // connecting; Bambu Studio asks the user to retry, here we wait and retry for up to ~90 s
                for (int attempt = 0; attempt < 6; attempt++) {
                    r = NET(StartFn, "start_local_print_with_record")(agent, p, upd, cancel, wait);
                    tried += "local_with_record=" + std::to_string(r) + " ";
                    if (r != BAMBU_NETOWRK_ERR_PRINT_SP_ENC_FLAG_NOT_READY) break;
                    std::this_thread::sleep_for(seconds(15));
                }
            }
            if (!lan && !jbool(line, "lan_only", false)) {
                route = "cloud"; log += "[cloud] ";
                r = NET(StartFn, "start_print")(agent, p, upd, cancel, wait);
                tried += "cloud=" + std::to_string(r) + " ";
            }
            reply(id, r == 0, "\"result\":" + std::to_string(r) + ",\"route\":\"" + route + "\",\"tried\":\"" + tried +
                                  "\",\"log\":\"" + esc(log.size() > 3000 ? log.substr(0, 1500) + " ... " + log.substr(log.size() - 1500) : log) + "\"");
        } else if (cmd == "camera_frame") {
            // Live camera without Bambu Studio: ask the networking plugin for the stream URL the way
            // Studio's MediaPlayCtrl does, then read one keyframe through Bambu's own libBambuSource.
            // The URL carries session credentials, so it is never printed or returned.
            std::string out = jstr(line, "out");
#ifdef _WIN32
            // drive (C:\ or C:/) or UNC (\\server\share)
            const bool absolute = out.size() >= 3 && ((std::isalpha((unsigned char)out[0]) && out[1] == ':' &&
                                  (out[2] == '\\' || out[2] == '/')) || (out[0] == '\\' && out[1] == '\\'));
#else
            const bool absolute = !out.empty() && out[0] == '/';
#endif
            if (dev.empty() || !absolute) { reply(id, false, "\"error\":\"dev and absolute out path required\""); continue; }
            auto r = camera_frame(cfg, version, dev, out);
            reply(id, r.first, r.second);
        } else if (cmd == "user_id") {
            // Studio adds the signed-in account id to gcode_line (MachineObject::publish_gcode)
            std::string uid = NET(std::string (*)(void *), "get_user_id")(agent);
            reply(id, !uid.empty(), "\"user_id\":\"" + esc(uid) + "\"");
        } else if (cmd == "auth") {
            // the login payload Bambu Studio injects into its MakerWorld web view (contains the user token);
            // returned only to the local MCP process so it can call MakerWorld's API as the signed-in user
            std::string info = NET(std::string (*)(void *), "build_login_cmd")(agent);
            reply(id, !info.empty(), "\"login_info\":\"" + esc(info) + "\"");
        } else {
            reply(id, false, "\"error\":\"unknown cmd\"");
        }
    }
    fflush(stdout);
    quit(0);
}
