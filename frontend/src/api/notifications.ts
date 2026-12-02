/**
 * Sentinel X — Notifications API client (Iter 58)
 */
import { api } from "@/src/api/client";

export type Notification = {
  id: string;
  event_id: string;
  empresa_id: string;
  user_id: string;
  tipo: string;
  title: string;
  message: string;
  severity: "info" | "warning" | "critical";
  metadata?: Record<string, any>;
  action_url?: string | null;
  read_at?: string | null;
  created_at: string;
};

export type NotificationSettings = {
  empresa_id: string;
  enabled: boolean;
  channels: { in_app: boolean; push: boolean; email: boolean };
  vencimiento_anticipacion_dias: number;
  vencimiento_cadencia_dias: number;
  vencimiento_final_dias: number;
  gps_sin_ping_minutos: number;
  gps_roles_permitidos: string[];
  offline_cache_dias?: number;
  velocidad_max_habilitado?: boolean;
  velocidad_max_kmh?: number;
  velocidad_max_margen_kmh?: number;
  velocidad_max_duracion_s?: number;
  targets: Record<string, string[]>;
};

export const CARGOS_LABELS: Record<string, string> = {
  operaciones: "Operaciones",
  monitoreo: "Monitoreo (CCTV)",
  rrhh: "Recursos Humanos",
  gerencia: "Gerencia General",
  dueno: "Dueño / Propietario",
};

export const TIPO_LABELS: Record<string, { label: string; group: string }> = {
  venc_arma: { label: "Vencimiento de arma", group: "Vencimientos" },
  venc_portacion: { label: "Vencimiento de portación", group: "Vencimientos" },
  venc_daem: { label: "Vencimiento de DAEM", group: "Vencimientos" },
  venc_acreditacion: { label: "Vencimiento de acreditación", group: "Vencimientos" },
  venc_capacitacion: { label: "Vencimiento de capacitación", group: "Vencimientos" },
  turno_inicio: { label: "Inicio de turno", group: "Turnos" },
  turno_fin: { label: "Fin de turno", group: "Turnos" },
  turno_entrega: { label: "Entrega de turno", group: "Turnos" },
  panico: { label: "Pánico / SOS", group: "Operaciones críticas" },
  rondin_vencido: { label: "Rondín vencido", group: "Operaciones críticas" },
  incidencia_critica: { label: "Incidencia crítica", group: "Operaciones críticas" },
  gps_sin_ping: { label: "Guardia sin GPS", group: "Operaciones críticas" },
  gps_exceso_velocidad: { label: "Exceso de velocidad", group: "Operaciones críticas" },
  inactividad_prolongada: { label: "Inactividad prolongada", group: "Operaciones críticas" },
};

export const notificationsApi = {
  async list(params?: { limit?: number; before?: string; only_unread?: boolean }) {
    const q = new URLSearchParams();
    if (params?.limit) q.set("limit", String(params.limit));
    if (params?.before) q.set("before", params.before);
    if (params?.only_unread) q.set("only_unread", "true");
    const qs = q.toString();
    return api.get<{ items: Notification[]; count: number }>(
      `/notifications${qs ? "?" + qs : ""}`
    );
  },

  async unreadCount() {
    return api.get<{ unread: number }>("/notifications/unread-count");
  },

  async markRead(id: string) {
    return api.post<{ ok: boolean }>(`/notifications/${id}/read`, {});
  },

  async markAllRead() {
    return api.post<{ modified: number }>("/notifications/read-all", {});
  },

  async getSettings() {
    return api.get<NotificationSettings>("/notifications/settings");
  },

  async updateSettings(patch: Partial<NotificationSettings>) {
    return api.put<NotificationSettings>("/notifications/settings", patch);
  },

  async listCargos() {
    return api.get<{ cargos: string[] }>("/notifications/cargos");
  },

  async testSend(tipo: string, title: string, message: string, severity = "info") {
    return api.post("/notifications/test", { tipo, title, message, severity });
  },
};
