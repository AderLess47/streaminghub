"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { MaintenanceScreen } from "@/components/maintenance-screen";
import {
  applyMaintenanceStatus,
  createMaintenanceCheck,
  invalidateMaintenanceCheck,
  isMaintenanceExemptPath,
  maintenanceNavigationState,
  type MaintenanceCheck,
} from "@/lib/maintenance-paths";

/**
 * Sichert die Navigation innerhalb einer bereits geladenen Anwendung ab:
 * Das Root-Layout wird bei Client-Navigation nicht neu ausgeführt, deshalb
 * prüft dieser Guard den aktuellen Pfad gegen denselben Vertrag wie der Server
 * und holt für Client-Navigationen den aktuellen Wartungszustand aus der
 * Statusroute. So wirken Aktivierung und Deaktivierung auch in einer offenen
 * App, ohne dass ein Neuladen nötig ist.
 */
export function MaintenanceGuard({
  active,
  locale,
  children,
}: {
  active: boolean;
  locale: string;
  children: ReactNode;
}) {
  const pathname = usePathname() ?? "";
  const [check, setCheck] = useState<MaintenanceCheck>(() =>
    createMaintenanceCheck(pathname, active),
  );

  // Ein neuer Server-Render (z. B. router.refresh) ist für den aktuellen Pfad
  // maßgeblich und ersetzt einen älteren geprüften Stand. Beim Betreten eines
  // freigestellten Pfads wird die alte öffentliche Freigabe invalidiert, damit
  // die Rückkehr den aktuellen Wartungszustand frisch prüft.
  useEffect(() => {
    setCheck((current) => {
      if (current.pathname === pathname) return createMaintenanceCheck(pathname, active);
      return invalidateMaintenanceCheck(current, pathname);
    });
  }, [active, pathname]);

  useEffect(() => {
    if (isMaintenanceExemptPath(pathname) || check.pathname === pathname) return;
    const controller = new AbortController();

    void (async () => {
      let result: { ok: boolean; active?: boolean } = { ok: false };
      try {
        const response = await fetch("/api/maintenance/status", {
          cache: "no-store",
          credentials: "same-origin",
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`maintenance status ${response.status}`);
        const payload = (await response.json()) as { active?: unknown };
        result = { ok: true, active: payload.active === true };
      } catch {
        if (controller.signal.aborted) return;
        // Fehlgeschlagene Prüfung: public-Seiten bleiben gesperrt (fail closed).
      }
      if (controller.signal.aborted) return;
      setCheck((current) =>
        current.pathname === pathname ? current : applyMaintenanceStatus(pathname, result),
      );
    })();

    return () => controller.abort();
  }, [pathname, check.pathname]);

  const navigation = maintenanceNavigationState(check, pathname);
  if (navigation === "blocked") return <MaintenanceScreen locale={locale} />;
  if (navigation === "pending") {
    return <main id="main" className="shell min-h-dvh" aria-busy="true" />;
  }
  return <>{children}</>;
}
