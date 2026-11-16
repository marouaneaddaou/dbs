"use client";

import { useEffect, useState } from "react";
import { EyeOff, Trash2 } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";

/**
 * Two-option deletion choice for a single participant name:
 *  - permanent delete (with an extra confirmation step), or
 *  - temporary hide for the current session.
 */
export function ParticipantDeleteDialog({
  open,
  name,
  busy = false,
  onClose,
  onConfirmPermanent,
  onConfirmTemporary,
}: {
  open: boolean;
  name: string;
  busy?: boolean;
  onClose: () => void;
  onConfirmPermanent: () => void;
  onConfirmTemporary: () => void;
}) {
  const [step, setStep] = useState<"choice" | "confirm">("choice");

  useEffect(() => {
    if (open) setStep("choice");
  }, [open, name]);

  return (
    <>
      <Modal
        open={open && step === "choice"}
        onClose={busy ? () => undefined : onClose}
        title={`„${name}“ löschen?`}
        description="Wähle, wie du diese teilnehmende Person entfernen möchtest."
        size="sm"
        footer={
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Abbrechen
          </Button>
        }
      >
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setStep("confirm")}
            disabled={busy}
            className="flex w-full items-start gap-3 rounded-xl border border-gray-200 bg-white p-4 text-left transition-colors hover:border-brand-300 hover:bg-brand-50 disabled:opacity-60"
          >
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600 ring-1 ring-brand-100">
              <Trash2 className="h-4 w-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-ink-900">
                Endgültig löschen
              </span>
              <span className="mt-0.5 block text-xs text-gray-500">
                Der Name wird dauerhaft aus den gespeicherten Gruppendaten entfernt und kehrt
                auch nach einem Neustart, Neuladen oder Laden gespeicherter Daten nicht zurück.
              </span>
            </span>
          </button>

          <button
            type="button"
            onClick={onConfirmTemporary}
            disabled={busy}
            className="flex w-full items-start gap-3 rounded-xl border border-gray-200 bg-white p-4 text-left transition-colors hover:border-gold-300 hover:bg-gold-50 disabled:opacity-60"
          >
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gold-50 text-gold-600 ring-1 ring-gold-200">
              <EyeOff className="h-4 w-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-ink-900">
                Vorübergehend löschen
              </span>
              <span className="mt-0.5 block text-xs text-gray-500">
                Nur für die aktuelle Sitzung ausblenden. Die gespeicherten Daten bleiben
                unverändert; beim Spielende, Abbrechen oder Zurücksetzen kehrt der Name
                automatisch zurück.
              </span>
            </span>
          </button>
        </div>
      </Modal>

      <ConfirmDialog
        open={open && step === "confirm"}
        title={`${name} endgültig löschen?`}
        description="Der Name wird dauerhaft aus den gespeicherten Daten entfernt und kann danach nicht wiederhergestellt werden."
        confirmLabel="Löschen"
        onConfirm={onConfirmPermanent}
        onCancel={() => setStep("choice")}
      />
    </>
  );
}
