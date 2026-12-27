"use client";

import { useState } from "react";
import { ConfirmSubmitButton } from "@/components/confirm-submit-button";
import { FormStatus } from "@/components/form-status";
import { setSubscriptionStatusAction } from "@/lib/actions/admin";

const STATUSES = ["none", "pending", "active", "past_due", "canceled", "incomplete"];

/**
 * Statusformular mit Bestätigung, die die tatsächliche Wirkung beschreibt:
 * bei `active` entweder Erhalt der laufenden Periode oder Gewährung von
 * 30 Tagen ab jetzt (inklusive Store-Abos).
 */
export function SubscriptionStatusForm({
  userId,
  email,
  currentStatus,
  grantUntilLabel,
  keepUntilLabel,
  labels,
  compact = false,
}: {
  userId: string;
  email: string;
  currentStatus: string;
  /** Formatierte Laufzeit, die bei active gewährt würde; null, wenn die Periode gültig ist. */
  grantUntilLabel: string | null;
  /** Formatierte laufende Periode; null, wenn sie fehlt/abgelaufen ist. */
  keepUntilLabel: string | null;
  labels: {
    setStatus: string;
    save: string;
    saving: string;
    confirmStatus: string;
    confirmActiveGrant: string;
    confirmActiveKeep: string;
    grantNote: string;
  };
  compact?: boolean;
}) {
  const [status, setStatus] = useState(currentStatus);
  const message =
    status === "active"
      ? grantUntilLabel
        ? labels.confirmActiveGrant.replace("{until}", grantUntilLabel)
        : labels.confirmActiveKeep.replace("{until}", keepUntilLabel ?? "—")
      : labels.confirmStatus.replace("{status}", status);

  return (
    <form
      action={setSubscriptionStatusAction}
      className={compact ? "flex items-center gap-1.5" : "mt-3 flex items-center gap-2"}
    >
      <input type="hidden" name="userId" value={userId} />
      <input type="hidden" name="returnTo" value="/admin/subscriptions" />
      <select
        name="status"
        value={status}
        onChange={(event) => setStatus(event.target.value)}
        className={compact ? "field !w-auto !py-1 !text-xs" : "field min-h-11 !w-auto flex-1 !text-xs"}
        aria-label={`${labels.setStatus}: ${email}`}
        title={labels.grantNote}
      >
        {STATUSES.map((value) => (
          <option key={value} value={value}>
            {value}
          </option>
        ))}
      </select>
      <FormStatus label={labels.saving} />
      <ConfirmSubmitButton
        className="btn btn-ghost btn-sm !min-w-11 !px-2"
        title={labels.save}
        ariaLabel={labels.save}
        message={message}
      >
        <span aria-hidden="true">✓</span>
      </ConfirmSubmitButton>
    </form>
  );
}
