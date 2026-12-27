import { json } from "@/lib/api";
import { isMaintenanceModeEnabled } from "@/lib/maintenance";
import { getSessionUser, isStaff } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Aktueller Wartungszustand für die Client-Navigation in einer offenen App.
 * Personal mit vollständiger Sitzung ist nie gesperrt; ausstehende MFA-Sitzungen
 * liefert `getSessionUser` nicht aus und werden damit wie Gäste behandelt.
 */
export async function GET() {
  const user = await getSessionUser();
  const staffUser = Boolean(user && isStaff(user.role));
  return json({ active: isMaintenanceModeEnabled() && !staffUser });
}
