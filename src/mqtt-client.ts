import * as mqtt from "mqtt";
import type { PrinterStatus } from "./types.js";
import { getCloudAgent } from "./cloud-agent.js";
import {
  firstSignedSequenceId, getSigningMaterial, SETUP_HINT, signedEnvelope, trustInstallBody,
} from "./signing.js";

export interface MQTTConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  deviceId: string;
  model?: string;
}

/**
 * True while a job is still getting ready (homing/heating): the printer reports
 * PREPARE, or RUNNING before any progress. A control command sent in this window
 * can be accepted yet not carried out until the job is further along.
 */
export function isPreparing(status: any): boolean {
  return status?.gcode_state === "PREPARE" ||
    (status?.gcode_state === "RUNNING" && Number(status?.mc_percent) === 0);
}

export class BambuMQTTClient {
  private client: mqtt.MqttClient | null = null;
  private config: MQTTConfig;
  private sequenceId: number = 0;
  private connected: boolean = false;
  private lastStatus: PrinterStatus = {};
  private lastStatusTime: number = 0;
  private inspectionStatus: PrinterStatus | null = null;
  private lastAmsTime = 0;
  private signedSequenceId: number = firstSignedSequenceId();
  private signingTrustInstalled = false;
  private signingTrustChecked = false;

  constructor(config: MQTTConfig) {
    this.config = config;
  }

