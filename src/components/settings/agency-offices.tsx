"use client";

import { useState } from "react";
import { Building2, Plus, Search, Trash2 } from "lucide-react";
import {
  addAgencyOfficeAction,
  deleteAgencyOfficeAction,
} from "@/app/actions/agency-offices";
import { CsrfField } from "@/components/security/csrf-field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Button } from "@/components/ui/button";

export function AgencyOffices({
  names,
  ready,
}: {
  names: string[];
  ready: boolean;
}) {
  const [search, setSearch] = useState("");
  const matches = names.filter((name) =>
    name.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <section className="min-w-0 bg-white p-4">
      <h2 className="flex items-center gap-2 font-bold text-slate-900">
        <Building2 className="h-5 w-5 text-primary" />
        Agencies / Offices
      </h2>
      <p className="mt-1 text-sm text-slate-500">
        Manage agency and office choices. Deleting a choice keeps existing
        patient and survey records.
      </p>
      {!ready ? (
        <p role="status" className="mt-3 text-sm text-amber-700">
          Agency / office management is available after the catalog migration is
          applied.
        </p>
      ) : null}
      <form
        action={addAgencyOfficeAction}
        className="mt-4 flex min-w-0 flex-col gap-2 border-b pb-4 sm:flex-row"
      >
        <FormFeedback />
        <CsrfField />
        <label className="grid min-w-0 flex-1 gap-1 text-sm font-semibold">
          Agency / Office name
          <input
            name="name"
            required
            maxLength={180}
            disabled={!ready}
            className="h-10 w-full min-w-0 rounded-lg border px-3 font-normal"
          />
        </label>
        <Button type="submit" disabled={!ready} className="sm:self-end">
          <Plus className="h-4 w-4" />
          Add office
        </Button>
      </form>
      <label className="relative mt-4 block">
        <Search className="absolute left-3 top-3 h-4 w-4 text-slate-400" />
        <input
          aria-label="Search agencies / offices"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search agencies / offices"
          className="h-10 w-full min-w-0 rounded-lg border pl-9 pr-3 text-sm"
        />
      </label>
      <ul className="mt-3 divide-y">
        {matches.map((name) => (
          <li key={name} className="flex min-w-0 items-center gap-3 py-3">
            <span className="min-w-0 flex-1 break-words text-sm">{name}</span>
            <form
              action={deleteAgencyOfficeAction}
              className="shrink-0"
              onSubmit={(event) => {
                if (
                  !window.confirm(
                    `Delete ${name} from available choices? Existing records will be kept.`,
                  )
                )
                  event.preventDefault();
              }}
            >
              <FormFeedback />
              <CsrfField />
              <input type="hidden" name="name" value={name} />
              <Button
                type="submit"
                variant="ghost"
                size="icon"
                disabled={!ready}
                aria-label={`Delete ${name}`}
                className="text-rose-600"
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </form>
          </li>
        ))}
      </ul>
      {!matches.length ? (
        <p className="py-5 text-sm text-slate-500">
          {search ? "No matching offices." : "No offices in the list."}
        </p>
      ) : null}
    </section>
  );
}
