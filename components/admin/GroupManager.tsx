"use client";

import { useState } from "react";
import { AlertCircle, EyeOff, Pencil, Plus, RefreshCw, Save, Trash2, UserPlus, Users, X } from "lucide-react";
import type { BoxGroupRecord } from "@/types/participants";
import { useGroups } from "@/lib/use-groups";
import { hideGroup, restoreAllHiddenGroups, useHiddenGroupIds } from "@/lib/hidden-groups";
import {
  DRAFT_SCOPE,
  hideParticipant,
  participantHideKey,
  useHiddenParticipantKeys,
} from "@/lib/hidden-participants";
import { normalizeNames, parseNameList } from "@/lib/randomization";
import { Button } from "@/components/ui/Button";
import { Card, CardBody, CardHeader } from "@/components/ui/Card";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Field, Input, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { ParticipantDeleteDialog } from "@/components/ui/ParticipantDeleteDialog";
import { useToast } from "@/components/ui/Toast";

interface GroupFormState {
  mode: "create" | "edit";
  id: string;
  name: string;
  time: string;
  names: string[];
}

export function GroupManager() {
  const toast = useToast();
  const {
    groups,
    loading,
    saving,
    error,
    refresh,
    createGroup,
    updateGroup,
    deleteGroup,
  } = useGroups();
  const hiddenIds = useHiddenGroupIds();
  const hiddenParticipantKeys = useHiddenParticipantKeys();
  const [form, setForm] = useState<GroupFormState | null>(null);
  const [newName, setNewName] = useState("");
  const [pasteNames, setPasteNames] = useState("");
  const [deleteChoice, setDeleteChoice] = useState<BoxGroupRecord | null>(null);
  const [pendingDelete, setPendingDelete] = useState<BoxGroupRecord | null>(null);
  const [participantChoice, setParticipantChoice] = useState<{
    index: number;
    name: string;
  } | null>(null);

  const hiddenSet = new Set(hiddenIds);
  const visibleGroups = groups.filter((group) => !hiddenSet.has(group.id));
  const hiddenCount = groups.length - visibleGroups.length;

  const participantScope = form?.id || DRAFT_SCOPE;
  const hiddenParticipantSet = new Set(hiddenParticipantKeys);
  const visibleNameEntries = (form?.names ?? [])
    .map((name, index) => ({ name, index }))
    .filter(
      (entry) => !hiddenParticipantSet.has(participantHideKey(participantScope, entry.name)),
    );
  const hiddenNameCount = (form?.names.length ?? 0) - visibleNameEntries.length;

  function startCreate() {
    setForm({ mode: "create", id: "", name: "", time: "", names: [] });
    setNewName("");
    setPasteNames("");
  }

  function startEdit(record: BoxGroupRecord) {
    setForm({
      mode: "edit",
      id: record.id,
      name: record.name,
      time: record.time,
      names: [...record.participants],
    });
    setNewName("");
    setPasteNames("");
  }

  function addSingleName() {
    const name = newName.trim();
    if (!name) return;
    setForm((prev) =>
      prev ? { ...prev, names: normalizeNames([...prev.names, name]) } : prev,
    );
    setNewName("");
  }

  function addPastedNames() {
    const parsed = parseNameList(pasteNames);
    if (parsed.length === 0) {
      toast.error("Gib mindestens einen Namen ein oder füge ihn ein.");
      return;
    }
    setForm((prev) =>
      prev ? { ...prev, names: normalizeNames([...prev.names, ...parsed]) } : prev,
    );
    setPasteNames("");
  }

  function renameParticipant(index: number, value: string) {
    setForm((prev) => {
      if (!prev) return prev;
      const names = prev.names.slice();
      names[index] = value;
      return { ...prev, names };
    });
  }

  async function saveGroup(
    target: GroupFormState | null = form,
    successMessage?: string,
  ) {
    if (!target || saving) return;
    const name = target.name.trim();
    const time = target.time.trim();
    const names = normalizeNames(target.names);

    if (!name) {
      toast.error("Gib einen Gruppennamen ein.");
      return;
    }
    if (!time) {
      toast.error("Gib eine Uhrzeit ein.");
      return;
    }
    if (names.length === 0) {
      toast.error("Füge mindestens eine teilnehmende Person hinzu.");
      return;
    }

    try {
      const input = { name, time, participants: names };
      if (target.mode === "create") {
        await createGroup(input);
        setForm(null);
        toast.success(successMessage ?? "Gruppe erstellt.");
      } else {
        await updateGroup(target.id, input);
        setForm(null);
        toast.success(successMessage ?? "Gruppe aktualisiert.");
      }
    } catch (saveError) {
      toast.error(
        saveError instanceof Error ? saveError.message : "Die Gruppe konnte nicht gespeichert werden.",
      );
    }
  }

  async function confirmPermanentParticipantDelete() {
    if (!participantChoice || !form) return;
    const { index, name } = participantChoice;
    const nextForm = {
      ...form,
      names: form.names.filter((_, entryIndex) => entryIndex !== index),
    };
    setParticipantChoice(null);
    setForm(nextForm);
    if (form.mode === "create") {
      // Nothing saved yet – removing it from the draft is already permanent.
      toast.success(`„${name}“ aus dem Entwurf entfernt.`);
      return;
    }
    // Persist immediately so the name can never come back after a refresh.
    await saveGroup(nextForm, `„${name}“ endgültig gelöscht.`);
  }

  function confirmTemporaryParticipantHide() {
    if (!participantChoice || !form) return;
    hideParticipant(participantScope, participantChoice.name);
    setParticipantChoice(null);
    toast.success(
      "Name vorübergehend ausgeblendet – er kehrt beim Spielende automatisch zurück.",
    );
  }

  async function removeGroup() {
    if (!pendingDelete || saving) return;
    try {
      await deleteGroup(pendingDelete.id);
      setPendingDelete(null);
      toast.success("Gruppe entfernt.");
    } catch (deleteError) {
      toast.error(
        deleteError instanceof Error ? deleteError.message : "Die Gruppe konnte nicht entfernt werden.",
      );
    }
  }

  function choosePermanentDelete() {
    if (!deleteChoice) return;
    setPendingDelete(deleteChoice);
    setDeleteChoice(null);
  }

  function chooseTemporaryHide() {
    if (!deleteChoice) return;
    hideGroup(deleteChoice.id);
    setDeleteChoice(null);
    toast.success("Gruppe ausgeblendet – sie kehrt beim Spielende automatisch zurück.");
  }

  return (
    <Card>
      <CardHeader
        title="Gruppen"
        subtitle={loading ? "Gruppen werden geladen …" : `${visibleGroups.length} Gruppen`}
        icon={<Users className="h-5 w-5" />}
        action={
          <Button
            icon={<Plus className="h-4 w-4" />}
            onClick={startCreate}
            disabled={loading}
          >
            Neue Gruppe
          </Button>
        }
      />
      <CardBody className="p-0">
        {error ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-brand-100 bg-brand-50 px-5 py-3 text-sm text-brand-700">
            <span className="inline-flex items-center gap-2">
              <AlertCircle className="h-4 w-4" />
              {error}
            </span>
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw className="h-4 w-4" />}
              onClick={() => void refresh()}
              disabled={loading}
            >
              Erneut laden
            </Button>
          </div>
        ) : null}

        {hiddenCount > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 bg-gray-50 px-5 py-3 text-sm text-gray-500">
            <span>
              {hiddenCount} Gruppe(n) temporär ausgeblendet – sie kehren beim Spielende oder
              Zurücksetzen automatisch zurück.
            </span>
            <Button size="sm" variant="ghost" onClick={() => restoreAllHiddenGroups()}>
              Wieder anzeigen
            </Button>
          </div>
        ) : null}

        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left">
            <thead>
              <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-400">
                <th className="px-5 py-3 font-medium">Gruppe</th>
                <th className="px-5 py-3 font-medium">Zeit</th>
                <th className="px-5 py-3 font-medium">Teilnehmende</th>
                <th className="px-5 py-3 text-right font-medium">Aktionen</th>
              </tr>
            </thead>
            <tbody>
              {loading && groups.length === 0 ? (
                Array.from({ length: 4 }, (_, index) => (
                  <tr key={`skeleton-${index}`} className="border-b border-gray-100 last:border-0">
                    <td className="px-5 py-4">
                      <div className="h-4 w-32 animate-pulse rounded bg-gray-100" />
                    </td>
                    <td className="px-5 py-4">
                      <div className="h-4 w-20 animate-pulse rounded bg-gray-100" />
                    </td>
                    <td className="px-5 py-4">
                      <div className="h-4 w-16 animate-pulse rounded bg-gray-100" />
                    </td>
                    <td className="px-5 py-4">
                      <div className="ml-auto h-8 w-20 animate-pulse rounded bg-gray-100" />
                    </td>
                  </tr>
                ))
              ) : groups.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-5 py-10 text-center text-sm text-gray-400">
                    Noch keine Gruppen vorhanden.
                  </td>
                </tr>
              ) : visibleGroups.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-5 py-10 text-center text-sm text-gray-400">
                    Alle Gruppen sind gerade ausgeblendet.
                  </td>
                </tr>
              ) : (
                visibleGroups.map((group) => (
                  <tr
                    key={group.id}
                    className="border-b border-gray-100 last:border-0 hover:bg-gray-50/60"
                  >
                    <td className="px-5 py-4 align-middle">
                      <div className="flex items-center gap-2">
                        <p className="font-medium text-ink-900">{group.name}</p>
                        <IconBtn
                          label="Gruppe löschen"
                          tone="danger"
                          icon={<Trash2 className="h-4 w-4" />}
                          onClick={() => setDeleteChoice(group)}
                        />
                      </div>
                    </td>
                    <td className="px-5 py-4 align-middle text-sm text-gray-600">
                      {group.time || "—"}
                    </td>
                    <td className="px-5 py-4 align-middle text-xs text-gray-500">
                      {group.participants.length} Namen
                    </td>
                    <td className="px-5 py-4 align-middle">
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <IconBtn
                          label="Gruppe bearbeiten"
                          icon={<Pencil className="h-4 w-4" />}
                          onClick={() => startEdit(group)}
                        />
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </CardBody>

      <Modal
        open={!!form}
        onClose={() => (saving ? undefined : setForm(null))}
        title={form?.mode === "create" ? "Neue Gruppe" : "Gruppe bearbeiten"}
        description="Name, Uhrzeit und Teilnehmende werden dauerhaft in der Datenbank gespeichert und synchronisiert."
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setForm(null)} disabled={saving}>
              Abbrechen
            </Button>
            <Button
              icon={form?.mode === "create" ? <Plus className="h-4 w-4" /> : <Save className="h-4 w-4" />}
              onClick={() => void saveGroup()}
              loading={saving}
            >
              {form?.mode === "create" ? "Erstellen" : "Speichern"}
            </Button>
          </>
        }
      >
        {form ? (
          <div className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Gruppenname">
                <Input
                  value={form.name}
                  onChange={(event) =>
                    setForm((prev) => (prev ? { ...prev, name: event.target.value } : prev))
                  }
                  placeholder="z. B. Gruppe F"
                  maxLength={120}
                />
              </Field>
              <Field label="Uhrzeit">
                <Input
                  value={form.time}
                  onChange={(event) =>
                    setForm((prev) => (prev ? { ...prev, time: event.target.value } : prev))
                  }
                  placeholder="z. B. 19:00 Uhr"
                  maxLength={80}
                />
              </Field>
            </div>

            <div className="space-y-3">
              <Field
                label="Teilnehmende"
                hint={
                  hiddenNameCount > 0
                    ? `${visibleNameEntries.length} sichtbar, ${hiddenNameCount} temporär ausgeblendet.`
                    : `${form.names.length} Name(n) in dieser Gruppe.`
                }
              >
                <Textarea
                  value={pasteNames}
                  onChange={(event) => setPasteNames(event.target.value)}
                  placeholder="Namen durch Zeilen oder Kommas getrennt einfügen"
                  className="min-h-[88px]"
                />
              </Field>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Plus className="h-4 w-4" />}
                  onClick={addPastedNames}
                >
                  Eingefügte Namen hinzufügen
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setPasteNames("")}
                  disabled={!pasteNames}
                >
                  Leeren
                </Button>
              </div>
            </div>

            <div className="flex gap-2">
              <Input
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addSingleName();
                  }
                }}
                placeholder="Einen Namen hinzufügen"
              />
              <Button
                variant="secondary"
                icon={<UserPlus className="h-4 w-4" />}
                onClick={addSingleName}
              >
                Hinzufügen
              </Button>
            </div>

            {form.names.length === 0 ? (
              <p className="rounded-xl border border-dashed border-gray-300 bg-gray-50 px-4 py-6 text-center text-sm text-gray-400">
                Noch keine Teilnehmenden. Füge mindestens einen Namen hinzu.
              </p>
            ) : visibleNameEntries.length === 0 ? (
              <p className="rounded-xl border border-dashed border-gray-300 bg-gray-50 px-4 py-6 text-center text-sm text-gray-400">
                Alle Namen sind vorübergehend ausgeblendet.
              </p>
            ) : (
              <ul className="grid gap-2 sm:grid-cols-2">
                {visibleNameEntries.map((entry) => (
                  <li key={`${entry.name}-${entry.index}`} className="flex items-center gap-2">
                    <Input
                      value={entry.name}
                      onChange={(event) => renameParticipant(entry.index, event.target.value)}
                      className="h-9"
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() =>
                        setParticipantChoice({ index: entry.index, name: entry.name })
                      }
                      aria-label={`${entry.name} entfernen`}
                      className="text-gray-400 hover:text-brand-600"
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </Modal>

      <Modal
        open={!!deleteChoice}
        onClose={() => (saving ? undefined : setDeleteChoice(null))}
        title="Gruppe löschen?"
        description={
          deleteChoice
            ? `„${deleteChoice.name}“ entfernen – wähle die gewünschte Aktion.`
            : undefined
        }
        size="sm"
        footer={
          <Button
            variant="secondary"
            onClick={() => setDeleteChoice(null)}
            disabled={saving}
          >
            Abbrechen
          </Button>
        }
      >
        <div className="space-y-3">
          <button
            type="button"
            onClick={choosePermanentDelete}
            disabled={saving}
            className="flex w-full items-start gap-3 rounded-xl border border-gray-200 bg-white p-4 text-left transition-colors hover:border-brand-300 hover:bg-brand-50 disabled:opacity-60"
          >
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600 ring-1 ring-brand-100">
              <Trash2 className="h-4 w-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-ink-900">
                Dauerhaft löschen
              </span>
              <span className="mt-0.5 block text-xs text-gray-500">
                Die Gruppe wird endgültig aus der Datenbank entfernt und bleibt auch nach einem
                Neustart oder auf einem anderen Gerät verschwunden.
              </span>
            </span>
          </button>

          <button
            type="button"
            onClick={chooseTemporaryHide}
            disabled={saving}
            className="flex w-full items-start gap-3 rounded-xl border border-gray-200 bg-white p-4 text-left transition-colors hover:border-gold-300 hover:bg-gold-50 disabled:opacity-60"
          >
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gold-50 text-gold-600 ring-1 ring-gold-200">
              <EyeOff className="h-4 w-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-ink-900">
                Temporär ausblenden
              </span>
              <span className="mt-0.5 block text-xs text-gray-500">
                Nur für die laufende Sitzung ausblenden. Namen und Einstellungen bleiben
                erhalten; beim Spielende oder Zurücksetzen kehrt die Gruppe automatisch zurück.
              </span>
            </span>
          </button>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!pendingDelete}
        title="Diese Gruppe löschen?"
        description={
          pendingDelete
            ? `"${pendingDelete.name}" und ihre Zuordnung werden dauerhaft entfernt. Die Teilnehmenden selbst bleiben erhalten.`
            : undefined
        }
        confirmLabel="Löschen"
        onConfirm={() => void removeGroup()}
        onCancel={() => (saving ? undefined : setPendingDelete(null))}
      />

      <ParticipantDeleteDialog
        open={!!participantChoice}
        name={participantChoice?.name ?? ""}
        busy={saving}
        onClose={() => setParticipantChoice(null)}
        onConfirmPermanent={() => void confirmPermanentParticipantDelete()}
        onConfirmTemporary={confirmTemporaryParticipantHide}
      />
    </Card>
  );
}

function IconBtn({
  label,
  icon,
  onClick,
  tone = "default",
}: {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  tone?: "default" | "danger";
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={
        "inline-flex h-9 w-9 items-center justify-center rounded-lg border border-gray-200 bg-white text-gray-500 shadow-sm transition-colors " +
        (tone === "danger"
          ? "hover:border-brand-300 hover:bg-brand-50 hover:text-brand-600"
          : "hover:border-gold-300 hover:text-gold-600")
      }
    >
      {icon}
    </button>
  );
}
