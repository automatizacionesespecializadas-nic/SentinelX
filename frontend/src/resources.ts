/**
 * Sentinel X — Resource schema definitions for FASE 2 CRUDs.
 * Each resource maps a key to the backend `/api/v1/{resource}` endpoint and
 * a list of fields rendered by <CrudPanel>.
 */
export type FieldType = "text" | "number" | "boolean" | "select" | "ref";

export type FieldDef = {
  key: string;
  label: string;
  type: FieldType;
  required?: boolean;
  options?: { value: string; label: string }[];
  refResource?: string;
  refLabelKey?: string;
  placeholder?: string;
  hidden?: boolean;       // hide from form (still shown in list)
  formOnly?: boolean;     // show in form but not in list
  listOnly?: boolean;     // show in list but not in form
};

export type ResourceDef = {
  name: string;       // backend path segment
  label: string;      // tab label
  fields: FieldDef[];
  // displayed in list table (overrides fields if set)
  listColumns?: string[];
};

export const RESOURCES: Record<string, ResourceDef> = {
  clientes: {
    name: "clientes",
    label: "Clientes",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "ruc", label: "RUC", type: "text" },
      { key: "contacto", label: "Contacto", type: "text" },
      { key: "telefono", label: "Teléfono", type: "text" },
      { key: "vendedor_id", label: "Vendedor", type: "ref", refResource: "vendedores", refLabelKey: "nombre" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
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
      {
        key: "tipo",
        label: "Tipo",
        type: "select",
        options: [
          { value: "avicola", label: "Avícola" },
          { value: "industrial", label: "Industrial" },
          { value: "residencial", label: "Residencial" },
        ],
        required: true,
      },
      { key: "requiere_produccion", label: "Producción", type: "boolean" },
      { key: "requiere_mortandad", label: "Mortandad", type: "boolean" },
      { key: "requiere_rondin_qr", label: "Rondín QR", type: "boolean" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
    ],
  },
  empleados: {
    name: "empleados",
    label: "Empleados",
    fields: [
      { key: "nombre", label: "Nombre", type: "text", required: true },
      { key: "codigo_empleado", label: "Código", type: "text", required: true },
      { key: "cedula", label: "Cédula (PIN = últimos 5 dígitos)", type: "text", required: true },
      { key: "telefono", label: "Teléfono", type: "text" },
      { key: "cargo_id", label: "Cargo", type: "ref", refResource: "cargos", refLabelKey: "nombre" },
      {
        key: "role",
        label: "Rol",
        type: "select",
        options: [
          { value: "agente_seguridad", label: "Oficial" },
          { value: "supervisor", label: "Supervisor" },
        ],
        formOnly: true,
      },
      { key: "role", label: "Rol", type: "text", listOnly: true },
      { key: "is_active", label: "Activo", type: "boolean" },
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
  turnos: {
    name: "turnos",
    label: "Turnos",
    fields: [
      { key: "descripcion", label: "Descripción", type: "text", required: true },
      { key: "fecha", label: "Fecha (YYYY-MM-DD)", type: "text", required: true, placeholder: "2026-05-21" },
      { key: "objetivo_id", label: "Objetivo", type: "ref", refResource: "objetivos", refLabelKey: "nombre", required: true },
      { key: "oficial_id", label: "Oficial", type: "ref", refResource: "empleados", refLabelKey: "nombre", required: true },
      { key: "area", label: "Área", type: "text" },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
    ],
  },
  asignaciones: {
    name: "asignaciones",
    label: "Asignaciones",
    fields: [
      { key: "fecha", label: "Fecha (YYYY-MM-DD)", type: "text", required: true, placeholder: "2026-05-21" },
      { key: "oficial_id", label: "Oficial", type: "ref", refResource: "empleados", refLabelKey: "nombre", required: true },
      { key: "cliente_id", label: "Cliente", type: "ref", refResource: "clientes", refLabelKey: "nombre", required: true },
      { key: "objetivo_id", label: "Objetivo", type: "ref", refResource: "objetivos", refLabelKey: "nombre", required: true },
      { key: "habilitado", label: "Habilitado", type: "boolean" },
    ],
  },
};
