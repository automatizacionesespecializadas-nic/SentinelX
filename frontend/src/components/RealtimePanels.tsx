/**
 * Sentinel X — Real-time admin panels (Fase 5).
 * - GpsMapPanel: live officer positions.
 * - PanicAlertsPanel: list of active alerts with atender/cerrar actions.
 */
import React, { useCallback, useEffect, useRef, useState, useMemo } from "react";
import {
 View,
 Text,
 StyleSheet,
 ScrollView,
 TouchableOpacity,
 Platform,
 ActivityIndicator,
 Alert,
 useWindowDimensions,
 FlatList,
} from "react-native";
import { Siren, MapPin, RefreshCw, CheckCircle2, XCircle, 
ChevronLeft, ChevronRight } from "lucide-react-native";
import { api } from "@/src/api/client";
import { useAuth } from "@/src/context/AuthContext";
import { formatDateTime, formatTime } from "@/src/utils/datetime";
import { colors, spacing, radius, typography } from "@/src/theme";
import { createThemedStyles } from "@/src/utils/themedStyles";

const isWeb = Platform.OS === "web";

// ============== GPS Map Panel ==============
export function GpsMapPanel() {
 const { empresa } = useAuth();
 const tz = empresa?.timezone || null;
 const [items, setItems] = useState<any[]>([]);
 const [loading, setLoading] = useState(true);
 const [autoRefresh, setAutoRefresh] = useState(true);
 const [currentPage, setCurrentPage] = useState(0);
 const ITEMS_PER_PAGE = 15; // 3 columnas × 5 filas
 
 const iframeRef = useRef<any>(null);
 const lastHtmlRef = useRef<string>("");
 const updateCounterRef = useRef(0);

 const load = useCallback(async () => {
   try {
     const r = await api.gpsActive(10);
     if (r.ok) {
       setItems(r.data);
       updateCounterRef.current += 1;
     }
   } catch (error) {
     console.error("[GPS Panel] Error loading active guards:", error);
   } finally {
     setLoading(false);
   }
 }, []);

 useEffect(() => {
   load();
   if (!autoRefresh) return;
   const id = setInterval(load, 15_000);
   return () => clearInterval(id);
 }, [load, autoRefresh]);

 const activeItems = useMemo(() => {
   return items.filter((it) => {
     if (!it.timestamp) return false;
     return Date.now() - Date.parse(it.timestamp) < 5 * 60 * 1000;
   });
 }, [items]);

 const totalPages = Math.ceil(activeItems.length / ITEMS_PER_PAGE);
 const paginatedItems = useMemo(() => {
   const start = currentPage * ITEMS_PER_PAGE;
   const end = start + ITEMS_PER_PAGE;
   return activeItems.slice(start, end);
 }, [activeItems, currentPage]);

 const activeCount = activeItems.length;

 const { width: winW } = useWindowDimensions();
 const cols = 3;
 const GRID_GAP = 12;
 const GRID_PAD = 16;
 const totalGap = GRID_GAP * (cols - 1);
 const SCROLLBAR_W = isWeb ? 17 : 0;
 const usableW = Math.min(winW, 1600) - GRID_PAD * 2 - totalGap - SCROLLBAR_W;
 const cardWidth = Math.max(140, usableW / cols);

 return (
   <View style={styles.container} testID="gps-map-panel">
     <View style={styles.toolbar}>
       <MapPin size={18} color={colors.tactical.telemetry} />
       <Text style={styles.title}>Mapa GPS · {activeCount} activos (últ. 5 min)</Text>
       <View style={{ flex: 1 }} />
       <TouchableOpacity onPress={() => setAutoRefresh((v) => !v)} style={styles.smallBtn}>
         <Text style={{ color: autoRefresh ? colors.tactical.safe : colors.text.muted, fontSize: 12 }}>
           {autoRefresh ? "● Auto 15s" : "○ Manual"}
         </Text>
       </TouchableOpacity>
       <TouchableOpacity onPress={load} style={styles.smallBtn} testID="gps-refresh">
         <RefreshCw size={16} color={colors.tactical.telemetry} />
       </TouchableOpacity>
     </View>

     {isWeb && (
       <View style={styles.mapWrap}>
         <Text style={{ color: colors.text.muted, fontSize: 12, textAlign: "center", marginVertical: 10 }}>
           [Consola de visualización de mapa web activa]
         </Text>
       </View>
     )}

     <View style={{ flex: 1 }}>
       <FlatList
         data={paginatedItems}
         keyExtractor={(item, index) => item.id || item.codigo_empleado || String(index)}
         numColumns={cols}
         columnWrapperStyle={{ gap: GRID_GAP, paddingHorizontal: GRID_PAD }}
         contentContainerStyle={{ 
           paddingVertical: GRID_PAD,
           flexGrow: 1,
         }}
         ListEmptyComponent={
           loading ? (
             <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
           ) : (
             <Text style={styles.empty}>Sin oficiales conectados en los últimos 10 minutos.</Text>
           )
         }
         renderItem={({ item: it }) => {
           const ageMs = it.timestamp ? Date.now() - Date.parse(it.timestamp) : Infinity;
           const stale = ageMs >= 5 * 60 * 1000;
           const accent = stale ? "#9aa6b2" : colors.tactical.telemetry;
           
           return (
             <View style={[styles.guardCard, { width: cardWidth }]} testID={`guard-card-${it.codigo_empleado || it.id}`}>
               <View style={styles.cardRowTop}>
                 <View style={[styles.dot, { backgroundColor: accent }]} />
                 <Text style={styles.cardName} numberOfLines={1}>
                   {it.nombre}{it.codigo_empleado ? ` #${it.codigo_empleado}` : ""}
                 </Text>
               </View>
               <View style={styles.cardRowMid}>
                 <Text style={styles.cardMeta} numberOfLines={1}>
                   {Number(it.lat).toFixed(5)}, {Number(it.lng).toFixed(5)}
                 </Text>
                 <View style={styles.cardMetaRow}>
                   <Text style={styles.cardMetaMuted}>{formatTime(it.timestamp, tz)}</Text>
                   <Text style={styles.cardSep}>|</Text>
                   <Text style={styles.cardMetaMuted}>
                     {it.precision != null ? `±${Math.round(it.precision)}m` : "—"}
                   </Text>
                 </View>
               </View>
               <View style={styles.cardRowBottom}>
                 <Text style={[styles.cardState, { color: accent }]}>
                   {stale ? "● Reposo" : "● Activo"}
                 </Text>
               </View>
               {it.bateria != null && (
                 <Text style={[styles.cardBattery, Number(it.bateria) < 25 && { color: colors.tactical.panic }]}>
                   {Math.round(it.bateria)}% 🔋
                 </Text>
               )}
             </View>
           );
         }}
         ListFooterComponent={
           totalPages > 1 ? (
             <View style={styles.paginationContainer}>
               <TouchableOpacity
                 onPress={() => setCurrentPage((p) => Math.max(0, p - 1))}
                 disabled={currentPage === 0}
                 style={[styles.paginationButton, currentPage === 0 && styles.paginationButtonDisabled]}
               >
                 <ChevronLeft size={16} color={currentPage === 0 ? colors.text.muted : colors.text.primary} />
               </TouchableOpacity>
               <Text style={styles.paginationText}>
                 Página {currentPage + 1} de {totalPages}
               </Text>
               <TouchableOpacity
                 onPress={() => setCurrentPage((p) => Math.min(totalPages - 1, p + 1))}
                 disabled={currentPage === totalPages - 1}
                 style={[styles.paginationButton, currentPage === totalPages - 1 && styles.paginationButtonDisabled]}
               >
                 <ChevronRight size={16} color={currentPage === totalPages - 1 ? colors.text.muted : colors.text.primary} />
               </TouchableOpacity>
             </View>
           ) : null
         }
       />
     </View>
   </View>
 );
}

