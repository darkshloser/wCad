// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type FormEvent, type ReactElement, cloneElement, useId, useState } from 'react';
import type { Route } from '../routes.ts';
import { CadBackdrop } from './CadBackdrop.tsx';
import { Wordmark } from './Landing.tsx';
import {
  MIN_PASSWORD_LENGTH,
  type RegistrationErrors,
  type RegistrationInput,
  isValid,
  validateRegistration,
} from './registerForm.ts';
import { ApiError, register } from '../data/api.ts';
import './landing.css';

const API_URL = (import.meta.env['VITE_API_URL'] as string | undefined) ?? '/api';

const EMPTY: RegistrationInput = { name: '', email: '', organisation: '', password: '', confirm: '', consent: false };

/**
 * No browser autofill on the text fields. Typing a name that matched a saved address opened the
 * browser's suggestion list, and that list crashed the whole browser for a user (Brave). A page
 * cannot fix a browser crash, but it can avoid triggering it:
 *  - an autocomplete value browsers do not recognise: unlike "off", which Chromium ignores for
 *    names and addresses, an unknown value makes it treat the field as one it must not fill;
 *  - the opt-out attributes of the common password managers, which read every form on a page.
 * Passwords keep "new-password", so password managers can still offer a strong one.
 */
const NO_AUTOFILL = {
  autoComplete: 'wcad-registration',
  'data-lpignore': 'true', // LastPass
  'data-1p-ignore': 'true', // 1Password
  'data-bwignore': 'true', // Bitwarden
  'data-form-type': 'other', // Dashlane
  spellCheck: false,
} as const;

/**
 * Registration (access-control spec §1). The API creates the account in Keycloak and records the
 * consent; wCAD itself never stores the password. Afterwards the user signs in on Keycloak with
 * their email filled in.
 */
export function Register(props: { onNavigate: (route: Route) => void; onRegistered: (email: string) => void }) {
  const [form, setForm] = useState<RegistrationInput>(EMPTY);
  const [errors, setErrors] = useState<RegistrationErrors>({});
  const [submitted, setSubmitted] = useState(false);
  const [sending, setSending] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const set = <K extends keyof RegistrationInput>(key: K, value: RegistrationInput[K]) => {
    const next = { ...form, [key]: value };
    setForm(next);
    // Once the user has tried to submit, errors update as they type.
    if (submitted) setErrors(validateRegistration(next));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    const found = validateRegistration(form);
    setErrors(found);
    if (!isValid(found)) return;
    setSending(true);
    setServerError(null);
    void register(API_URL, { ...form })
      .then(() => props.onRegistered(form.email.trim()))
      .catch((err: unknown) => {
        setSending(false);
        if (err instanceof ApiError && err.field && err.field in EMPTY) {
          setErrors({ [err.field]: err.message } as RegistrationErrors);
        } else {
          setServerError(err instanceof Error ? err.message : 'Registration failed. Try again.');
        }
      });
  };

  return (
    <div className="lp lp--centered">
      <CadBackdrop />
      <div className="lp-shade lp-shade--even" aria-hidden="true" />

      <header className="lp-header">
        <Wordmark onClick={() => props.onNavigate('landing')} />
        <nav className="lp-nav" aria-label="Account">
          <button className="lp-btn lp-btn--ghost" onClick={() => props.onNavigate('app')}>
            Sign in
          </button>
        </nav>
      </header>

      <main className="lp-card-wrap">
        <form className="lp-card" onSubmit={submit} noValidate autoComplete="off" aria-labelledby="lp-register-title">
          <h1 id="lp-register-title" className="lp-card-title">
            Create your account
          </h1>
          <p className="lp-card-sub">A project owner grants you access to their drawings.</p>

          <Field label="Full name" error={errors.name}>
            <input {...NO_AUTOFILL} value={form.name} onChange={(e) => set('name', e.target.value)} />
          </Field>
          <Field label="Work email" error={errors.email}>
            <input type="email" {...NO_AUTOFILL} placeholder="name@company.com" value={form.email} onChange={(e) => set('email', e.target.value)} />
          </Field>
          <Field label="Organisation" optional>
            <input {...NO_AUTOFILL} value={form.organisation} onChange={(e) => set('organisation', e.target.value)} />
          </Field>
          <div className="lp-row">
            <Field label="Password" error={errors.password} hint={`At least ${MIN_PASSWORD_LENGTH} characters`}>
              <input type="password" autoComplete="new-password" value={form.password} onChange={(e) => set('password', e.target.value)} />
            </Field>
            <Field label="Confirm password" error={errors.confirm}>
              <input type="password" autoComplete="new-password" value={form.confirm} onChange={(e) => set('confirm', e.target.value)} />
            </Field>
          </div>

          <label className={`lp-consent ${errors.consent ? 'lp-consent--error' : ''}`}>
            <input type="checkbox" checked={form.consent} onChange={(e) => set('consent', e.target.checked)} />
            <span>I agree to the terms of use and the privacy notice.</span>
          </label>
          {errors.consent && <p className="lp-error">{errors.consent}</p>}

          {serverError && (
            <p className="lp-error" role="alert">
              {serverError}
            </p>
          )}
          <button type="submit" className="lp-btn lp-btn--primary lp-btn--block" disabled={sending}>
            {sending ? 'Creating account…' : 'Create account'}
          </button>

          <p className="lp-card-foot">
            Already registered?{' '}
            <button type="button" className="lp-link" onClick={() => props.onNavigate('app')}>
              Sign in
            </button>
          </p>
          <p className="lp-preview-note">Your password goes straight to the sign-in service. wCAD never stores it.</p>
        </form>
      </main>
    </div>
  );
}

function Field(props: { label: string; error?: string | undefined; hint?: string; optional?: boolean; children: ReactElement }) {
  // The accessible name is the label alone; the hint or error is its description. Inside the
  // <label> they would become part of the name ("Password At least 12 characters").
  const noteId = useId();
  const note = props.error ? <span id={noteId} className="lp-error">{props.error}</span> : props.hint ? <span id={noteId} className="lp-hint">{props.hint}</span> : null;
  return (
    <div className={`lp-field ${props.error ? 'lp-field--error' : ''}`}>
      <label className="lp-field-control">
        <span className="lp-field-label">
          {props.label}
          {props.optional && <span className="lp-optional" aria-hidden="true">Optional</span>}
        </span>
        {note ? cloneElement(props.children, { 'aria-describedby': noteId }) : props.children}
      </label>
      {note}
    </div>
  );
}
