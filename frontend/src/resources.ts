/**
 * Sentinel X — Resource schema definitions for FASE 2 CRUDs.
 * Each resource maps a key to the backend `/api/v1/{resource}` endpoint and
 * a list of fields rendered by <CrudPanel>.
 */
export type FieldType = "text" | "password" | "number" | "boolean" | "select" | "multiselect" | "ref" | "image" | "datetime" | "date" | "time" | "timezone";

export type FieldDef = {
  key: string;
  label: string;
  type: FieldType;
  required?: boolean;
  options?: {
    value: string;
    label: string;
    /** Iter 54 — Hide this option unless the logged-in user is a
     * super_admin. Used so the Rol picker doesn't leak the super_admin
     * value to tenant admins (CrudPanel filters at render time). */
    superAdminOnly?: boolean;
  }[];
  refResource?: string;
  refLabelKey?: string;
  placeholder?: string;
  hidden?: boolean;       // hide from form (still shown in list)
  formOnly?: boolean;     // show in form but not in list
  listOnly?: boolean;     // show in list but not in form
  /** Show this field only in the CREATE form, hide it when EDITING an
   * existing record. Used for one-shot provisioning fields like the
   * initial admin password when creating a new tenant. */
  createOnly?: boolean;
  maxLength?: number;     // for text inputs: hard cap on character count
  help?: string;          // small caption rendered below the field
  /** Conditionally render this field in the FORM (not the list) based on
   * another field's current value. Useful for master-toggle patterns like
   * "tiene DAEM" enabling its photo + dates fields. */
  showWhen?: { key: string; equals?: any; notEquals?: any };
  /** Cascade-filter the dropdown options of a `ref` field by a value held
   * in another field. Example: objetivo_id scoped to chosen cliente_id →
   * `filterBy: { source: "cliente_id", refKey: "cliente_id" }`. */
  filterBy?: { source: string; refKey: string };
  /** Iter 52 — Fuerza el input a MAYÚSCULAS (equivalente al prop de
   * `TextInput.autoCapitalize`). Útil para códigos únicos que se
   * normalizan en backend. */
  autoCapitalize?: "none" | "sentences" | "words" | "characters";
};

export type ResourceDef = {
  name: string;       // backend path segment
  label: string;      // tab label
  /** Optional singular label used by the form header ("Nuevo · X").
   * If absent, CrudPanel falls back to a Spanish-aware singularizer. */
  singular?: string;
  fields: FieldDef[];
  // displayed in list table (overrides fields if set)
  listColumns?: string[];
  /** Hide the "+ Nuevo" button on the list view. Used for resources where
   * records are created only by the field app (e.g. bitácora, incidencias)
   * and the admin only needs to edit or delete existing entries. */
  noCreate?: boolean;
  /** Iter 54 — Field keys used to format the compact "primary / secondary"
   * row-title on the list. Pre-existing on `camaras` and read by
   * CrudPanel's row renderer; declaring them here closes the TS2353. */
  primaryLabel?: string;
  secondaryLabel?: string;
};

