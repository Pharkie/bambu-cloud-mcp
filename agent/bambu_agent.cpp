#include <set>
// bambu_agent: long-running bridge to Bambu Lab's own networking plugins, used by the Bambu MCP.
// Loads libbambu_networking.so (cloud login, MQTT, print jobs, task history) the way Bambu Studio does
// (BambuStudio v02.08.02.61: GUI_App::on_init_network, DeviceManager::publish_json, PrintJob::process).
// The printer stays in normal cloud mode.
//
// Protocol: one JSON object per line on stdin -> one JSON line on stdout {"id":..,"ok":bool,...}.
//   {"id":1,"cmd":"check"}
//   {"id":2,"cmd":"status","dev":"SERIAL"}                      -> latest merged push_status "print" JSON
//   {"id":3,"cmd":"send","dev":"SERIAL","json":"{...}"}           -> raw printer command over cloud MQTT
//   {"id":4,"cmd":"print","dev":..,"ip":..,"file":..,"slot":0,"plate":1,"name":"..","level":true,"timelapse":false}
//   {"id":5,"cmd":"tasks","dev":"SERIAL","limit":10}               -> cloud print history JSON
//   {"id":7,"cmd":"firmware","dev":"SERIAL"}
//   {"id":8,"cmd":"auth"}                                         -> Studio's MakerWorld login payload
// Access code comes from env BAMBU_ACCESS_CODE (never on the command line / stdout).
#include <dlfcn.h>
#include <atomic>
#include <chrono>
#include <condition_variable>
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

static void *net;
template <class T> T sym(void *l, const char *n) {
    void *p = dlsym(l, n);
    if (!p) { printf("{\"ok\":false,\"error\":\"missing symbol %s\"}\n", n); fflush(stdout); _Exit(3); }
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

int main() {
    const char *home = getenv("HOME");
    std::string cfg = getenv("BAMBU_CFG") ? getenv("BAMBU_CFG") : std::string(home) + "/.var/app/com.bambulab.BambuStudio/config/BambuStudio";
    std::string res = getenv("BAMBU_RES") ? getenv("BAMBU_RES") : "/app/share/BambuStudio";
    net = dlopen((cfg + "/plugins/libbambu_networking.so").c_str(), RTLD_LAZY | RTLD_GLOBAL);
    if (!net) { printf("{\"ok\":false,\"error\":\"dlopen networking: %s\"}\n", esc(dlerror()).c_str()); return 2; }
    std::string version = NET(std::string (*)(), "get_version")();

    agent = NET(void *(*)(std::string), "create_agent")(cfg + "/log");
    NET(int (*)(void *, std::string), "set_config_dir")(agent, cfg);
    NET(int (*)(void *), "init_log")(agent);
    NET(int (*)(void *, std::string, std::string), "set_cert_file")(agent, res + "/cert", "slicer_base64.cer");
    std::string uuid = getenv("BAMBU_SLICER_UUID") ? getenv("BAMBU_SLICER_UUID") : "";
    NET(int (*)(void *, std::map<std::string, std::string>), "set_extra_http_header")(agent, {
        {"X-BBL-Client-Type", "slicer"}, {"X-BBL-Client-Name", "BambuStudio"},
        {"X-BBL-Client-Version", "02.08.02.61"}, {"X-BBL-OS-Type", "linux"},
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
            p.task_name = name; p.project_name = name; p.preset_name = name + "_plate_1";
            p.filename = file; p.config_filename = file; p.plate_index = (int)jnum(line, "plate", 1);
            p.ams_mapping = "[" + std::to_string(slot) + "]";
            p.ams_mapping2 = "[{\"ams_id\":" + std::to_string(slot / 4) + ",\"slot_id\":" + std::to_string(slot % 4) + "}]";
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
            // same order as Bambu Studio's PrintJob: LAN upload with cloud record, then cloud, then LAN direct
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
            if (r != 0 && !jbool(line, "lan_only", false)) {
                route = "cloud"; log += "[cloud] ";
                r = NET(StartFn, "start_print")(agent, p, upd, cancel, wait);
                tried += "cloud=" + std::to_string(r) + " ";
            }
            if (r != 0 && lan) {
                route = "lan_direct"; log += "[lan_direct] ";
                r = NET(StartFn, "start_local_print")(agent, p, upd, cancel, wait);
                tried += "lan_direct=" + std::to_string(r) + " ";
            }
            reply(id, r == 0, "\"result\":" + std::to_string(r) + ",\"route\":\"" + route + "\",\"tried\":\"" + tried +
                                  "\",\"log\":\"" + esc(log.size() > 3000 ? log.substr(0, 1500) + " ... " + log.substr(log.size() - 1500) : log) + "\"");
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
    _Exit(0);
}
