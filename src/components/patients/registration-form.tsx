"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

const endpoint = "/api/patients/register";
const unconfirmed = "The save could not be confirmed. The app may have updated or lost its connection. Your entries are still here. Retry this same form or check Patient Records in another tab before starting over.";

function warnBeforeLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

export function RegistrationForm({ registrationId, className, children, submitLabel }: {
  registrationId: string;
  className: string;
  children: ReactNode;
  submitLabel: string;
}) {
  const dirty = useRef(false);
  const submitting = useRef(false);
  const [id] = useState(registrationId);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setReady(true);
  }, []);

  function markDirty() {
    if (dirty.current) return;
    dirty.current = true;
    window.addEventListener("beforeunload", warnBeforeLeaving);
  }

  useEffect(() => () => window.removeEventListener("beforeunload", warnBeforeLeaving), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const data = new FormData(event.currentTarget);
    submitting.current = true;
    setPending(true);
    setError("");

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        body: data,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      const result = await response.json();
      if (response.ok && result.path === `/patients/${id}`) {
        window.removeEventListener("beforeunload", warnBeforeLeaving);
        window.location.assign(result.path);
        return;
      }
      setError((response.status === 400 || response.status === 403) && typeof result.error === "string"
        ? result.error : unconfirmed);
    } catch {
      setError(unconfirmed);
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <form action={endpoint} method="post" className={className} onSubmit={submit} onChange={markDirty} aria-busy={pending}>
      <input type="hidden" name="registrationId" value={id} />
      {children}
      <div className="flex flex-col gap-3 border-t pt-4 md:col-span-2">
        {error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null}
        <Button type="submit" disabled={!ready || pending} className="self-end">
          {pending ? "Saving patient…" : submitLabel}
        </Button>
        <noscript><p className="text-sm text-slate-700">Enable JavaScript to register a patient.</p></noscript>
      </div>
    </form>
  );
}
