"""
Pydantic models for Sentinel X SaaS multi-tenant.
All IDs are UUID strings stored as `id` field (not _id) to avoid ObjectId serialization.
Soft delete: `deleted_at` field; never hard delete.
"""
from pydantic import BaseModel, EmailStr, Field
from typing import Optional, List
from datetime import datetime, timezone
import uuid


def _uuid() -> str:
    return str(uuid.uuid4())


def _now() -> datetime:
    return datetime.now(timezone.utc)


# ======================== EMPRESA (Tenant) ========================
class Empresa(BaseModel):
    id: str = Field(default_factory=_uuid)
    nombre: str
    dominio_empresa: str  # e.g. "agsprotect" -> agsprotect.sentinelx.app
    logo_url: Optional[str] = None
    email: Optional[EmailStr] = None
    telefono: Optional[str] = None
    direccion: Optional[str] = None
    estado: str = "activo"  # activo | suspendido
    hora_inicio_turno: str = "06:00"  # HH:MM — used for fecha_operativa
    hora_fin_turno: str = "06:00"
    color_primario: Optional[str] = None  # tenant branding override
    timezone: str = "America/Panama"  # IANA timezone — all dates rendered in this TZ
    # ---- Licencia / cuotas (solo `super_admin` puede modificar) ----
    # `max_usuarios`: cantidad máxima de usuarios ACTIVOS (cualquier rol)
    # `max_gps_vivo`: cantidad máxima de usuarios con sesión GPS activa en
    # paralelo. 0 o negativo = ILIMITADO. Defaults amplios (999) para no
    # romper tenants existentes; el super_admin los ajusta por contrato.
    max_usuarios: int = 999
    max_gps_vivo: int = 999
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class EmpresaPublic(BaseModel):
    """Public branding info (no auth required to resolve by domain)."""
    id: str
    nombre: str
    dominio_empresa: str
    logo_url: Optional[str] = None
    color_primario: Optional[str] = None
    qr_payload: str  # what the QR encodes
    timezone: Optional[str] = None  # tenant tz (e.g. America/Managua) for client-side date formatting


