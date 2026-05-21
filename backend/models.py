"""Pydantic models for Sentinel X SaaS multi-tenant.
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


# ======================== USUARIO ========================
class Usuario(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str  # tenant isolation
    nombre: str
    role: str  # super_admin | admin_empresa | supervisor | agente_seguridad
    # Admin/Supervisor auth
    email: Optional[EmailStr] = None
    password_hash: Optional[str] = None
    # Oficial auth
    codigo_empleado: Optional[str] = None
    pin_hash: Optional[str] = None
    cedula: Optional[str] = None  # last 5 = PIN
    telefono: Optional[str] = None
    foto_url: Optional[str] = None
    cargo_id: Optional[str] = None
    is_active: bool = True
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


# ======================== AUTH PAYLOADS ========================
class AdminLoginRequest(BaseModel):
    tenant_code: str  # dominio_empresa
    email: EmailStr
    password: str


class FieldLoginRequest(BaseModel):
    tenant_code: str  # dominio_empresa
    codigo_empleado: str
    pin: str


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: UsuarioPublic
    empresa: EmpresaPublic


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


class Cliente(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    nombre: str
    ruc: Optional[str] = None
    contacto: Optional[str] = None
    telefono: Optional[str] = None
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
    tipo: str = "industrial"  # avicola | industrial | residencial
    requiere_produccion: bool = False
    requiere_mortandad: bool = False
    requiere_rondin_qr: bool = True
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None


# NOTE: Empleado uses the existing Usuario collection (role=agente_seguridad / supervisor / admin_empresa)
# This avoids duplication. CRUD on /empleados queries usuarios with role filter.


class Turno(BaseModel):
    id: str = Field(default_factory=_uuid)
    empresa_id: str
    descripcion: str
    fecha: str  # ISO date YYYY-MM-DD (operational date)
    objetivo_id: str
    area: Optional[str] = None
    oficial_id: str  # usuario_id with role=agente_seguridad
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
    fecha: str  # ISO date YYYY-MM-DD (fecha_operativa)
    habilitado: bool = True
    created_at: datetime = Field(default_factory=_now)
    deleted_at: Optional[datetime] = None
