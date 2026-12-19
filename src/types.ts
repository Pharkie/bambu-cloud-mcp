export interface PrinterConfig {
  id: string;
  name: string;
  host: string;
  accessCode: string;
  serialNumber: string;
  model?: string;
}

export interface AppConfig {
  printers: PrinterConfig[];
}

export interface PrinterStatus {
  fun2?: string;
  _ams_age_seconds?: number | null;
  gcode_state?: string;
  print_type?: string;
  mc_percent?: number;
  mc_remaining_time?: number;
  layer_num?: number;
  total_layer_num?: number;
  subtask_name?: string;

  nozzle_temper?: number;
  nozzle_target_temper?: number;
  bed_temper?: number;
  bed_target_temper?: number;
  chamber_temper?: number;

  big_fan1_speed?: string;
  big_fan2_speed?: string;
  cooling_fan_speed?: string;
  heatbreak_fan_speed?: string;

  spd_lvl?: number;
  spd_mag?: number;

  ams?: {
    ams?: Array<{
      id: string;
      humidity: string;
      humidity_raw?: string;
      temp: string;
      info?: string;
      dry_time?: number;
      dry_setting?: {
        dry_filament?: string;
        dry_temperature?: number;
        dry_duration?: number;
      };
      tray?: Array<{
        id: string;
        tray_color?: string;
        tray_type?: string;
        tray_sub_brands?: string;
        remain?: number;
        tag_uid?: string;
      }>;
    }>;
    ams_exist_bits?: string;
    tray_now?: string;
  };

  aux?: string;
  /** External spool holders: ids 254 and 255 on dual-extruder printers. */
  vir_slot?: Array<{
    id: string;
    tray_color?: string;
    tray_type?: string;
    tray_sub_brands?: string;
  }>;
  device?: {
    extruder?: {
      state?: number;
      info?: Array<{
        id: number;
        temp?: number;
        info?: number;
        snow?: number;
      }>;
    };
    nozzle?: {
      exist?: number;
      info?: Array<{
        id: number;
        diameter?: number;
        type?: string;
        fila_id?: string;
        color_m?: string;
        p_t?: number;
      }>;
    };
    fila_switch?: {
      in?: number[];
      out?: number[];
      stat?: number;
    };
  };

  lights_report?: Array<{
    node: string;
    mode: string;
  }>;

  print_error?: number;
  hw_switch_state?: number;
  wifi_signal?: string;

  ipcam?: {
    ipcam_record?: string;
    timelapse?: string;
    resolution?: string;
  };

  [key: string]: any;
}

export interface FileInfo {
  name: string;
  size: number;
  date: string;
  type: "file" | "directory";
}