# ======================== USUARIO ========================
class Usuario(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str  # tenant isolation
    nombre: str
    role: str  # super_admin | admin_empresa | supervisor | agente_seguridad
    # Admin/Supervisor auth
    email: Optional[EmailStr] = None
    password_hash: Optional[str] = None
    must_change_password: bool = False  # forces password change on next login
    # Oficial auth
    codigo_empleado: Optional[str] = None
    pin_hash: Optional[str] = None
    cedula: Optional[str] = None  # up to 18 chars; PIN is random for guards
    telefono: Optional[str] = None
    foto_url: Optional[str] = None
    cargo_id: Optional[str] = None
    is_active: bool = True
    # RRHH — datos laborales
    fecha_ingreso: Optional[str] = None  # YYYY-MM-DD
    seguro_social: Optional[str] = None  # número de seguro social (texto libre)
    # DAEM (Diploma / certificación de armas). The boolean gates the other 3
    # values — the form will only render them when daem=True.
    daem: bool = False
    daem_foto_base64: Optional[str] = None
    daem_fecha_emision: Optional[str] = None       # YYYY-MM-DD
    daem_fecha_vencimiento: Optional[str] = None   # YYYY-MM-DD
    daem_codigo: Optional[str] = None              # Código DAEM (gov't ID)

    # Para role="cliente": el cliente_id al que está vinculado este usuario.
    # Auto-scopea TODAS sus consultas a ese cliente vía _scope/_tenant_query.
    cliente_id: Optional[str] = None

    # Acreditación (carnet de servicios privados u homólogo). Mismo patrón
    # que DAEM: boolean gating + 3 campos dependientes.
    acreditacion: bool = False
    acreditacion_foto_base64: Optional[str] = None
    acreditacion_fecha_emision: Optional[str] = None       # YYYY-MM-DD
    acreditacion_fecha_vencimiento: Optional[str] = None   # YYYY-MM-DD
    acreditacion_codigo: Optional[str] = None              # Código de acreditación

    # Iter 58 — Cargos de notificación (etiquetas de función para enrutar
    # avisos). Independientes del rol de sistema y del `cargo_id` del
    # catálogo de puestos laborales. Valores válidos:
    # 'operaciones', 'monitoreo', 'rrhh', 'gerencia', 'dueno'.
    # Un usuario puede tener múltiples cargos de notificación.
    cargos_notif: List[str] = Field(default_factory=list)

    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class UsuarioPublic(BaseModel):
    id: str
    empresa_id: str
    nombre: str
    role: str
    email: Optional[EmailStr] = None
    codigo_empleado: Optional[str] = None
    foto_url: Optional[str] = None
    must_change_password: bool = False


# ======================== AUTH PAYLOADS ========================
class AdminLoginRequest(BaseModel):
    tenant_code: str  # dominio_empresa
    email: EmailStr
    password: str


class DeviceInfoPayload(BaseModel):
    model: Optional[str] = None
    brand: Optional[str] = None
    os_version: Optional[str] = None
    app_version: Optional[str] = None
    build_number: Optional[int] = None


class FieldLoginRequest(BaseModel):
    tenant_code: str  # dominio_empresa
    codigo_empleado: str
    pin: str
    device: Optional[DeviceInfoPayload] = None  # optional device fingerprint captured at login
    foto_login_base64: Optional[str] = None  # optional selfie (JPEG base64) captured at login


class FieldPrecheckRequest(BaseModel):
    tenant_code: str  # dominio_empresa
    codigo_empleado: str


class FieldPrecheckResponse(BaseModel):
    nombre: str  # display name for the guard ("Hola, Juan")
    # Iter 78 (follow-up) — El cliente usa este flag para decidir si pedir
    # selfie en este login. Regla: se toma selfie en el PRIMER login del
    # turno operativo actual. Si el guardia ya tiene bitácora "Inicia turno"
    # para la fecha operativa de hoy → `needs_selfie=False` (es
    # reactivación dentro del mismo turno). Si no → `needs_selfie=True`
    # (nuevo turno). El cliente ya no debe decidir por su cuenta con una
    # ventana de 18h en AsyncStorage: la autoridad es el backend.
    needs_selfie: bool = True


class TokenResponse(BaseModel):
    access_token: str
    refresh_token: str  # ✅ NUEVO: Requerido para el Auto-Refresh Nativo del servicio Kotlin
    token_type: str = "bearer"
    user: UsuarioPublic
    empresa: EmpresaPublic
    # Effective permission snapshot at login time.
    # Shape: { "<resource_key>": { "view": bool, "create": bool, "edit": bool, "delete": bool } }
    # Empty dict means "use legacy role-based gating" (back-compat). `super_admin`
    # and `admin_empresa` get a flag rather than a full matrix.
    permisos: dict = {}


# ======================== TENANT RESOLUTION ========================
class TenantResolveRequest(BaseModel):
    dominio_empresa: str


# ======================== FASE 2 — CRUD models ========================
class Cargo(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    nombre: str
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class Vendedor(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    nombre: str
    cedula: Optional[str] = None
    telefono: Optional[str] = None
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class TipoIncidencia(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    nombre: str  # 'tipo' in PRD; we call it nombre for consistency
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class Capacitacion(BaseModel):
    """Training/certification records for personnel."""
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    empleado_id: Optional[str] = None  # FK to usuarios (oficial/supervisor)
    nombre_curso: str
    fecha_capacitacion: Optional[str] = None  # ISO date (YYYY-MM-DD)
    fecha_vencimiento: Optional[str] = None   # ISO date (YYYY-MM-DD)
    observaciones: Optional[str] = None
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    updated_at: Optional[datetime] = None
    deleted_at: Optional[datetime] = None


class Cliente(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    nombre: str
    ruc: Optional[str] = None
    contacto: Optional[str] = None
    telefono: Optional[str] = None
    correo: Optional[str] = None
    vendedor_id: Optional[str] = None
    logo_url: Optional[str] = None
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class Objetivo(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    cliente_id: str
    nombre: str
    contacto: Optional[str] = None
    telefono: Optional[str] = None
    correo: Optional[str] = None
    tipo: str = "industrial"  # FK to tipos_objetivo.id (legacy values kept for back-compat)
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class TipoObjetivo(BaseModel):
    """Tenant-scoped catalog of objective types (e.g. Avícola, Industrial,
    Residencial). Replaces the previous hard-coded select in objetivos.tipo."""
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    nombre: str
    descripcion: Optional[str] = None
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class Puesto(BaseModel):
    """Catalog of named positions/posts under an Objetivo (ej. "Garita Norte").
    Per-objetivo scope: each plantel has its own posts.

    Operational flags — drive what the guard at this puesto must do:
      - realiza_rondin: must scan this puesto's puntos_control during shift
      - reporta_mortandad: must enter mortality counts (avícola, ganadera)
      - reporta_produccion: must enter production counts (eggs, output)
    These were previously on Objetivo (`requiere_*`) but moved here so multiple
    puestos under the same objetivo can have different responsibilities.
    """
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    objetivo_id: str
    cliente_id: Optional[str] = None  # snapshot from objetivo, used for cascade filter in UI
    nombre: str
    descripcion: Optional[str] = None
    realiza_rondin: bool = False
    reporta_mortandad: bool = False
    reporta_produccion: bool = False
    # When True, the mobile app lets the officer override the timestamp on
    # new Bitácoras / Incidencias (default is server-side `now`).
    modificar_hora: bool = False
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    updated_at: Optional[datetime] = None
    deleted_at: Optional[datetime] = None


class Turno(BaseModel):
    """Catalog of reusable shift schedules (per empresa).
    No officer or date tied: Turno is a template, used by Asignacion.
    """
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    nombre: str  # ej. "Mañana 06-14"
    hora_inicio: str  # HH:MM
    hora_fin: str  # HH:MM
    duracion_horas: float  # explicit, supports custom durations (8 / 12 / 24 hrs)
    cruza_medianoche: bool = False
    descripcion: Optional[str] = None
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class Asignacion(BaseModel):
    """An officer assignment for a specific operational day.
    Rule: only ONE active assignment per officer per fecha (enforced at insert).
    """
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    oficial_id: str
    cliente_id: str
    objetivo_id: str
    turno_id: Optional[str] = None  # ref to Turno catalog
    puesto_id: Optional[str] = None  # ref to Puesto catalog (filtered by objetivo)
    relevo_id: Optional[str] = None  # ref to Empleado (usuarios collection)
    fecha: str  # ISO date YYYY-MM-DD (fecha_operativa de inicio)
    fecha_fin: str  # ISO date YYYY-MM-DD (último día inclusivo del rango)
    habilitado: bool = True
    # Iter 68 — Lockdown por defecto. La asignación nace locked=True; para
    # editar hace falta que gerente/admin_empresa/super_admin la desbloquee
    # (y nunca el creador). Audit completo.
    locked: bool = True
    created_by: Optional[str] = None
    locked_at: Optional[str] = None
    unlocked_by: Optional[str] = None
    unlocked_at: Optional[str] = None
    last_edited_by: Optional[str] = None
    last_edited_at: Optional[str] = None
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


# ======================== FASE 4 — Activos y Custodia ========================
class Arma(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    tipo_arma: str  # display name; sourced from tipos_arma catalog
    marca: Optional[str] = None
    modelo: Optional[str] = None
    calibre: Optional[str] = None
    serie: str
    estado: str = "disponible"
    ubicacion_actual: Optional[str] = None
    observaciones: Optional[str] = None
    # Permiso de portación (carry permit)
    fecha_emision_portacion: Optional[str] = None      # YYYY-MM-DD
    fecha_vencimiento_portacion: Optional[str] = None  # YYYY-MM-DD; drives dashboard 30-day alert
    foto_portacion_base64: Optional[str] = None        # data:image/...;base64,...
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class TipoArma(BaseModel):
    """Tenant-scoped catalog of weapon types (e.g. Pistola, Revólver, ...).
    Replaces the previous hard-coded select in armas.tipo_arma."""
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    nombre: str
    descripcion: Optional[str] = None
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class AsignacionArma(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    arma_id: str
    empleado_id: str
    objetivo_id: Optional[str] = None
    fecha_asignacion: str
    fecha_devolucion: Optional[str] = None
    entregado_por: Optional[str] = None
    recibido_por: Optional[str] = None
    observaciones: Optional[str] = None
    firma_base64: Optional[str] = None
    evidencia_base64: Optional[str] = None
    activa: bool = True
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class Nylon(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    codigo: str
    descripcion: Optional[str] = None
    medida: Optional[str] = None
    estado: str = "disponible"
    observaciones: Optional[str] = None
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class AsignacionNylon(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    nylon_id: str
    empleado_id: str
    objetivo_id: Optional[str] = None
    fecha_entrega: str
    fecha_cambio: Optional[str] = None
    cantidad: int = 1
    observaciones: Optional[str] = None
    evidencia_base64: Optional[str] = None
    firma_base64: Optional[str] = None
    activa: bool = True
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


class TrasladoValor(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    codigo_servicio: str
    cliente_id: str
    objetivo_id: Optional[str] = None
    descripcion: Optional[str] = None
    fecha: str
    monto_referencia: Optional[float] = None
    estado: str = "programado"
    conductor_id: Optional[str] = None
    custodio_1_id: Optional[str] = None
    custodio_2_id: Optional[str] = None
    vehiculo: Optional[str] = None
    placa: Optional[str] = None
    hora_salida: Optional[str] = None
    hora_llegada: Optional[str] = None
    incidentes: Optional[str] = None
    firma_base64: Optional[str] = None
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


# ======================== RONDINES (Patrol sessions) ========================
class PuntoControl(BaseModel):
    """Catalog of QR-tagged control points belonging to a PUESTO.
    The cliente_id and objetivo_id are derived from the puesto at creation
    time and stored denormalized for fast filtering and reports.
    QR format: "SX:PC:<empresa_id>:<id>".
    """
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    puesto_id: str  # primary link: a punto belongs to a puesto
    cliente_id: Optional[str] = None  # derived from puesto's objetivo
    objetivo_id: Optional[str] = None  # derived from puesto
    nombre: str  # ej. "Bodega 3", "Esquina NE"
    descripcion: Optional[str] = None
    ubicacion_referencia: Optional[str] = None
    lat: Optional[float] = None
    lng: Optional[float] = None
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    updated_at: Optional[datetime] = None
    deleted_at: Optional[datetime] = None


class RondinPunto(BaseModel):
    """One QR scan event inside a Rondín session."""
    punto_id: Optional[str] = None  # may be None if QR not recognized
    qr_codigo: str  # raw scanned text
    nombre_punto: Optional[str] = None  # denormalized for fast display
    leido_at: datetime = Field(default_factory=_now)
    lat: Optional[float] = None
    lng: Optional[float] = None


class RondinFoto(BaseModel):
    """One documentation photo inside a Rondín session."""
    # Iter 56.1 — `foto_key` es la ruta en el bucket S3 (contrato nuevo).
    # `foto_url` se hidra con presigned al leer del GET (no se persiste).
    # `foto_base64` solo se usa como fallback si falla el upload al bucket.
    id: str = Field(default_factory=_uuid)
    foto_base64: Optional[str] = None
    foto_key: Optional[str] = None
    foto_url: Optional[str] = None
    tomada_at: datetime = Field(default_factory=_now)
    lat: Optional[float] = None
    lng: Optional[float] = None
    nota: Optional[str] = None


class RondinSesion(BaseModel):
    """A patrol round session. Guard opens it, scans N control points, takes
    photos, and finalizes it. Only one 'en_curso' per officer at any time.
    """
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    empleado_id: str
    asignacion_id: Optional[str] = None
    puesto_id: Optional[str] = None
    objetivo_id: Optional[str] = None
    cliente_id: Optional[str] = None
    fecha_operativa: str  # YYYY-MM-DD — derived from assignment
    fecha_inicio: datetime = Field(default_factory=_now)
    fecha_fin: Optional[datetime] = None
    estado: str = "en_curso"  # en_curso | finalizado
    lat_inicio: Optional[float] = None
    lng_inicio: Optional[float] = None
    lat_fin: Optional[float] = None
    lng_fin: Optional[float] = None
    puntos_leidos: List[RondinPunto] = Field(default_factory=list)
    fotos: List[RondinFoto] = Field(default_factory=list)
    duracion_min: Optional[float] = None  # set on finalize
    created_at: datetime = Field(default_factory=_now)
    updated_at: Optional[datetime] = None
    deleted_at: Optional[datetime] = None


# ======================== BAJAS DE EMPLEADOS ========================
class BajaEmpleado(BaseModel):
    """Record of an employee deactivation event with its reason.
    History is preserved — reactivation does NOT delete the record, it
    sets `reactivado_at` so the audit trail is intact.
    Allowed motivos (enforced at API layer):
      despido | renuncia | abandono | maternidad | fin_de_contrato |
      jubilacion | fallecimiento | otro
    """
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    empleado_id: str
    empleado_nombre: Optional[str] = None  # snapshot
    empleado_codigo: Optional[str] = None  # snapshot
    cargo_id: Optional[str] = None         # snapshot
    cargo_nombre: Optional[str] = None     # snapshot
    fecha_baja: str                         # YYYY-MM-DD
    motivo: str
    descripcion: Optional[str] = None
    registrado_por_id: str
    registrado_por_nombre: Optional[str] = None
    reactivado_at: Optional[datetime] = None
    reactivado_por_id: Optional[str] = None
    reactivado_por_nombre: Optional[str] = None
    reactivado_motivo: Optional[str] = None  # optional note when reactivating
    created_at: datetime = Field(default_factory=_now)
    updated_at: Optional[datetime] = None
    deleted_at: Optional[datetime] = None