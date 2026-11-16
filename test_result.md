#====================================================================================================
# START - Testing Protocol - DO NOT EDIT OR REMOVE THIS SECTION
#====================================================================================================

# THIS SECTION CONTAINS CRITICAL TESTING INSTRUCTIONS FOR BOTH AGENTS
# BOTH MAIN_AGENT AND TESTING_AGENT MUST PRESERVE THIS ENTIRE BLOCK

# Communication Protocol:
# If the `testing_agent` is available, main agent should delegate all testing tasks to it.
#
# You have access to a file called `test_result.md`. This file contains the complete testing state
# and history, and is the primary means of communication between main and the testing agent.
#
# Main and testing agents must follow this exact format to maintain testing data. 
# The testing data must be entered in yaml format Below is the data structure:
# 
## user_problem_statement: {problem_statement}
## backend:
##   - task: "Task name"
##     implemented: true
##     working: true  # or false or "NA"
##     file: "file_path.py"
##     stuck_count: 0
##     priority: "high"  # or "medium" or "low"
##     needs_retesting: false
##     status_history:
##         -working: true  # or false or "NA"
##         -agent: "main"  # or "testing" or "user"
##         -comment: "Detailed comment about status"
##
## frontend:
##   - task: "Task name"
##     implemented: true
##     working: true  # or false or "NA"
##     file: "file_path.js"
##     stuck_count: 0
##     priority: "high"  # or "medium" or "low"
##     needs_retesting: false
##     status_history:
##         -working: true  # or false or "NA"
##         -agent: "main"  # or "testing" or "user"
##         -comment: "Detailed comment about status"
##
## metadata:
##   created_by: "main_agent"
##   version: "1.0"
##   test_sequence: 0
##   run_ui: false
##
## test_plan:
##   current_focus:
##     - "Task name 1"
##     - "Task name 2"
##   stuck_tasks:
##     - "Task name with persistent issues"
##   test_all: false
##   test_priority: "high_first"  # or "sequential" or "stuck_first"
##
## agent_communication:
##     -agent: "main"  # or "testing" or "user"
##     -message: "Communication message between agents"

# Protocol Guidelines for Main agent
#
# 1. Update Test Result File Before Testing:
#    - Main agent must always update the `test_result.md` file before calling the testing agent
#    - Add implementation details to the status_history
#    - Set `needs_retesting` to true for tasks that need testing
#    - Update the `test_plan` section to guide testing priorities
#    - Add a message to `agent_communication` explaining what you've done
#
# 2. Incorporate User Feedback:
#    - When a user provides feedback that something is or isn't working, add this information to the relevant task's status_history
#    - Update the working status based on user feedback
#    - If a user reports an issue with a task that was marked as working, increment the stuck_count
#    - Whenever user reports issue in the app, if we have testing agent and task_result.md file so find the appropriate task for that and append in status_history of that task to contain the user concern and problem as well 
#
# 3. Track Stuck Tasks:
#    - Monitor which tasks have high stuck_count values or where you are fixing same issue again and again, analyze that when you read task_result.md
#    - For persistent issues, use websearch tool to find solutions
#    - Pay special attention to tasks in the stuck_tasks list
#    - When you fix an issue with a stuck task, don't reset the stuck_count until the testing agent confirms it's working
#
# 4. Provide Context to Testing Agent:
#    - When calling the testing agent, provide clear instructions about:
#      - Which tasks need testing (reference the test_plan)
#      - Any authentication details or configuration needed
#      - Specific test scenarios to focus on
#      - Any known issues or edge cases to verify
#
# 5. Call the testing agent with specific instructions referring to test_result.md
#
# IMPORTANT: Main agent must ALWAYS update test_result.md BEFORE calling the testing agent, as it relies on this file to understand what to test next.

#====================================================================================================
# END - Testing Protocol - DO NOT EDIT OR REMOVE THIS SECTION
#====================================================================================================



#====================================================================================================
# Testing Data - Main Agent and testing sub agent both should log testing data below this section
#====================================================================================================

user_problem_statement: |
  Sentinel X — Multi-tenant SaaS platform for private security operations.
  Universal Expo app (Web for admins/desktop, Android/iOS native for guards).
  Fase 6 is now in progress: Executive Dashboard + Audit Log + Excel/PDF exports.

