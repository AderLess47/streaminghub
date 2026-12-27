import Link from "next/link";

export function MaintenanceScreen({ locale }: { locale: string }) {
  const de = locale !== "en";
  return (
    <main
      id="main"
      className="shell flex min-h-dvh flex-col items-center justify-center py-20 text-center"
    >
      <p className="eyebrow">StreamingHub</p>
      <h1 className="mt-3 text-2xl font-semibold sm:text-3xl">
        {de ? "Wartungsarbeiten" : "Scheduled maintenance"}
      </h1>
      <p className="mt-3 max-w-md text-sm leading-relaxed text-muted">
        {de
          ? "Wir aktualisieren gerade das Kundenportal und sind in wenigen Minuten wieder erreichbar. Bereits gekoppelte Geräte funktionieren weiterhin."
          : "We are updating the customer portal and will be back in a few minutes. Devices that are already paired keep working."}
      </p>
      <Link href="/status" className="btn btn-outline btn-sm mt-6">
        {de ? "Systemstatus ansehen" : "View system status"}
      </Link>
    </main>
  );
}