export const RESOURCES: Record<string, ResourceDef> = {
  clientes: {
    name: "clientes",
    label: "Clientes",
    fields: [
      { key: "logo_url", label: "Logo", type: "image", formOnly: true },
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "ruc", label: "RUC", type: "text" },
      { key: "contacto", label: "Contacto", type: "text" },
      { key: "telefono", label: "Teléfono", type: "text" },
      { key: "correo", label: "Correo", type: "text" },
      { key: "vendedor_id", label: "Vendedor", type: "ref", refResource: "vendedores", refLabelKey: "nombre" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  objetivos: {
    name: "objetivos",
    label: "Objetivos",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "cliente_id", label: "Cliente", type: "ref", refResource: "clientes", refLabelKey: "nombre", required: true },
      { key: "contacto", label: "Contacto", type: "text" },
      { key: "telefono", label: "Teléfono", type: "text" },
      { key: "correo", label: "Correo", type: "text" },
      { key: "tipo", label: "Tipo", type: "ref", refResource: "tipos-objetivo", refLabelKey: "nombre", required: true },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  empleados: {
    name: "empleados",
    label: "Empleados",
    fields: [
      { key: "foto_url", label: "Foto", type: "image", formOnly: true },
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "codigo_empleado", label: "Código", type: "text", required: true, autoCapitalize: "characters", help: "Se normaliza a MAYÚSCULAS. Único por empresa." },
      { key: "cedula", label: "Cédula", type: "text", required: true, maxLength: 18, help: "Hasta 18 caracteres, sin máscara." },
      { key: "telefono", label: "Teléfono", type: "text" },
      { key: "email", label: "Correo", type: "text" },
      { key: "cargo_id", label: "Cargo", type: "ref", refResource: "cargos", refLabelKey: "nombre" },
      {
        key: "role",
        label: "Rol",
        type: "select",
        options: [
          { value: "agente_seguridad", label: "Oficial" },
          { value: "supervisor", label: "Supervisor" },
          { value: "monitoreo", label: "Monitoreo" },
          { value: "rrhh", label: "RRHH" },
          { value: "jefe", label: "Jefe" },
          { value: "gerente", label: "Gerente" },
          { value: "cliente", label: "Cliente" },
          // super_admin: only shown in the picker when the logged-in user
          // is itself a super_admin (filtered in CrudPanel at render time
          // — see `superAdminOnly` check).
          { value: "super_admin", label: "Super Admin", superAdminOnly: true },
        ],
        formOnly: true,
      },
      { key: "role", label: "Rol", type: "text", listOnly: true },
      // Cliente vinculado — REQUERIDO cuando role=cliente. Hard-scopea TODA
      // la información que el usuario verá a este cliente_id.
      { key: "cliente_id", label: "Cliente vinculado", type: "ref",
        refResource: "clientes", refLabelKey: "nombre",
        formOnly: true,
        showWhen: { key: "role", equals: "cliente" },
        help: "El usuario solo verá información de este Cliente." },
      // Initial password — only for non-guard roles (supervisor / admin).
      // Guards authenticate with PIN, not password. Empty value on edit
      // leaves the existing password unchanged.
      { key: "password", label: "Contraseña inicial", type: "password",
        formOnly: true,
        showWhen: { key: "role", notEquals: "agente_seguridad" },
        help: "Mínimo 4 caracteres. Déjelo vacío al editar para no cambiar la contraseña actual." },
      { key: "is_active", label: "Activo", type: "boolean" },
      // Datos laborales (RRHH) — visibles también en tabla
      { key: "fecha_ingreso", label: "Fecha ingreso", type: "date" },
      { key: "seguro_social", label: "Seguro social", type: "text" },
      // DAEM — master toggle gates the next 4 conditional fields
      { key: "daem", label: "DAEM", type: "boolean", formOnly: true, help: "Habilita los campos de DAEM debajo." },
      { key: "daem_foto_base64", label: "Foto DAEM", type: "image", formOnly: true, showWhen: { key: "daem", equals: true } },
      { key: "daem_codigo", label: "Código DAEM", type: "text", showWhen: { key: "daem", equals: true } },
      { key: "daem_fecha_emision", label: "Emisión DAEM", type: "date", showWhen: { key: "daem", equals: true } },
      { key: "daem_fecha_vencimiento", label: "Vencimiento DAEM", type: "date", showWhen: { key: "daem", equals: true } },

      // Acreditación — same gating pattern as DAEM
      { key: "acreditacion", label: "Acreditación", type: "boolean", formOnly: true, help: "Habilita los campos de Acreditación debajo." },
      { key: "acreditacion_foto_base64", label: "Foto Acreditación", type: "image", formOnly: true, showWhen: { key: "acreditacion", equals: true } },
      { key: "acreditacion_codigo", label: "Código Acreditación", type: "text", showWhen: { key: "acreditacion", equals: true } },
      { key: "acreditacion_fecha_emision", label: "Emisión Acreditación", type: "date", showWhen: { key: "acreditacion", equals: true } },
      { key: "acreditacion_fecha_vencimiento", label: "Vencimiento Acreditación", type: "date", showWhen: { key: "acreditacion", equals: true } },
      // Iter 58 — Cargos de notificación (etiquetas de función para enrutar
      // alertas; independiente del cargo laboral `cargo_id` y del rol).
      {
        key: "cargos_notif",
        label: "Funciones de notificación",
        type: "multiselect",
        formOnly: true,
        help: "A qué grupos pertenece para recibir alertas (vencimientos, pánico, turnos, rondines, GPS).",
        options: [
          { value: "operaciones", label: "Operaciones" },
          { value: "monitoreo", label: "Monitoreo (CCTV)" },
          { value: "rrhh", label: "Recursos Humanos" },
          { value: "gerencia", label: "Gerencia General" },
          { value: "dueno", label: "Dueño / Propietario" },
        ],
      },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  cargos: {
    name: "cargos",
    label: "Cargos",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
    ],
  },
  vendedores: {
    name: "vendedores",
    label: "Vendedores",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "cedula", label: "Cédula", type: "text" },
      { key: "telefono", label: "Teléfono", type: "text" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  "tipos-incidencia": {
    name: "tipos-incidencia",
    label: "Tipos Incidencia",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
    ],
  },
  capacitaciones: {
    name: "capacitaciones",
    label: "Capacitaciones",
    fields: [
      { key: "nombre_curso", label: "Nombre del curso", type: "text", required: true, placeholder: "Manejo defensivo" },
      { key: "empleado_id", label: "Empleado", type: "ref", refResource: "empleados", refLabelKey: "nombre" },
      { key: "fecha_capacitacion", label: "Fecha de capacitación", type: "date" },
      { key: "fecha_vencimiento", label: "Fecha de vencimiento", type: "date" },
      { key: "observaciones", label: "Observaciones", type: "text" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  turnos: {
    name: "turnos",
    label: "Turnos",
    fields: [
      { key: "nombre", label: "Nombre del turno", type: "text", required: true },
      { key: "hora_inicio", label: "Hora inicio", type: "time", required: true },
      { key: "hora_fin", label: "Hora fin", type: "time", required: true },
      { key: "duracion_horas", label: "Duración (horas)", type: "number" },
      { key: "descripcion", label: "Descripción", type: "text" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
    ],
  },
  puestos: {
    name: "puestos",
    label: "Puestos",
    fields: [
      { key: "nombre", label: "Nombre del puesto", type: "text", required: true },
      { key: "cliente_id", label: "Cliente", type: "ref", refResource: "clientes", refLabelKey: "nombre", required: true, formOnly: true },
      { key: "objetivo_id", label: "Objetivo", type: "ref", refResource: "objetivos", refLabelKey: "nombre", required: true, filterBy: { source: "cliente_id", refKey: "cliente_id" } },
      { key: "descripcion", label: "Descripción", type: "text", formOnly: true },
      { key: "realiza_rondin", label: "Realiza rondín", type: "boolean" },
      { key: "reporta_mortandad", label: "Reporta mortandad", type: "boolean" },
      { key: "reporta_produccion", label: "Reporta producción", type: "boolean" },
      { key: "modificar_hora", label: "Modificar hora", type: "boolean", help: "Permite que el oficial seleccione manualmente la hora al crear bitácoras / incidencias en la app móvil." },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  "puntos-control": {
    name: "puntos-control",
    label: "Puntos de Control",
    singular: "Punto de Control",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true, placeholder: "Bodega 3, Esquina NE" },
      { key: "cliente_id", label: "Cliente", type: "ref", refResource: "clientes", refLabelKey: "nombre", required: true, formOnly: true },
      { key: "objetivo_id", label: "Objetivo", type: "ref", refResource: "objetivos", refLabelKey: "nombre", required: true, formOnly: true, filterBy: { source: "cliente_id", refKey: "cliente_id" } },
      { key: "puesto_id", label: "Puesto", type: "ref", refResource: "puestos", refLabelKey: "nombre", required: true, filterBy: { source: "objetivo_id", refKey: "objetivo_id" } },
      { key: "descripcion", label: "Descripción", type: "text", placeholder: "Detalle del punto" },
      { key: "ubicacion_referencia", label: "Ubicación de referencia", type: "text", placeholder: "Pasillo bodega 3, esquina NE" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  asignaciones: {
    name: "asignaciones",
    label: "Asignaciones",
    singular: "Asignación",
    fields: [
      { key: "fecha", label: "Fecha inicio", type: "date", required: true },
      { key: "fecha_fin", label: "Fecha fin", type: "date", required: true, help: "Último día inclusivo del rango. Igual a fecha inicio para asignación de 1 solo día. En turnos de 24 h se aplica día por medio (día siguiente = descanso obligatorio)." },
      { key: "oficial_id", label: "Oficial", type: "ref", refResource: "empleados", refLabelKey: "nombre", required: true },
      { key: "cliente_id", label: "Cliente", type: "ref", refResource: "clientes", refLabelKey: "nombre", required: true },
      { key: "objetivo_id", label: "Objetivo", type: "ref", refResource: "objetivos", refLabelKey: "nombre", required: true, filterBy: { source: "cliente_id", refKey: "cliente_id" } },
      { key: "turno_id", label: "Turno", type: "ref", refResource: "turnos", refLabelKey: "nombre", help: "Turnos de 24 h aplican día por medio (descanso obligatorio al día siguiente). 12 h o menos: aplican todos los días del rango." },
      { key: "puesto_id", label: "Puesto", type: "ref", refResource: "puestos", refLabelKey: "nombre", filterBy: { source: "objetivo_id", refKey: "objetivo_id" } },
      { key: "relevo_id", label: "Relevo (oficial)", type: "ref", refResource: "empleados", refLabelKey: "nombre" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  armas: {
    name: "armas",
    label: "Armas",
    fields: [
      { key: "tipo_arma", label: "Tipo", type: "ref", required: true, refResource: "tipos-arma", refLabelKey: "nombre" },
      { key: "marca", label: "Marca", type: "text" },
      { key: "modelo", label: "Modelo", type: "text" },
      { key: "calibre", label: "Calibre", type: "text" },
      { key: "serie", label: "Serie", type: "text", required: true },
      { key: "estado", label: "Estado", type: "select", options: [
        { value: "disponible", label: "Disponible" },
        { value: "asignada", label: "Asignada" },
        { value: "mantenimiento", label: "Mantenimiento" },
        { value: "inactiva", label: "Inactiva" },
      ] },
      { key: "ubicacion_actual", label: "Ubicación", type: "text" },
      { key: "fecha_emision_portacion", label: "Emisión portación", type: "date" },
      { key: "fecha_vencimiento_portacion", label: "Vence portación", type: "date", help: "Aviso en dashboard a 30 días." },
      { key: "foto_portacion_base64", label: "Foto portación", type: "image", formOnly: true },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  "tipos-arma": {
    name: "tipos-arma",
    label: "Tipos de Arma",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "descripcion", label: "Descripción", type: "text" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
    ],
  },
  "tipos-objetivo": {
    name: "tipos-objetivo",
    label: "Tipos de Objetivo",
    singular: "Tipo de Objetivo",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "descripcion", label: "Descripción", type: "text" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
    ],
  },
  nylon: {
    name: "nylon",
    label: "Nylon",
    fields: [
      { key: "codigo", label: "Código", type: "text", required: true },
      { key: "descripcion", label: "Descripción", type: "text" },
      { key: "medida", label: "Medida", type: "text" },
      { key: "estado", label: "Estado", type: "select", options: [
        { value: "disponible", label: "Disponible" },
        { value: "asignado", label: "Asignado" },
        { value: "deteriorado", label: "Deteriorado" },
        { value: "reemplazado", label: "Reemplazado" },
      ] },
      { key: "observaciones", label: "Observaciones", type: "text" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  traslados: {
    name: "traslados",
    label: "Traslados",
    fields: [
      { key: "codigo_servicio", label: "Código Servicio", type: "text", required: true },
      { key: "cliente_id", label: "Cliente", type: "ref", refResource: "clientes", refLabelKey: "nombre", required: true },
      { key: "objetivo_id", label: "Objetivo", type: "ref", refResource: "objetivos", refLabelKey: "nombre", required: true },
      { key: "fecha", label: "Fecha y hora", type: "datetime", required: true },
      { key: "monto_referencia", label: "Monto Ref.", type: "number" },
      { key: "estado", label: "Estado", type: "select", options: [
        { value: "programado", label: "Programado" },
        { value: "en_ruta", label: "En ruta" },
        { value: "finalizado", label: "Finalizado" },
        { value: "cancelado", label: "Cancelado" },
        { value: "incidente", label: "Incidente" },
      ] },
      { key: "conductor_id", label: "Conductor", type: "ref", refResource: "empleados", refLabelKey: "nombre" },
      { key: "custodio_1_id", label: "Custodio 1", type: "ref", refResource: "empleados", refLabelKey: "nombre" },
      { key: "custodio_2_id", label: "Custodio 2", type: "ref", refResource: "empleados", refLabelKey: "nombre" },
      { key: "vehiculo", label: "Vehículo", type: "text" },
      { key: "placa", label: "Placa", type: "text" },
      { key: "descripcion", label: "Descripción", type: "text" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },
  empresas: {
    name: "empresas",
    label: "Empresas",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true, placeholder: "Mi Empresa S.A." },
      { key: "dominio_empresa", label: "Dominio", type: "text", required: true, placeholder: "miempresa" },
      { key: "telefono", label: "Teléfono", type: "text" },
      { key: "direccion", label: "Dirección", type: "text", formOnly: true },
      { key: "color_primario", label: "Color primario", type: "text", placeholder: "#00E5FF", formOnly: true },
      { key: "logo_url", label: "Logo", type: "image", formOnly: true },
      { key: "hora_inicio_turno", label: "Hora inicio turno", type: "text", placeholder: "06:00", formOnly: true },
      { key: "hora_fin_turno", label: "Hora fin turno", type: "text", placeholder: "06:00", formOnly: true },
      { key: "timezone", label: "Zona horaria", type: "timezone", placeholder: "America/Panama" },
      // ---- Cuotas de licencia (solo super_admin las visualiza/edita en este panel) ----
      { key: "max_usuarios", label: "Máx. usuarios", type: "number",
        placeholder: "Ej: 50",
        help: "Cantidad máxima de usuarios ACTIVOS (cualquier rol) en este tenant. Use 0 para ilimitado." },
      { key: "max_gps_vivo", label: "Máx. GPS en vivo", type: "number",
        placeholder: "Ej: 20",
        help: "Cantidad máxima de usuarios con sesión GPS activa en paralelo. Use 0 para ilimitado." },
      // ---- Admin (gerente) — shown on CREATE and on EDIT (provisions or updates the admin_empresa user) ----
      { key: "admin_nombre", label: "Nombre del administrador", type: "text",
        placeholder: "Nombre completo del gerente / administrador",
        formOnly: true },
      { key: "admin_email", label: "Email del administrador", type: "text",
        placeholder: "admin@miempresa.com",
        formOnly: true },
      { key: "admin_password", label: "Contraseña inicial", type: "password",
        placeholder: "Mín 8 caracteres, 1 mayúscula, 1 número",
        formOnly: true,
        help: "Se exigirá cambiarla al primer inicio de sesión. Déjelo vacío al editar para no cambiar la contraseña actual." },
      { key: "usuarios_count", label: "Usuarios", type: "text", listOnly: true },
      {
        key: "estado",
        label: "Estado",
        type: "select",
        options: [
          { label: "Activo", value: "activo" },
          { label: "Suspendido", value: "suspendido" },
        ],
      },
      { key: "created_at", label: "Fecha creación", type: "datetime", listOnly: true },
      { key: "updated_at", label: "Fecha modificación", type: "datetime", listOnly: true },
    ],
  },

  // ---------- Bitácora (admin edit/delete; created by guards via mobile) ----------
  bitacora: {
    name: "bitacora",
    label: "Bitácora",
    singular: "Bitácora",
    noCreate: true,
    fields: [
      { key: "fecha_operativa", label: "Fecha", type: "date", listOnly: true },
      { key: "created_at", label: "Fecha y hora", type: "datetime",
        help: "Editar reasigna el registro al día operativo correspondiente." },
      { key: "oficial_id", label: "Oficial", type: "ref", refResource: "empleados", refLabelKey: "nombre", listOnly: true },
      { key: "cliente_id", label: "Cliente", type: "ref", refResource: "clientes", refLabelKey: "nombre", listOnly: true },
      { key: "objetivo_id", label: "Objetivo", type: "ref", refResource: "objetivos", refLabelKey: "nombre", listOnly: true },
      { key: "descripcion", label: "Descripción", type: "text", required: true, maxLength: 2000 },
      { key: "evidencia_url", label: "Evidencia", type: "image" },
      { key: "origen", label: "Origen", type: "text", listOnly: true },
    ],
  },

  // ---------- Incidencias (admin edit/delete; created by guards via mobile) ----------
  incidencias: {
    name: "incidencias",
    label: "Incidencias",
    singular: "Incidencia",
    noCreate: true,
    fields: [
      { key: "fecha_operativa", label: "Fecha", type: "date", listOnly: true },
      { key: "created_at", label: "Fecha y hora", type: "datetime",
        help: "Editar reasigna el registro al día operativo correspondiente." },
      { key: "oficial_nombre", label: "Oficial", type: "text", listOnly: true },
      { key: "cliente_nombre", label: "Cliente", type: "text", listOnly: true },
      { key: "objetivo_nombre", label: "Objetivo", type: "text", listOnly: true },
      { key: "tipo_incidencia_id", label: "Tipo", type: "ref", refResource: "tipos-incidencia", refLabelKey: "nombre" },
      { key: "descripcion", label: "Descripción", type: "text", required: true, maxLength: 2000 },
      { key: "evidencia_url", label: "Evidencia", type: "image", formOnly: true },
      { key: "contacto_nombre", label: "Contacto", type: "text" },
      { key: "contacto_telefono", label: "Tel. contacto", type: "text" },
    ],
  },
  camaras: {
    name: "camaras",
    label: "Cámaras",
    primaryLabel: "marca",
    secondaryLabel: "modelo",
    fields: [
      { key: "cliente_id", label: "Cliente", type: "ref", refResource: "clientes", refLabelKey: "nombre", required: true },
      { key: "objetivo_id", label: "Objetivo", type: "ref", refResource: "objetivos", refLabelKey: "nombre", required: true, filterBy: { source: "cliente_id", refKey: "cliente_id" } },
      { key: "marca", label: "Marca", type: "text", required: true },
      { key: "modelo", label: "Modelo", type: "text", required: true },
      { key: "ubicacion_fisica", label: "Ubicación física", type: "text", required: true },
      { key: "status", label: "Estado", type: "select", options: [{ value: "danada", label: "Dañada" }, { value: "reparada", label: "Reparada" }], required: true },
      { key: "fecha_reporte", label: "Reportada", type: "date", listOnly: true },
      { key: "fecha_reparacion", label: "Reparada el", type: "date", listOnly: true },
    ],
  },
};
