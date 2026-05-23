/**
 * Sentinel X — default map centers per tenant timezone.
 * Falls back to Panama City when timezone unknown.
 */
export const TZ_MAP_CENTERS: Record<string, { lat: number; lng: number; zoom?: number }> = {
  "America/Managua": { lat: 12.1364, lng: -86.2514, zoom: 7 },
  "America/Panama": { lat: 8.9824, lng: -79.5199, zoom: 8 },
  "America/Mexico_City": { lat: 19.4326, lng: -99.1332, zoom: 5 },
  "America/Guatemala": { lat: 14.6349, lng: -90.5069, zoom: 7 },
  "America/El_Salvador": { lat: 13.6929, lng: -89.2182, zoom: 8 },
  "America/Tegucigalpa": { lat: 14.0723, lng: -87.1921, zoom: 7 },
  "America/Costa_Rica": { lat: 9.9281, lng: -84.0907, zoom: 8 },
  "America/Bogota": { lat: 4.7110, lng: -74.0721, zoom: 6 },
  "America/Lima": { lat: -12.0464, lng: -77.0428, zoom: 6 },
  "America/Caracas": { lat: 10.4806, lng: -66.9036, zoom: 7 },
  "America/Argentina/Buenos_Aires": { lat: -34.6037, lng: -58.3816, zoom: 5 },
  "America/Santiago": { lat: -33.4489, lng: -70.6693, zoom: 5 },
  "America/Sao_Paulo": { lat: -23.5505, lng: -46.6333, zoom: 5 },
  "America/Havana": { lat: 23.1136, lng: -82.3666, zoom: 7 },
  "America/Santo_Domingo": { lat: 18.4861, lng: -69.9312, zoom: 8 },
  "America/Asuncion": { lat: -25.2637, lng: -57.5759, zoom: 6 },
  "America/La_Paz": { lat: -16.4897, lng: -68.1193, zoom: 6 },
  "America/Montevideo": { lat: -34.9011, lng: -56.1645, zoom: 7 },
  "America/Guayaquil": { lat: -0.1807, lng: -78.4678, zoom: 7 },
  "America/Mazatlan": { lat: 23.2494, lng: -106.4111, zoom: 6 },
  "America/Monterrey": { lat: 25.6866, lng: -100.3161, zoom: 6 },
  "America/Cancun": { lat: 21.1619, lng: -86.8515, zoom: 8 },
  "America/Toronto": { lat: 43.6532, lng: -79.3832, zoom: 6 },
  "America/New_York": { lat: 40.7128, lng: -74.0060, zoom: 6 },
  "America/Los_Angeles": { lat: 34.0522, lng: -118.2437, zoom: 6 },
  "America/Chicago": { lat: 41.8781, lng: -87.6298, zoom: 6 },
  "Europe/Madrid": { lat: 40.4168, lng: -3.7038, zoom: 6 },
  "Europe/London": { lat: 51.5074, lng: -0.1278, zoom: 6 },
  UTC: { lat: 0, lng: 0, zoom: 3 },
};

export function getMapCenter(timezone?: string | null): { lat: number; lng: number; zoom: number } {
  const fallback = { lat: 8.9824, lng: -79.5199, zoom: 8 };
  if (!timezone) return fallback;
  const found = TZ_MAP_CENTERS[timezone];
  return found ? { ...found, zoom: found.zoom ?? 8 } : fallback;
}