// ============== Panic Alerts Panel (Sintaxis Corregida) ==============
export function PanicAlertsPanel() {
 const { empresa } = useAuth();
 const tz = empresa?.timezone || null;
 const [items, setItems] = useState<any[]>([]);
 const [loading, setLoading] = useState(true);
 const [filter, setFilter] = useState<"activa" | "atendida" | "cerrada" | "">("activa");

 const load = useCallback(async () => {
   setLoading(true);
   try {
     const r = await api.listPanico(filter || undefined);
     if (r.ok) setItems(r.data);
   } catch (error) {
     console.error("[Panic Panel] Error loading alerts:", error);
   } finally {
     setLoading(false);
   }
 }, [filter]);

 useEffect(() => {
   load();
   const id = setInterval(load, 10_000);
   return () => clearInterval(id);
 }, [load]);

 const activeCount = items.filter((x) => x.estado === "activa").length;

 const atender = async (id: string) => {
   const r = await api.atenderPanico(id);
   if (!r.ok) return Alert.alert("Error", r.error);
   await load();
 };

 const cerrar = async (id: string) => {
   const r = await api.cerrarPanico(id);
   if (!r.ok) return Alert.alert("Error", r.error);
   await load();
 };

 return (
   <View style={styles.container} testID="panic-alerts-panel">
     <View style={styles.toolbar}>
       <Siren size={18} color={colors.tactical.panic} />
       <Text style={styles.title}>Alertas de Pánico</Text>
       <View style={{ flex: 1 }} />
       {(["activa", "atendida", "cerrada", ""] as const).map((f) => (
         <TouchableOpacity
           key={f || "todas"}
           onPress={() => setFilter(f)}
           style={[styles.filterChip, filter === f && styles.filterChipActive]}
           testID={`panic-filter-${f || "all"}`}
         >
           <Text style={[styles.filterText, filter === f && styles.filterTextActive]}>
             {f ? f.toUpperCase() : "TODAS"}
           </Text>
         </TouchableOpacity>
       ))}
     </View>
     
     {activeCount > 0 && filter === "activa" && (
       <View style={styles.alertBanner}>
         <Siren size={16} color={colors.tactical.panic} />
         <Text style={styles.alertBannerText}>{activeCount} alerta(s) activa(s) requieren atención inmediata</Text>
       </View>
     )}
     
     <ScrollView style={{ flex: 1 }}>
       {loading ? (
         <ActivityIndicator color={colors.tactical.telemetry} style={{ marginTop: 30 }} />
       ) : items.length === 0 ? (
