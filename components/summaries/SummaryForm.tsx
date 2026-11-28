'use client';

import { useState, useEffect, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import FormGroup from '@/components/ui/FormGroup';
import { Field, SelectField } from '@/components/ui/FormField';
import DictatedTextarea from '@/components/ui/DictatedTextarea';
import type { SessionSummary } from '@/types';
type PatientOpt = { id: string; full_name: string };
type SessionOpt = { id: string; date: string; start_time: string; end_time: string; status: string; summarized?: boolean };

const hhmm = (t: string | null | undefined) => (t ?? '').slice(0, 5);

const isHeld = (s: SessionOpt) => s.status !== 'cancelled' && s.status !== 'no_show';

/** The patient's session on that date — preferably one without a summary yet that took / will take place. */
function findOnDate(list: SessionOpt[], date: string): SessionOpt | undefined {
  const sameDay = list.filter(s => s.date === date);
  return sameDay.find(s => !s.summarized && isHeld(s)) ?? sameDay.find(s => !s.summarized) ?? sameDay[0];
}

/**
 * The patient's latest session that has already started (local time) and
 * has no summary yet, preferring one that wasn't cancelled / no-show.
 */
function findLatestStarted(list: SessionOpt[], now: Date = new Date()): SessionOpt | undefined {
  const pad = (n: number) => String(n).padStart(2, '0');
  const nowKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const started = list
    .filter(s => !s.summarized && `${s.date} ${hhmm(s.start_time)}` <= nowKey)
    .sort((a, b) => `${b.date} ${b.start_time}`.localeCompare(`${a.date} ${a.start_time}`));
  return started.find(isHeld) ?? started[0];
}

/** Link a calendar session: its date and hours fill the summary. */
function withSession<T extends { session_id: string; date: string; start_time: string; end_time: string }>(
  p: T, s: SessionOpt | undefined,
): T {
  if (!s) return p;
  return { ...p, session_id: s.id, date: s.date, start_time: hhmm(s.start_time), end_time: hhmm(s.end_time) };
}

function calcDuration(start: string, end: string): number | null {
  if (!start || !end) return null;
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  const d = (eh * 60 + em) - (sh * 60 + sm);
  return d > 0 ? d : null;
}

interface Props { initial: SessionSummary | null; onSave: () => void; onCancel: () => void; }

export default function SummaryForm({ initial, onSave, onCancel }: Props) {
  // Local calendar date (toISOString is UTC — before ~3am it gives yesterday).
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  // Set once the user picks a date herself — from then on picking a patient
  // links her session on THAT date and never moves the date elsewhere.
  const dateTouched = useRef(false);
  // True while the date/hours were filled automatically from a calendar
  // session — the form then says so loudly, so a summary written days later
  // isn't silently filed under the wrong day (and the wrong monthly report).
  const [autoLinked, setAutoLinked] = useState(false);
  const [form, setForm] = useState({
    patient_id:        initial?.patient_id         ?? '',
    session_id:        initial?.session_id         ?? '',
    date:              initial?.date               ?? today,
    start_time:        initial?.start_time         ?? '',
    end_time:          initial?.end_time           ?? '',
    current_state:     initial?.current_state      ?? '',
    main_topics:       initial?.main_topics        ?? '',
    treatment_actions: initial?.treatment_actions  ?? '',
    next_steps:        initial?.next_steps         ?? '',
    tasks_given:       initial?.tasks_given        ?? '',
    progress:          initial?.progress           ?? '',
    difficulties:      initial?.difficulties       ?? '',
    notes:             initial?.notes              ?? '',
    attachment_path:   initial?.attachment_path    ?? '',
    attachment_name:   initial?.attachment_name    ?? '',
  });
  const isEdit = !!initial?.id;
  const [patients,  setPatients]  = useState<PatientOpt[]>([]);
  const [sessions,  setSessions]  = useState<SessionOpt[]>([]);
  const [saving,    setSaving]    = useState(false);
  const [error,     setError]     = useState('');
  // The original attachment_path that was loaded for this summary. If the
  // user replaces or clears the file we keep this around so we can clean up
  // the now-orphaned storage object on submit.
  const initialAttachmentPath = initial?.attachment_path ?? '';
  const [uploading, setUploading] = useState(false);
  const [attachErr, setAttachErr] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    supabase.from('patients').select('id, full_name').order('full_name').then(({ data }) => setPatients(data ?? []));
  }, []);

  useEffect(() => {
    if (!form.patient_id) return; // no patient → the list is hidden below
    const patientId = form.patient_id;
    Promise.all([
      supabase.from('sessions').select('id, date, start_time, end_time, status').eq('patient_id', patientId).order('date', { ascending: false }),
      supabase.from('session_summaries').select('id, session_id, date').eq('patient_id', patientId),
    ]).then(([sess, sums]) => {
      // A session already has a summary if one links to it, or (like the
      // DB trigger) an unlinked summary sits on the same date. The summary
      // being edited doesn't count.
      const others = (sums.data ?? []).filter(s => s.id !== initial?.id);
      const linkedIds    = new Set(others.map(s => s.session_id).filter(Boolean));
      const unlinkedDays = new Set(others.filter(s => !s.session_id).map(s => s.date));
      const list = ((sess.data ?? []) as SessionOpt[]).map(s => ({
        ...s, summarized: linkedIds.has(s.id) || unlinkedDays.has(s.date),
      }));
      setSessions(list);
      // New summary: link the patient's most recent session (up to now) that
      // has no summary yet, and take its date and hours from the calendar.
      // If she already chose a date, only a session on that date may be linked.
      if (!isEdit && !dateTouched.current) {
        const latest = findLatestStarted(list);
        if (latest) setAutoLinked(true);
        setForm(p => p.session_id ? p : withSession(p, latest));
      } else if (!isEdit) {
        setForm(p => p.session_id ? p : withSession(p, findOnDate(list, p.date)));
      }
    });
  }, [form.patient_id, isEdit, initial?.id]);

  function set(f: string, v: string) { setForm(p => ({ ...p, [f]: v })); }

  function pickPatient(id: string) {
    setSessions([]);
    setAutoLinked(false);
    setForm(p => ({ ...p, patient_id: id, session_id: '' }));
  }

  function pickSession(id: string) {
    setAutoLinked(false);
    setForm(p => id ? withSession(p, sessions.find(s => s.id === id)) : { ...p, session_id: '' });
  }

  function pickDate(date: string) {
    dateTouched.current = true;
    setAutoLinked(false);
    setForm(p => {
      const match = findOnDate(sessions, date);
      if (match) return withSession(p, match);
      // The linked session is on another day — it no longer applies.
      const linked = sessions.find(s => s.id === p.session_id);
      return { ...p, date, session_id: linked ? '' : p.session_id };
    });
  }

  async function getToken(): Promise<string | null> {
    const { data: { session } } = await supabase.auth.getSession();
    return session?.access_token ?? null;
  }

  async function handlePickFile(file: File | null) {
    if (!file) return;
    if (!form.patient_id) {
      setAttachErr('יש לבחור מטופלת לפני העלאת קובץ');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setAttachErr('הקובץ גדול מ-10MB');
      return;
    }
    setAttachErr('');
    setUploading(true);
    try {
      const token = await getToken();
      if (!token) { setAttachErr('יש להתחבר מחדש'); return; }
      const fd = new FormData();
      fd.append('file', file);
      fd.append('patient_id', form.patient_id);
      const res = await fetch('/api/summaries/upload-attachment', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setAttachErr(json?.error ?? 'שגיאה בהעלאה');
        return;
      }
      // If we replaced a freshly-uploaded (not yet saved) file, drop the
      // previous storage object so we don't leak it.
      if (form.attachment_path && form.attachment_path !== initialAttachmentPath) {
        await deleteAttachment(form.attachment_path, token);
      }
      setForm(p => ({
        ...p,
        attachment_path: json.path,
        attachment_name: json.name,
      }));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function deleteAttachment(path: string, token: string) {
    try {
      await fetch('/api/summaries/delete-attachment', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path }),
      });
    } catch {
      // Best-effort cleanup — never block the user.
    }
  }

  async function handleClearAttachment() {
    setAttachErr('');
    const token = await getToken();
    // Only nuke uploads from THIS form session — if the user is just
    // detaching the previously-saved file, defer the delete until submit
    // so a cancel keeps the saved attachment intact.
    if (token && form.attachment_path && form.attachment_path !== initialAttachmentPath) {
      await deleteAttachment(form.attachment_path, token);
    }
    setForm(p => ({ ...p, attachment_path: '', attachment_name: '' }));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.patient_id) { setError('יש לבחור מטופלת'); return; }
    setSaving(true); setError('');

    const payload = {
      ...form,
      session_id:       form.session_id || null,
      attachment_path:  form.attachment_path || null,
      attachment_name:  form.attachment_name || null,
      duration_minutes: calcDuration(form.start_time, form.end_time),
    };

    const { error: err } = initial?.id
      ? await supabase.from('session_summaries').update(payload).eq('id', initial.id)
      : await supabase.from('session_summaries').insert(payload);
    setSaving(false);
    if (err) { setError(err.message); return; }

    // After a successful save: if the originally-loaded attachment was
    // detached or replaced, clean its storage object now (we deferred this
    // so that cancelling the form preserved it).
    if (
      initialAttachmentPath &&
      initialAttachmentPath !== form.attachment_path
    ) {
      const token = await getToken();
      if (token) await deleteAttachment(initialAttachmentPath, token);
    }
    onSave();
  }

  // Other past calendar sessions of this patient still without a summary —
  // the summary may really belong to one of them, not to the latest.
  const nowKey = `${today} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const otherOpen = autoLinked
    ? sessions.filter(s => s.id !== form.session_id && !s.summarized && isHeld(s) && `${s.date} ${hhmm(s.start_time)}` <= nowKey)
    : [];
  const showDate = (d: string) => {
    const [y, m, day] = d.split('-').map(Number);
    const wd = ['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ש'][new Date(y, m - 1, day).getDay()];
    return `יום ${wd}' ${day}.${m}.${y}`;
  };

  const patientOptions = patients.map(p => ({ value: p.id, label: p.full_name }));
  const sessionOptions = (form.patient_id ? sessions : []).map(s => ({ value: s.id, label: `${s.date} ${hhmm(s.start_time)}–${hhmm(s.end_time)}${s.summarized ? ' · יש סיכום' : ''}` }));

  const attachmentSection = (
    <FormGroup title="קובץ מצורף">
      <div className="space-y-2">
        {form.attachment_path ? (
          <div className="flex items-center gap-3 p-3 bg-teal-50 border border-teal-200 rounded-lg">
            <span className="text-teal-700" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.8"
                strokeLinecap="round" strokeLinejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
              </svg>
            </span>
            <span className="flex-1 text-sm text-slate-700 truncate">
              {form.attachment_name || 'קובץ מצורף'}
            </span>
            <button
              type="button"
              onClick={handleClearAttachment}
              className="text-xs text-red-600 hover:text-red-700 hover:underline"
            >
              הסר
            </button>
          </div>
        ) : (
          <label className="flex items-center justify-center gap-2 p-3 border border-dashed border-slate-300 rounded-lg cursor-pointer hover:border-teal-500 hover:bg-teal-50 transition-colors text-sm text-slate-600">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.8"
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
            <span>{uploading ? 'מעלה קובץ...' : 'הוסיפי קובץ (PDF / Word / תמונה, עד 10MB)'}</span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.gif,.webp,.heic,.heif,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,image/*"
              className="hidden"
              disabled={uploading}
              onChange={e => handlePickFile(e.target.files?.[0] ?? null)}
            />
          </label>
        )}
        {attachErr && (
          <p className="text-xs text-red-600">{attachErr}</p>
        )}
      </div>
    </FormGroup>
  );

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {error && <div className="bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-3 rounded-lg">{error}</div>}

      <FormGroup title="פרטי הפגישה">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <SelectField label="מטופלת *" value={form.patient_id} onChange={pickPatient} options={patientOptions} placeholder="בחרי מטופלת..." required />
          <SelectField label="פגישה מקושרת" value={form.session_id} onChange={pickSession} options={sessionOptions} placeholder="בחרי פגישה..." />
          <Field label="תאריך *" type="date" value={form.date} onChange={pickDate} required />
          <div className="grid grid-cols-2 gap-2">
            <Field label="משעה" type="time" value={form.start_time} onChange={v => set('start_time', v)} />
            <Field label="עד שעה" type="time" value={form.end_time} onChange={v => set('end_time', v)} />
          </div>
        </div>
        {autoLinked && form.session_id && (
          <div className="mt-3 bg-amber-50 border border-amber-300 text-amber-900 text-sm px-4 py-3 rounded-lg space-y-1">
            <p>
              <strong>שימי לב:</strong> התאריך והשעות נלקחו מהפגישה ביומן ב-<strong>{showDate(form.date)}</strong>{' '}
              ({hhmm(form.start_time)}–{hhmm(form.end_time)}). הסיכום ייספר בדוח החודשי לפי התאריך הזה.
            </p>
            {otherOpen.length > 0 && (
              <p>
                יש עוד {otherOpen.length === 1 ? 'פגישה קודמת אחת' : `${otherOpen.length} פגישות קודמות`} בלי סיכום
                ({otherOpen.slice(0, 3).map(s => showDate(s.date)).join(', ')}{otherOpen.length > 3 ? '...' : ''}).
                אם הסיכום שייך לאחת מהן — בחרי אותה ב&quot;פגישה מקושרת&quot;.
              </p>
            )}
            <p>אם הפגישה הייתה ביום אחר — שני את התאריך.</p>
          </div>
        )}
      </FormGroup>

      {attachmentSection}

      <FormGroup title="תוכן הפגישה">
        <div className="space-y-3">
          <DictatedTextarea label="מצב נוכחי" value={form.current_state} onChange={v => set('current_state', v)} rows={2} />
          <DictatedTextarea label="נושאים חשובים שעלו" value={form.main_topics} onChange={v => set('main_topics', v)} rows={2} />
          <DictatedTextarea label="מה עשינו בטיפול" value={form.treatment_actions} onChange={v => set('treatment_actions', v)} rows={2} />
          <DictatedTextarea label="עם מה מתחילים בפגישה הבאה" value={form.next_steps} onChange={v => set('next_steps', v)} rows={2} />
        </div>
      </FormGroup>

      <FormGroup title="מעקב ומשימות">
        <div className="space-y-3">
          <DictatedTextarea label="משימות שקיבלה" value={form.tasks_given} onChange={v => set('tasks_given', v)} rows={2} />
          <DictatedTextarea label="התקדמות" value={form.progress} onChange={v => set('progress', v)} rows={2} />
          <DictatedTextarea label="קושי בהתקדמות" value={form.difficulties} onChange={v => set('difficulties', v)} rows={2} />
          <DictatedTextarea label="הערות נוספות" value={form.notes} onChange={v => set('notes', v)} rows={2} />
        </div>
      </FormGroup>

      <div className="flex gap-3 pt-2 border-t border-slate-100">
        <button type="submit" disabled={saving || uploading} className="px-5 py-2 bg-teal-700 text-white text-sm font-medium rounded-lg hover:bg-teal-800 disabled:opacity-50 transition-colors">
          {saving ? 'שומר...' : initial?.id ? 'עדכן' : 'הוסף'}
        </button>
        <button type="button" onClick={onCancel} className="px-5 py-2 text-sm text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors">ביטול</button>
      </div>
    </form>
  );
}
