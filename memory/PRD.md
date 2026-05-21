# Sentinel X — Product Requirements (PRD)

## Vision
Multi-tenant SaaS platform for private security operations. Universal codebase (Expo) compiles to **Web (desktop admin)**, **Android APK/AAB**, **iOS IPA**. All data is tenant-isolated and tamper-evident.

## Architecture
- **Frontend**: Expo SDK 54 (universal: iOS, Android, Web) — Expo Router file-based.
- **Backend**: FastAPI + Motor (Async MongoDB) — API REST `/api/v1`.
- **Auth**: JWT (bcrypt hashing, role + empresa_id claims, in-memory PIN rate limit).
- **State**: AuthContext (React Context) + secure-store/AsyncStorage via `@/src/utils/storage`.

## Roles
| Role              | Access                                                                 |
|-------------------|------------------------------------------------------------------------|
| super_admin       | Global SaaS panel — cross-tenant (Web + Mobile)                        |
| admin_empresa     | Full CRUD + reports + audit for **its empresa** (Web + Mobile)         |
| supervisor        | Zone control, GPS map, incident approval (Web + Mobile)                |
| agente_seguridad  | Mobile-only: logbook, panic, GPS, QR rounds (BLOCKED on web)           |

## Phases (Confirmed by user)
- **Fase 1 ✓** — Foundations: backend + JWT auth + tenant resolution + login differentiated + role-based dashboard placeholders + branding.
- **Fase 2 ✓** — CRUDs: clients, objectives, employees, cargos, vendedores, tipos-incidencia, turnos, asignaciones (1 active/day rule), fecha_operativa rule.
- **Fase 3 ✓** — Guard operations: bitácora (text + voice→Whisper), QR rounds, producción/mortandad (conditional by objetivo flags), photo evidence (base64), offline queue (NetInfo + exponential retry).
- **Fase 4** — Weapons inventory + nylon control + valuables transport + chain of custody + digital signature.
- **Fase 5** — Real-time GPS (background) + panic button + push notifications + admin web map.
- **Fase 6** — Executive dashboard + audit log + RBAC granular + exports (Excel/PDF).
- **Fase 7** — EAS Build for APK/AAB/IPA.
- **Fase 4** — Weapons inventory + nylon control + valuables transport + chain of custody + digital signature.
- **Fase 5** — Real-time GPS (background) + panic button + push notifications + admin web map.
- **Fase 6** — Executive dashboard + audit log + RBAC granular + exports (Excel/PDF).
- **Fase 7** — EAS Build for APK/AAB/IPA.

## Fase 1 — Delivered
### Backend (`/app/backend/`)
- `models.py` — Empresa, Usuario, AdminLogin, FieldLogin, TokenResponse, EmpresaPublic, UsuarioPublic. All IDs are UUIDs (no ObjectId in responses).
- `auth.py` — bcrypt hash/verify, JWT encode/decode (HS256, 12h exp), per-codigo PIN rate limit (5/5min), `get_current_user` dep, `require_roles`, `tenant_filter` helper.
- `seed.py` — idempotent seed of global tenant, super_admin, AGSPROTECT demo tenant, admin/supervisor/3 oficiales.
- `server.py` — FastAPI app, lifecycle events, CORS, endpoints:
  - `GET  /api/v1/health`
  - `GET  /api/v1/tenants/resolve/{dominio}` (public)
  - `POST /api/v1/auth/admin-login`
  - `POST /api/v1/auth/field-login` (with rate limit)
  - `GET  /api/v1/auth/me` (protected)

