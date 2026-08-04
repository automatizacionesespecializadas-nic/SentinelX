# TypeScript — Baseline y Gate de Deployment

Última auditoría: **2026-08-04** (post-fix crash Xiaomi APK 190)

## Gate obligatorio antes de generar un build EAS

```bash
cd frontend && yarn typecheck
```

- Debe pasar con **28 errores o menos**.
- **NUNCA hacer merge/build si aparece un error TS2xxx nuevo en un archivo del boot chain** (`src/api/*`, `src/context/*`, `src/gps/backgroundTask.ts`, `app/_layout.tsx`, `app/index.tsx`, `app/login.tsx`, `app/dashboard.tsx`, `src/components/GuardScreen.tsx`).
- Todo error nuevo en esa lista puede convertirse en `TypeError: undefined is not a function` durante bootstrap en dispositivos reales (crash Xiaomi Aug/2026).

## Errores tolerados (Categoría 2 — cosméticos, no runtime-fatales)

Los 28 errores actuales son todos de type-safety estricta. Ninguno crashea la app en runtime, pero deben ir cerrándose progresivamente al tocar cada archivo.

| Archivo | Errores | Tipo | Fix real (cuando se toque) |
|---|---|---|---|
| `src/gps/backgroundTask.ts` | 13 | `logEvent("STRING_LITERAL")` con `DiagnosticEventType` union incompleta | Ampliar el union en `diagnosticsLogger.ts` con: `ADAPTIVE_ACCURACY_FLAG_CHANGED`, `NATIVE_FGS_FLAG_CHANGED`, `NATIVE_FGS_DRAIN`, `PING_HEALTH`, `URGENT_RETRY_FLUSH`, `ACCURACY_TRANSITION`, `ADAPTIVE_RESTART_TRIGGERED`, `TASK_MANAGER_CRASH`, `NET_INFO_INITIAL`, `NET_INFO_CHANGE`, `FGS_ZOMBIE_RESET`. Y ajustar tipo de `QueuedPing.ts` (falta) |
| `src/components/HistorialGpsPanel.tsx` | 5 | `colors.surface.elevated`, `typography.label` — propiedades ausentes en tipos | Agregar `elevated: string` a `SurfaceColors` y `label: TextStyle` a `Typography` en `src/theme.ts` |
| `src/components/PermisosPanel.tsx` | 2 | `colors.text.tertiary` no existe en tipo | Agregar `tertiary: string` a `TextColors` en `src/theme.ts` |
| `src/components/RondinSesionDetalle.tsx` | 2 | `colors.surface.elevated` | Idem HistorialGpsPanel |
| `src/resources.ts` | 2 | Propiedades extra en literal (`superAdminOnly`, `primaryLabel`) | Ampliar interface `ResourceDef` y `SelectOption` |
| `src/utils/imageResize.ts` | 1 | Widening type | Ajustar firma |
| `src/components/GuardScreen.tsx` | 1 | `.message` on `{}` catch block | Type-narrow con `e instanceof Error` |
| `src/components/CrudPanel.tsx` | 1 | Overload de renderer con FieldType | Ampliar renderer switch |
| `app/login.tsx` | 1 | Overload `<Image>` | Ajustar prop `source` |

## Categoría 1 — Runtime-fatales (histórico Aug 2026)

Estos ya se cerraron. Nunca deben reaparecer:

- ✅ `client.ts:1` — prefijo `client.ts ` corrupto antes de docblock (ReferenceError bootstrap).
- ✅ `backgroundTask.ts:146` — `bgConfig` sin `export`.
- ✅ `GuardScreen.tsx:108, 161` — `Location.hasBackgroundPermissionsAsync` inexistente en expo-location 19.x.
- ✅ `GuardScreen.tsx:114` — `Device.model` (renombrado a `Device.modelName`).
- ✅ `AuthContext.tsx:68, 108, 146` — `storage.getItem` con 1 arg (requiere 2).
- ✅ `client.ts:411` — `encodeURIComponent(null)` producía token=null en URL.
- ✅ `HistorialGpsPanel.tsx:656-658` — comparaciones dead-code con `defaultMode` narrowed.
- ✅ `resources.ts:196` + `CrudPanel.tsx:1181` — `FieldType` no incluía `"time"`.
