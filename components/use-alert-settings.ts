"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { clientFetch } from "@/lib/client-fetch";
import type { EmailAlertSettings, ManualAlertPreview } from "@/lib/email-alert-shared";

export const alertThresholds = [10, 20, 30, 60, 120, 180, 300, 600, 1440];

type SettingsEdit = { base: EmailAlertSettings; values: EmailAlertSettings };

export function useAlertSettings<Snapshot extends { settings: EmailAlertSettings }>(channel: "email" | "WhatsApp") {
  const endpoint = `/api/${channel.toLowerCase()}-alerts`;
  const [data, setData] = useState<Snapshot | null>(null);
  const [edit, setEdit] = useState<SettingsEdit | null>(null);
  const [saveConflict, setSaveConflict] = useState(false);
  const [sendSettingsStale, setSendSettingsStale] = useState(false);
  const [customChoice, setCustomChoice] = useState<{ revision: string; value: boolean } | null>(null);
  const [manual, setManual] = useState<ManualAlertPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const mounted = useRef(true);
  const writing = useRef(false);
  const requestVersion = useRef(0);
  const acceptedRevision = useRef<string | null>(null);

  const draft = edit?.values ?? data?.settings ?? null;
  const dirty = edit !== null;
  const conflicted = saveConflict || (dirty && edit.base.revision !== data?.settings.revision);
  const custom = draft !== null && (customChoice && customChoice.revision === draft.revision
    ? customChoice.value
    : !alertThresholds.includes(draft.thresholdMinutes));

  const loadSnapshot = useCallback(async (): Promise<Snapshot> => {
    const response = await clientFetch(endpoint, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Could not load ${channel} alert settings.`);
    return result;
  }, [channel, endpoint]);

  const acceptSnapshot = useCallback((snapshot: Snapshot) => {
    if (acceptedRevision.current === null) setError("");
    if (acceptedRevision.current !== snapshot.settings.revision) setManual(null);
    acceptedRevision.current = snapshot.settings.revision;
    setData(snapshot);
    setSendSettingsStale(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = requestVersion.current;
      try {
        const snapshot = await loadSnapshot();
        if (!disposed && !writing.current && version === requestVersion.current) acceptSnapshot(snapshot);
      } catch (cause) {
        if (!disposed && acceptedRevision.current === null) {
          setError(cause instanceof Error ? cause.message : `Could not load ${channel} alert settings.`);
        }
      } finally {
        if (!disposed) timer = setTimeout(poll, 15000);
      }
    }
    void poll();
    return () => {
      disposed = true;
      mounted.current = false;
      clearTimeout(timer);
    };
  }, [acceptSnapshot, channel, loadSnapshot]);

  function update(values: Partial<EmailAlertSettings>) {
    if (!data || writing.current) return;
    setEdit(current => {
      const base = current?.base ?? data.settings;
      const next = { ...(current?.values ?? base), ...values };
      return !conflicted && JSON.stringify(next) === JSON.stringify(base) ? null : { base, values: next };
    });
    setMessage("");
    setManual(null);
  }

  function setCustom(value: boolean) {
    if (draft) setCustomChoice({ revision: draft.revision, value });
  }

  function beginRequest() {
    if (writing.current) return false;
    writing.current = true;
    requestVersion.current++;
    setBusy(true);
    setError("");
    setMessage("");
    return true;
  }

  function finishRequest() {
    // A poll started while the request was in flight may finish after it.
    requestVersion.current++;
    writing.current = false;
    if (mounted.current) setBusy(false);
  }

  function applySavedSettings(snapshot: Snapshot) {
    acceptSnapshot(snapshot);
    setEdit(null);
    setSaveConflict(false);
    setCustomChoice(null);
  }

  function markSaveConflict() {
    setSaveConflict(true);
    setManual(null);
  }

  async function reloadSavedSettings() {
    if (!beginRequest()) return;
    try {
      const snapshot = await loadSnapshot();
      if (mounted.current) applySavedSettings(snapshot);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : `Could not reload ${channel} alert settings.`);
    } finally {
      finishRequest();
    }
  }

  async function refreshSnapshot() {
    try {
      const snapshot = await loadSnapshot();
      if (mounted.current) acceptSnapshot(snapshot);
    } catch {
      // The next poll retries if this refresh fails.
    }
  }

  async function refreshAfterSendConflict() {
    if (!mounted.current) return;
    setManual(null);
    setSendSettingsStale(true);
    setError("Saved alert settings changed. Review the recipients after the settings refresh, then try again.");
    await refreshSnapshot();
  }

  return {
    endpoint, data, draft, dirty, conflicted, sendSettingsStale, custom, setCustom, update,
    manual, setManual, mounted, busy, error, setError, message, setMessage,
    beginRequest, finishRequest, applySavedSettings, markSaveConflict, reloadSavedSettings, refreshSnapshot, refreshAfterSendConflict,
  };
}