  async connect(): Promise<void> {
    if (this.client) {
      try {
        this.client.end(true);
      } catch {}
      this.client = null;
      this.connected = false;
    }

    return new Promise((resolve, reject) => {
      let settled = false;

      // Overall timeout — if nothing happens in 15s, give up
      const overallTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            this.client?.end(true);
          } catch {}
          this.client = null;
          reject(new Error(`Connection to ${this.config.host} timed out after 15s`));
        }
      }, 15000);

      const options: mqtt.IClientOptions = {
        host: this.config.host,
        port: this.config.port,
        protocol: "mqtts",
        username: this.config.username,
        password: this.config.password,
        rejectUnauthorized: false,
        reconnectPeriod: 0,
        connectTimeout: 10000,
      };

      this.client = mqtt.connect(options);

      this.client.on("connect", () => {
        if (settled) {
          // mqtt.js reconnected by itself (e.g. another client took the printer's connection): mark it usable again
          this.connected = true;
          console.error(`MQTT reconnected to ${this.config.host}`);
          return;
        }
        settled = true;
        clearTimeout(overallTimeout);
        this.connected = true;
        this.client!.options.reconnectPeriod = 5000;

        const reportTopic = `device/${this.config.deviceId}/report`;
        this.client!.subscribe(reportTopic, (err) => {
          if (err) {
            console.error(`Failed to subscribe to ${reportTopic}:`, err);
            reject(err);
          } else {
            console.error(
              `Connected to printer ${this.config.deviceId} at ${this.config.host}`,
            );
            resolve();
          }
        });
      });

      this.client.on("message", (_topic, payload) => {
        try {
          const data = JSON.parse(payload.toString());
          const status = data.print || data.mc_print;
          if (status) {
            if (typeof status.gcode_state === "string" && !["IDLE", "FINISH"].includes(status.gcode_state)) this.inspectionStatus = null;
            if (data.print === status && status.command === "push_status" &&
                typeof status.gcode_state === "string" && Number.isInteger(status.home_flag) &&
                Number.isFinite(status.print_error) && Number.isFinite(status.nozzle_target_temper) &&
                Number.isFinite(status.bed_target_temper)) {
              this.inspectionStatus = { ...status, _cached_at: new Date().toISOString() };
            }
            this.lastStatus = { ...this.lastStatus, ...status };
            this.lastStatusTime = Date.now();
            if (status.ams !== undefined) this.lastAmsTime = Array.isArray(status.ams?.ams) ? this.lastStatusTime : 0;
          }
        } catch {}
      });

      this.client.on("error", (err) => {
        console.error("MQTT error:", err.message);
        if (!settled) {
          settled = true;
          clearTimeout(overallTimeout);
          try {
            this.client?.end(true);
          } catch {}
          this.client = null;
          reject(this.enhanceError(err));
        }
      });

      this.client.on("close", () => {
        this.connected = false;
        this.inspectionStatus = null;
        if (!settled) {
          settled = true;
          clearTimeout(overallTimeout);
          try {
            this.client?.end(true);
          } catch {}
          this.client = null;
          reject(
            this.enhanceError(
              new Error("Connection closed before MQTT handshake completed"),
            ),
          );
        }
      });

      this.client.on("reconnect", () => {
        console.error(`MQTT reconnecting to ${this.config.host}...`);
      });
    });
  }

  private enhanceError(err: Error): Error {
    const msg = err.message || "";
    if (msg.includes("ECONNRESET") || msg.includes("connack timeout")) {
      return new Error(
        `${msg}. Bambu printers allow only one MQTT client — close BambuStudio, OrcaSlicer, or Home Assistant and retry.`,
      );
    }
    return err;
  }

  disconnect(): void {
    if (this.client) {
      this.client.end();
      this.connected = false;
      this.lastStatus = {};
      this.lastAmsTime = 0;
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  private nextSeqId(): string {
    return (this.sequenceId++).toString();
  }

  private isH2D(): boolean {
    const model = (this.config.model || "").toUpperCase().trim();
    return ["H2D", "H2D PRO", "H2DPRO", "H2C", "H2S"].includes(model);
  }

  sd3mfDirectory(path?: string): string {
    return (path || (this.isH2D() ? "/" : "/cache/")).replace(/\/$/, "");
  }

  private async sendCommand(
    command: string,
    params: Record<string, any> = {},
    waitForResponse = true,
  ): Promise<any> {
    // Cloud-mode printers reject unsigned LAN commands, so control commands go through Bambu's
    // networking plugin (bambu_agent), the same path Bambu Studio uses. Status reads stay on LAN MQTT.
    const agent = getCloudAgent();
    if (agent && command !== "pushing.pushall") {
      agent.setAccessCode(this.config.password);
      const [t, c] = command.split(".");
      const message = { [t]: { sequence_id: this.nextSeqId(), command: c, ...params } };
      const r = await agent.call("send", { dev: this.config.deviceId, json: JSON.stringify(message) }, 90000);
      if (!r.ok && r.send_rc === -2 && t === "print") {
        // Bambu's plugin will not relay print-control commands for apps other than Bambu's own, and
        // the printer rejects them over LAN while in cloud mode (command verification).
        throw new Error(`'${command}' is blocked for third-party apps while the printer is in cloud mode ` +
          "(Bambu's command verification). Use the printer screen, Bambu Handy or Bambu Studio for this.");
      }
      if (!r.ok) throw new Error(`Cloud command '${command}' failed: ${r.error || "send_rc " + r.send_rc}`);
      const data = r.reply?.[t];
      if (data && data.result && String(data.result).toLowerCase() !== "success") {
        throw new Error(`Printer rejected '${command}': ${data.reason || data.result}`);
      }
      return data || { sent: true, command, transport: "cloud" };
    }
    const [type, cmd] = command.split(".");
    const sequenceId = this.nextSeqId();
    const message = { [type]: { sequence_id: sequenceId, command: cmd, ...params } };
    return this.publishAndAwait(type, sequenceId, JSON.stringify(message), waitForResponse, command);
  }

  /** Publish one message and wait for the printer's answer that carries the same sequence id. */
  private publishAndAwait(family: string, sequenceId: string, payload: string, waitForResponse: boolean,
    label: string, timeoutMs = 10000): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.client || !this.connected) {
        reject(new Error("MQTT client not connected"));
        return;
      }
      const topic = `device/${this.config.deviceId}/request`;

      if (!waitForResponse) {
        this.client.publish(topic, payload, (err) => {
          if (err) reject(err);
          else resolve({ sent: true, command: label });
        });
        return;
      }

      const responseHandler = (_receivedTopic: string, payloadIn: Buffer) => {
        try {
          const response = JSON.parse(payloadIn.toString());
          const data = response[family];
          if (data && data.sequence_id === sequenceId) {
            this.client!.removeListener("message", responseHandler);
            clearTimeout(timer);
            resolve(data);
          }
        } catch {}
      };

      this.client.on("message", responseHandler);

      this.client.publish(topic, payload, (err) => {
        if (err) {
          this.client!.removeListener("message", responseHandler);
          reject(err);
        }
      });

      const timer = setTimeout(() => {
        this.client!.removeListener("message", responseHandler);
        reject(new Error(`Command '${label}' timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
    });
  }

  /**
   * Send a print command with Bambu's signature over the direct connection to the printer.
   * A printer in cloud mode accepts pause, resume and stop only in this form.
   */
  async sendSignedCommand(command: string, params: Record<string, any> = {}): Promise<any> {
    const material = getSigningMaterial();
    if (!material) throw new Error(`Signing is not set up on this computer. ${SETUP_HINT}`);
    const [type, cmd] = command.split(".");
    this.signedSequenceId = this.signedSequenceId >= 29999 ? 21000 : this.signedSequenceId + 1;
    const body = { sequence_id: String(this.signedSequenceId), command: cmd, ...params };
    return this.publishAndAwait(type, body.sequence_id, signedEnvelope(material, type, body), true, command);
  }

  /**
   * Ask the printer to trust our certificate chain. The printer keeps that list in memory only,
   * so it has to be asked again after the printer restarts. A printer that does not check
   * signatures may not answer at all; that is not treated as an error here, because the command
   * that follows is what shows whether the printer takes the signature.
   */
  async installSigningTrust(again = false): Promise<void> {
    const material = getSigningMaterial();
    if (!material || (!again && (this.signingTrustInstalled || this.signingTrustChecked))) return;
    this.signingTrustChecked = true;
    const sequenceId = String(25000 + Math.floor(Math.random() * 4999));
    const payload = JSON.stringify({ security: trustInstallBody(material, sequenceId) });
    try {
      const reply = await this.publishAndAwait("security", sequenceId, payload, true, "security.app_cert_install", 8000);
      this.signingTrustInstalled = !!reply && String(reply.result).toUpperCase() === "SUCCESS";
    } catch {
      this.signingTrustInstalled = false;
    }
  }

  // === Status ===

  async requestStatus(): Promise<PrinterStatus> {
    await this.sendCommand("pushing.pushall", {}, false);
    await new Promise((r) => setTimeout(r, 2000));
    return this.getCachedStatus();
  }

  /** Never certify homing from fields merged across separate MQTT messages. */
  async requestInspectionStatus(): Promise<PrinterStatus | null> {
    const started = Date.now();
    await this.requestStatus();
    const status = this.inspectionStatus;
    return this.connected && status?._cached_at && Date.parse(status._cached_at) > started ? status : null;
  }

  getCachedStatus(): PrinterStatus {
    return {
      ...this.lastStatus,
      _ams_age_seconds: this.lastAmsTime ? (Date.now() - this.lastAmsTime) / 1000 : null,
      _cached_at: this.lastStatusTime
        ? new Date(this.lastStatusTime).toISOString()
        : null,
      _age_seconds: this.lastStatusTime
        ? Math.round((Date.now() - this.lastStatusTime) / 1000)
        : null,
    };
  }

  async getVersion(): Promise<any> {
    return this.sendCommand("info.get_version");
  }

  // === Print Control ===

  /** The printer's alerts that mean a command was refused for lack of a valid signature. */
  private verificationAlerts(): string[] {
    const st: any = this.getCachedStatus();
    const hms: any[] = Array.isArray(st?.hms) ? st.hms : [];
    return hms
      .filter((h) => Number(h.attr) === 0x05000500 && Number(h.code) === 0x00010007)
      .map((h) => `${h.attr}:${h.code}`);
  }

  /** True when the printer turned a command down because of its signature. */
  private signatureRefused(reply: any): boolean {
    const result = String(reply?.result || "").toLowerCase();
    const code = Number(reply?.err_code);
    return (result === "failed" || result === "fail") && code >= 84033543 && code <= 84033548;
  }

  /**
   * Pause, resume and stop: signed when this computer is set up for signing, which is what a
   * printer in cloud mode needs. A printer that does not take the signature gets the plain
   * command in the end, so a printer that never needed signatures still works.
   */
  private async sendControlCommand(command: string): Promise<any> {
    const material = getSigningMaterial();
    if (!material) return this.sendCommand(command, { param: "" });
    const [type, cmd] = command.split(".");
    const plain = () => {
      const sequenceId = this.nextSeqId();
      return this.publishAndAwait(type, sequenceId,
        JSON.stringify({ [type]: { sequence_id: sequenceId, command: cmd, param: "" } }), true, command);
    };
    let refusal: any = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.installSigningTrust(attempt > 0);      // the printer may have restarted: ask again, once
      const signed = await this.sendSignedCommand(command, { param: "" });   // Bambu Studio always sends param ""
      if (!this.signatureRefused(signed)) {
        const result = String(signed?.result || "").toLowerCase();
        if (result === "fail" || result === "failed") {
          throw new Error(`The printer refused '${command}': ${signed.reason || signed.result}`);
        }
        return signed;
      }
      refusal = signed;
    }
    const sent = await plain();
    if (this.signatureRefused(sent)) {
      throw new Error(`The printer refused the signature on '${command}' (${refusal?.reason || sent?.reason || "mqtt message verify failed"}). ` +
        "Update Bambu Studio, run `npm run setup:signing -- --force`, and restart the printer.");
    }
    return sent;
  }

  /**
   * Send a print-control command and confirm the printer actually changed state. A command can be
   * accepted and still not carried out, so "sent" alone is not success.
   */
  private async controlAndConfirm(command: string, ok: (state: string) => boolean, label: string): Promise<any> {
    // An alert that was already there does not say anything about this command.
    const alertsBefore = new Set(this.verificationAlerts());
    let latest: any = this.getCachedStatus();
    const startedPreparing = isPreparing(latest);
    let state = latest?.gcode_state;
    // A command sent while the job is still preparing (homing/heating) can be
    // accepted before the job is far enough along to act on it, so it looks
    // unconfirmed even though sending it again a little later works. Give that
    // case one retry (and so a longer total wait) before reporting failure.
    for (let attempt = 0; ; attempt++) {
      const sent = await this.sendControlCommand(command);
      const deadline = Date.now() + 25000;
      for (let tick = 1; Date.now() < deadline; tick++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          // the printer reports its state on its own every second or so; ask explicitly now and then
          const st: any = tick % 3 === 0 ? await this.requestStatus() : this.getCachedStatus();
          if (st?.gcode_state) { latest = st; state = st.gcode_state; }
          if (state && ok(state)) {
            return { ...sent, confirmed: true, gcode_state: state, ...(attempt ? { retried: true } : {}) };
          }
          if (this.verificationAlerts().some((alert) => !alertsBefore.has(alert))) {
            throw new Error(`The printer refused '${label}' (MQTT command verification failed, HMS 0500_0500_0001_0007). ` +
              (getSigningMaterial() ? "Check that Bambu Studio is up to date, then run `npm run setup:signing -- --force`." : "Use the printer screen or Bambu Handy for this one."));
          }
        } catch (e: any) {
          if (String(e?.message || "").startsWith("The printer refused")) throw e;
        }
      }
      if (attempt > 0 || !(startedPreparing || isPreparing(latest))) break;
    }
    throw new Error(`'${label}' was sent but the printer did not confirm it (state still ${state ?? "unknown"}). ` +
      "Check the printer screen or Bambu Handy.");
  }

  async stopPrint(): Promise<any> {
    return this.controlAndConfirm("print.stop", (s) => ["FINISH", "FAILED", "IDLE"].includes(s), "stop");
  }

  async pausePrint(): Promise<any> {
    return this.controlAndConfirm("print.pause", (s) => s === "PAUSE", "pause");
  }

  async resumePrint(): Promise<any> {
    return this.controlAndConfirm("print.resume", (s) => s === "RUNNING", "resume");
  }

  /**
   * Studio's "Auto homing" on printers that advertise MQTT homing (fun bit 32): one signed
   * print.back_to_center. Returns the printer's reply; the caller must confirm the axes from a
   * status report the printer sends afterwards.
   */
  async homeAxes(): Promise<any> {
    return this.sendControlCommand("print.back_to_center");
  }

  /** Whether this printer advertises Studio's MQTT homing command (fun bit 32). */
  supportsMqttHoming(status: any = this.getCachedStatus()): boolean {
    const fun = status?.fun;
    if (typeof fun !== "string" || !/^[0-9A-Fa-f]{1,16}$/.test(fun)) return false;
    return ((BigInt("0x" + fun) >> 32n) & 1n) === 1n;
  }

  async setPrintSpeed(speed: number): Promise<any> {
    return this.sendCommand("print.print_speed", { param: speed.toString() });
  }

  async sendGcode(gcode: string): Promise<any> {
    return this.sendCommand("print.gcode_line", { param: gcode });
  }

  async printFile(options: {
    file: string;
    path?: string;
    plate?: number;
    ams_mapping?: number[];
    bed_type?: string;
    bed_leveling?: boolean;
    flow_cali?: boolean;
    vibration_cali?: boolean;
    layer_inspect?: boolean;
    timelapse?: boolean;
    use_ams?: boolean;
    nozzle_offset_cali?: boolean;
  }): Promise<any> {
    if (options.file.toLowerCase().endsWith(".3mf")) {
      return this.print3mfFile(options);
    }
    return this.printGcodeFile(options);
  }

  private async printGcodeFile(options: {
    file: string;
    path?: string;
    bed_type?: string;
    bed_leveling?: boolean;
    flow_cali?: boolean;
    vibration_cali?: boolean;
    layer_inspect?: boolean;
    timelapse?: boolean;
    use_ams?: boolean;
  }): Promise<any> {
    const dir = (options.path || "/cache/").replace(/\/$/, "");
    return this.sendCommand("print.gcode_file", {
      param: `${dir}/${options.file}`,
      subtask_name: options.file,
      bed_type: options.bed_type || "auto",
      bed_leveling: options.bed_leveling !== false,
      flow_cali: options.flow_cali === true,
      vibration_cali: options.vibration_cali === true,
      layer_inspect: options.layer_inspect || false,
      timelapse: options.timelapse || false,
      use_ams: options.use_ams !== false,
    });
  }

  private async print3mfFile(options: {
    file: string;
    path?: string;
    plate?: number;
    ams_mapping?: number[];
    bed_type?: string;
    bed_leveling?: boolean;
    flow_cali?: boolean;
    vibration_cali?: boolean;
    layer_inspect?: boolean;
    timelapse?: boolean;
    use_ams?: boolean;
    nozzle_offset_cali?: boolean;
  }): Promise<any> {
    const plate = options.plate || 1;
    const useAms = options.use_ams !== false;
    if (useAms && !options.ams_mapping?.length) {
      throw new Error("Set ams_mapping before starting an SD 3MF print with AMS enabled.");
    }
    const amsMapping = options.ams_mapping || [0];
    const h2d = this.isH2D();

    const dir = this.sd3mfDirectory(options.path);
    const url = h2d
      ? `ftp:///${dir ? `${dir}/` : ""}${options.file}`
      : `file:///sdcard${dir}/${options.file}`;

    const params: Record<string, any> = {
      param: `Metadata/plate_${plate}.gcode`,
      url,
      subtask_name: options.file,
      project_id: "0",
      profile_id: "0",
      task_id: "0",
      subtask_id: "0",
      bed_type: options.bed_type || "auto",
      bed_leveling: options.bed_leveling !== false,
      flow_cali: options.flow_cali === true,
      vibration_cali: options.vibration_cali === true,
      layer_inspect: options.layer_inspect || false,
      timelapse: options.timelapse || false,
      use_ams: useAms,
      ams_mapping: amsMapping,
    };

    // H2D-specific handling
    if (h2d) {
      // nozzle_offset_cali: 0=off, 1=on, 2=auto (dual nozzle alignment check)
      params.nozzle_offset_cali = options.nozzle_offset_cali ? 1 : 0;
    } else {
      // HA integration doesn't send file/md5 for H2D
      params.file = options.file;
    }

    return this.sendCommand("print.project_file", params);
  }

  // === AMS / Filament ===

  async changeFilament(tray: number, targetTemp?: number): Promise<any> {
    const params: Record<string, any> = { target: tray };
    if (targetTemp !== undefined) {
      params.curr_temp = targetTemp;
      params.tar_temp = targetTemp;
    }
    return this.sendCommand("print.ams_change_filament", params);
  }

  async unloadFilament(): Promise<any> {
    return this.sendCommand("print.unload_filament");
  }

  // === LED ===

  async setLED(
    mode: "on" | "off",
    node: string = "chamber_light",
  ): Promise<any> {
    return this.sendCommand("system.ledctrl", {
      led_node: node,
      led_mode: mode,
      led_on_time: 500,
      led_off_time: mode === "on" ? 0 : 500,
      loop_times: mode === "on" ? 1 : 0,
      interval_time: 0,
    });
  }

  // === Camera ===

  async setCameraRecording(enabled: boolean): Promise<any> {
    return this.sendCommand("camera.ipcam_record_set", {
      control: enabled ? "enable" : "disable",
    });
  }

  async setTimelapse(enabled: boolean): Promise<any> {
    return this.sendCommand("camera.ipcam_timelapse", {
      control: enabled ? "enable" : "disable",
    });
  }

  // === Hardware ===

  async setNozzle(diameter: number): Promise<any> {
    return this.sendCommand("print.set_accessories", {
      accessory_type: "nozzle",
      nozzle_diameter: diameter.toString(),
    });
  }

  async skipObjects(objectIds: number[]): Promise<any> {
    return this.sendCommand("print.skip_objects", {
      obj_list: objectIds,
    });
  }
}
