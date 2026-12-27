"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { MaintenanceScreen } from "@/components/maintenance-screen";
import { isMaintenanceExemptPath } from "@/lib/maintenance-paths";

/**
 * Sichert die Navigation innerhalb einer bereits geladenen Anwendung ab:
 * Das Root-Layout wird bei Client-Navigation nicht neu ausgeführt, deshalb
 * prüft dieser Guard den aktuellen Pfad gegen denselben Vertrag wie der Server.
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
  if (active && !isMaintenanceExemptPath(pathname)) {
    return <MaintenanceScreen locale={locale} />;
  }
  return <>{children}</>;
}
