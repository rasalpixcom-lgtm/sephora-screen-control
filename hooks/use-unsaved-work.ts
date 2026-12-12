"use client";

import { useEffect } from "react";

const activeEditors = new Set<{ busy: boolean }>();
let signOutNavigation: number | undefined;

function clearSignOutNavigation() {
  window.clearTimeout(signOutNavigation);
  signOutNavigation = undefined;
}

function beforeUnload(event: BeforeUnloadEvent) {
  if (signOutNavigation !== undefined) {
    clearSignOutNavigation();
    return;
  }
  event.preventDefault();
  event.returnValue = "";
}

export function useUnsavedWork(dirty: boolean, busy: boolean) {
  useEffect(() => {
    if (!dirty && !busy) return;
    const editor = { busy };
    if (!activeEditors.size) window.addEventListener("beforeunload", beforeUnload);
    activeEditors.add(editor);
    return () => {
      activeEditors.delete(editor);
      if (!activeEditors.size) window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [dirty, busy]);
}

export function checkSignOut() {
  if ([...activeEditors].some(editor => editor.busy)) return "busy";
  if (activeEditors.size && !window.confirm("Discard unsaved changes and sign out?")) return "canceled";
  return "allowed";
}

export function navigateAfterSignOut() {
  // The user already confirmed. Bypass the native prompt once, and expire the
  // permission if the browser cannot start the login navigation.
  if (activeEditors.size) {
    clearSignOutNavigation();
    signOutNavigation = window.setTimeout(clearSignOutNavigation, 1000);
  }
  try { window.location.replace("/login"); }
  catch (error) { clearSignOutNavigation(); throw error; }
}