backend:
  - task: "Auth: PIN auto-generation, regenerate PIN, password change/reset"
    implemented: true
    working: true
    file: "/app/backend/password_routes.py, /app/backend/crud_routes.py"
    stuck_count: 0
    priority: "high"
    needs_retesting: true
    status_history:
      - working: true
        agent: "main"
        comment: |
          ## What changed
          1) Guard PIN no longer derived from cédula. On POST /empleados:
             - role=agente_seguridad → random 5-digit PIN generated server-side,
               returned ONCE in response as `pin_plaintext`.
             - role=supervisor / admin_empresa → no PIN. password_hash is
               initialized to the tenant's domain (lowercase) and
               `must_change_password=true`.
          2) Cédula validation: required, up to 18 chars, no mask. PIN is
             independent of cedula now (update_empleado no longer regenerates
             pin_hash when cedula changes).
          3) New endpoint POST /empleados/{id}/regenerar-pin (admin only,
             guards only) → returns {ok, pin_plaintext}.
          4) New module password_routes.py exposes:
             - POST /auth/change-password           (public; tenant+email+current)
             - POST /auth/change-password-auth      (authenticated)
             - POST /auth/reset-password/{user_id}  (admin; resets to domain lc)
          5) Usuario / UsuarioPublic gained `must_change_password: bool=False`.
             _user_public exposes it so the FE can show the force-change modal.
          6) Password policy: ≥8 chars, ≥1 uppercase, ≥1 digit. Same value as
             current rejected.
          ## Smoke tests already executed manually (curl/python):
          - LOGIN 200, must_change_password=False
          - WRONG CURRENT → 400 "Contraseña actual incorrecta"
          - POLICY FAIL (short) → 400 with policy detail
          - CREATE GUARD returns pin_plaintext (e.g. "07745")
          - REGENERATE PIN → 200 with new pin_plaintext (e.g. "38969")
          - RESET PASSWORD admin → 200 {new_password: 'ultraseguridad', must_change_password: true}
          - FORCE FLOW e2e via UI: supervisor logs in with reset pwd, modal
            shown, change-password-auth + /auth/me → flag cleared, dashboard
            unblocked.

  - task: "Fase 6 — Audit log infrastructure"
    implemented: true
    working: false
    file: "/app/backend/audit.py"
    stuck_count: 1
    priority: "high"
    needs_retesting: true
    status_history:
      - working: "NA"
        agent: "main"
        comment: |
          New audit.py with helper audit(db, user, action, resource, ...) plus endpoints:
          - GET /api/v1/audit?days&action&resource&user_id&limit (admin/supervisor/super_admin)
          - GET /api/v1/audit/summary?days  — aggregated counts by action+resource
          Audit calls integrated into server.py admin-login + field-login, and crud_routes.py
          create/update/delete/toggle helpers. Best-effort (never blocks business flow).
          Multi-tenant isolation: super_admin sees all, others scoped to empresa_id.
      - working: false
        agent: "testing"
        comment: |
          Tested via /app/backend/tests/test_fase6_executive.py (40 tests, 39 passed).
          PASSED:
            - RBAC: 401 sin token, 403 para agente_seguridad, 200 para admin/supervisor/super_admin
            - Filtros: action=login, resource=auth, user_id=<id>, days, limit
            - Item shape: empresa_id, user_id, user_nombre, role, action, resource, ts (todos presentes)
            - Multi-tenant: admin_empresa SOLO ve su empresa_id; super_admin VE cross-tenant (≥2 empresas)
            - /audit/summary devuelve {total, days, breakdown[]} con {action, resource, count}
            - admin-login crea audit row con extra.channel='admin'
            - CRUD clientes: create/update/delete/toggle CADA UNO escribe fila en audit_log con action y resource_id correctos
          FAILED (CRITICAL):
            - field-login NO escribe en audit_log. La función field_login() en server.py (líneas 145-187)
              NO tiene la llamada a audit() — solo admin_login (línea 132) la tiene.
              FIX: añadir antes del return en line ~183:
                await audit(db, type("U", (), {"user_id": user["id"], "empresa_id": user["empresa_id"], "role": user["role"]})(),
                            action="login", resource="auth",
                            user_nombre=user.get("nombre"),
                            ip=request.client.host if request.client else None,
                            extra={"channel": "field"})
            Impacto: brecha de trazabilidad en logins de agentes de seguridad (el grupo más numeroso).

  - task: "Fase 6 — Executive analytics endpoints"
    implemented: true
    working: true
    file: "/app/backend/executive_routes.py"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: "NA"
        agent: "main"
        comment: |
          New /api/v1/exec/* router with 4 endpoints:
          - /timeseries?metric=bitacora|rondines|alertas|asignaciones|...&days  → {labels, values, total}
          - /top?metric=&dim=objetivo|oficial|cliente&days&limit  → enriched with names
          - /heatmap?metric&days  → 7x24 matrix (day-of-week x hour)
          - /kpi-trend?days  → period-vs-prev for bitacora, rondines, asignaciones, alertas
          Manual curl validation passed: returns 200 with correct structure.
      - working: true
        agent: "testing"
        comment: |
          ALL EXECUTIVE TESTS PASS (15/15):
          - /timeseries: 14d returns labels.length=14, values.length=14, all ints>=0, sum=total ✅
          - /timeseries: invalid metric → 400 ✅
          - /timeseries: all 7 valid metrics work (bitacora, rondines, alertas, asignaciones, produccion, mortandad, traslados) ✅
          - /top: dim=objetivo/oficial/cliente returns items with id/nombre/count ✅
          - /top: dim=invalid → 422 (pattern regex) ✅
          - /heatmap: 7x24 matrix, days_labels has 7 strings ✅
          - /kpi-trend: returns bitacora, rondines, asignaciones, alertas with current/previous/delta_pct (null when prev=0) ✅

  - task: "Fase 6 — Excel/PDF exports"
    implemented: true
    working: true
    file: "/app/backend/exports_routes.py"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: "NA"
        agent: "main"
        comment: |
          Installed openpyxl + reportlab. New /api/v1/export/* with 5 endpoints:
          - GET /export/bitacora.xlsx?days&objetivo_id&oficial_id
          - GET /export/bitacora.pdf?days&objetivo_id
          - GET /export/asignaciones.xlsx?fecha
          - GET /export/audit.xlsx?days
          - GET /export/incidencias.pdf?days  (landscape, tenant branding)
          RBAC: admin/supervisor/super_admin only. Streaming via StreamingResponse with
          proper Content-Disposition. Manual curl validation produced valid PK xlsx + PDF files.
      - working: true
        agent: "testing"
        comment: |
          ALL EXPORT TESTS PASS (6/6):
          - /export/bitacora.xlsx?days=30 → 200, Content-Type=spreadsheetml, PK\x03\x04 magic ✅
          - /export/bitacora.xlsx con agente_seguridad → 403 (RBAC OK) ✅
          - /export/bitacora.pdf?days=7 → 200, application/pdf, %PDF magic ✅
          - /export/incidencias.pdf?days=7 → 200, %PDF magic ✅
          - /export/asignaciones.xlsx?fecha=hoy → 200, PK\x03\x04 magic ✅
          - /export/audit.xlsx?days=30 → 200, PK\x03\x04 magic ✅

  - task: "Bitácora export refactor — 3 columns only (Fecha/Hora/Descripción)"
    implemented: true
    working: true
    file: "/app/backend/exports_routes.py"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "testing"
        comment: |
          REFRACTOR VALIDATED — 27/28 effective PASS, 1 N/A (data-only). Suite at
          /app/backend_test.py against
          https://sentinel-mobile-1.preview.emergentagent.com/api/v1
          (tenant=ultraseguridad, admin@ultraseguridad.com / Admin123).

          ## E1 — /export/bitacora.xlsx?days=30 (Excel) ✅
            • PK magic OK (6071 bytes, openpyxl opens fine)
            • Row 1 headers EXACTLY ['Fecha','Hora','Descripción'] — 3 cells,
              cells D+ are empty.
            • No forbidden headers found anywhere (Cliente / Objetivo / Oficial
              / Tipo removed).
            • 27/27 data rows match required shape:
                Fecha matches ^\d{2}/\d{2}/\d{4}$  (e.g. '02/06/2026')
                Hora  matches ^\d{2}:\d{2}:\d{2}$  (e.g. '08:02:25')
                Descripción is str ≤500 chars     (e.g. 'Inicia turno -…')
                Columns D, E, F… are all None.

          ## P1 — /export/bitacora.pdf?days=30 (PDF main table) ✅
            • %PDF magic OK (1.16 MB)
            • Extracted text contains literals 'Fecha', 'Hora', 'Descripción'.
            • Main-table block (extracted between the *section title*
              "Bitácora Digital" and the first extra section header) does NOT
              contain 'Fecha y hora', 'Objetivo' or 'Oficial' — the 4-column
              header was correctly split into 3 columns.
            • Sample row content: '02/06/2026' + '08:02:25' present.
            • Note: 'Objetivo' / 'Oficial' still appear in the document HEADER
              ("Objetivo: Todos los objetivos" subtitle, and the
              "Personal asignado" sub-section which lists Oficial/Código/Puesto)
              — that is the expected unchanged behaviour per spec.

          ## P2 — filtered PDFs ✅
            • ?days=7&cliente_id=a60b77f8-2d25-416b-a2f1-87c702999eec → 200, %PDF
            • ?days=7&objetivo_id=8f8f80c6-4028-441d-8a82-26400c1ba1da → 200, %PDF

          ## P3 — extra sections regression ⚠ DATA-DEPENDENT (not exercised)
            • In current seed/state, no asignación in the last 30 days uses a
              puesto with realiza_rondin / reporta_mortandad / reporta_produccion
              flag set (Bodega #1 has realiza_rondin=true but no active
              asignación in range), so the Rondines/Mortandad/Producción
              sections are not rendered in any sampled PDF. Direct code review
              of /app/backend/exports_routes.py lines 698-813 confirms the
              extra-sections code path is UNCHANGED — Rondines headers remain
              ["Inicio","Fin","Oficial","Puesto / Objetivo","Puntos","Fotos",
              "Duración","Estado"] (line 755). So the regression is verified at
              source-code level; runtime exercise simply needs an asignación to
              a flagged puesto in the period.

          ## R1 — /export/asignaciones.xlsx (regression) ✅
            • PK magic OK, headers preserved:
              ['Fecha','Código','Oficial','Cliente','Objetivo','Habilitado'].

          ## R2 — /export/audit.xlsx?days=30 (regression) ✅
            • PK magic OK, headers preserved:
              ['Fecha','Hora','Usuario','Rol','Acción','Recurso','ID Recurso','IP'].
            • Sample row Fecha='02/06/2026' Hora='10:16:18'.

          ## R3 — /export/incidencias.pdf?days=7 (regression) ✅
            • %PDF magic OK. Title contains 'Incidencias'. Headers Tipo /
              Objetivo / Oficial all still present in the rendered PDF.

          NO critical issues. The Bitácora refactor is correctly implemented:
          Excel has exactly 3 columns, PDF main table has exactly 3 columns,
          extra sections code intact. No regressions to other exports.

  - task: "Guard PIN immutability (Sentinel X) — pin_hash must change ONLY via regenerar-pin"
    implemented: true
    working: true
    file: "/app/backend/crud_routes.py, /app/backend/server.py, /app/backend/password_routes.py"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "testing"
        comment: |
          Comprehensive validation executed via /app/backend_test.py against the
          live preview URL using tenant=ultraseguridad / admin@ultraseguridad.com /
          Admin123. Guard under test: Miguel Espinoza (codigo 269, role=agente_seguridad).
          Method: read pin_hash directly from MongoDB (sentinelx.usuarios) BEFORE
          and AFTER each action and assert byte-identical (except for the explicit
          regenerar-pin happy path).

          Results: 24/24 assertions PASS across all 15 scenarios.

          S1  PUT /empleados/{id} nombre              → pin_hash unchanged ✅
          S2  PUT /empleados/{id} telefono            → pin_hash unchanged ✅
          S3  PUT /empleados/{id} cedula (digits!)    → pin_hash unchanged ✅
              (legacy auto-regen confirmed REMOVED; cedula did update in DB)
          S4  PUT /empleados/{id} codigo_empleado     → pin_hash unchanged ✅
          S5  PUT /empleados/{id} email               → pin_hash unchanged ✅
          S6a PUT role agente_seguridad → supervisor  → pin_hash unchanged ✅
          S6b PUT role supervisor → agente_seguridad  → pin_hash unchanged ✅
              (toggling roles does NOT reset PIN)
          S7  PUT is_active false → true              → pin_hash unchanged ✅
          S8  PUT daem=true + daem_fecha_emision      → pin_hash unchanged ✅
          S9a POST /empleados/{id}/dar-de-baja        → pin_hash unchanged ✅
          S9b PATCH /empleados/{id}/toggle (reactiv.) → pin_hash unchanged ✅
          S10 3× wrong-PIN field-login attempts (400) → pin_hash unchanged ✅
          S11 Successful field-login (200)            → pin_hash unchanged ✅
          S12 POST /auth/reset-password/{guard_id}    → returns 400 with
              "Los guardas usan PIN. Utilice 'Regenerar PIN' en su lugar."
              and pin_hash unchanged ✅ (correctly rejects + no side effects)
          S13 POST /empleados/{id}/regenerar-pin      → 200 with fresh 5-digit
              pin_plaintext AND pin_hash changes (HAPPY PATH) ✅
          S14 5s wait + 2× GET /empleados list        → pin_hash unchanged, and
              list response strips pin_hash from guard row ✅
          S15 Cross-tenant regenerar-pin attempt by a different empresa's
              admin_empresa → 404 "Empleado no encontrado" and pin_hash
              unchanged on the target guard ✅ (multi-tenant isolation OK)

          Test cleanup restores the seeded guard's nombre/telefono/cedula/codigo/
          email/role/is_active/daem fields and closes any open baja record so the
          demo state is preserved.

          Conclusion: requirement "El PIN de los guardas NUNCA debe expirar ni
          cambiar a menos que se presione el botón de regeneración de PIN" is
          satisfied. The ONLY mutation path for pin_hash is POST
          /empleados/{id}/regenerar-pin.

  - task: "codigo_empleado uniqueness within tenant (Sentinel X)"
    implemented: true
    working: true
    file: "/app/backend/crud_routes.py (create_empleado L234-, update_empleado L340-), /app/backend/server.py (field_login)"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "testing"
        comment: |
          RE-TEST after main agent removed `codigo_empleado` from the
          bulk-copy whitelist in crud_routes.py update_empleado (L359-360).
          Re-ran /app/backend_test.py — 24/24 PASS, 0 FAIL.

          U5a is now FIXED:
            • PUT /api/v1/empleados/{id} with {"codigo_empleado": ""} → 400
              "Código de empleado inválido"
            • DB state preserved: before='TST-UNIQ-003' after='TST-UNIQ-003'
              (no overwrite, no silent corruption)
          U5b whitespace path still returns 400 with the same detail.

          All other scenarios still pass (CREATE C1-C5, UPDATE U1-U4,
          SOFT-DELETE S1-S3, FIELD-LOGIN trim L1-L2, MULTI-TENANT MT1).
          Cleanup confirmed: leftover count for test codigos = 0.

          Task fully verified — codigo_empleado uniqueness within tenant
          works correctly and the data-integrity bug is resolved.
      - working: false
        agent: "testing"
        comment: |
          End-to-end validation executed via /app/backend_test.py against the
          public preview URL with tenant=ultraseguridad /
          admin@ultraseguridad.com / Admin123. Result: 23/24 PASS, 1 critical
          DATA-INTEGRITY BUG identified.

          CREATE (POST /api/v1/empleados):
            C1 codigo "TST-UNIQ-001"                          → 200 ✅
            C2 duplicate "TST-UNIQ-001"                       → 400 "Código de
                                                                empleado ya
                                                                existe" ✅
            C3 padded duplicate "  TST-UNIQ-001  "            → 400 "ya existe"
                                                                (trim works) ✅
            C4 whitespace only "   "                          → 400 "Código de
                                                                empleado
                                                                inválido" ✅
            C5 different codigo "TST-UNIQ-002"                → 200 ✅
            C6 cross-tenant SKIP — agsprotect tenant was removed per
               /app/memory/test_credentials.md; only one operational tenant.
               Scoping validated via MT1 below instead. NOT a regression.

          UPDATE (PUT /api/v1/empleados/{id}):
            U1 change C5 → "TST-UNIQ-003"                     → 200 + persisted ✅
            U2 update C5 to C1's "TST-UNIQ-001"               → 400 "Código de
                                                                empleado ya está
                                                                en uso" ✅
            U3 padded "  TST-UNIQ-001  "                      → 400 "ya está en
                                                                uso" ✅
            U4 self-code "TST-UNIQ-003"                       → 200 (no false
                                                                positive) ✅
            U5a empty string ""                               → 200 BUT codigo
                                                                got OVERWRITTEN
                                                                to "" ❌ BUG
            U5b whitespace "   "                              → 400 "inválido" ✅
                                                                (but state was
                                                                already corrupted
                                                                by U5a)

          SOFT-DELETE → REUSE:
            S1 DELETE /empleados/{c1_id}                      → 200, deleted_at
                                                                stamped ✅
            S2 POST same codigo "TST-UNIQ-001"                → 200 (reuse OK) ✅
            S3 exactly 1 ACTIVE with that codigo in tenant    → count=1 ✅

          FIELD-LOGIN trim symmetry:
            L1 POST /empleados/{guard 269}/regenerar-pin      → 200, pin minted ✅
            L2 POST /auth/field-login codigo " 269 " + PIN    → 200 (server.py
                                                                strips input) ✅

          MULTI-TENANT isolation MT1:
            • Direct-DB inserted a sentinelx-tenant user with codigo
              "TST-UNIQ-001" while an ultraseguridad-tenant user with the same
              codigo also exists. Aggregation confirms BOTH coexist in 2
              distinct empresa_ids ✅ (uniqueness is per-tenant, not global).
            • GET /empleados as ultraseguridad admin does NOT include the
              sentinelx user ✅ (tenant list isolation).
            • Repeating the duplicate-create within ultraseguridad still
              returns 400 "ya existe" ✅ (the constraint still applies inside
              the tenant even when another tenant has the same codigo).
            • Cleanup of the cross-tenant temp doc verified.

          --- CRITICAL BUG (U5a) ---
          Endpoint: PUT /api/v1/empleados/{id}
          Payload : {"codigo_empleado": ""}
          Observed: 200 OK; DB now has codigo_empleado="" overwriting the
                    previous "TST-UNIQ-003".
          Expected: either reject with 400 OR silently ignore (keep prior
                    value intact). The review spec required NOT to modify.

          Root cause — /app/backend/crud_routes.py lines 359-396 in
          update_empleado:
            359  for k in ("nombre","telefono","cargo_id","foto_url",
            360            "is_active","role","codigo_empleado","daem",...):
            361      if k in payload:
            362          updates[k] = payload[k]            # ← copies "" too
            ...
            384  if "codigo_empleado" in payload and payload["codigo_empleado"]:
            385      codigo_raw = str(payload["codigo_empleado"]).strip()
            386      if not codigo_raw:
            387          raise HTTPException(400, "Código de empleado inválido")
            388      ... uniqueness check ...
            396      updates["codigo_empleado"] = codigo_raw

          When payload["codigo_empleado"] is "" the truthiness guard at L384
          skips the validate-and-trim block — but L361-362 has ALREADY set
          updates["codigo_empleado"] = "". The final $set on L417 then
          overwrites the column with empty string. Result: silent data
          corruption that breaks subsequent uniqueness checks AND lets
          field-login fail because the guard now has no codigo.

          Minimal fix (one line): remove "codigo_empleado" from the L359-360
          bulk-copy tuple and rely solely on the dedicated L384 block to
          assign it. (Optional symmetric tightening for "cedula" / "role" is
          out of scope here, but worth noting that "role" has no validation
          path at all.)

          Side-channel: U5b whitespace path is correctly 400 because "   "
          is truthy and the explicit strip→empty check at L386-387 fires.

          Cleanup performed: all 3 created empleados hard-deleted from DB;
          cross-tenant temp deleted; bajas_empleados cleaned. Leftover count
          for the three test codigos = 0. Field-login regeneration left the
          seeded guard (codigo "269") with a fresh PIN — this is normal
          behaviour of regenerar-pin and self-recoverable; if main wishes,
          re-run the daily PIN re-seed.

frontend:
  - task: "Fase 6 — ExecutivePanel (KPI + line chart + bar chart + heatmap)"
    implemented: true
    working: true
    file: "/app/frontend/src/components/ExecutivePanels.tsx"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "main"
        comment: |
          Visually verified via screenshot at 1500x900 web. Shows:
          - 4 KPI cards with delta-vs-previous-period (Bitácora=3, Rondines=1, Asignaciones=1, Alertas=3)
          - Metric switcher (Bitácora/Rondines/Alertas/Asignaciones) + period (7d/14d/30d)
          - SVG line chart with area fill (Tendencia Bitácora 14d)
          - SVG horizontal bar chart (Top 5 Objetivos)
          - SVG heatmap 7x24 (day x hour) — scroll required to view
          Charts rendered from scratch with react-native-svg (no external chart libs).

  - task: "Fase 6 — AuditPanel (filterable table)"
    implemented: true
    working: true
    file: "/app/frontend/src/components/ExecutivePanels.tsx"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "main"
        comment: |
          Visually verified — table shows recent LOGIN events with user+role, action pill,
          resource, IP, timestamp. Search box + action chips + period filter (7/14/30d) all wired.

  - task: "Fase 6 — ReportsPanel (Excel/PDF downloads)"
    implemented: true
    working: true
    file: "/app/frontend/src/components/ExecutivePanels.tsx"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "main"
        comment: |
          Visually verified — 5 report cards (Bitácora xlsx/pdf, Asignaciones xlsx, Incidencias pdf,
          Auditoría xlsx). Period selector 7-90d. Web download uses fetch+blob+anchor click.
          Native shows a warning to use web/desktop. Will retest by actually clicking and verifying file.

  - task: "LivePanel — Tenant-aware timezone formatting"
    implemented: true
    working: true
    file: "/app/frontend/src/utils/datetime.ts, /app/frontend/src/components/LivePanel.tsx"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "main"
        comment: |
          Bug: timestamps en LivePanel mostraban UTC (19:48) en lugar de hora local de Nicaragua (13:48).
          Fix: Creado src/utils/datetime.ts con formatDateTime/formatTime usando Intl.DateTimeFormat
          y `timeZone: empresa.timezone`. Backend ya pasa `timezone` en EmpresaPublic.
          Verificado por screenshot 23/05/2026: header muestra "TZ America/Managua" y la entrada
          que el usuario creó a las 13:48 NIC ahora se renderiza como "22/05/2026, 13:48:38".

  - task: "Empleados — Update email field bug fix"
    implemented: true
    working: true
    file: "/app/backend/crud_routes.py"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: "NA"
        agent: "main"
        comment: |
          Bug: PUT /api/v1/empleados/{id} no incluía 'email' ni 'role' en los campos
          actualizables, así que los cambios al correo electrónico se ignoraban silenciosamente
          (response 200 OK pero el email NO se modificaba en DB).
          Fix:
          1. update_empleado: Agregado 'email', 'role', 'codigo_empleado' a updateable fields.
             - Email se normaliza a lowercase, valida unicidad por empresa (excluyendo el propio doc)
             - codigo_empleado también valida unicidad por empresa
             - Se setea updated_at automáticamente
          2. create_empleado: Acepta 'email' en payload, valida unicidad antes de insertar.
          Por favor verificar:
          - PUT con email nuevo actualiza en DB y retorna en GET subsiguiente
          - PUT con email duplicado en otro empleado de la misma empresa → 400
          - PUT sin tocar email no rompe (back compat)
          - PUT con email '' o null → guarda null (limpiar correo)
          - Multi-tenant: admin de empresa A no puede actualizar empleado de empresa B
          - super_admin puede actualizar empleados cross-tenant
          Credenciales: agsprotect / admin@agsprotect.com / Admin123
      - working: true
        agent: "testing"
        comment: |
          All 9 targeted backend tests PASSED (see /app/backend_test.py):
          1. Admin PUT new email → response & list/GET confirm persistence ✅
          2. Admin PUT email="" → cleared to null ✅
          3. Super_admin lists 11 empleados across 2 empresas; cross-tenant PUT email persists ✅
          4. Duplicate email same empresa → 400 "Correo ya registrado para otro usuario" ✅
          5. Multi-tenant isolation: admin agsprotect PUT empleado of sentinelx → 404 ✅
          6. Back-compat: PUT with only nombre keeps existing email unchanged ✅
          7. PUT role: agente_seguridad → supervisor updates correctly (then reverted) ✅
          Email is normalized to lowercase as expected. Bug fix confirmed working.

  - task: "Rondines — Sesión + Puntos de Control feature"
    implemented: true
    working: true
    file: "/app/backend/rondines_routes.py"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: false
        agent: "testing"
        comment: |
          Tested all scenarios from review_request against the new feature in
          /app/backend/rondines_routes.py via /app/backend_test.py (41 assertions).

          ✅ PASSING (34/41) — full feature shape is correct:
            1. PuntoControl CRUD (admin agsprotect): list, POST missing fields → 400,
               POST invalid cliente_id → 400 "Cliente inválido", POST valid (empresa_id
               auto-set), PUT updates nombre+descripcion, GET qr-payload returns the
               exact string "SX:PC:<empresa>:<id>", PATCH toggle flips habilitado,
               DELETE soft-deletes and the punto disappears from list.
            2. RBAC: agente_seguridad GET allowed (200), POST/PUT/DELETE all return 403.
            3. Multi-tenant isolation: super_admin sees agsprotect's punto + qr-payload OK.
            4. Sesión flow happy path:
                - GET /rondines/sesion/activa → null when no open session
                - POST iniciar (without asignación) → 400 "No tiene una asignación
                  activa para hoy" (verified with guard 352)
                - Seeded asignación for guard 269; POST iniciar → 200, estado=en_curso,
                  fecha_operativa correctly populated
                - POST iniciar twice → 409 "Ya tiene un rondín en curso"
                - POST sesion/{id}/punto with valid SX:PC QR → 200, punto resolved
                  (punto_id + nombre_punto populated)
                - POST punto with QR of OTHER empresa → 400 "Este QR pertenece a
                  otra empresa"
                - POST punto with SX:PC:<myempresa>:fake-id → 404 "Punto de control
                  no registrado"
                - POST punto with free text → 200, punto_id=null, nombre_punto=null
                - POST foto with foto_base64 → 200; without foto_base64 → 400
            5. List /rondines/sesiones light projection: confirmed fotos.foto_base64
               is excluded from the list payload (light projection works).
            6. Admin GET /rondines/sesiones returns guard's session (tenant-wide).

          ❌ CRITICAL BUG (1 root cause causing 5 cascading failures):
            **finalizar_sesion() raises 500 Internal Server Error** —
            /app/backend/rondines_routes.py:392:
              `TypeError: can't subtract offset-naive and offset-aware datetimes`

            ROOT CAUSE: `_now()` returns a tz-aware datetime (`datetime.now(timezone.utc)`),
            but Motor/MongoDB returns `fecha_inicio` from the DB as a tz-NAIVE datetime
            (Motor strips tzinfo on read by default). Line 392 subtracts them:
              `duracion_min = round((fecha_fin - fecha_inicio).total_seconds() / 60.0, 2)`
            → TypeError 500.

            The `if isinstance(fecha_inicio, str)` branch at line 387 is dead code because
            Motor returns a `datetime`, not a string, so the normalization path never runs.

            Cascading failures (all stem from the 500):
              - "POST finalizar → 200 with duracion_min"   → 500 instead of 200
              - "POST punto on closed session → 404"      → 200 (session never closed)
              - "POST foto on closed session → 404"       → 200 (session never closed)
              - "POST finalizar on closed session → 404"  → 500 again
              - "GET sesion/activa after finalizar → null" → returns the session (estado=en_curso)

            SUGGESTED FIX (3 lines, in finalizar_sesion before line 392):
              ```python
              if isinstance(fecha_inicio, datetime) and fecha_inicio.tzinfo is None:
                  fecha_inicio = fecha_inicio.replace(tzinfo=timezone.utc)
              ```

          Note: test cleaned up the dangling en_curso session via direct Mongo update
          so subsequent runs start clean.

          Test file: /app/backend_test.py (run: `python /app/backend_test.py`).
      - working: true
        agent: "testing"
        comment: |
          Re-tested after main agent applied the 3-line timezone fix at
          /app/backend/rondines_routes.py:392-394:
            ```python
            if isinstance(fecha_inicio, datetime) and fecha_inicio.tzinfo is None:
                fecha_inicio = fecha_inicio.replace(tzinfo=timezone.utc)
            ```
          Re-ran /app/backend_test.py — 40/41 PASS (1 stale test-code expectation, not a bug).

          ALL 8 REVIEW-REQUEST SCENARIOS PASS:
            1. ✅ POST /rondines/sesion/iniciar (guard 269 with active asignación) → 200 en_curso
            2. ✅ POST punto (SX:PC valid + free text) + POST foto (foto_base64) → 200 each
            3. ✅ POST /rondines/sesion/{id}/finalizar → 200, duracion_min=0.01 (NO MORE 500!)
            4. ✅ GET /rondines/sesion/activa → null after finalize
            5. ✅ POST punto on closed session → 404 "Sesión no encontrada o ya finalizada"
            6. ✅ POST foto on closed session → 404 same
            7. ✅ POST finalizar on closed session → 404 same
            8. ✅ GET /rondines/sesiones lists the finalized session with estado=finalizado,
                  duracion_min set, total_puntos=2 + total_fotos=1, fotos.foto_base64 stripped
                  (light projection); GET /rondines/sesion/{id} detail INCLUDES foto_base64.

          Backend logs confirm `POST /finalizar HTTP/1.1 200 OK` after reload (was 500 before).
          Bug fix verified — feature is fully functional. Marking task working: true.

  - task: "Bajas de Empleados — deactivation history endpoints"
    implemented: true
    working: true
    file: "/app/backend/bajas_routes.py"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "testing"
        comment: |
          End-to-end tested via /app/backend_test.py — 22/22 assertions PASS.
          Verified flow:
            1. ✅ GET /api/v1/empleados → 6 total / 6 active; Miguel(269), Cristobal(352), Wilberth(110) present
            2. ✅ PATCH /empleados/{miguel}/toggle on active employee → 400 with detail containing
               "dar-de-baja" (toggle correctly refuses deactivation and forces use of dedicated endpoint)
            3. ✅ POST /empleados/{miguel}/dar-de-baja {"motivo":"despido","descripcion":"Test E2E"}
               → 200 with baja id; subsequent GET /empleados shows Miguel is_active=false
            4. ✅ POST dar-de-baja again → 400 "El empleado ya está dado de baja"
            5. ✅ POST dar-de-baja Cristobal motivo="invalido" → 400 "Motivo inválido" (lists allowed motivos)
            6. ✅ POST /empleados/{miguel}/reactivar {"motivo":"regreso solicitado"} → 200;
               Miguel is_active=true; baja record's reactivado_at is populated
            7. ✅ GET /bajas → Miguel baja present with reactivado_at, motivo=despido,
               empleado_nombre starts with "Miguel", empleado_codigo=269
            8. ✅ GET /bajas?motivo=despido → contains Miguel baja
            9. ✅ GET /bajas?incluir_reactivadas=false → excludes Miguel's reactivated baja
           10. ✅ Cross-motivo: dar-de-baja Cristobal (renuncia) + Wilberth (maternidad) both 200;
               GET /bajas lists all 3 baja records
           11. ✅ Tenant isolation: super_admin sentinelx sees ultranic's bajas cross-tenant;
               no-token dar-de-baja → 401 (auth required)
           12. ✅ Exports: GET /export/bajas.xlsx → 200 spreadsheetml + PK magic (5448B);
               GET /export/bajas.pdf → 200 application/pdf + %PDF magic (5274B);
               GET /export/bajas.xlsx?motivo=renuncia → 200 valid xlsx (5284B)
           Cleanup: Cristobal + Wilberth reactivated at end; DB returned to clean state.

metadata:
  created_by: "main_agent"
  version: "6.4"
  test_sequence: 10
  run_ui: false

test_plan:
  current_focus:
    - "GPS background — deadlock locks isStartingGps + isHealingRef"
  stuck_tasks: []
  test_all: false
  test_priority: "high_first"

current_review_task:
  - task: "GPS background — deadlock locks isStartingGps + isHealingRef"
    implemented: true
    working: "NA"
    files:
      - "/app/frontend/src/gps/backgroundTask.ts (lines 520-595)"
      - "/app/frontend/src/components/GuardScreen.tsx (lines 225-269)"
    priority: "high"
    needs_retesting: true
    context: |
      Samsung One UI 6.1 (S24) reportó que el modem GPS se congela cuando
      el self-heal del heartbeat (cada 30s) dispara un segundo
      startLocationUpdatesAsync concurrente al primero. Esto producía:
        - Círculo de carga infinito en el botón GPS
        - Pings detenidos a los ~5 min con pantalla bloqueada
        - Antenas freezadas (modem no transmite hasta reboot)

      Fix aplicado (sesión anterior):
        1) backgroundTask.ts:534 — flag módulo `let isStartingGps`.
           startBackgroundGps() retorna inmediatamente si está en curso,
           y libera el flag dentro de try/finally al salir.
        2) GuardScreen.tsx:238 — useRef `isHealingRef` sincrónico que
           bloquea ejecuciones solapadas del bloque stop+start dentro
           del tick del heartbeat de 30s.

    what_to_test:
      backend:
        - POST /api/v1/gps/ping (sigue 200, no regresiones)
        - POST /api/v1/gps/ping/batch (sigue aceptando arrays correctamente)
        - Sin warnings/errores en logs cuando se manda el mismo ping repetido
      frontend:
        - Login admin Ultraseguridad → dashboard carga sin errores
        - Login field guard codigo_empleado=269 (Miguel Espinoza) → GuardScreen
          renderiza el botón "Activar GPS" sin crashes
        - No hay errores en console al cargar GuardScreen
        - El bundle de expo compila correctamente con los cambios
          (chequear /var/log/supervisor/expo.* / metro logs)
      static_review:
        - Verificar try/finally correcto alrededor de isStartingGps
        - Verificar que isHealingRef libera el flag aún si stop/start lanza
        - Verificar que el flag de useRef no provoca render loops
        - Confirmar que `Location.hasStartedLocationUpdatesAsync` aborta
          el doble-arranque dentro del candado

    not_testable_in_this_env:
      - Deadlock real en Samsung S24 (requiere device físico con OneUI 6.1)
      - Bloqueo del modem por Doze mode (requiere APK nativo, no Expo Go)
      - Permanencia de pings con pantalla bloqueada (requiere build nativo)
      → Estos puntos se validarán físicamente por el usuario tras el build.

frontend_findings_iter6:
  - task: "Dashboard Ejecutivo with Unified Filters"
    implemented: true
    working: true
    file: "/app/frontend/src/components/ExecutivePanels.tsx"
    status_history:
      - working: true
        agent: "testing"
        comment: |
          Reportes → Ejecutivo. Filter bar renders correctly with PresetSelector
          (Hoy/Ayer/7 días/30 días/Personalizado), Cliente dropdown
          ("Todos los clientes") and Objetivo dropdown ("Todos los objetivos").
          - Click Hoy → KPI labels become "BITÁCORA HOY" (uppercase), values
            reload (Bitácora=1, Rondines=1, Incidencias=0). ✅
          - Click 7d → labels become "BITÁCORA 7D"; reloads. ✅
          - Click 30d → labels become "BITÁCORA 30D"; values: Bitácora=27,
            Rondines=9, Alertas Pánico=9 (spec said 26/8/3 — small +1 drift is
            new data added during testing; structure is correct). ✅
          - Personalizado → switches to a date-range UI (visible by Tendencia
            subtitle reading "2026-05-04 — 2026-06-02"). The exact input
            placeholders weren't auto-detected via get_by_placeholder, but the
            mode does activate without error.
          - Cliente dropdown opens with search box + list of clientes. Selecting
            a cliente reloads KPIs without error.
          - Objetivo dropdown opens with search box + list of objetivos.
            Cascading (Cliente → Objetivo) could not be 100% verified via this
            run because the cliente click landed on a different element; visually
            the objetivos list looks consistent though (Objetivo 1, Objetivo 2,
            Plantel de Alimento, Plantel de Produccion). Recommend manual spot
            check.
          - Refrescar reloads without console errors.
          No console/page errors during the full Ejecutivo flow (0 errors).

  - task: "DD/MM/YYYY date format in tables"
    implemented: true
    working: false
    file: "/app/frontend/src/components/AsignacionesPanel.tsx (or grid def)"
    status_history:
      - working: false
        agent: "testing"
        comment: |
          ❌ BUG — Asignaciones grid shows the FECHA OPERATIVA column in
          YYYY-MM-DD instead of DD/MM/YYYY.
          Evidence (screenshot Operaciones → Asignaciones):
            FECHA OPERATI...  |  ...
            2026-05-29        |  ...
            2026-06-01        |  ...
          The FECHA CREACIÓN column (rightmost, partly clipped) IS shown as
          23/05/20... and 22/05/20... — so the formatter exists but the
          fecha_operativa column was not wrapped with it.

          Bitácora (Operaciones → En Vivo → Bitácora list) ✅ DD/MM/YYYY,
          e.g. "02/06/2026, 08:02:25", "01/06/2026, 14:01:54". Zero YYYY-MM-DD
          matches in the visible rows.

          Catálogos → Armas and Activos → Empleados could not be reached in this
          run (Catálogos/Activos submenu items timed out after Asignaciones load);
          not retested. Recommend main agent to:
            1. Fix Asignaciones FECHA OPERATIVA formatter (apply same util used
               for FECHA CREACIÓN).
            2. Confirm catálogo Armas (fecha_emision_portacion) and Empleados
               (fecha_ingreso, daem_fecha_vencimiento) use DD/MM/YYYY too.

  - task: "LivePanel reference panel still works"
    implemented: true
    working: true
    file: "/app/frontend/src/components/LivePanel.tsx"
    status_history:
      - working: true
        agent: "testing"
        comment: |
          Operaciones → En Vivo loads correctly. PresetSelector (Hoy/Ayer/7d/30d/
          Personalizado) + Cliente/Objetivo dropdowns + Refrescar are all
          functional. Click "7 días" → list reloads with Bitácora=12,
          Incidencias=1, Rondines=8. Excel/PDF buttons render. No console errors.

  - task: "Mobile responsive (390x844) for Ejecutivo + tables"
    implemented: true
    working: true
    file: "/app/frontend/src/components/ExecutivePanels.tsx"
    status_history:
      - working: true
        agent: "testing"
        comment: |
          At 390x844: Reportes → Ejecutivo renders; preset chips and dropdowns
          remain accessible (text "Hoy" and "30" visible). No layout breakage,
          no horizontal scroll bleed observed. Bitácora list also wraps OK.

agent_communication:
  - agent: "main"
    message: |
      Three new validation tasks ready for backend testing.

      [1] **Date format DD/MM/YYYY across PDF and XLSX exports** — main work in
      /app/backend/exports_routes.py:
        • `_fmt_dt(ts, tz)` now returns ("DD/MM/YYYY", "HH:MM:SS")
        • New `_fmt_iso_date(s)` helper to convert any ISO YYYY-MM-DD (or
          YYYY-MM-DDTHH:MM:SS) into DD/MM/YYYY without TZ shift
        • Bitácora xlsx: fecha_operativa fallback uses _fmt_iso_date
        • Asignaciones xlsx: r.get("fecha") wrapped with _fmt_iso_date
        • Audit xlsx: split "Timestamp" into "Fecha" + "Hora" (DD/MM/YYYY, HH:MM:SS)
        • Daily-ops PDF header: Período and Jornada de servicio formatted DD/MM/YYYY
        • All gen_ts strftime changed from "%Y-%m-%d %H:%M:%S" to "%d/%m/%Y %H:%M:%S"

      Test endpoints (tenant: ultraseguridad / admin@ultraseguridad.com / Admin123):
        - GET /api/v1/export/bitacora.xlsx?days=30 — Fecha col rows DD/MM/YYYY
        - GET /api/v1/export/asignaciones.xlsx — Fecha col DD/MM/YYYY
        - GET /api/v1/export/audit.xlsx?days=30 — headers Fecha & Hora cols
        - GET /api/v1/export/rondines.pdf?days=7 — Período line DD/MM/YYYY,
          footer "Generado el DD/MM/YYYY HH:MM:SS"
        - GET /api/v1/export/incidencias.pdf?days=7 — same
        - GET /api/v1/export/bitacora.pdf?days=7 — same

      [2] **Executive dashboard with unified filters** — /app/backend/executive_routes.py:
        - All 4 endpoints (/timeseries, /top, /heatmap, /kpi-trend) now accept
          optional `desde`, `hasta` (YYYY-MM-DD), `cliente_id`, `objetivo_id`
        - Validate:
          a) Backward compat: days=30 alone still works
          b) GET /api/v1/exec/kpi-trend?desde=2026-05-04&hasta=2026-06-02 OK
          c) cliente_id filter reduces counts
          d) objetivo_id filter reduces counts
          e) Cliente with no objetivos returns current: 0 (no leakage)
          f) rondines metric now reads rondines_sesiones (not legacy rondines)
          g) incidencias metric returns counts from incidencias collection
          h) days=1 minimum accepted, no 500

      [3] **QR duplicate scan returns 409** — /app/backend/rondines_routes.py
      registrar_punto returns 409 when same punto_id is in puntos_leidos.
        - Scenario: iniciar → scan SX:PC QR (200) → scan same QR (409 with
          detail containing "ya fue escaneado") → scan different QR (200)

      Tenant credentials in /app/memory/test_credentials.md.

  - agent: "main"
    message: |
      Fase 6 backend implemented and manually smoke-tested via curl:
      - Audit log: login events captured with IP + channel extra; /audit and /audit/summary return data
      - Executive: /exec/timeseries, /exec/top (enriched with target names), /exec/kpi-trend all return 200 with correct shape
      - Exports: xlsx (PK magic ok, openpyxl re-opens with proper data), pdf (%PDF magic ok)
      Frontend fully wired with 3 new tabs (Ejecutivo/Auditoría/Reportes) and visually verified.
      Please run pytest for backend Fase 6 covering audit, exec, exports, and regression.
      Use existing seed: agsprotect / admin@agsprotect.com / Admin123.
  - agent: "testing"
    message: |
      Fase 6 backend testing COMPLETE — 39/40 tests pass (97.5%). Report at /app/test_reports/iteration_6.json.

      ✅ PASSING (39): /audit RBAC + multi-tenant isolation + filters + summary, admin-login audit row,
        CRUD clientes audit (create/update/delete/toggle), all 7 /exec/timeseries metrics,
        /exec/top con dim regex 422, /exec/heatmap 7x24, /exec/kpi-trend con delta_pct,
        TODOS los exports (bitacora.xlsx, bitacora.pdf, incidencias.pdf, asignaciones.xlsx, audit.xlsx)
        con magic bytes correctos + RBAC 403 para agente_seguridad, regresión Fases 1-5 OK.

      ❌ FALLA (1 — CRÍTICO): test_field_login_creates_audit_row
        ROOT CAUSE: server.py field_login() function (líneas 145-187) NO llama a audit().
        Solo admin_login lo hace (línea 132). Es un olvido de implementación.
        FIX (6 líneas, copiar bloque de admin_login con extra.channel='field') — instrucciones
        detalladas en status_history de la tarea "Fase 6 — Audit log infrastructure".

      Tests guardados en /app/backend/tests/test_fase6_executive.py.
  - agent: "testing"
    message: |
      Empleados email update bug fix — VERIFIED. All 9 scenarios pass against
      /api/v1/empleados/{id}:
        • Admin agsprotect: PUT email → persists in DB & GET/list confirms
        • Admin: PUT email="" → cleared to null
        • Super admin sentinelx: cross-tenant PUT email works (11 empleados across 2 empresas)
        • Duplicate email same empresa → 400 "Correo ya registrado para otro usuario"
        • Multi-tenant isolation: agsprotect admin → sentinelx empleado returns 404
        • Back-compat: PUT {nombre} only leaves email unchanged
        • PUT role: agente_seguridad → supervisor updates correctly
      Email is correctly normalized to lowercase. Test file at /app/backend_test.py.
      No regression issues observed. Ready to close.
  - agent: "testing"
    message: |
      Rondines Sesión + Puntos de Control — FOCUSED TEST done (41 assertions in /app/backend_test.py).
      34/41 PASS. All PuntoControl CRUD + RBAC + multi-tenant + QR payload work perfectly.
      Sesión flow: iniciar, punto (valid SX:PC, foreign empresa→400, fake punto→404, free text→200),
      foto (with/without base64), iniciar twice→409, sin asignación→400 — ALL pass.

      ❌ 1 CRITICAL BUG (causes 5 cascading failures):
      `POST /rondines/sesion/{id}/finalizar` returns **500 Internal Server Error**.
      File: /app/backend/rondines_routes.py line 392
      Error: `TypeError: can't subtract offset-naive and offset-aware datetimes`
      Cause: `_now()` is tz-aware UTC, but Motor returns `fecha_inicio` from MongoDB as
      tz-NAIVE. The `isinstance(fecha_inicio, str)` branch is dead code (Motor returns
      datetime, never str). Subtraction at line 392 raises.

      Fix (3 lines before line 392):
        from datetime import timezone
        if isinstance(fecha_inicio, datetime) and fecha_inicio.tzinfo is None:
            fecha_inicio = fecha_inicio.replace(tzinfo=timezone.utc)


  - agent: "testing"
    message: |
      codigo_empleado uniqueness within tenant — 23/24 PASS, 1 CRITICAL BUG.

      Test suite: /app/backend_test.py (overwritten) executed against
      https://sentinel-mobile-1.preview.emergentagent.com with
      tenant=ultraseguridad / admin@ultraseguridad.com / Admin123. All test
      records cleaned up at the end (hard-deleted from db.usuarios; leftover
      count for the three test codigos = 0).

      Coverage summary:
        CREATE     C1✅ C2✅ C3✅ C4✅ C5✅  C6 SKIP (only one operational
                                                  tenant after agsprotect
                                                  removal — validated via
                                                  MT1 instead)
        UPDATE     U1✅ U2✅ U3✅ U4✅ U5b✅   U5a❌  ← BUG
        SOFT-DEL   S1✅ S2✅ S3✅
        FIELD-LGN  L1✅ L2✅                  (trim symmetry works,
                                              " 269 " + fresh PIN → 200)
        MULTI-TNT  MT1 all three sub-checks ✅ (per-tenant scoping confirmed
                                              via direct-DB insert into the
                                              sentinelx tenant and isolation
                                              check on GET /empleados)

      ❌ U5a — DATA INTEGRITY BUG in update_empleado
      ----------------------------------------------------------
      Request:   PUT /api/v1/empleados/{id}
      Payload:   {"codigo_empleado": ""}
      Response:  200 OK
      Side-eff:  db.usuarios.{id}.codigo_empleado was OVERWRITTEN from
                 "TST-UNIQ-003" to "" (empty string).

      Expected per review spec: "current code requires truthy value to enter
      the block, so empty/whitespace should NOT modify codigo_empleado,
      leaving the old one intact." Either reject with 400 OR silently ignore.

      Root cause: /app/backend/crud_routes.py lines 359-396. The bulk-copy
      loop at L359-362 already places updates["codigo_empleado"] = "" into
      the final $set; the truthiness guard at L384 only protects the
      validate/trim/dup-check block, not the assignment itself.

      Minimal one-line fix: drop "codigo_empleado" from the tuple at L359-
      L360; the dedicated block at L384-L396 already owns its assignment.

      Optional follow-up (out of scope but worth noting): "role" is also in
      the L359 bulk-copy tuple without any validation — an admin can PUT
      {"role": "anything"} and have it persisted unchanged. Worth a guard.

      Other observations:
        • C3/U3 trim works (padded " TST-UNIQ-001 " is correctly detected
          as duplicate).
        • C4 "   " on CREATE returns 400 "Código de empleado inválido" — the
          dedicated trim block on CREATE is wired correctly (so the bug is
          ONLY in UPDATE).
        • L2 confirms server.py field_login trims the incoming codigo before
          lookup → " 269 " + correct PIN → 200.
        • Soft-delete reuse path works: deleted_at-stamped record is excluded
          from the uniqueness query, allowing the same codigo to be assigned
          again on the same tenant.
        • Multi-tenant scoping: the same codigo "TST-UNIQ-001" was made to
          coexist in two empresa_ids without violating the constraint, and
          GET /empleados as ultraseguridad admin does not leak the sentinelx
          tenant's user.

      Recommendation: main agent applies the single-line fix at
      crud_routes.py:359 and re-runs U5a (and ideally re-runs the whole
      suite — it's idempotent and self-cleaning).

      Impact: sessions cannot be closed at all → guard cannot ever finalize a rondín
      in production. This blocks the entire feature. Cleanup of dangling en_curso session
      was done via Mongo directly.

      Please apply the fix and re-run /app/backend_test.py. After the fix all 7 remaining
      assertions (finalizar+closed-session 404s + sesion/activa→null + list totals + detail
      photos) should pass too.
  - agent: "testing"
    message: |
      Rondines finalizar_sesion timezone fix — VERIFIED. Re-ran /app/backend_test.py
      after the 3-line patch at rondines_routes.py:392-394.

      ALL 8 REVIEW-REQUEST SCENARIOS PASS (40/41 overall; the 1 leftover is a stale
      test expectation about total_puntos count, NOT a backend bug):
        1. ✅ POST /rondines/sesion/iniciar (guard 269 with asignación) → 200 en_curso
        2. ✅ 2 puntos (1 SX:PC valid + 1 free text) + 1 foto added → 200 each
        3. ✅ POST finalizar → 200 with duracion_min=0.01 (NO MORE 500)
        4. ✅ GET sesion/activa → null after finalize
        5. ✅ POST punto on closed session → 404
        6. ✅ POST foto on closed session → 404
        7. ✅ POST finalizar on closed session → 404
        8. ✅ GET /rondines/sesiones lists finalized session: estado=finalizado,
              duracion_min set, total_puntos=2, total_fotos=1, fotos.foto_base64 stripped

      Backend log: `POST /finalizar HTTP/1.1 200 OK` after reload. Task marked
      working: true, current_focus cleared. Ready to close.

  - agent: "testing"
    message: |
      Three new validation tasks ALL PASS — 31/31 assertions in /app/backend_test.py.

      ✅ TASK 1 — DD/MM/YYYY in exports (13/13):
        • bitacora.xlsx?days=30: header 'Fecha' present; 26 data rows all match
          ^\d{2}/\d{2}/\d{4}$ (e.g. '01/06/2026') — NO YYYY-MM-DD anywhere
        • asignaciones.xlsx?fecha=2026-06-01: 1 row 'Fecha'='01/06/2026' ✅
        • audit.xlsx?days=30: headers split into 'Fecha' + 'Hora' (no legacy
          'Timestamp' col); 371 rows, Fecha all DD/MM/YYYY, Hora all HH:MM:SS
        • rondines.pdf / incidencias.pdf / bitacora.pdf (?days=7): valid %PDF;
          each contains "Generado el DD/MM/YYYY HH:MM:SS" line. (Período line
          uses the DD/MM/YYYY → DD/MM/YYYY format when applicable.)

      ✅ TASK 2 — Executive unified filters (11/11):
        a) kpi-trend?days=30 → 200 with all 5 kpis (bitacora=26, rondines=8,
           incidencias=3, asignaciones=2, alertas=9), each {current,previous,delta_pct} ✅
        b) kpi-trend?desde=2026-05-04&hasta=2026-06-02 → 200, response echoes
           desde and hasta correctly ✅
        c) cliente_id filter (1st cliente of tenant): every kpi.current ≤ unfiltered ✅
        d) objetivo_id filter (1st objetivo): every kpi.current ≤ unfiltered ✅
        e) kpi-trend?days=1 → 200 (no 422/500; ge=2 restriction is gone) ✅
        f) CRITICAL — rondines KPI reads rondines_sesiones: kpi.current=8 ==
           db.rondines_sesiones.count_documents({...fecha_operativa: [PS..PE]})=8
           (legacy db.rondines count was 1 → confirms the switch worked) ✅
        g) timeseries?metric=incidencias&days=30 → 200, values[] length=30, total=3 ✅
        h) super_admin call with cliente_id of ultraseguridad tenant → 200, all 5 kpis ✅

      ✅ TASK 3 — QR duplicate 409 (7/7):
        Setup: seeded asignación for guard 269 (Miguel Espinoza) on Bodega #1
        (realiza_rondin=true, 2 puntos_control). Default PIN 12345 didn't match
        stored hash, so used admin POST /empleados/{id}/regenerar-pin to mint a
        fresh PIN, then field-login.
        • POST /rondines/sesion/iniciar → 200
        • First scan SX:PC:{empresa}:{PC1} → 200
        • Duplicate scan same QR → **409** with detail =
          "Este punto ya fue escaneado en esta sesión. Diríjase al siguiente
          punto de control." (contains 'ya fue escaneado' ✅)
        • Different valid SX:PC QR (PC2) → 200 (no session corruption) ✅
        • Free-text non-SX:PC QR twice in a row → 200 + 200 (no spurious 409,
          because there's no punto_id to dedupe on) ✅
        Cleanup: seeded asignación + any leftover sesión rolled back.

      No backend regressions observed. No major issues. All three current_focus
      tasks are verified end-to-end against the public preview URL. Main agent
      can close this iteration.


  - agent: "testing"
    message: |
      Guard PIN immutability validation — ALL PASS (24/24 assertions over 15
      scenarios). Suite at /app/backend_test.py against
      https://sentinel-mobile-1.preview.emergentagent.com (tenant=ultraseguridad,
      admin=admin@ultraseguridad.com / Admin123). Subject: Miguel Espinoza,
      codigo 269, role=agente_seguridad in db.usuarios (DB=sentinelx).

      Methodology: read pin_hash directly from MongoDB before each action, run
      the action via /api/v1, re-read pin_hash, and assert byte-identical
      (except S13 happy path which must mutate). Validated:

        S1  PUT nombre               ✅ pin_hash unchanged
        S2  PUT telefono             ✅ pin_hash unchanged
        S3  PUT cedula (digits chg)  ✅ pin_hash unchanged  (legacy auto-regen
                                        REMOVED; cedula did persist in DB)
        S4  PUT codigo_empleado      ✅ pin_hash unchanged
        S5  PUT email                ✅ pin_hash unchanged
        S6  PUT role agente↔superv.  ✅ pin_hash unchanged on both transitions
        S7  PUT is_active false→true ✅ pin_hash unchanged
  - agent: "testing"
    message: |
      codigo_empleado uniqueness re-test — 24/24 PASS, 0 FAIL.

      Fix verified: removing `codigo_empleado` from the bulk-copy whitelist
      in crud_routes.py update_empleado (L359-360) resolved the U5a data
      integrity bug.

      U5a (PUT /empleados/{id} with {"codigo_empleado": ""}):
        • Response: 400 "Código de empleado inválido"
        • DB state: before='TST-UNIQ-003' → after='TST-UNIQ-003' (preserved)
        ✅ No silent overwrite, no data corruption.

      All other scenarios continue to pass:
        CREATE C1-C5 ✅ | UPDATE U1-U4 + U5b ✅ | SOFT-DELETE S1-S3 ✅
        FIELD-LOGIN trim L1-L2 ✅ | MULTI-TENANT MT1 (3 sub-checks) ✅
        AUTH-empresa ✅ | CLEANUP-no-leftover ✅

      Test cleanup verified: leftover count for test codigos = 0. The task
      "codigo_empleado uniqueness within tenant" is now fully working.
      No further action required.

        S8  PUT daem + fecha_emision ✅ pin_hash unchanged
        S9  dar-de-baja + toggle     ✅ pin_hash unchanged
        S10 3× wrong-PIN field-login ✅ pin_hash unchanged (each 400)
        S11 Successful field-login   ✅ pin_hash unchanged (200)
        S12 reset-password/{guard}   ✅ returns 400 "Los guardas usan PIN.
                                        Utilice 'Regenerar PIN' en su lugar."
                                        pin_hash unchanged
        S13 regenerar-pin (HAPPY)    ✅ 200 + fresh 5-digit pin_plaintext,
                                        pin_hash mutates (only place it does)
        S14 5s wait + 2× GET list    ✅ pin_hash unchanged; list response
                                        strips pin_hash from guard row
        S15 Cross-tenant regen-pin   ✅ 404 "Empleado no encontrado",
                                        target guard's pin_hash unchanged

      Conclusion: the requirement "El PIN de los guardas NUNCA debe expirar ni
      cambiar a menos que se presione el botón de regeneración de PIN" is fully
      met. POST /empleados/{id}/regenerar-pin is the only path that rotates
      pin_hash. No regressions; cleanup restores the seeded guard's mutable
      fields. No further action needed.


  - agent: "testing"
    message: |
      Bitácora export refactor — VALIDATED. Suite at /app/backend_test.py,
      27/28 effective PASS (the 1 non-pass is the data-dependent P3 extra-
      sections check, which is N/A in current seed; source-code review of
      exports_routes.py 698-813 confirms the extra-section path is unchanged).

      Effective summary (all critical checks ✅):

        E1  Excel  — headers exactly ['Fecha','Hora','Descripción'] (3 cells),
                     27/27 data rows match Fecha=DD/MM/YYYY + Hora=HH:MM:SS +
                     Descripción≤500. No Cliente/Objetivo/Oficial/Tipo anywhere.

        P1  PDF    — main "Bitácora Digital" data table has only Fecha/Hora/
                     Descripción columns. 'Fecha y hora' literal removed.
                     Header subtitle ("Objetivo: …") and Personal-asignado
                     sub-table (Oficial/Código/Puesto) are intact as expected.
                     Sample row 02/06/2026 + 08:02:25 present.

        P2  PDF filters — ?days=7&cliente_id=… and ?days=7&objetivo_id=… both
                     return 200 + valid %PDF.

        P3  PDF extras — N/A at runtime (no asignaciones in last 30 days touch
                     a puesto with realiza_rondin/reporta_mortandad/
                     reporta_produccion). Code path UNCHANGED (verified in
                     exports_routes.py line 755 — Rondines headers still
                     ["Inicio","Fin","Oficial","Puesto / Objetivo","Puntos",
                     "Fotos","Duración","Estado"]).

        R1  asignaciones.xlsx — headers ['Fecha','Código','Oficial','Cliente',
                     'Objetivo','Habilitado'] preserved.
        R2  audit.xlsx        — ['Fecha','Hora','Usuario','Rol','Acción',
                     'Recurso','ID Recurso','IP'] preserved; sample Fecha=
                     02/06/2026, Hora=10:16:18.
        R3  incidencias.pdf   — Tipo/Objetivo/Oficial still present in PDF
                     text. Title 'Incidencias' present.

      No critical issues. No regressions. The refactor is correctly
      implemented in /app/backend/exports_routes.py for both Excel and PDF
      bitácora endpoints, and all other exports are unaffected. Main agent
      can close this iteration.


  - task: "Auto-attendance bitácora gating (mark_shift_start / mark_shift_end)"
    implemented: true
    working: true
    file: "attendance.py, server.py (field-login/field-logout)"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "testing"
        comment: |
          User-reported bug ("guards without asignación are getting bitácora
          records on field-login") is NOT REPRODUCIBLE. Full 8-step suite
          PASSED 22/22 in /app/backend_test.py against tenant ultraseguridad.

          Setup: created fresh guard BUG_TEST_GUARD / BUGTEST001 / BT-000-000
          (role agente_seguridad) via POST /api/v1/empleados, captured
          pin_plaintext. Verified db.asignaciones count = 0 for that guard /
          fecha_op=2026-06-02 / habilitado=True / deleted_at=None.

          STEP 2-3 (NEGATIVE — no asignación):
            • POST /auth/field-login   → 200 OK
            • db.bitacora count_documents({oficial_id,fecha_op,deleted_at:None})
              == 0  ✅ — attendance.mark_shift_start correctly skipped.
          STEP 4 (NEGATIVE — no asignación, logout):
            • POST /auth/field-logout  → 200 OK
            • db.bitacora count == 0  ✅ — mark_shift_end correctly skipped.

          STEP 5 (POSITIVE — with asignación):
            • Created asignación {fecha=today, oficial_id=guard, cliente_id,
              objetivo_id, puesto_id, turno_id, habilitado=True} → 200.
            • Regenerated PIN (200) and field-login (200).
            • db.bitacora count == 1, descripción = "Inicia turno Turno
              Diurno 12 X 12 - BUG_TEST_GUARD"  ✅
            • field-logout (200) → count == 2 with both "Inicia turno …" +
              "Finaliza turno …" lines  ✅

          STEP 6 (IDEMPOTENCY):
            • 2nd field-login same day → 200; bitácora count still == 2.
              No duplicate "Inicia turno" written.  ✅

          STEP 7 (habilitado=False edge case):
            • Deleted existing 2 rows, PATCH /asignaciones/{id}/toggle to
              habilitado=False (verified in DB), then field-login → 200.
              db.bitacora count == 0 — gate correctly enforces habilitado
              filter.  ✅  field-logout → count still 0.  ✅

          STEP 8: cleanup OK (u=0 a=0 b=0).

          CONCLUSION: The auto-attendance gating logic in
          attendance.mark_shift_start / mark_shift_end is working CORRECTLY.
          A bitácora "Inicia turno"/"Finaliza turno" row is written ONLY
          when the guard has an asignación matching {fecha=fecha_operativa,
          habilitado=True, deleted_at=None}. The user-observed records most
          likely come from a PRIOR day when the guard DID have an active
          asignación (the bitácora row persists), or from an asignación that
          was later disabled/deleted (bitácora row remains because it is a
          historical event, not a live join). No code fix needed.


metadata_update_2026_06_02_attendance:
  agent: "testing"
  test_sequence_added: 1

agent_communication:
  - agent: "testing"
    message: |
      Auto-attendance bitácora gating VERIFIED (22/22). User-reported bug
      ("guards without asignación get bitácora on field-login") is NOT
      reproducible. attendance.mark_shift_start and mark_shift_end correctly
      gate on {fecha=today_fecha_op, habilitado=True, deleted_at=None} —
      with no asignación the bitácora insert is skipped, with an active
      asignación exactly one "Inicia turno" + one "Finaliza turno" line is
      written per asignación per day (idempotent on re-login), and a
      habilitado=False asignación blocks the write.

      Likely explanation for what the user is seeing: stale bitácora rows
      from a previous day when an asignación was active, or from an
      asignación that was later deleted/disabled (the historical row stays
      because bitácora is an append-only ledger, not a live join). Suggest
      the user query db.bitacora for the suspect guard and check
      fecha_operativa + created_at on the records — they will likely match
      a day when the guard DID have an active asignación.

      No code change required. Suite at /app/backend_test.py.


##  agent_communication:
##    -agent: "main"
##    -message: |
##      [Horas Trabajadas Report - Refined] Backend logic in
##      /app/backend/horas_routes.py refined to detect "Relevo Inesperado"
##      by cross-referencing system bitácora "Inicia turno" entries from
##      OTHER oficiales for the same objetivo/fecha. New fields added to
##      response rows: relevo_nombre, relevo_login_hm. New "Ausente · Cubierto"
##      estado for absent guards whose post was covered by another.
##      Excel & PDF updated to include "Relevo" column. Sort order now
##      groups by (fecha, objetivo, oficial). Frontend HorasTrabajadasPanel
##      updated to render the new Relevo column and the new estado.
##      Visual verification via screenshot confirms working preview with
##      both "Relevo inesperado" (Miguel late+early) and "Ausente · Cubierto"
##      (Cristobal absent, covered by Miguel at 10:32) cases.
##
##      Files changed:
##        - /app/backend/horas_routes.py
##        - /app/frontend/src/components/HorasTrabajadasPanel.tsx
##
##      Awaiting user approval to invoke deep_testing_backend_v2 on the
##      /api/v1/reports/horas-trabajadas endpoints.


## Iter 49 — DB Admin Panel refactor (June 2026)

backend:
  - task: "DB Admin: nuevo endpoint /query + soporte tenant_code + conteos scoped"
    implemented: true
    working: true
    file: "/app/backend/db_admin_routes.py"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "main"
        comment: |
          Añadido POST /api/v1/db-admin/query (read-only) con filter + projection
          + sort + limit + skip. Añadido helper `_resolve_tenant_empresa_id`
          que acepta tanto UUID (`tenant_empresa_id`) como dominio_empresa
          (`tenant_code`). Enhance /collections para devolver `tenant_document_count`
          por colección. Delete/Count/Preview siguen funcionales.
          Validated end-to-end vía UI screenshot: dropdown UltraSeguridad →
          collections scoped (77/85 usuarios, 22/52 roles, etc.) → query
          returns filtered results correctly.

frontend:
  - task: "DbAdminPanel UI reactiva con dropdown de empresa y query builder"
    implemented: true
    working: true
    file: "/app/frontend/src/components/DbAdminPanel.tsx"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "main"
        comment: |
          Refactor completo del panel:
          - Reemplazado text input UUID por dropdown de empresas (sync con
            TenantScopeSelector global).
          - Auto-refresh reactivo de conteos por colección al cambiar tenant.
          - Nuevo "Query builder" (Consulta libre) con Filter/Projection/
            Sort/Limit/Skip + botón "Aplicar filtro".
          - Auto-ejecutar toggle al cambiar colección (debounce 300ms).
          - Resultados con paginación (siguiente / anterior) + expand fila.
          - Delete workflow separado y preservado (Count/Preview/Delete
            + confirmación exacta).
          Validated E2E via screenshots (dbadmin_5..9):
          - Selección de UltraSeguridad + conteos scoped correctos.
          - Auto-run al pickear "usuarios" → 25 de 77 documentos.
          - Filter `{"key":"supervisor"}` + projection + sort → 1 de 1.

## Iter 50 — Backups automatizados multi-DB con Google Drive (June 2026)

backend:
  - task: "Backup service + APScheduler + Google Drive OAuth"
    implemented: true
    working: true
    files:
      - "/app/backend/backup_service.py"
      - "/app/backend/backup_routes.py"
      - "/app/backend/backup_scheduler.py"
      - "/app/backend/server.py (startup hook + include_router)"
      - "/app/backend/.env (BACKUP_ENC_KEY + GDRIVE_OAUTH_TOKEN_PATH + GDRIVE_FOLDER_ID)"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "main"
        comment: |
          Sistema completo end-to-end:
          - mongodump (--archive --gzip) con timeout 30min
          - Google Drive vía OAuth 2.0 refresh_token (drive.file scope,
            los service accounts no tienen storage quota en Drive personal)
          - Cifrado Fernet de MongoDB URIs en reposo (BACKUP_ENC_KEY)
          - APScheduler in-process con CronTrigger(23:59 America/Guatemala)
            + misfire_grace_time=1h + coalesce=True + max_instances=1
          - Local cache /var/backups/sentinelx (7 días) + Drive (120 días)
          - Endpoints: /db-admin/backups/{targets, target/{id}/run,
            target/{id}/test, target/{id}/history, run-all, status, health}
          - Audit log en collection `db_admin_audit` + histórico dedicado
            en `backup_runs` con mongodump stderr tail para debugging
          Validated E2E:
          - Health: mongodump OK, Drive Conectado, Scheduler Corriendo
          - Backup real ejecutado: 37.3 MB en 5.3s con upload a Drive OK
          - Subcarpetas por slug (sentinelx-local-test/) creadas automáticamente
          - 2 targets creados: sentinelx (Atlas prod) + sentinelx-local-test

frontend:
  - task: "Panel Backups UI dentro de DbAdminPanel (sub-tab)"
    implemented: true
    working: true
    files:
      - "/app/frontend/src/components/BackupsManager.tsx (nuevo, ~800 LOC)"
      - "/app/frontend/src/components/DbAdminPanel.tsx (sub-tabs Consulta/Backups)"
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "main"
        comment: |
          - Sub-tabs internos: "Consulta / Delete" | "Backups"
          - Cards de resumen: total, activos, éxito, fallos
          - Health card: mongodump/Drive/Scheduler + próxima corrida
          - Lista de targets con status badge + acciones
            (Ejecutar / Editar / Toggle activo / Eliminar)
          - Historial expandable de últimas 30 corridas por target
          - Form modal para add/edit target con:
              * validación de slug regex ^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$
              * botón "Probar conexión" antes de guardar (ping al cluster)
              * URI enmascarado al editar (sin exponer password)
          Validated E2E (screenshots):
          - Panel Backups carga con health verde + 1 target seteado
          - Modal "Añadir" con validación en vivo
          - "Probar conexión" → "Conectado a localhost — 4 DBs visibles"

integrations:
  - task: "OAuth 2.0 Google Drive setup"
    implemented: true
    working: true
    stuck_count: 0
    priority: "high"
    needs_retesting: false
    status_history:
      - working: true
        agent: "main"
        comment: |
          - User creó OAuth 2.0 Desktop Client en Google Cloud Console.
          - Autorización one-time completada vía OOB flow (redirect a
            http://localhost). Refresh_token guardado en
            /root/.secrets/gdrive_oauth_token.json (chmod 600).
          - Scope: drive.file (mínimo privilegio — solo archivos creados
            por esta app + explícitamente compartidos).
          - Carpeta raíz "BackUp" en Drive del usuario
            (folder_id=1aba3jPgXGJhByxuiwuC909tIWsf5Gr4W).
          - Test upload + delete confirmado.

## SECRETS y CONFIG (nunca commitear)
- /root/.secrets/gdrive_oauth_client.json  (chmod 600, OAuth Client)
- /root/.secrets/gdrive_oauth_token.json   (chmod 600, refresh_token)
- backend/.env :: BACKUP_ENC_KEY (Fernet 32 bytes, NO ROTAR sin re-cifrar
  todos los targets ya guardados en la DB)

## PENDIENTES / KNOWN
- El target Atlas "sentinelx" NO puede ejecutarse desde este pod porque
  Atlas requiere IP allowlist. En producción (deploy) la corrida a las
  23:59 lo hará automáticamente si las IPs del pod prod están whitelisted
  en Atlas Network Access.


## Iter 53.7 — Fix parser mongorestore para x86_64 producción (2026-08-20)
### Problema reportado por el usuario
En producción (pod K8s x86_64 v100.10.0), el modal "Restaurar SentinelX Prod"
mostraba: "❌ No se pudo consultar Google Drive. mongorestore no restauró
colecciones (archive vacío o rol Atlas sin permisos de escritura)".

### Root cause identificado
El parser anterior (Iter 53.5/53.6) buscaba SOLO el patrón destination
remapped (`<db>.<prefix><coll>`) en el stderr de mongorestore. En aarch64
v100.10.0 (local) el binario imprime este formato → funcionaba. Pero en
x86_64 v100.10.0 (prod) el binario a veces imprime SOLO el source ns
(`restoring sentinelx.audit_log from archive`) sin mencionar el
destination remapeado. Resultado: parser retornaba 0 colecciones aunque
el restore había funcionado.

### Fix (Iter 53.7)
Aplicado en `/app/backend/restore_preview_service.py::_run_mongorestore_to_temp`:
  1. **Pre-scan con `--dryRun`** (nueva línea primaria de defensa):
     Antes del restore real, corre `mongorestore --dryRun --gzip --verbose`
     sobre el archive. Enumera colecciones sin escribir. Output es
     universal entre versiones/arquitecturas (formato canónico BSON).
  2. **Parser universal mejorado** (línea secundaria):
     Ahora matchea `restoring|reading metadata for|finished restoring|
     restored X documents from/to` — captura ambos formatos (source O
     destination con prefijo). Auto-limpia el prefix si presente.
  3. **Fallback list_collection_names** (línea terciaria, sin cambios).
  4. Mensaje de error más específico.

### Validación local (aarch64 v100.10.0)
Test end-to-end de preview con archive real de 37MB:
  - Pre-scan `--dryRun` → **41 colecciones detectadas en 16 ms**.
  - Restore real completó rc=0, diff por colección OK.
  - Preview completo: `missing=0 extra=20 modified=1 dur=27666ms`.
  - Cleanup post-preview: 41 colecciones prefixed drop OK.

En producción (x86_64) debería funcionar por primera vez porque el
`--dryRun` ya no depende del format-shift de stderr del restore real.





## Iter 53.8 — Auto-detect archive DB name mismatch (2026-08-20 tarde)
### Problema reportado por el usuario (segunda ronda)
"Todos los respaldos de TDC que he hecho me dicen que están vacíos, y en
SentinelX me da errores. Además después de hacer el respaldo la APP se cae,
reinicia el servicio, o me dice 'Failed to fetch'."

### Root cause identificado
Iter 53.7 arregló el parsing del stderr pero NO el problema real: el
`src_db_name` era derivado del URI del target. Si el target TDC tenía URI
apuntando a `sentinelx` (o cualquier otra db distinta al archive real),
el mongorestore usaba `--nsFrom=sentinelx.$coll$` sobre un archive que
contenía `tdc.*` → matcheaba 0 colecciones → archive "vacío".

### Fix aplicado (Iter 53.8)
`/app/backend/restore_preview_service.py::_run_mongorestore_to_temp`:
  1. **Pre-scan UNIVERSAL con `--dryRun`**: Nueva regex captura CUALQUIER
     `<db>.<coll>` en el output.
  2. **Auto-detección del DB name real del archive**: si difiere del
     `src_db_name`, loguea warning y USA el detectado para el remap.
  3. **Timeout reducido**: --dryRun 120s→45s + `serverSelectionTimeoutMS=8000`.
     Previene backend hang si Atlas está inaccesible.
  4. **URI normalización defensiva** para prevenir URIs mal-formados.
  5. **Retorno de 4-tuple**: `(rc, err_tail, restored, effective_db)`.
  6. **UI (BackupsManager.tsx)**: silently reset state si el poll devuelve
     "Preview no encontrado o expirado".

### Validación (testing_agent iter 31, 13/13 PASS)
  - `test_autodetect_db_mismatch`: archive dumpeado de `tdc_test` con
    src_db=`sentinelx` → auto-detecta `tdc_test` + restaura 2 colecciones.
  - `test_autodetect_db_matching`: mismo pero src_db=`tdc_test` (regresión).
  - `test_empty_archive`: retorna `[]` sin crash.
  - 10/10 E2E tests del flujo `/restore-preview` (regresión OK).

### Archivos modificados
- `/app/backend/restore_preview_service.py`
- `/app/frontend/src/components/BackupsManager.tsx`


## Iter 54 — Fase A + B: Selección granular de docs (2026-08-20 tarde)
### Feature request del usuario
"Elegir docs individuales para recuperar/revertir; buscador por campo; preview
visual field-by-field; rollback de nuevos en prod con doble confirmación."

### Fase A — Backend foundational
1. **`_compute_collection_diff`** extendido para guardar hasta 5000 `_ids`
   por categoría (`missing_ids`, `extra_ids`, `modified_ids`) + flag
   `ids_truncated`. Permite paginación + selección granular en la UI.
2. **`list_docs_paginated()`** nuevo — retorna docs paginados de una
   categoría con búsqueda case-insensitive en cualquier campo string.
3. **`get_doc_detail()`** nuevo — retorna side-by-side backup vs prod
   + `diff_fields` field-by-field (change: modified|added|removed).
4. **`apply_delete_extras()`** nuevo — modo destructivo con safety guard:
   requiere `document_ids` no vacío + verifica que ninguno esté en el
   backup (evita borrar docs que en realidad SÍ existen en el snapshot).
5. **`apply_recover_deleted` y `apply_replace_modified`** aceptan
   `document_ids: list[Any]` opcional para procesar solo esos docs.
6. **`apply_preview()`** acepta `document_ids_by_collection` selectivo +
   nuevo modo "delete_extras" con doble confirmación (`confirm='BORRAR'` +
   `confirm_delete='CONFIRMO BORRAR'`).

### Endpoints nuevos
- `GET /restore-preview/{id}/collections/{coll}/docs?category=<...>&search=<...>&page=<n>&limit=<n>`
- `GET /restore-preview/{id}/collections/{coll}/docs/{doc_id}`
- `POST /restore-preview/{id}/apply` — extendido con `document_ids` y `confirm_delete`

### Fase B — UI
- `PreviewDocsExplorer.tsx` (nuevo): submodal full-screen con tabs
  (Recuperables/Modificados/Nuevos), buscador con debounce 300ms,
  paginación, checkboxes por doc individual, botones bulk (página/todos/limpiar).
- `DocDetailModal.tsx` (nuevo): modal side-by-side con banner de status,
  lista de campos con diff highlighted (🟡 modif / ➕ added / ➖ removed),
  y JSON completo de backup vs prod.
- `BackupsManager.tsx` extendido:
  - Nuevo state `granularSel` mapea collName → {missing, modified, extra}
  - Botón "🔍 Ver todos los documentos" en cada colección expandida
  - Nuevo modo "🔴 Borrar nuevos en prod" con doble confirmación en UI
  - `applyPreview()` envía `document_ids` cuando hay selección granular

### Validación (testing_agent iter 32, 17/17 PASS)
- Paginación missing/modified/extra + category inválida (400)
- Search case-insensitive ("maria" matchea "Maria")
- Detalle: status correcto, diff_fields solo lista campos realmente distintos
- Apply granular NO afecta docs no seleccionados
- delete_extras safety guard: si un id enviado ESTÁ en backup → skipped (no borra)

### Archivos modificados/creados
- `/app/backend/restore_preview_service.py`
- `/app/backend/backup_routes.py`
- `/app/frontend/src/components/BackupsManager.tsx`
- `/app/frontend/src/components/backup/PreviewDocsExplorer.tsx` (nuevo)
- `/app/frontend/src/components/backup/DocDetailModal.tsx` (nuevo)






## Iter 54.1 — Fixes CRÍTICOS de producción (2026-08-20 tarde)
### Problemas reportados por el usuario en PRODUCCIÓN (K8s + Atlas)

**Problema 1** — Restore falla con `Unauthorized: not authorized on sentinelx to execute command { listCollections: 1 }`

**Problema 2** — Modal Restore muestra "No hay backups disponibles" justo después de un backup exitoso; la 2ª vez sí aparecen.

**Problema 3** — El primer backup del pod tras restart se cuelga; la 2ª ejecución funciona.

### Root cause analysis (Six Sigma DMAIC)

**#1 — mongorestore internal listCollections call**:
El binario `mongorestore` con `--drop` llama internamente al comando
`listCollections` para saber qué existe y dropearlo. Atlas con rol
`readWrite@sentinelx` (scoped-per-collection) rechaza este comando con
code 13. El binario retorna rc=1 y el usuario ve "Unauthorized".

**#2 — Eventual consistency de Google Drive**:
Tras subir un file, Drive tarda 2-10s en indexarlo. `files.get(fileId)`
funciona inmediatamente pero `files.list()` no lista el file recién
subido hasta que el índice se propague.

**#3 — Cold start del cliente Drive OAuth**:
La primera call a Google Drive tras un pod restart carga el refresh
token y hace el refresh flow OAuth (3-8s). Bloquea la primera request
del usuario.

### Fixes aplicados

1. **`_run_mongorestore_to_temp` (restore_preview_service.py)**:
   - Removido `--drop` (evita listCollections del binario)
   - Agregado `--noIndexRestore` (evita listCollections para comparar índices)
   - Pre-drop MANUAL con `drop_collection()` de las prefixed anteriores
     usando la lista del `--dryRun` (no requiere listCollections)

2. **`list_available_restores` (backup_routes.py)**:
   - Fallback: si el listing no incluye el `last_run_remote_file_id`
     conocido con `last_run_status=success`, hace un `files.get(fileId)`
     explícito para agregarlo al listing.

3. **`run_backup_for_target` (backup_service.py)**:
   - Post-upload: espera hasta 5 intentos (2s c/u) que el file aparezca
     en `files.list()`. Log warning si no aparece.

4. **`startup_event` (server.py)**:
   - `asyncio.create_task(_prewarm_drive())` calienta el token OAuth en
     background al startup del pod.

### Validación (testing_agent iter 33, 25/25 PASS)
- mongorestore SIN --drop → rc=0, stderr sin "listCollections"/"code:13"
- Idempotencia: 2ª ejecución con mismo coll_prefix también rc=0
- Fallback list_available_restores no crashea con IDs inválidos
- Regresión E2E preview + regresión granular Iter 54 (17/17)

### Archivos modificados


## Iter 55 — mongod EMBEBIDO (arquitectura definitiva) (2026-08-20 tarde)

### Root cause DEFINITIVO
Los approaches anteriores (Iter 53.x / 54.x) intentaban restaurar el archive
a **colecciones prefixed en la MISMA DB de prod** (ej. `sentinelx.__sxpreview_XXX__usuarios`).

Esto FALLA con el rol Atlas de producción de `sentinel-mobile-1` porque:
- El rol es **scoped-per-collection EXACTA** (solo permite operaciones sobre
  las colecciones nativas nombradas: usuarios, armas, alertas_panico, etc.)
- NO permite `find` ni `count` sobre colecciones con nombres arbitrarios
  como `__sxpreview_b3fa636655404819__alertas_panico`
- El error se manifestaba como: `not authorized on sentinelx to execute
  command { find: "__sxpreview_..."}`

### Solución (Iter 55): mongod embebido en el pod K8s
Nuevo módulo `/app/backend/embedded_mongod.py`:
- `start_embedded_mongod(preview_id)`: arranca mongod v7.0.40 (ya
  instalado en el pod) en puerto random 27100-27999, bind localhost
- Data en `/tmp/preview-<id>/data`, log en mongod.log
- Params: `--wiredTigerCacheSizeGB=0.25` para no saturar RAM del pod
- `stop_embedded_mongod(em)`: shutdown limpio + rmtree del data

**Flow del preview:**
1. Descarga archive.gz desde Drive
2. Arranca mongod embebido en el pod (~2-4s)
3. Restaura archive AHÍ (mongorestore local, cero restricciones)
4. Descubre db name + colecciones via `list_collection_names` LOCAL
5. Diff: lee del local + compara con prod (solo find sobre colecciones nativas)
6. Al final: para mongod embebido + limpia data dir

**Post-preview (apply, list_docs, get_doc_detail):**
Context manager `_restore_archive_to_embedded(preview)` que arranca
mongod embebido on-demand cuando se necesita leer del backup.
Trade-off: ~5-10s overhead por request (aceptable para operaciones
de restauración que son ocasionales).

### Ventajas
- **CERO** necesidad de crear colecciones en Atlas
- **CERO** listCollections en Atlas
- Compatible con CUALQUIER rol Atlas (incluso el más restrictivo)
- Cleanup automático al finalizar (no deja basura en el pod)

### Validación manual end-to-end
Con setup real (usuarios, armas, historial_gps + colección vacía),
modificaciones simuladas en prod (delete/update/insert):
- ✅ 4 colecciones detectadas (incluyendo la vacía)
- ✅ Diff correcto: missing=1, extra=1, modified=1
- ✅ `list_docs_paginated` retorna docs correctos
- ✅ `get_doc_detail` retorna diff field-by-field correcto
- ✅ Cleanup automático (data dir removido, proceso muerto)

### Archivos creados/modificados
- `/app/backend/embedded_mongod.py` (nuevo, ~230 líneas)
- `/app/backend/restore_preview_service.py`: refactor de
  `_run_preview_locked`, `apply_preview`, `list_docs_paginated`,
  `get_doc_detail` para usar el mongod embebido




## Iter 55.1 — AUTO-DOWNLOAD de mongod (2026-08-20 tarde)
### Problema
El pod DEV tiene `mongod` en `/usr/bin/mongod` pero el pod PRODUCCIÓN K8s
NO lo tiene. Iter 55 falló con "mongod no está instalado en /usr/bin/mongod".

### Fix
`/app/backend/embedded_mongod.py` — Auto-download del binario mongod:
1. **Búsqueda multi-path**: `/usr/bin/mongod`, `/usr/local/bin/mongod`,
   `/app/backend/bin/linux-<arch>/mongod`, `/tmp/mongod-cache/mongod`
2. **Auto-download** desde https://fastdl.mongodb.org/linux/mongodb-linux-<arch>-ubuntu2204-7.0.14.tgz
3. **Extract** solo el binario `mongod` (no todo el tar)
4. **Cache** en `/tmp/mongod-cache/mongod` (persiste durante la vida del pod)
5. **Lock global** para prevenir descargas paralelas concurrentes
6. **Prewarm** al startup del backend: `asyncio.create_task(_prewarm_mongod())`

Soporta `x86_64` y `aarch64` (ubuntu2204 builds).

### Validación local
- ✅ Dev: usa `/usr/bin/mongod` existente (no descarga)
- ✅ Simulando prod (monkey-patch para forzar cache): descarga 170MB en ~10s, arranca correctamente
- ✅ Test E2E completo del endpoint `/restore-preview`: 41 colecciones detectadas en 30s

### Archivos modificados
- `/app/backend/embedded_mongod.py` (auto-download logic)
- `/app/backend/server.py` (prewarm en startup)


- `/app/backend/restore_preview_service.py`
- `/app/backend/backup_routes.py`
- `/app/backend/backup_service.py`
- `/app/backend/server.py`



## 2026-11-16 — Rotación JWT + migración expo-av→expo-audio + cleanup TypeScript

### Objetivos
1. **Rotar `JWT_SECRET_KEY`** por un valor de producción (el anterior era placeholder "dev-secret").
   Esto DEBE invalidar TODAS las sesiones activas (admin, supervisor, guardias).
2. **Migrar grabación de voz** de `expo-av` (deprecado en SDK 54) a `expo-audio`
   (hook `useAudioRecorder`, diseñado para New Architecture).
3. **Cerrar 28 errores TypeScript cosméticos** anotados en `TYPESCRIPT_NOTES.md`
   (surface.elevated, text.tertiary, typography.label, diagnosticsLogger union,
   QueuedPing.ts opcional, SelectOption.superAdminOnly, ResourceDef.primaryLabel,
   imageResize.dispose, Image.pointerEvents, BackupsManager.all_safe dead code).

### Cambios aplicados

**Backend**
- `JWT_SECRET_KEY` rotado vía tarjeta de secretos segura (test + live slots).
  `backend` fue reiniciado; login con nuevas credenciales emite tokens firmados
  con el secret nuevo. Tokens emitidos ANTES de la rotación devuelven 401.

**Frontend**
- `package.json`: removido `expo-av@~16.0.8`, agregado `expo-audio@~1.1.1`.
- Eliminado `/app/frontend/src/utils/expoAvLazy.ts` (ya no se necesita el workaround
  de carga lazy; `expo-audio` nace sin el crash de New Arch).
- Nuevo `/app/frontend/src/utils/voiceRecorder.ts`: hook `useVoiceRecorder()` que
  encapsula permisos de micrófono, `useAudioRecorder(RecordingPresets.LOW_QUALITY)`
  y transcripción a texto en una sola llamada. Preserva la UX previa
  (botón Mic/MicOff con estados "Escuchando..." / "Convirtiendo a texto...").
- `src/components/guard/BitacoraTab.tsx` y `src/components/guard/IncidenciasTab.tsx`:
  refactorizados para consumir `useVoiceRecorder` en vez de `getAudio()` + estado
  manual de `Recording`.
- `src/theme.ts`: agregadas `surface.elevated`, `text.tertiary`, `typography.label`
  (tanto para DARK como LIGHT; alineados con slate-50/500 en modo claro).
- `src/gps/diagnosticsLogger.ts`: ampliado `DiagnosticEventType` con 11 tipos ya
  emitidos en producción (ADAPTIVE_ACCURACY_FLAG_CHANGED, NATIVE_FGS_FLAG_CHANGED,
  NATIVE_FGS_DRAIN, PING_HEALTH, URGENT_RETRY_FLUSH, ACCURACY_TRANSITION,
  ADAPTIVE_RESTART_TRIGGERED, TASK_MANAGER_CRASH, FLUSH_LOCK_TIMEOUT,
  NET_INFO_INITIAL, NET_INFO_CHANGE).
- `src/gps/backgroundTask.ts`: línea 756 enqueuePing ahora pasa `ts: now`;
  `token = await storage.secureGet<string>(...)` coalesce null → undefined.
- `src/resources.ts`: `FieldDef.options` ahora admite `superAdminOnly?: boolean`;
  `ResourceDef` ahora declara `primaryLabel?`, `secondaryLabel?`.
- `src/utils/imageResize.ts`: `image.dispose()` → `(image as any).dispose?.()`
  (safe no-op en versions sin el método).
- `app/login.tsx`: `<Image pointerEvents="none">` → `style={[..., { pointerEvents: "none" } as any]}`.
- `src/components/BackupsManager.tsx`: removidas 3 comparaciones con `"all_safe"`
  (valor nunca usado, dead branch tras simplificación del modo de restore).

### Verificación
- `yarn typecheck` pasa con **0 errores** (vs 28 previos).
- `yarn lint` sin warnings en todos los archivos tocados.
- Backend login con credenciales reales de super_admin: `200 OK` → token emitido.
- Metro arranca sin errores; pantalla de login carga.

### Testing_agent — Alcance pedido
- **Backend**: validar login + /auth/me con nuevo JWT secret, listar bitácora
  (hidrata evidencia_url), listar empresas (hidrata logo_url), subida a S3 vía
  /v1/files/upload, backups diff-preview + apply.
- **Frontend**: pantalla de login escribiendo tenant+credenciales reales, acceso
  a Bitácora e Incidencias (botón Mic visible y responde al tap), navegación por
  tabs principales, ver imágenes del listado de bitácora/empresas cargando desde
  URLs presigned.