### Frontend (`/app/frontend/`)
- `app/_layout.tsx` — AuthProvider, SafeAreaProvider, StatusBar, Stack.
- `app/index.tsx` — Splash + auto-route (user→dashboard / tenant→login / none→tenant-access).
- `app/tenant-access.tsx` — QR placeholder + manual domain input + tenant resolve.
- `app/login.tsx` — Platform-aware: Web = institutional form (tenant+email+pass); Mobile = numeric PIN pad (codigo→PIN, auto-submit on 5 digits). Mobile has "Acceso administrativo" link.
- `app/dashboard.tsx` — Role-based panels with tenant branding header. Guard panel includes prominent panic button. Web blocks agente_seguridad.
- `src/theme.ts` — Tactical dark palette (obsidian, charcoal, telemetry cyan, panic red).
- `src/api/client.ts` — Fetch wrapper with JWT auto-attach.
- `src/context/AuthContext.tsx` — Global auth state with secure token persistence.

### Multi-tenant Enforcement (CRITICAL)
- All non-public queries enforce `empresa_id` filter (via `tenant_filter()` helper).
- JWT carries `empresa_id` + `role` claims — never accept tenant ID from client body.
- Super admin bypasses tenant filter when applicable (cross-tenant operations).
- Soft delete via `deleted_at` field — no hard deletes anywhere.

### Bootstrap & Navigation Pattern (anti-doom-loop)
- `_layout.tsx` keeps the full `<Stack>` mounted **only after** `AuthContext.loading=false`.
- Until bootstrap completes, a single `BootSplash` renders — no route components mount, no `router.replace` is invoked, eliminating the "Attempted to navigate before mounting the Root Layout" error.
- After hydration, each protected route uses `<Redirect href="..." />` (declarative) instead of imperative `router.replace` in render.

### Branding
- `EmpresaPublic` returns `color_primario` + `logo_url` so frontend can theme accent dynamically.
- AGSPROTECT demo uses `#00E5FF` (telemetry cyan).

## Business Smart-Enhancement (Fase 1)
The seeded **AGSPROTECT demo tenant** comes pre-configured with admin, supervisor and 3 real officers (Miguel/Cristobal/Wilberth) so any prospect can demo Sentinel X in under 60 seconds without manual setup — accelerating sales conversion.

## Next Steps (Fase 3)
User confirmation pending. Next: Guard mobile operations.

---

## Fase 2 — Delivered

### Backend
- `models.py` — added Cargo, Vendedor, TipoIncidencia, Cliente, Objetivo, Turno, Asignacion (all with `empresa_id`, `habilitado`, `deleted_at`).
- `crud_routes.py` — generic CRUD via `_make_routes()` helper for cargos/vendedores/tipos-incidencia/clientes/objetivos. Custom routes for `empleados` (re-uses `usuarios` collection, derives PIN from cédula last 5 digits, prevents duplicate codigo_empleado), `turnos`, and `asignaciones` (enforces **1 active assignment per officer per fecha** rule).
- `GET /api/v1/fecha-operativa` — returns current operational date based on tenant's `hora_inicio_turno`.
- Seed data: 2 clientes (AVICOLA LA BARRANCA, SERTRASA), 3 objetivos (PLANTEL SAN ANTONIO avícola, PLANTA DE ALIMENTO industrial, SERTRASA industrial), 7 cargos, 6 tipos de incidencia.

### Frontend
- `src/resources.ts` — declarative schema for all 8 resources (field types: text, boolean, select, ref).
- `src/components/CrudPanel.tsx` — reusable CRUD panel with list table + modal form, supports references (dropdowns), boolean switches, select options.
- `app/dashboard.tsx` — added `AdminTabsView` with 9 horizontal tabs (Dashboard + 8 CRUDs). Guards (`agente_seguridad`) keep their mobile-only view.

### Coverage
- 16/16 pytest backend tests pass (multi-tenant isolation, duplicate prevention, soft-delete, RBAC).
- Frontend e2e: tabs render, CRUD create/list/edit/delete works end-to-end on web, JWT persistence on reload confirmed.

## Smart Business Hook (Fase 2)
The CrudPanel is **schema-driven**: adding a new entity in Fase 3+ takes minutes — just declare the schema in `resources.ts` and register the backend route via `_make_routes()`. This dramatically reduces the cost of expanding the SaaS catalog (weapons, nylon, transports, incidents, rounds, etc.) — translating to faster feature velocity for the customer.
